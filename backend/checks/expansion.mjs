// Drop the first accepted graph expansion reply at a private test proxy.
// Neither the supervisor nor the controller survives the interruption.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import * as native from "./native.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const cwd = mkdtempSync(join(tmpdir(), "danube-expand-"))
const state = join(cwd, "state")
const connection = join(state, ".connection.json")
const env = {
  HOME: cwd,
  TMPDIR: cwd,
  PATH: "/usr/bin",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const call = (...args) =>
  execFileSync(bin, args, { cwd, env, encoding: "utf8", timeout: 60000, stdio: "pipe" })
let run, server, driver, proxy
async function kill(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
  const done = once(proc, "exit")
  proc.kill("SIGKILL")
  await done
}
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results, ci.Logging } fails { ci.ReadError } {
    let task=ci.Task { id:"discover",label:"Discover",script:"echo 'slow fast'" }
    plan.stages.push(ci.Stage { label:"First",tasks:[task.clone()] })
    let names=std.text.split_whitespace(ci.value(mut plan,ci.stdout(task))?)
    let builds: Vec<ci.Task>=[]
    let checks: Vec<ci.Task>=[]
    for name in names {
        let script = if name=="slow" { "sleep 7; printf slow" } else { "printf fast" }
        let build=ci.Task { id:name.clone(),label:"Build $name",script }
        checks.push(ci.Task { id:"use-$name",label:"Use $name",dependencies:ci.inputs([ci.stdout(build)]),
            script:r#"test "use-$2" = "$0""# })
        builds.push(build)
    }
    ci.log(mut plan,.Info,"test","Discovered pair",[])
    plan.stages.push(ci.Stage { label:"Build",tasks:builds })
    plan.stages.push(ci.Stage { label:"Use",tasks:checks })
}`,
  )
  run = JSON.parse(call("check", "--enqueue")).run
  rmSync(join(cwd, "danube"), { recursive: true })
  server = spawn(controller, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  await once(createInterface({ input: server.stdout }), "line", { signal: AbortSignal.timeout(5000) })
  const access = JSON.parse(readFileSync(connection))
  let accepted, failure
  proxy = createServer(async (req, res) => {
    try {
      let raw = ""
      for await (const chunk of req) raw += chunk
      const command = raw && JSON.parse(raw)
      const reply = await fetch(`http://127.0.0.1:${access.port}${req.url}`, {
        method: req.method,
        headers: { "content-type": "application/json", authorization: req.headers.authorization },
        body: raw || undefined,
        signal: AbortSignal.timeout(10000),
      })
      const response = await reply.text()
      if (command?.kind === "expand") {
        assert.equal(command.run, run)
        assert.equal(reply.status, 201)
        accepted = { command, receipt: JSON.parse(response) }
        await Promise.all([kill(server), kill(driver)])
        res.destroy()
        return
      }
      res.writeHead(reply.status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(response),
      })
      res.end(response)
    } catch (error) {
      failure = error
      res.destroy()
    }
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  writeFileSync(connection, JSON.stringify({ ...access, port: proxy.address().port }))
  driver = spawn(bin, ["supervise", "--once"], {
    cwd,
    env: { ...env, DANUBE_PORT: "auto" },
    timeout: 30000,
  })
  let diagnostic = ""
  driver.stderr.on("data", (chunk) => (diagnostic += chunk))
  const [, signal] = await once(driver, "close")
  if (failure) throw failure
  assert.equal(signal, "SIGKILL", diagnostic)
  assert.ok(accepted)
  if (server.signalCode === null) await once(server, "exit")
  const snapshot = JSON.parse(call("status", run))
  assert.equal(snapshot.revision, accepted.receipt.revision)
  assert.deepEqual(
    snapshot.jobs.map((j) => j.id),
    ["discover", "slow", "fast", "use-slow", "use-fast"],
  )
  assert.ok(snapshot.jobs.slice(1).every((j) => !j.attempt))
  const replay = JSON.parse(
    execFileSync(controller, ["stdio"], {
      cwd: state,
      env: { PATH: "/usr/bin" },
      input: JSON.stringify({ Commit: { 0: accepted.command } }),
      encoding: "utf8",
    }),
  )
  // The HTTP acknowledgement omits an absent attempt. The private
  // controller receipt represents the same optional field with null.
  assert.deepEqual(accepted.receipt, { run, revision: 5 })
  assert.deepEqual(replay.Replayed[0], { ...accepted.receipt, attempt: null })
  assert.deepEqual(JSON.parse(call("status", run)), snapshot)
  // The graph is closed, but resuming the queued jobs still requires
  // reconstructing its accepted expansion from the original evaluator.
  assert.equal(snapshot.waiting, null)
  const prior = new DatabaseSync(join(state, "danube.db"))
  prior.exec("DROP TABLE access_head; DROP TABLE custody_heads")
  prior.exec(
    "DROP TABLE session_end_head; DROP TABLE session_ends; DROP TABLE login_head; DROP TABLE check_logins; UPDATE installation SET format='danube-dev-17'",
  )
  prior.close()
  const upgrade = (...args) =>
    execFileSync(controller, ["upgrade", ...args], { cwd: state, env, stdio: "pipe" })
  const original = env.DANUBE_EVALUATOR
  env.DANUBE_EVALUATOR = "/usr/bin/false"
  for (const flags of [["--plan"], []]) {
    assert.throws(
      () => upgrade(...flags),
      (error) => error.status === 1 && /Evaluator changed/.test(error.stderr),
    )
  }
  env.DANUBE_REPLAY_EVALUATOR = original
  const preview = JSON.parse(upgrade("--plan"))
  assert.equal(preview.replay_waits, 0)
  assert.equal(preview.replay_prefixes, 1)
  assert.deepEqual(
    preview.evaluator,
    JSON.parse(readFileSync(join(state, "objects", snapshot.source))).evaluator,
  )
  upgrade()
  assert.deepEqual(JSON.parse(call("status", run)), snapshot)
  // The format now matches. A binary replacement still needs the old
  // evaluator to reconstruct the closed expansion before dispatch.
  delete env.DANUBE_REPLAY_EVALUATOR
  assert.throws(() => upgrade("--check-runtime"), /Evaluator changed/)
  env.DANUBE_REPLAY_EVALUATOR = original
  const runtime = JSON.parse(upgrade("--check-runtime"))
  assert.equal(runtime.replay_prefixes, 1)
  assert.equal(runtime.replay_waits, 0)
  assert.equal(runtime.runtime.registrations, 0)
  assert.deepEqual(runtime.evaluator, preview.evaluator)
  assert.deepEqual(JSON.parse(call("status", run)), snapshot)
  call("supervise", "--once")
  const done = JSON.parse(call("status", run))
  assert.equal(done.conclusion, "succeeded", JSON.stringify(done))
  assert.equal(done.jobs[0].attempt, snapshot.jobs[0].attempt)
  assert.equal(JSON.parse(call("logs", "--pipeline", run)).records.length, 1)
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const history = db
    .prepare("SELECT command FROM transitions WHERE run=? ORDER BY revision")
    .all(run)
    .map((r) => JSON.parse(r.command))
  db.close()
  assert.equal(history.filter((c) => c.kind === "expand").length, 1)
  const timing = JSON.parse(call("timings", run))
  assert.equal(timing.terminal, true)
  // Integrate the number of jobs in each phase between SQL decisions,
  // independently of the controller's per-step duration arithmetic.
  const stamps = timing.recorded.map((s) => {
    const [whole, fraction = ""] = s.slice(0, -1).split(".")
    return BigInt(Date.parse(`${whole}Z`)) * 1000000n + BigInt(fraction.padEnd(9, "0"))
  })
  const phases = ["waiting", "queued", "assigned", "bound", "awaiting_retry"]
  const ns = Object.fromEntries([...phases, "attempt", "active", "parallel"].map((p) => [p, 0n]))
  let peak = 0
  for (let i = 1; i < stamps.length; i++) {
    const dt = stamps[i] - stamps[i - 1]
    let active = 0
    for (const job of timing.jobs) {
      const phase = job.steps.findLast((s) => s.from <= i)?.phase
      if (phases.includes(phase)) ns[phase] += dt
      if (phase === "assigned" || phase === "bound") active++
    }
    peak = Math.max(peak, active)
    if (active > 0) ns.active += dt
    if (active > 1) ns.parallel += dt
    ns.attempt += dt * BigInt(active)
  }
  assert.deepEqual(timing.totals, {
    ...Object.fromEntries(Object.entries(ns).map(([field, n]) => [`${field}_ms`, Number(n / 1000000n)])),
    peak_attempts: peak,
  })
  assert.equal(peak, 2)
  assert.ok(timing.totals.parallel_ms > 0 && timing.totals.attempt_ms > timing.totals.active_ms)
  assert.ok(timing.totals.active_ms <= timing.elapsed_ms)
  assert.equal(timing.jobs[0].steps[0].from, 1)
  const finish = (job) => history.findIndex((c) => c.kind === "report" && c.job === job) + 1
  const span = (kind, job, from, through) => ({
    kind,
    job,
    from,
    through,
    elapsed_ms: Number((stamps[through - 1] - stamps[from - 1]) / 1000000n),
  })
  const expanded = accepted.receipt.revision
  assert.deepEqual(timing.critical_path, [
    span("job", "discover", 1, finish("discover")),
    span("expansion", "discover", finish("discover"), expanded),
    span("job", "slow", expanded, finish("slow")),
    span("job", "use-slow", finish("slow"), history.length),
  ])
  assert.deepEqual(JSON.parse(call("timings", run, "--estimates")).critical_path, timing.critical_path)
  for (const row of timing.jobs.slice(1)) assert.equal(row.steps[0].from, accepted.receipt.revision)
  for (const name of ["fast", "slow"]) {
    const consumer = timing.jobs.find((j) => j.job === `use-${name}`)
    assert.equal(consumer.steps[0].phase, "waiting")
    const ready = history.findIndex((c) => c.kind === "report" && c.job === name) + 1
    assert.equal(consumer.steps[1].phase, "queued")
    assert.equal(consumer.steps[1].from, ready)
  }
  const events = history
    .filter((c) => ["assign", "report"].includes(c.kind))
    .map((c) => `${c.kind}:${c.job}`)
  assert.equal(events.length, 10)
  for (const name of ["fast", "slow"]) {
    assert.ok(events.includes(`report:${name}`))
    assert.ok(events.indexOf(`report:${name}`) < events.indexOf(`assign:use-${name}`))
  }
  assert.ok(events.includes("report:use-fast"))
  assert.ok(events.indexOf("report:use-fast") < events.indexOf("report:slow"))
  assert.deepEqual(native.byRun(run), [])
  execFileSync(controller, ["audit"], { cwd: state, env })
  console.log(
    JSON.stringify({
      exercise: "expansion",
      run,
      source: done.source,
      receipt: accepted.receipt,
      events,
      totals: timing.totals,
      path: timing.critical_path,
    }),
  )
  console.log("Passed: lost expansion response, restart, exact replay and independent downstream execution")
} finally {
  proxy?.closeAllConnections()
  proxy?.close()
  await Promise.all([kill(driver), kill(server)])
  if (run) native.erase(...native.byRun(run))
  rmSync(cwd, { recursive: true, force: true })
}
