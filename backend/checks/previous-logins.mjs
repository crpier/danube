// Use a genuine dev-18 or dev-19 controller to create signed history and its archive.
// Only the corrupt copy is edited with a different SQLite implementation.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { readerAccount, enroll } from "./login-keys.mjs"
import { previousAccess } from "./previous-access.mjs"
import { previousCompiler } from "./toolchain.mjs"
import { compareHistory, pinHistory } from "./history-pin.mjs"

const current = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const withHeads = process.argv.includes("--history")
const format = withHeads ? "danube-dev-19" : "danube-dev-18"
const old = withHeads ? process.env.DANUBE_HISTORY_BUNDLE : process.env.DANUBE_LOGIN_BUNDLE
assert.ok(old?.startsWith("/") && old !== current)
const sha = (data) => createHash("sha256").update(data).digest("hex")
const previous = sha(readFileSync(join(old, "danube-controller")))
assert.notEqual(previous, sha(readFileSync(join(current, "danube-controller"))))
const home = mkdtempSync(join(tmpdir(), "danube-previous-logins-"))
const state = join(home, "state")
const restored = join(home, "restored")
const broken = join(home, "broken")
const archive = join(home, "archive")
const cwd = join(home, "checkout")
const env = { HOME: home, TMPDIR: home, PATH: "/usr/bin", GIT_CONFIG_NOSYSTEM: "1" }
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"))
  env[name] = process.env[name]
}
const compiler = previousCompiler(old, env)
function select(root, dir) {
  env.DANUBE_STATE = dir
  env.DANUBE_BACKEND = root
  env.DANUBE_EVALUATOR = join(root, "danube-evaluate")
  env.DANUBE_BLOOD_DIR = root === old ? compiler : process.env.DANUBE_BLOOD_DIR
}
const run = (binary, args, dir) =>
  execFileSync(binary, args, { cwd: dir, env, encoding: "utf8", stdio: "pipe", timeout: 60000 }).trim()
const cli = (...args) => run(join(env.DANUBE_BACKEND, "danube"), args, cwd)
const json = (...args) => JSON.parse(cli(...args))
const offline = (...args) => run(join(env.DANUBE_BACKEND, "danube-controller"), args, env.DANUBE_STATE)
async function serve(test) {
  const server = spawn(join(env.DANUBE_BACKEND, "danube-controller"), ["serve"], {
    env,
    cwd: env.DANUBE_STATE,
    stdio: ["ignore", "pipe", "inherit"],
  })
  const exit = once(server, "exit")
  try {
    const [url] = await once(createInterface({ input: server.stdout }), "line", {
      signal: AbortSignal.timeout(10000),
    })
    env.DANUBE_PORT = "auto"
    return await test(new URL(url).port)
  } finally {
    delete env.DANUBE_PORT
    server.kill("SIGKILL")
    await exit
  }
}
try {
  for (const dir of [state, restored]) mkdirSync(dir, { mode: 0o700 })
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  select(old, state)
  offline("bootstrap")
  assert.equal(json("doctor").controller.format, format)
  const git = (...args) =>
    run("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], cwd)
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-qm", "Base")
  const commit = git("rev-parse", "HEAD")
  const { activation } = json("activate", "verify", commit, "main", "--input", "version")
  let held
  if (withHeads) {
    const producer = json(
      "check",
      "--pipeline",
      "package",
      "--input",
      "tools/pack.sh",
      "--input",
      "src/message.txt",
      "--input",
      "tests/expected.txt",
      "--enqueue",
    ).run
    cli("supervise", "--once")
    const { digest } = json("holds", producer, "pack").artifact
    held = json("holds", producer, "pack", "add", digest, "0", "review")
    await serve(async (port) => {
      const reader = json("access", "issue", "ci", producer, "pack", "60", "--logs")
      for (let i = 0; i < 3; i++) {
        const reply = await fetch(`http://127.0.0.1:${port}/dev/job`, {
          headers: { authorization: `Bearer ${reader.secret}`, connection: "close" },
          signal: AbortSignal.timeout(5000),
        })
        assert.equal(reply.status, 200)
        assert.equal((await reply.json()).outcome, "succeeded")
      }
    })
  }
  const key = join(home, "login")
  const member = readerAccount("ada", key)
  const file = join(home, "members.json")
  const rule = {
    subject: { kind: "member", id: member.id },
    validator: { registration: "verify", activation },
  }
  writeFileSync(
    file,
    JSON.stringify({ observed: new Date().toISOString(), members: [member], check_readers: [rule] }),
  )
  json("roster", "set", "new", file)
  enroll(json, member, key)
  const check = (port) => {
    assert.throws(
      () => cli("checks", port, member.id, "verify", activation, commit, "--key", key),
      (error) => error.status === 3,
    )
  }
  const history = () => json("sessions", "history").sign_ins
  const before = await serve((port) => {
    check(port)
    check(port)
    return history()
  })
  assert.equal(before.length, 2)
  assert.ok(before.every((info) => (withHeads ? info.ended?.reason === "sign_out" : !info.ended)))
  const digest = offline("backup", archive)
  const original = sha(readFileSync(join(archive, "part-0")))
  const budget = ["--min-free", "1048576", "--window", "30"]
  const guarded = [...budget, "--backup", archive, digest, "--max-age", "600"]
  if (process.argv.includes("--access")) {
    await previousAccess({ home, state, old, current, key, select, cli, json, offline, serve })
  }
  cpSync(state, broken, { recursive: true })
  select(current, broken)
  const path = join(broken, "danube.db")
  const db = new DatabaseSync(path)
  const rows = db.prepare("SELECT * FROM check_logins ORDER BY seq").all()
  const record = JSON.parse(rows[0].body)
  record.signature = JSON.parse(rows[1].body).signature
  rows[0].body = JSON.stringify(record)
  let previousHash = ""
  for (const row of rows) {
    const checksum = sha(`danube-check-history-v1:${row.seq}:${previousHash}:${row.body}`)
    db.prepare("UPDATE check_logins SET previous=?,body=?,checksum=? WHERE seq=?").run(
      previousHash,
      row.body,
      checksum,
      row.seq,
    )
    previousHash = checksum
  }
  db.prepare("UPDATE login_head SET checksum=?").run(previousHash)
  db.close()
  for (const flags of [["--plan"], []]) {
    assert.throws(
      () => offline("upgrade", ...flags, ...guarded),
      /Backup differs from current state: danube.db/,
    )
    assert.throws(() => offline("upgrade", ...flags), /Invalid check login signature/)
    const db = new DatabaseSync(path, { readOnly: true })
    assert.equal(db.prepare("SELECT format FROM installation").get().format, format)
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='access_head'").get().n, 0)
    db.close()
  }
  select(current, state)
  // The trusted digest covers the old controller's archive. Refuse an
  // unrelated copy or a new file even when the database still matches.
  const refuse = (args, reason) => {
    for (const flags of [["--plan"], []]) assert.throws(() => offline("upgrade", ...flags, ...args), reason)
    assert.equal(sha(readFileSync(join(state, "danube.db"))), original)
  }
  refuse([...guarded.slice(0, -1), "30"], /Backup too old for maintenance window/)
  refuse([...budget, "--backup", archive, "0".repeat(64), "--max-age", "600"], /Manifest digest mismatch/)
  const part = join(archive, "part-1")
  const saved = readFileSync(part)
  writeFileSync(part, "changed")
  refuse(guarded, /Backup part mismatch/)
  writeFileSync(part, saved)
  const extra = join(state, "objects", sha("extra"))
  writeFileSync(extra, "extra")
  refuse(guarded, /Backup inventory differs/)
  rmSync(extra)
  const pointer = join(state, "registrations", "verify")
  const registered = readFileSync(pointer)
  writeFileSync(pointer, "changed")
  refuse(guarded, /Backup differs from current state: verify/)
  writeFileSync(pointer, registered)
  // Capture an isolated committed change still present only in the WAL.
  // Both commands must see it even when the main file matches the archive.
  const changed = join(home, "newer")
  cpSync(state, changed, { recursive: true })
  const writer = new DatabaseSync(join(changed, "danube.db"))
  try {
    writer.exec("PRAGMA wal_autocheckpoint=0; PRAGMA user_version=42")
    for (const flags of [["--plan"], []]) {
      const fork = join(home, `wal-${flags.length}`)
      cpSync(changed, fork, { recursive: true })
      rmSync(join(fork, "danube.db-shm"), { force: true })
      select(current, fork)
      const path = join(fork, "danube.db")
      assert.equal(sha(readFileSync(path)), original)
      assert.throws(
        () => offline("upgrade", ...flags, ...guarded),
        /Backup differs from current state after WAL checkpoint/,
      )
      const check = new DatabaseSync(path, { readOnly: true })
      assert.equal(check.prepare("PRAGMA user_version").get().user_version, 42)
      assert.equal(check.prepare("SELECT format FROM installation").get().format, format)
      check.close()
    }
  } finally {
    writer.close()
    select(current, state)
  }
  const checked = JSON.parse(offline("upgrade", "--plan", ...guarded))
  const { guard, ...base } = checked
  assert.equal(guard.minimum_bytes, 1048576)
  assert.ok(guard.available_bytes >= guard.minimum_bytes)
  assert.equal(guard.window_seconds, 30)
  assert.equal(guard.max_age_seconds, 600)
  assert.equal(guard.backup.manifest, digest)
  assert.ok(guard.backup.parts > 1 && guard.backup.bytes > 0 && guard.backup.age_seconds < 570)
  assert.ok(Number.isFinite(Date.parse(guard.checked)) && guard.preflight_ms >= 0)
  const plan = JSON.parse(offline("upgrade", "--plan"))
  assert.deepEqual(base, plan)
  assert.equal(plan.from, format)
  assert.equal(plan.to, "danube-dev-20")
  assert.equal(plan.sign_ins, before.length)
  if (withHeads) {
    assert.equal(plan.session_ends, 2)
    assert.equal(plan.custody, 1)
    assert.equal(plan.job_access.events, 4)
    assert.equal(plan.job_access.reads, 3)
    for (const [kind, sql] of [
      ["ending", "DELETE FROM session_ends WHERE seq=2"],
      ["custody", "UPDATE custody SET history='[{}]'"],
      ["missing", "DELETE FROM custody"],
      ["head", "CREATE TABLE access_head(dummy INTEGER)"],
    ]) {
      const fork = join(home, kind)
      cpSync(state, fork, { recursive: true })
      select(current, fork)
      const db = new DatabaseSync(join(fork, "danube.db"))
      db.exec(sql)
      db.close()
      for (const flags of [["--plan"], []]) assert.throws(() => offline("upgrade", ...flags))
      const check = new DatabaseSync(join(fork, "danube.db"), { readOnly: true })
      assert.equal(check.prepare("SELECT format FROM installation").get().format, format)
      check.close()
    }
    select(current, state)
  }
  offline("upgrade", ...guarded)
  if (held) assert.deepEqual(json("holds", held.run, "pack"), held)
  const prior = held && compareHistory({ home, state, current, select, offline, held })
  let latest
  await serve((port) => {
    assert.deepEqual(history(), before)
    assert.deepEqual(json("sessions", "list"), { sessions: [] })
    check(port)
    const after = history()
    assert.equal(after[0].ended.reason, "sign_out")
    assert.deepEqual(after.slice(1), before)
  })
  offline("audit")
  if (held) {
    for (const [kind, sql] of [
      ["lost-read", "DELETE FROM access_events WHERE seq=4"],
      ["lost-hold", "UPDATE custody SET history='[]'"],
      ["lost-anchor", "DELETE FROM custody_heads"],
      ["orphan", "INSERT INTO custody_heads SELECT 'unknown', checksum FROM custody_heads"],
      [
        "edited-read",
        `UPDATE access_events SET body=replace(body,'"action":"status"','"action":"search"') WHERE seq=3`,
      ],
      [
        "lost-final-body",
        `UPDATE access_events SET body=replace(body,'"action":"status"','"action":"search"') WHERE seq=4`,
      ],
    ]) {
      const fork = join(home, kind)
      cpSync(state, fork, { recursive: true })
      select(current, fork)
      const db = new DatabaseSync(join(fork, "danube.db"))
      db.exec(sql)
      db.close()
      const reason =
        kind === "edited-read"
          ? /Observer history checksum mismatch/
          : /Database error|Unexpected custody row/
      assert.throws(() => offline("audit"), reason)
      assert.throws(() => offline("backup", join(fork, "denied")))
      if (kind.startsWith("lost-")) assert.throws(() => json("holds", held.run, "pack"))
    }
    select(current, state)
    const released = json("holds", held.run, "pack", "remove", held.artifact.digest, "1", "review")
    assert.equal(released.revision, 2)
    latest = pinHistory(home, "after-release", offline, prior)
    assert.deepEqual(latest.data.custody, [2])
    assert.equal(latest.data.sign_ins.seq, 3)
    assert.equal(latest.data.session_ends.seq, 3)
  }
  const drill = mkdtempSync(join(home, "rehearsal-"))
  const source = [archive, digest, ...(prior ? ["--history", ...prior] : [])]
  select(current, drill)
  const report = JSON.parse(offline("rehearse-restore", ...source))
  assert.equal(report.state.recovery.upgraded_from, plan.from)
  assert.equal(report.state.recovery.history, prior?.[1])
  assert.equal(report.state.format, plan.to)
  assert.equal(readFileSync(join(drill, ".restoring"), "utf8"), digest)
  assert.throws(() => offline("audit"), /incomplete restore/)
  select(current, restored)
  const recovery = JSON.parse(offline("restore", ...source))
  assert.notEqual(recovery.generation, report.state.recovery.generation)
  assert.equal(recovery.upgraded_from, plan.from)
  assert.equal(recovery.history, prior?.[1])
  if (held) assert.deepEqual(json("holds", held.run, "pack"), { ...held, generation: recovery.generation })
  if (prior) {
    offline("audit", "--history", ...prior)
    assert.throws(() => offline("audit", "--history", ...latest.args), /History divergence/)
  }
  assert.equal(sha(readFileSync(join(archive, "part-0"))), original)
  await serve(() => {
    assert.deepEqual(history(), before)
    assert.deepEqual(json("sessions", "list"), { sessions: [] })
    assert.ok(json("roster", "show").suspended)
  })
  offline("audit")
  console.log(JSON.stringify({ exercise: "previous-logins", previous, plan, digest, guard }))
} finally {
  rmSync(home, { recursive: true, force: true })
}
