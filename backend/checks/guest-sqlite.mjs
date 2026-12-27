// One private controller, one approved service and two opaque inputs.
// The second happens to be executable. Neither grant permits execution.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { guestLive } from "./guest-live.mjs"
import { recoverResult } from "./guest-result.mjs"

const root = resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-sqlite-"))
const state = join(home, "state")
const worker = join(home, "worker")
const bundle = join(home, "source")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_VM_PREFIX"]) {
  if (process.env[name]) env[name] = process.env[name]
}
const run = (bin, args, input, cwd = home) =>
  execFileSync(bin, args, { cwd, env, input, encoding: "utf8", stdio: "pipe", timeout: 60000 })
const cli = (...args) => run(join(root, "danube"), args)
const json = (...args) => JSON.parse(cli(...args))
const guest = (...args) => json("guest", ...args)
const ctl = (args, input, cwd = state) => run(join(root, "danube-controller"), args, input, cwd)
const reserve = (id) =>
  JSON.parse(ctl(["stdio"], JSON.stringify({ Probe: { 0: { kind: "reserve", id } } })))
const hash = (s) => createHash("sha256").update(s).digest("hex")
const at = (delta) =>
  new Date(Math.floor(Date.now() / 1000 + delta) * 1000).toISOString().replace(".000Z", "Z")
const write = (file, value) => writeFileSync(file, JSON.stringify(value) + "\n")
const receipt = (i) => [i.run, i.job, i.artifact.digest]
const expected = (o) =>
  hash(`danube-probe-sqlite-v1:${hash(o.attempt)}:${o.id.input.artifact.digest}:sqlite verified\n`)
try {
  cpSync(process.argv[2], bundle, { recursive: true })
  cpSync(process.argv[3], state, { recursive: true })
  const data = JSON.parse(readFileSync(join(state, "fixture.json")))
  const app = JSON.parse(readFileSync(join(state, "scratch-fixture.json")))
  const { generation } = json("workers", "restrict")
  const key = (name) => run("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", name])
  key("publisher")
  guest("init", worker, join(home, "publisher.pub"))
  key(join(worker, "observer"))
  for (const [source, name] of [
    [home, "publisher"],
    [worker, "observer"],
  ]) {
    copyFileSync(join(source, name + ".pub"), join(state, `guest-${name}.pub`))
  }
  const manifest = cli("guest", "manifest", bundle, "1", at(-60), at(3600))
  const signature = run(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-guest-bundle-v1", "-f", "publisher"],
    manifest,
  )
  for (const path of [join(bundle, "manifest.json"), join(state, "guest-profile.json")]) {
    writeFileSync(path, manifest)
    writeFileSync(path + ".sig", signature)
  }
  guest("install", worker, "0", bundle)
  const plain = join(state, "guest-input.json")
  const grant = join(state, "guest-sqlite.json")
  const propose = (mode) => guest("propose", worker, "1", mode, ...receipt(data))
  const qualify = (mode, path) => guest("probe", worker, "1", mode, path)
  // The controller and worker must agree on both installed keys. Even a
  // valid signature over identical bytes under a new publisher is stale.
  key("other")
  const signedByOther = run(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-guest-bundle-v1", "-f", "other"],
    manifest,
  )
  const profileSignature = join(state, "guest-profile.json.sig")
  copyFileSync(join(home, "other.pub"), join(state, "guest-publisher.pub"))
  writeFileSync(profileSignature, signedByOther)
  assert.throws(() => propose("--sqlite"), /guest profile/)
  copyFileSync(join(home, "publisher.pub"), join(state, "guest-publisher.pub"))
  writeFileSync(profileSignature, signature)
  copyFileSync(join(home, "other.pub"), join(state, "guest-observer.pub"))
  assert.throws(() => propose("--input"), /guest profile/)
  copyFileSync(join(worker, "observer.pub"), join(state, "guest-observer.pub"))
  assert.equal(guest("inspect"), null)
  write(plain, propose("--input"))
  const echo = qualify("--input", plain)
  assert.throws(() => guest("allow", echo.id.domain, generation, "0"), /qualification/)
  const id = propose("--sqlite")
  assert.equal(id.service, "sqlite")
  write(plain, id)
  assert.equal(reserve(id), "Conflict")
  write(grant, id)
  assert.throws(() => qualify("--input", grant), /Unexpected guest grant/)
  assert.throws(() => qualify("--scratch", grant), /Expected a scratch grant/)
  const q = qualify("--sqlite", grant)
  assert.ok(q.accepted && q.retired)
  assert.equal(q.digest, expected(q))
  const route = guest("allow", q.id.domain, generation, "0")
  assert.equal(route.guest.service, "sqlite")
  assert.equal(route.guest.program, undefined)
  const pipeline = join(home, "danube/pipelines/check.blood")
  mkdirSync(join(home, "danube/pipelines"), { recursive: true })
  const plan = (task) =>
    writeFileSync(
      pipeline,
      `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ${task}
    plan.stages.push(ci.Stage { label:"Check", tasks:[task] })
}`,
    )
  const task = 'ci.sqlite_check("lookup","Database",ci.imported("probe"))'
  plan(task)
  run("/usr/bin/git", ["init", "-q"])
  run("/usr/bin/git", ["add", "danube"])
  run("/usr/bin/git", [
    "-c",
    "user.name=Tests",
    "-c",
    "user.email=tests@example.test",
    "commit",
    "-qm",
    "Check",
  ])
  const args = (i) => ["check", "--import", "probe", ...receipt(i)]
  assert.throws(() => cli(...args(data), "--plan"), /approved --guest/)
  const check = (i, ...flags) => json(...args(i), "--guest", route.pin, ...flags)
  const preview = check(data, "--plan")
  const first = check(data, "--enqueue", "--expect", preview.source).run
  const second = check(app.input, "--enqueue").run
  const liveDb = new DatabaseSync(join(state, "danube.db"))
  const initial = JSON.parse(
    liveDb.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(first).command,
  )
  liveDb.close()
  const commit = (cmd) => JSON.parse(ctl(["stdio"], JSON.stringify({ Commit: { 0: cmd } })))
  const producer = join(state, "objects", data.source)
  const saved = readFileSync(producer)
  const job = guest("grant", first)
  const path = join(state, "guest-job.json")
  write(path, job)
  const capacity = () => json("workers", "budget", route.pin)
  const entry = () => json("queue").ready.find((row) => row.run === first)
  const blocked = (issue) => {
    assert.equal(entry().state, "guest_blocked")
    assert.equal(entry().guest_issue, issue)
    const status = json("status", first)
    assert.equal(status.jobs[0].state, "guest_blocked")
    assert.equal(status.guest_issue, issue)
    assert.equal(status.revision, 1)
    assert.equal(commit(initial).Replayed[0].run, first)
    assert.equal(commit({ ...initial, key: "blocked-admission" }), "Conflict")
    assert.equal(reserve(job), "Conflict")
    assert.equal(guest("inspect", job.domain), null)
  }
  const limit = 4096
  assert.deepEqual(capacity().guest, { remaining: limit - 2 })
  const observer = join(state, "guest-observer.pub")
  rmSync(observer)
  try {
    blocked("observer")
    assert.equal(capacity().free, 0)
    assert.deepEqual(capacity().guest, { remaining: limit - 2, issue: "observer" })
    assert.throws(() => guest("batch", "60", "--ready", route.pin, "2"), /observer unavailable/)
    assert.throws(() => guest("grant", first), /observer unavailable/)
  } finally {
    copyFileSync(join(worker, "observer.pub"), observer)
  }
  const retained = join(state, "objects", preview.source)
  const original = readFileSync(retained)
  writeFileSync(retained, "{}")
  try {
    blocked("snapshot")
    assert.equal(capacity().free, 1)
    assert.throws(() => guest("grant", first), /snapshot unavailable/)
    const batch = guest("batch", "60", "--ready", route.pin, "2")
    assert.deepEqual(
      batch.grants.map((g) => g.work.run),
      [second],
    )
  } finally {
    writeFileSync(retained, original)
  }
  assert.equal(entry().state, "ready")
  assert.equal(entry().guest_issue, undefined)
  rmSync(producer)
  try {
    assert.throws(() => propose("--sqlite"), /producer evidence/)
    assert.equal(commit(initial).Replayed[0].run, first)
    assert.equal(commit({ ...initial, key: "broken-source" }), "Conflict")
    assert.equal(reserve(job), "Conflict")
    assert.equal(guest("inspect", job.domain), null)
    assert.equal(json("status", first).jobs[0].state, "imports_blocked")
    assert.throws(() => guest("grant", first), /ready guest job/)
    const available = guest("batch", "60", "--ready", route.pin, "2")
    assert.deepEqual(
      available.grants.map((g) => g.work.run),
      [second],
    )
  } finally {
    writeFileSync(producer, saved, { mode: 0o600 })
  }
  plan(
    'ci.Task { id:"lookup", label:"Database", script:"true", mounts:[ci.materialize(ci.imported("probe"),"input")], service:.Some(ci.Service { name:"sqlite",command:"true",ready:"true" }) }',
  )
  assert.throws(() => check(data, "--plan"), /matching the approved route/)
  rmSync(pipeline)
  assert.equal(job.service, "sqlite")
  write(path, { ...job, input: app.input })
  assert.equal(reserve({ ...job, input: app.input }), "Conflict")
  assert.throws(() => reserve({ ...job, scratch: app.scratch }), /Invalid local controller request/)
  write(path, job)
  assert.throws(() => qualify("--sqlite", path), /Unexpected guest grant/)
  // Pad only the prefix before qualification. Exercise a real assignment
  // and signed disposal on the final record, then restore contiguous IDs
  // before offline audit. The tail and scheduling evidence stay intact.
  const history = new DatabaseSync(join(state, "danube.db"))
  let done
  try {
    const move = history.prepare("UPDATE guest_probes SET seq=? WHERE seq=?")
    move.run(limit - 1, 2)
    assert.throws(capacity, /Database error/)
    const pad = history.prepare(`INSERT INTO guest_probes(seq,domain,generation,held,body,checksum,observer)
        VALUES(?,?,?,0,'','','')`)
    history.exec("BEGIN")
    for (let n = 2; n < limit - 1; n++) pad.run(n, `padding-${n}`, generation)
    history.exec("COMMIT")
    history.exec("UPDATE guest_probes SET seq=0 WHERE seq=2")
    assert.throws(capacity, /Database error/)
    history.exec("UPDATE guest_probes SET seq=2 WHERE seq=0")
    assert.deepEqual(capacity().guest, { remaining: 1 })
    assert.equal(guest("batch", "60", "--ready", route.pin, "2").grants.length, 1)
    assert.throws(() => guest("batch", "60", first, second), /remaining observation history/)
    move.run(limit, limit - 1)
    pad.run(limit - 1, `padding-${limit - 1}`, generation)
    assert.deepEqual(capacity().guest, { remaining: 0, issue: "history_full" })
    blocked("history_full")
    assert.throws(() => guest("grant", first), /history full/)
    history.prepare("DELETE FROM guest_probes WHERE seq=?").run(limit - 1)
    move.run(limit - 1, limit)
    done = qualify("--job", path)
    assert.ok(done.accepted && done.retired)
    assert.equal(reserve(job).Probe[0].fresh, false)
    assert.deepEqual(capacity().guest, { remaining: 0, issue: "history_full" })
    assert.equal(capacity().held.length, 0)
    assert.throws(() => guest("grant", second), /history full/)
  } finally {
    history.exec("DELETE FROM guest_probes WHERE domain LIKE 'padding-%'")
    const restore = history.prepare("UPDATE guest_probes SET seq=? WHERE domain=?")
    restore.run(2, q.id.domain)
    restore.run(3, job.domain)
    history.close()
  }
  assert.deepEqual(capacity().guest, { remaining: limit - 3 })
  const batch = guest("batch", "60", "--ready", route.pin, "2")
  assert.deepEqual(
    batch.grants.map((g) => g.work.run),
    [second],
  )
  for (const dir of [worker, state]) write(join(dir, "guest-batch.json"), batch)
  const [next] = guest("supervise", worker, "1")
  assert.notEqual(done.boot, next.boot)
  for (const o of [done, next]) {
    assert.ok(o.retired && o.accepted && o.usage.cpu_us)
    assert.equal(o.digest, expected(o))
    assert.equal(o.id.scratch, undefined)
    const status = json("status", o.id.work.run)
    assert.equal(status.conclusion, "succeeded")
    assert.deepEqual(status.jobs[0].service, { name: "sqlite", state: "ready", command_exit: 0 })
    assert.equal(cli("logs", o.attempt), "sqlite verified\n")
    assert.equal(cli("logs", o.attempt, "--service"), "")
    assert.deepEqual(guest("recover", worker, o.id.domain), o)
  }
  assert.equal(json("workers", "budget", route.pin).free, 1)
  plan(task)
  // Lose the VM during preparation, before a fresh handoff can release data.
  const interrupted = check(data, "--enqueue").run
  const pending = guest("grant", interrupted)
  write(path, pending)
  const command = ["guest", "probe", worker, "1", "--job", path]
  const child = spawn(join(root, "danube"), command, { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] })
  const exit = once(child, "exit")
  try {
    const [line] = await once(createInterface({ input: child.stderr }), "line", {
      signal: AbortSignal.timeout(8000),
    })
    assert.equal(line, `Guest reserved: ${pending.domain}`)
    const unit = `danube-probe-${pending.domain}.scope`
    const slice = execFileSync(
      "systemctl",
      ["--user", "show", "--property=ControlGroup", "--value", "app.slice"],
      { encoding: "utf8" },
    ).trim()
    const until = Date.now() + 6000
    while (!existsSync(join("/sys/fs/cgroup", slice, unit, "cgroup.procs"))) {
      assert.ok(Date.now() < until)
      await delay(3)
    }
    execFileSync("systemctl", ["--user", "kill", "--signal=KILL", "--kill-whom=all", unit])
    assert.equal((await exit)[0], 2)
    const closed = guest("recover", worker, pending.domain)
    assert.ok(closed.retired && !closed.attempt && !closed.accepted)
    assert.equal(json("status", interrupted).revision, 1)
    const budget = json("workers", "budget", route.pin)
    assert.equal(budget.boot_failures.failures, 1)
    await delay(Math.max(0, Date.parse(budget.boot_failures.retry_at) - Date.now() + 10))
    const retry = guest("grant", interrupted)
    assert.notEqual(retry.domain, pending.domain)
    write(path, retry)
    const accepted = qualify("--job", path)
    assert.ok(accepted.accepted && accepted.retired && accepted.attempt)
    assert.equal(json("status", interrupted).revision, 4)
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
  }
  await guestLive({
    ctl: join(root, "danube-controller"),
    cli: join(root, "danube"),
    state,
    worker,
    env,
    home,
    guest,
    command,
    pin: route.pin,
    submit: (seconds, key) => check(data, "--queue-timeout", seconds, "--enqueue", "--key", key).run,
    install: (id) => write(path, id),
  })
  for (const point of ["before", "after", "expired"]) {
    const run = check(data, "--enqueue").run
    const job = guest("grant", run)
    write(path, job)
    await recoverResult({
      root,
      home,
      state,
      worker,
      env,
      job,
      guest,
      grant: path,
      delivered: point === "after",
      expire: point === "expired",
      status: () => json("status", run),
    })
    assert.equal(capacity().free, 1)
  }
  console.log(
    "Guest results: recovered signed observations across lost sends and replies, enforced original expiry",
  )
  const archive = join(home, "archive")
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  const digest = ctl(["backup", archive]).trim()
  ctl(["restore", archive, digest], undefined, restored)
  assert.ok(!existsSync(join(restored, "guest-sqlite.json")))
  const db = new DatabaseSync(join(restored, "danube.db"))
  const report = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=4").get(first).command,
  )
  const graph = JSON.parse(db.prepare("SELECT graph FROM runs WHERE id=?").get(first).graph)
  graph.stages[0].jobs[0].report.service.log = report.result.service.log = "unobserved"
  db.prepare("UPDATE runs SET graph=? WHERE id=?").run(JSON.stringify(graph), first)
  db.prepare("UPDATE transitions SET command=? WHERE run=? AND revision=4").run(
    JSON.stringify(report),
    first,
  )
  db.close()
  assert.throws(() => ctl(["audit"], undefined, restored), /Database error/)
  console.log(
    "Passed: guest SQLite qualification, typed retained checks, data-only ELF, batch, signed service evidence and restore",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
