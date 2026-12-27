import * as native from "./native.mjs"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { runView } from "../../web/src/contracts.ts"
import { validate } from "../../web/src/feed.ts"

const root = resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const home = mkdtempSync(join(tmpdir(), "danube-queue-"))
const state = join(home, "state")
const cwd = join(home, "checkout")
const marker = join(state, "locks/current-local")
const env = {
  HOME: home,
  PATH: "/usr/bin",
  TMPDIR: home,
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const engine = { DANUBE_NATIVE_DIR: process.env.DANUBE_NATIVE_DIR }
assert.ok(engine.DANUBE_NATIVE_DIR?.startsWith("/"))
const runs = []
const containers = native.byRun
const cli = (args, extra = {}, code = 0) => {
  const p = spawnSync(bin, args, { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr)
  return p
}
const enqueue = (args, extra = {}) => {
  const ack = JSON.parse(cli(["check", "--enqueue", ...args], extra).stdout)
  assert.equal(ack.revision, 1)
  runs.push(ack.run)
  return ack.run
}
const status = (id) => JSON.parse(cli(["status", id]).stdout)
const runOne = () => {
  const p = cli(["supervise", "--once"], engine)
  assert.equal(p.stdout, "")
  return p.stderr
}
let server, supervisor
async function serve() {
  server = spawn(join(root, "danube-controller"), ["serve"], {
    cwd: state,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  })
  const [base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  const { worker } = JSON.parse(readFileSync(join(state, ".connection.json")))
  return async () =>
    (
      await (await fetch(`${base}/queue/0`, { headers: { authorization: `Bearer ${worker}` } })).json()
    ).ready.map((item) => item.run)
}
async function stop(child) {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL")
    await once(child, "exit")
  }
}
try {
  cpSync(join(root, "checks/repository"), cwd, { recursive: true })
  writeFileSync(join(cwd, "components"), "api\nweb\n")
  const args = ["--input", "components"]
  const guest = { DANUBE_PIPELINE: join(root, "fanout.wasm") }
  cli(["check", "--plan", "--enqueue", ...args], guest, 2)
  cli(["check", "--retain", "--enqueue", ...args], guest, 2)
  assert.ok(!existsSync(state))
  const keyed = [...args, "--key", "event-1"]
  const dynamic = enqueue(keyed, guest)
  assert.equal(enqueue(keyed, guest), dynamic)
  writeFileSync(join(cwd, "components"), "other\n")
  assert.match(cli(["check", "--enqueue", ...keyed], guest, 2).stderr, /409/)
  writeFileSync(join(cwd, "components"), "api\nweb\n")
  const pending = status(dynamic)
  const messages = (run) => JSON.parse(cli(["logs", "--pipeline", run]).stdout)
  const initial = messages(dynamic)
  assert.equal(initial.records.length, 1)
  assert.equal(initial.records[0].message.text, "Reading component names")
  assert.match(cli(["rerun", dynamic, "--plan"], {}, 2).stderr, /finished run/)
  assert.ok(pending.supervised)
  assert.equal(pending.jobs[0].state, "queued")
  assert.deepEqual(containers(dynamic), [])
  const queue = await serve()
  writeFileSync(
    join(cwd, "danube/pipelines/retry.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id: "flaky", label: "Test", script: "echo unpublished; exit 7", retry: ci.manual_retry(300) }
    plan.stages.push(ci.Stage { label: "Run", tasks: [task] })
}`,
  )
  const retry = enqueue(["--pipeline", "retry"])
  const pack = enqueue([
    "--pipeline",
    "package",
    "--input",
    "src/message.txt",
    "--input",
    "tests/expected.txt",
    "--input",
    "tools/pack.sh",
  ])
  const cancelled = enqueue(args, guest)
  assert.deepEqual(await queue(), [dynamic, retry, pack, cancelled])
  cli(["cancel", cancelled])
  assert.deepEqual(await queue(), [dynamic, retry, pack])
  assert.deepEqual(containers(cancelled), [])
  rmSync(join(cwd, "components"))
  rmSync(join(cwd, "danube"), { recursive: true })
  supervisor = spawn(bin, ["supervise"], { env: { ...env, ...engine }, cwd })
  const lines = createInterface({ input: supervisor.stderr, signal: AbortSignal.timeout(15000) })[
    Symbol.asyncIterator
  ]()
  const next = async () => (await lines.next()).value
  assert.equal(await next(), `Supervising: ${dynamic}`)
  assert.equal(await next(), `Run: ${dynamic}`)
  assert.match(cli(["supervise", "--once"], engine, 2).stderr, /already owned/)
  assert.match(cli(["resume", dynamic], engine, 2).stderr, /already owned/)
  let line = await next()
  if (line.startsWith("http://")) line = await next()
  assert.equal(line, "discover: exit 0")
  await stop(supervisor)
  const interrupted = status(dynamic)
  assert.equal(interrupted.jobs[0].outcome, "succeeded")
  assert.equal(readFileSync(marker, "utf8"), dynamic)
  await stop(server)
  cli(["status", dynamic], {}, 2)
  const updated = await serve()
  assert.match(runOne(), new RegExp(`Released: ${dynamic} \\(exit 0\\)`))
  assert.deepEqual(status(dynamic).jobs[0], interrupted.jobs[0])
  assert.equal(status(dynamic).jobs.length, 4)
  const completed = messages(dynamic)
  assert.deepEqual(
    completed.records.map((r) => r.pass),
    [1, 2, 3],
  )
  assert.deepEqual(completed.records[0], initial.records[0])
  assert.deepEqual(completed.records[2].message.fields, [{ name: "first", value: "api" }])
  assert.deepEqual(messages(cancelled).records, initial.records)
  assert.match(runOne(), new RegExp(`Released: ${retry} \\(exit 3\\)`))
  const first = status(retry).jobs[0].failure
  assert.deepEqual(await updated(), [pack])
  assert.ok(!existsSync(marker))
  assert.match(runOne(), new RegExp(`Released: ${pack} \\(exit 0\\)`))
  const result = status(pack)
  assert.equal(result.conclusion, "succeeded")
  assert.deepEqual(await updated(), [])
  cli(["retry", retry, "flaky", first.attempt, String(first.decision)])
  assert.deepEqual(await updated(), [retry])
  assert.match(runOne(), new RegExp(`Released: ${retry} \\(exit 1\\)`))
  assert.equal(status(retry).conclusion, "failed")
  assert.equal(cli(["logs", first.attempt]).stdout, "unpublished\n")
  const data = execFileSync(bin, ["artifact", pack, "pack"], { cwd, env })
  assert.deepEqual(data, Buffer.concat([Buffer.from([0, 255]), readFileSync(join(cwd, "src/message.txt"))]))
  const selective = ["rerun", pack, "--job", "verify"]
  const preview = JSON.parse(cli([...selective, "--plan"]).stdout)
  assert.deepEqual(preview.execute, ["verify"])
  assert.deepEqual(preview.reuse, [
    { job: "pack", attempt: result.jobs[0].attempt },
    { job: "inspect", attempt: result.jobs[2].attempt },
  ])
  assert.deepEqual(JSON.parse(cli(["rerun", pack, "--job", "pack", "--plan"]).stdout).execute, [
    "pack",
    "verify",
    "inspect",
  ])
  const submit = [...selective, "--enqueue", "--key", "repeat"]
  const object = join(state, "objects/artifacts", result.jobs[0].artifact.digest)
  const command = {
    kind: "rerun",
    parent: pack,
    source: result.source,
    revision: result.revision,
    selected: "verify",
    supervised: true,
    key: "queue-repeat",
  }
  const rerunRequest = async (expected, body = command) => {
    const { port, worker } = JSON.parse(readFileSync(join(state, ".connection.json")))
    const response = await fetch(`http://127.0.0.1:${port}/dev/commands`, {
      method: "POST",
      headers: { authorization: `Bearer ${worker}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, expected)
    if (response.ok) return response.json()
    await response.body?.cancel()
  }
  const snapshot = join(state, "objects", result.source)
  const original = readFileSync(snapshot)
  const module = join(state, "objects", JSON.parse(original).module)
  const wasm = readFileSync(module)
  rmSync(snapshot)
  await rerunRequest(409)
  writeFileSync(snapshot, original)
  writeFileSync(module, "wrong")
  await rerunRequest(409)
  writeFileSync(module, wasm)
  writeFileSync(object, "corrupt")
  assert.match(cli(submit, {}, 2).stderr, /digest mismatch/)
  await rerunRequest(409)
  assert.deepEqual(await updated(), [])
  writeFileSync(object, data)
  const child = JSON.parse(cli(submit).stdout).run
  runs.push(child)
  assert.notEqual(child, pack)
  assert.deepEqual(await updated(), [child])
  const created = status(child)
  assert.equal(created.jobs[0].attempt, null)
  assert.equal(created.jobs[0].reused_attempt, result.jobs[0].attempt)
  assert.equal(created.jobs[1].state, "queued")
  assert.equal(created.parent, pack)
  assert.equal(created.revision, 1)
  rmSync(snapshot)
  assert.equal(status(child).source_issue, "snapshot")
  rmSync(object)
  assert.equal((await rerunRequest(200)).run, child)
  await rerunRequest(409, { ...command, selected: "pack" })
  await rerunRequest(409, { ...command, key: "different" })
  writeFileSync(snapshot, original)
  assert.equal(status(child).jobs[1].state, "imports_blocked")
  assert.match(cli(["supervise", "--once"], engine, 2).stderr, /imports unavailable/)
  const claim = { kind: "assign", key: "claim-reused", run: child, job: "verify", revision: 1 }
  await rerunRequest(409, claim)
  assert.equal(status(child).revision, 1)
  writeFileSync(object, data)
  await stop(server)
  await serve()
  assert.deepEqual(status(child), created)
  const assignedChild = await rerunRequest(201, claim)
  writeFileSync(object, "broken")
  assert.deepEqual(await rerunRequest(200, claim), assignedChild)
  await rerunRequest(409, {
    kind: "bind",
    key: "bind-reused",
    run: child,
    attempt: assignedChild.attempt,
    container: "a".repeat(64),
  })
  assert.equal(status(child).revision, 2)
  assert.equal(status(child).jobs[1].state, "imports_blocked")
  writeFileSync(object, data)
  assert.match(runOne(), new RegExp(`Released: ${child} \\(exit 0\\)`))
  const done = status(child)
  assert.equal(done.conclusion, "succeeded")
  assert.equal(done.revision, 4)
  assert.equal(done.jobs[1].attempt, assignedChild.attempt)
  assert.equal(done.jobs[0].logs, false)
  assert.notEqual(done.jobs[1].attempt, result.jobs[1].attempt)
  assert.deepEqual(status(pack), result)
  assert.equal(JSON.parse(cli(submit).stdout).run, child)
  assert.deepEqual(execFileSync(bin, ["artifact", child, "pack"], { cwd, env }), data)
  const { port, viewer } = JSON.parse(readFileSync(join(state, ".connection.json")))
  const view = runView.parse(
    await (
      await fetch(`http://127.0.0.1:${port}/dev/runs/${child}`, {
        headers: { authorization: `Bearer ${viewer}` },
      })
    ).json(),
  )
  validate(view, { kind: "run", org: "local", run: child }, { organizations: [{ id: "local" }] })
  assert.deepEqual(view.entities.find((e) => e.id === "pack").reusedFrom, {
    runId: pack,
    jobId: "pack",
    attemptId: result.jobs[0].attempt,
  })
  assert.equal(view.entities.filter((e) => e.kind === "attempt").length, 1)
  assert.deepEqual(JSON.parse(cli(["rerun", child, "--job", "verify", "--plan"]).stdout).reuse, [])
  assert.match(cli(["rerun", dynamic, "--job", "discover", "--plan"], {}, 2).stderr, /repeat discovery/)
  assert.equal(JSON.parse(cli(["rerun", dynamic, "--plan"]).stdout).waiting, "discover")
  const again = cli(["rerun", dynamic], engine)
  const rerun = /^Run: ([a-f0-9-]+)/m.exec(again.stderr)[1]
  runs.push(rerun)
  assert.equal(status(rerun).parent, dynamic)
  assert.deepEqual(messages(rerun), { ...completed, run: rerun })
  assert.equal(status(rerun).jobs.length, 4)
  assert.notEqual(status(rerun).jobs[0].attempt, interrupted.jobs[0].attempt)
  writeFileSync(marker, pack)
  runOne()
  assert.deepEqual(status(pack), result)
  assert.ok(!existsSync(marker))
  assert.equal(runOne(), "")
  await stop(server)
  delete env.DANUBE_PORT
  const commandOf = (cmd) =>
    JSON.parse(
      execFileSync(join(root, "danube-controller"), ["stdio"], {
        cwd: state,
        env,
        input: JSON.stringify({ Commit: { 0: cmd } }),
      }),
    )
  const entries = () =>
    JSON.parse(cli(["queue"]).stdout).ready.map((item) => [item.run, item.state, item.source_issue])
  writeFileSync(join(cwd, "components"), "blocked\n")
  const blocked = enqueue(args, guest)
  const retained = join(state, "objects", status(blocked).source)
  const capture = readFileSync(retained)
  const program = join(state, "objects", JSON.parse(capture).module)
  const binary = readFileSync(program)
  writeFileSync(join(cwd, "components"), "one\n")
  const last = enqueue(args, guest)
  const assign = { kind: "assign", key: "missing-plan", run: blocked, revision: 1, job: "discover" }
  writeFileSync(marker, blocked)
  rmSync(retained)
  assert.deepEqual(entries(), [
    [blocked, "source_blocked", "snapshot"],
    [last, "ready", undefined],
  ])
  assert.equal(commandOf(assign), "Conflict")
  assert.equal(status(blocked).jobs[0].state, "source_blocked")
  assert.match(runOne(), new RegExp(`Released: ${last} \\(exit 0\\)`))
  assert.equal(status(last).conclusion, "succeeded")
  assert.equal(status(blocked).revision, 1)
  assert.ok(!existsSync(marker))
  writeFileSync(retained, capture)
  assert.deepEqual(entries(), [[blocked, "ready", undefined]])
  const receipt = commandOf(assign).Accepted[0]
  writeFileSync(program, "changed")
  writeFileSync(marker, blocked)
  assert.deepEqual(entries(), [[blocked, "source_blocked", "module"]])
  assert.equal(status(blocked).source_issue, "module")
  assert.deepEqual(commandOf(assign).Replayed[0], receipt)
  assert.equal(
    commandOf({
      kind: "bind",
      key: "missing-module",
      run: blocked,
      attempt: receipt.attempt,
      container: "a".repeat(64),
    }),
    "Conflict",
  )
  assert.match(cli(["supervise", "--once"], engine, 2).stderr, /Retained source unavailable/)
  assert.deepEqual(containers(blocked), [])
  assert.equal(status(blocked).revision, 2)
  writeFileSync(program, binary)
  assert.deepEqual(entries(), [[blocked, "assigned", undefined]])
  runOne()
  assert.equal(status(blocked).conclusion, "succeeded")
  assert.equal(status(blocked).jobs[0].attempt, receipt.attempt)
  const timedArgs = [...args, "--queue-timeout", "3"]
  const timedPlan = JSON.parse(cli(["check", ...timedArgs, "--plan"], guest).stdout)
  assert.equal(timedPlan.queue_seconds, 3)
  assert.match(cli(["check", ...timedArgs], guest, 2).stderr, /requires --enqueue/)
  assert.match(
    cli(["check", ...args, "--queue-timeout", "4", "--expect", timedPlan.source, "--enqueue"], guest, 2)
      .stderr,
    /differs from preview/,
  )
  const overdue = [...timedArgs, "--expect", timedPlan.source, "--key", "offline-timeout"]
  const expired = enqueue(overdue, guest)
  const wait = status(expired)
  assert.equal(wait.revision, 1)
  assert.equal(JSON.parse(cli(["queue"]).stdout).ready[0].queue_deadline, wait.queue_deadline)
  await delay(Math.max(0, Date.parse(wait.queue_deadline) + 10 - Date.now()))
  assert.equal(enqueue(overdue, guest), expired)
  const stopped = status(expired)
  assert.equal(stopped.revision, 2)
  assert.equal(stopped.conclusion, "cancelled")
  assert.ok(Date.parse(stopped.queue_expired) >= Date.parse(wait.queue_deadline))
  assert.equal(stopped.jobs[0].attempt, null)
  assert.equal(runOne(), "")
  assert.equal(JSON.parse(cli(["rerun", expired, "--plan"]).stdout).queue_seconds, 3)
  assert.match(cli(["rerun", expired], engine, 2).stderr, /requires rerun --enqueue/)
  const retryTimed = JSON.parse(cli(["rerun", expired, "--enqueue"]).stdout).run
  runs.push(retryTimed)
  assert.ok(Date.parse(status(retryTimed).queue_deadline) > Date.parse(wait.queue_deadline))
  assert.match(runOne(), new RegExp(`Released: ${retryTimed} \\(exit 0\\)`))
  assert.equal(status(retryTimed).conclusion, "succeeded")
  assert.equal(status(retryTimed).queue_expired, undefined)
  assert.deepEqual(status(expired), stopped)
  execFileSync(join(root, "danube-controller"), ["audit"], { cwd: state, env, stdio: "pipe" })
  for (const id of runs) assert.deepEqual(containers(id), [])
  console.log(
    "Passed: detached submission, exclusive drivers, supervisor and controller recovery, cancellation, retries, linked reruns, verified reuse, live artifacts and private-pipe queue",
  )
} finally {
  await stop(supervisor)
  await stop(server)
  for (const id of runs) {
    const list = containers(id)
    native.erase(...list)
  }
  rmSync(home, { recursive: true, force: true })
}
