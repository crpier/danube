import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"

const root = resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-branch-queue-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
const db = join(state, "danube.db")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim()
function commit(version) {
  writeFileSync(join(cwd, "version"), `${version}\n`)
  git("add", ".")
  git("commit", "-qm", version)
  return git("rev-parse", "HEAD")
}
function call(args, code = 0, dir = cwd, exe = bin) {
  const proc = spawnSync(exe, args, { cwd: dir, env, timeout: 60000, encoding: "utf8" })
  if (proc.error) throw proc.error
  assert.equal(proc.status, code, proc.stderr)
  return code === 2 ? proc.stderr : proc.stdout
}
const json = (...args) => JSON.parse(call(args))
const status = (id) => json("status", id)
const poll = () => json("poll", "check").receipt.run
let child, base, access
async function serve() {
  child = spawn(controller, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  ;[base] = await once(createInterface({ input: child.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  access = JSON.parse(readFileSync(join(state, ".connection.json")))
  env.DANUBE_PORT = "auto"
}
async function stop() {
  if (child && child.exitCode === null && !child.signalCode) {
    const exit = once(child, "exit")
    child.kill("SIGKILL")
    await exit
  }
  delete env.DANUBE_PORT
}
async function watch(id) {
  const response = await fetch(`${base}/runs/${id}/events`, {
    headers: { authorization: `Bearer ${access.viewer}`, "last-event-id": `${id}.1` },
    signal: AbortSignal.timeout(10000),
  })
  assert.equal(response.status, 200)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  return async () => {
    let text = ""
    while (!/\r?\n\r?\n/.test(text)) {
      const { value, done } = await reader.read()
      assert.ok(!done)
      text += value
    }
    await reader.cancel()
    const event = JSON.parse(text.match(/^data: *(.+)$/m)[1])
    assert.equal(event.cursor, `${id}.2`)
    assert.equal(event.upsert[0].conclusion, "cancelled")
    return event
  }
}
try {
  cpSync(join(root, "checks/repository"), cwd, { recursive: true })
  git("init", "-q", "-b", "main")
  const first = commit("1.0.0")
  const args = [first, "main", "--input", "version", "--queue-timeout", "300"]
  const policy = ["--branch-queue", "latest"]
  const activate = ["activate", "check", ...args]
  assert.match(call([...activate, "--branch-queue", "all"], 2), /branch-queue/)
  assert.match(call([...activate, ...policy, ...policy], 2), /one --branch-queue/)
  const preview = json(...activate, ...policy, "--plan").after
  assert.equal(preview.branch_queue, "latest")
  assert.match(call([...activate, "--expect", preview.activation], 2), /differs from preview/)
  const { activation } = json(...activate, ...policy, "--expect", preview.activation)
  const replace = ["replace", "check", activation, ...args]
  assert.deepEqual(json(...replace, "--plan").changes, ["branch_queue"])
  assert.equal(json("poll", "check", "--plan").branch_queue, "latest")
  const a = poll()
  const deliver = (id, sha) => ["deliver", "check", id, activation, sha]
  const second = commit("1.1.0")
  const rollback = new DatabaseSync(db)
  rollback.exec(`CREATE TRIGGER refuse_stop BEFORE INSERT ON transitions WHEN NEW.revision=2
    BEGIN SELECT RAISE(ABORT,'full'); END;`)
  assert.match(call(deliver("second", second), 2), /Database error/)
  assert.equal(rollback.prepare("SELECT count(*) n FROM deliveries").get().n, 0)
  assert.equal(rollback.prepare("SELECT count(*) n FROM runs").get().n, 1)
  rollback.exec("DROP TRIGGER refuse_stop")
  rollback.close()
  assert.equal(status(a).revision, 1)
  await serve()
  const forged = await fetch(`${base}/commands`, {
    method: "POST",
    headers: { authorization: `Bearer ${access.worker}`, "content-type": "application/json" },
    body: JSON.stringify({ kind: "cancel", run: a, key: "supersede-fake", replacement: "fake" }),
  })
  assert.equal(forged.status, 409)
  const firstChange = await watch(a)
  const b = json(...deliver("second", second)).run
  assert.equal(status(a).superseded_by, b)
  assert.equal(status(a).jobs[0].attempt, null)
  const replaced = json("diagnose", a)
  assert.equal(replaced.superseded_by, b)
  assert.deepEqual(replaced.failures, [])
  assert.equal(replaced.queue_expired, undefined)
  assert.deepEqual(await firstChange(), await (await watch(a))())
  assert.equal(poll(), b)
  assert.equal(json(...deliver("late", first)).run, a)
  assert.equal(status(b).revision, 1)
  const linked = json("rerun", a, "--enqueue").run
  git("update-ref", "refs/danube/merge/synthetic", second)
  const group = json(...deliver("merge", second), "--merge-group", "synthetic").run
  const secondChange = await watch(b)
  const third = commit("1.2.0")
  const c = poll()
  assert.equal(status(b).superseded_by, c)
  assert.deepEqual(await secondChange(), await (await watch(b))())
  assert.equal(status(group).revision, 1)
  assert.equal(status(linked).revision, 1)
  await stop()
  assert.equal(JSON.parse(call(["verdict", "check", activation, first], 1)).state, "cancelled")
  assert.equal(json(...deliver("second", second)).run, b)
  // Returning the ref to a previously admitted commit replays its
  // verdict. Only a fresh admission may displace a pending check.
  git("update-ref", "refs/heads/main", first, third)
  assert.equal(poll(), a)
  assert.equal(status(c).revision, 1)
  git("update-ref", "refs/heads/main", third, first)
  json(...replace, ...policy)
  const d = poll()
  assert.equal(status(c).revision, 1)
  assert.notEqual(c, d)
  for (const id of [linked, group, c]) call(["cancel", id])
  call(["supervise", "--once"])
  assert.equal(status(d).conclusion, "succeeded")
  const audit = (code = 0) => call(["audit"], code, state, controller)
  audit()
  const ledger = new DatabaseSync(db)
  const row = ledger
    .prepare("SELECT command,request_key FROM transitions WHERE run=? AND revision=2")
    .get(a)
  const graph = ledger.prepare("SELECT graph FROM runs WHERE id=?").get(a).graph
  const update = ledger.prepare("UPDATE transitions SET command=?,request_key=? WHERE run=? AND revision=2")
  const project = ledger.prepare("UPDATE runs SET graph=? WHERE id=?")
  // A consistent ordinary cancellation would hide the mandatory replacement.
  const changed = JSON.parse(graph)
  delete changed.superseded_by
  project.run(JSON.stringify(changed), a)
  update.run(JSON.stringify({ kind: "cancel", key: "plain", run: a }), "plain", a)
  audit(1)
  changed.superseded_by = d
  project.run(JSON.stringify(changed), a)
  update.run(
    JSON.stringify({ kind: "cancel", key: `supersede-${d}`, run: a, replacement: d }),
    `supersede-${d}`,
    a,
  )
  audit(1)
  project.run(graph, a)
  update.run(row.command, row.request_key, a)
  ledger.close()
  audit()
  const archive = join(home, "archive")
  const digest = call(["backup", archive], 0, state, controller).trim()
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  call(["restore", archive, digest], 0, restored, controller)
  env.DANUBE_STATE = restored
  assert.equal(status(a).superseded_by, b)
  assert.equal(status(b).superseded_by, c)
  console.log(
    "Passed: atomic branch supersession, activation isolation, live events, replay, audit and restore",
  )
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
