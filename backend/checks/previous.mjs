// Use an independently retained dev-17 installation to write both the
// database and its archive. Never synthesize old rows with the new CLI.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { newPublicKey, enroll } from "./login-keys.mjs"
import { previousProducts } from "./previous-products.mjs"
import { previousCompiler } from "./toolchain.mjs"

const old = process.env.DANUBE_PREVIOUS_BUNDLE
const current = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
assert.ok(old?.startsWith("/") && old !== current)
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex")
const previous = sha(join(old, "danube-controller"))
assert.notEqual(previous, sha(join(current, "danube-controller")))
const home = mkdtempSync(join(tmpdir(), "danube-previous-"))
const state = join(home, "state")
const restored = join(home, "restored")
const archive = join(home, "archive")
const cwd = join(home, "repository")
const env = { HOME: home, TMPDIR: home, PATH: "/usr/bin", GIT_CONFIG_NOSYSTEM: "1" }
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"))
  env[name] = process.env[name]
}
const priorCompiler = previousCompiler(old, env)
function select(root, dir) {
  env.DANUBE_BLOOD_DIR = root === old ? priorCompiler : process.env.DANUBE_BLOOD_DIR
  env.DANUBE_STATE = dir
  env.DANUBE_BACKEND = root
  env.DANUBE_EVALUATOR = join(root, "danube-evaluate")
}
function call(binary, args, expected = 0) {
  const proc = spawnSync(join(env.DANUBE_BACKEND, binary), args, {
    cwd: binary === "danube" ? cwd : env.DANUBE_STATE,
    env,
    encoding: "utf8",
    timeout: 60000,
  })
  if (proc.error) throw proc.error
  assert.equal(proc.status, expected, `${args[0]}: ${proc.stderr}`)
  return expected && !(args[0] === "checks" && expected === 3) ? proc.stderr : proc.stdout.trim()
}
const json = (...args) => JSON.parse(call("danube", args))
const offline = (...args) => call("danube-controller", args)
async function serve(test) {
  const server = spawn(join(env.DANUBE_BACKEND, "danube-controller"), ["serve"], {
    cwd: env.DANUBE_STATE,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  })
  const exit = once(server, "exit")
  try {
    const [url] = await once(createInterface({ input: server.stdout }), "line", {
      signal: AbortSignal.timeout(10000),
    })
    env.DANUBE_PORT = "auto"
    test(new URL(url).port)
  } finally {
    server.kill("SIGKILL")
    await exit
    delete env.DANUBE_PORT
  }
}
try {
  for (const dir of [state, restored]) mkdirSync(dir, { mode: 0o700 })
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  const git = (...args) =>
    execFileSync(
      "/usr/bin/git",
      ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args],
      {
        env,
        cwd,
        encoding: "utf8",
      },
    ).trim()
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-qm", "Base")
  const commit = git("rev-parse", "HEAD")
  select(old, state)
  offline("bootstrap")
  assert.equal(json("doctor").controller.format, "danube-dev-17")
  const { activation } = json(
    "activate",
    "verify",
    commit,
    "main",
    "--pipeline",
    "package",
    "--fixed",
    "tools/pack.sh",
    "--input",
    "src/message.txt",
    "--input",
    "tests/expected.txt",
  )
  const run = json("poll", "verify").receipt.run
  call("danube", ["supervise", "--once"])
  const result = json("status", run)
  assert.equal(result.conclusion, "succeeded")
  const artifact = result.jobs[0].artifact.digest
  const key = join(home, "person")
  const account = { id: "ada", kind: "person", active: true, key: newPublicKey(key) }
  const file = join(home, "members.json")
  const rule = {
    subject: { kind: "member", id: account.id },
    validator: { registration: "verify", activation },
  }
  function observe(...cmd) {
    writeFileSync(
      file,
      JSON.stringify({ observed: new Date().toISOString(), members: [account], check_readers: [rule] }),
    )
    const args = ["roster", ...cmd, file]
    return json(...args, "--expect", json(...args, "--plan").digest)
  }
  const signed = (port, path) => ["checks", port, account.id, "verify", activation, commit, "--key", path]
  const roster = observe("set", "new")
  await serve((port) => assert.equal(json(...signed(port, key)).run, run))
  const digest = offline("backup", archive)
  const bytes = sha(join(archive, "part-0"))
  previousProducts({ old, current, home, state, cwd, env, select, call, json, run, artifact })
  // The target stays reserved between shards even when no SQL run is
  // active. Use an eight-hour window and the predecessor's evaluator.
  const { candidate } = json("candidate", "create", "--import", "api", run, "pack", artifact)
  const opened = json(
    "suite",
    "open",
    "qa",
    "new",
    "blue",
    "2",
    "28800",
    "--pipeline",
    "acceptance",
    "--candidate",
    candidate,
  )
  const resume = ["suite", "run", "qa", opened.record.session, "blue"]
  const first = json(...resume, "--once")
  assert.equal(first.record.results.length, 1)
  const original = env.DANUBE_EVALUATOR
  // Keep the exact pre-reply marker from a second dev-17 installation.
  // Repoint it after the result so the shard receipt exists without a
  // run ID on the suite. Recovery must not create another admission.
  const pending = join(home, "interrupted")
  cpSync(state, pending, { recursive: true })
  select(old, pending)
  const done = json(...resume)
  const last = done.record.results[1]
  const marker = JSON.stringify({ ...first.record, pending: true })
  const id = createHash("sha256").update(marker).digest("hex")
  assert.equal(readFileSync(join(pending, "objects", id), "utf8"), marker)
  writeFileSync(join(pending, "suites/qa"), id)
  select(current, pending)
  env.DANUBE_EVALUATOR = join(home, "missing")
  const recovered = JSON.parse(offline("upgrade", "--plan")).acceptance
  assert.equal(recovered.active, 1)
  assert.equal(recovered.pending, 1)
  assert.equal(recovered.first.run, last.run)
  assert.equal(recovered.primary, undefined)
  offline("upgrade")
  assert.deepEqual(json(...resume), done)
  offline("audit")
  select(old, state)
  account.active = false
  const revoked = observe("set", roster.revision)
  select(current, state)
  call("danube-controller", ["audit"], 1)
  env.DANUBE_REPLAY_EVALUATOR = original
  env.DANUBE_EVALUATOR = "/usr/bin/true"
  for (const flags of [["--plan"], []]) {
    assert.match(call("danube-controller", ["upgrade", ...flags], 1), /Cannot admit next shard for qa/)
  }
  env.DANUBE_EVALUATOR = original
  delete env.DANUBE_REPLAY_EVALUATOR
  const plan = JSON.parse(offline("upgrade", "--plan"))
  assert.equal(plan.active, 0)
  for (const flags of [["--plan"], []]) {
    assert.match(
      call("danube-controller", ["upgrade", ...flags, "--min-free", "1", "--window", "28800"], 1),
      /Acceptance expiry/,
    )
    assert.match(
      call(
        "danube-controller",
        [
          "upgrade",
          ...flags,
          "--min-free",
          "1",
          "--window",
          "30",
          "--backup",
          archive,
          digest,
          "--max-age",
          "600",
        ],
        1,
      ),
      /Backup .*differs/,
    )
  }
  assert.deepEqual(plan.acceptance, {
    active: 1,
    pending: 0,
    first: {
      target: "qa",
      generation: "blue",
      session: first.record.session,
      expires: first.record.suite.expires,
      accepted: 1,
      count: 2,
      pending: false,
    },
    primary: { executable: sha(original), wasmtime: sha(join(env.DANUBE_WASMTIME_LIB, "libwasmtime.so")) },
  })
  // Both key copies agree, and the materialized graph, result and
  // retained bytes are unchanged. The trigger must still determine the key.
  function setKey(id, replace) {
    const db = new DatabaseSync(join(state, "danube.db"))
    try {
      const { command } = db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(id)
      const changed = replace ?? JSON.stringify({ ...JSON.parse(command), key: "unrelated" })
      db.prepare("UPDATE transitions SET command=?,request_key=? WHERE run=? AND revision=1").run(
        changed,
        JSON.parse(changed).key,
        id,
      )
      return command
    } finally {
      db.close()
    }
  }
  for (const id of [first.record.results[0].run, run]) {
    const saved = setKey(id)
    for (const flags of [["--plan"], []]) call("danube-controller", ["upgrade", ...flags], 1)
    setKey(id, saved)
    assert.deepEqual(JSON.parse(offline("upgrade", "--plan")), plan)
  }
  for (const [object, refusal] of [
    [first.record.results[0].source, /Invalid shard evidence/],
    [`artifacts/${artifact}`, /Unavailable acceptance candidate/],
  ]) {
    const path = join(state, "objects", object)
    const saved = readFileSync(path)
    rmSync(path)
    for (const flags of [["--plan"], []]) {
      assert.match(call("danube-controller", ["upgrade", ...flags], 1), refusal)
    }
    writeFileSync(path, saved, { mode: 0o600 })
    assert.deepEqual(JSON.parse(offline("upgrade", "--plan")), plan)
  }
  offline("upgrade")
  assert.deepEqual(json("suite", "show", "qa"), first)
  const finished = json(...resume)
  assert.equal(finished.record.state, "passed")
  assert.deepEqual(finished.record.results[0], first.record.results[0])
  assert.equal(finished.record.results.length, 2)
  const health = JSON.parse(offline("audit"))
  assert.equal(health.format, "danube-dev-20")
  assert.equal(json("roster", "show").revision, revoked.revision)
  assert.deepEqual(json("status", run), result)
  await serve((port) => {
    assert.deepEqual(json("sessions", "history"), { sign_ins: [] })
    assert.match(call("danube", signed(port, key), 2), /HTTP 401/)
  })
  const drill = mkdtempSync(join(home, "rehearsal-"))
  select(current, drill)
  const report = JSON.parse(offline("rehearse-restore", archive, digest, "--max-age", "600"))
  assert.equal(report.state.recovery.upgraded_from, "danube-dev-17")
  assert.equal(report.state.format, health.format)
  assert.equal(report.archive.manifest, digest)
  assert.equal(readFileSync(join(drill, ".restoring"), "utf8"), digest)
  assert.match(call("danube-controller", ["audit"], 1), /incomplete restore/)
  select(current, restored)
  const recovery = JSON.parse(offline("restore", archive, digest, "--max-age", "600"))
  assert.notEqual(recovery.generation, report.state.recovery.generation)
  assert.equal(recovery.upgraded_from, "danube-dev-17")
  assert.equal(recovery.manifest, digest)
  assert.equal(sha(join(archive, "part-0")), bytes)
  assert.deepEqual(json("doctor").controller.recovery, recovery)
  assert.deepEqual(json("status", run), result)
  assert.equal(sha(join(restored, "objects/artifacts", artifact)), artifact)
  assert.equal(json("registration", "verify").paused, true)
  const suspended = json("roster", "show")
  assert.equal(suspended.suspended, true)
  assert.equal(suspended.revision, roster.revision)
  call("danube", ["unpause", "verify", activation, "--recovery", recovery.generation])
  await serve((port) => {
    assert.match(call("danube", signed(port, key), 2), /HTTP 401/)
    const disabled = observe("resume", suspended.suspension)
    assert.match(call("danube", signed(port, key), 2), /HTTP 401/)
    account.active = true
    observe("set", disabled.revision)
    assert.match(call("danube", signed(port, key), 2), /HTTP 401/)
    const fresh = join(home, "login")
    newPublicKey(fresh)
    enroll(json, account, fresh)
    const restoredCheck = JSON.parse(call("danube", signed(port, fresh), 3))
    assert.equal(restoredCheck.archived, recovery.generation)
    assert.equal(restoredCheck.verdict.run, run)
    assert.equal(json("sessions", "history").sign_ins.length, 1)
  })
  assert.deepEqual(JSON.parse(offline("audit")).recovery, recovery)
  console.log(
    JSON.stringify({
      exercise: "previous-installation",
      previous,
      run,
      artifact,
      acceptance: plan.acceptance,
      recovered: recovered.first.run,
      digest,
      elapsed_ms: recovery.elapsed_ms,
    }),
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
