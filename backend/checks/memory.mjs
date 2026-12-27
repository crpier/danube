import * as native from "./native.mjs"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { runView } from "../../web/src/contracts.ts"
import { validate } from "../../web/src/feed.ts"

const root = resolve(import.meta.dirname, "..")
const cwd = mkdtempSync(join(tmpdir(), "danube-memory-"))
const state = join(cwd, "state")
const worker = join(cwd, "worker")
const controller = join(root, "danube-controller")
const env = {
  HOME: cwd,
  PATH: "/usr/bin",
  TMPDIR: cwd,
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_ENROLLMENT: worker,
  DANUBE_IMAGE: "62ac3f2f48ceaee3c4216d5d73b805ec647abdc5de07afbf0f7bca0f7369a71d",
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
function cli(args, code = 0, overrides = {}) {
  const p = spawnSync(join(root, "danube"), args, {
    cwd,
    env: { ...env, ...overrides },
    encoding: "utf8",
    timeout: 60000,
  })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr)
  return p
}
const json = (...args) => JSON.parse(cli(args).stdout)
let server, enrollment
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  for (const dir of [state, worker]) mkdirSync(dir, { mode: 0o700 })
  execFileSync(controller, ["bootstrap"], { cwd: state, env })
  enrollment = json("worker-admin", worker, "init", env.DANUBE_NATIVE_DIR, "--slots", "1").id
  const { generation } = json("workers", "restrict")
  const { pin, image } = json("doctor", "--worker").worker
  json("workers", "allow", generation, "0", pin, image)
  const free = () => json("workers", "budget", pin).free
  // The job shell deliberately handles the killed child and exits zero.
  // The kernel allocation is bounded by the worker's verified 64 MiB cgroup.
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"build", label:"Build", runtime:.Some(.Python313Uv),
        retry:ci.manual_retry(300), testing:ci.json_tests(.Required), artifact:"package",
        script:r#"python -c 'x=bytearray(80*1024*1024)' || test "$?" = 137
            echo '[{"name":"unit","result":"passed"}]' > "$DANUBE_REPORT"
            printf incomplete > "$DANUBE_ARTIFACT"
            echo survived"# }
    plan.stages.push(ci.Stage { label:"Build", tasks:[task.clone()] })
    plan.stages.push(ci.Stage { label:"Consume", tasks:[
        ci.Task { id:"consumer", label:"Consume", script:"echo unexpected", dependencies:ci.inputs([ci.stdout(task)]) },
    ] })
    plan.stages.push(ci.Stage { label:"Control", tasks:[
        ci.Task { id:"control", label:"Exit 137", script:"exit 137" },
    ] })
}`,
  )
  const { run } = json("check", "--enqueue")
  const status = () => json("status", run)
  const step = ["supervise", "--once"]
  symlinkSync(controller, join(cwd, "danube-controller"))
  assert.match(cli(step, 2, { DANUBE_BACKEND: cwd }).stderr, /report parser/)
  const attempt = status().jobs[0].attempt
  const [container] = native.byWorker(enrollment)
  assert.equal(native.request(container).assignment.attempt, attempt)
  assert.equal(native.result(container).code, 0)
  assert.equal(native.result(container).memory, "out_of_memory")
  assert.equal(free(), 0)
  assert.match(cli(step).stderr, /build: out of memory/)
  const [build, consumer, control] = status().jobs
  assert.equal(build.state, "awaiting_retry")
  assert.equal(build.failure.attempt, attempt)
  assert.equal(build.failure.code, 0)
  assert.equal(build.failure.memory, "out_of_memory")
  assert.equal(build.failure.tests.cases[0].result, "passed")
  assert.equal(consumer.state, "waiting")
  assert.equal(control.memory, "no_kill")
  assert.equal(control.exit_code, 137)
  const killed = json("diagnose", run, "build")
  assert.equal(killed.attempts[0].reason, "out_of_memory")
  assert.equal(killed.attempts[0].exit_code, 0)
  assert.deepEqual(killed.attempts[0].failed_cases, [])
  assert.equal(json("diagnose", run, "control").attempts[0].reason, "nonzero_exit")
  assert.equal(free(), 1)
  const logs = cli(["logs", attempt]).stdout
  assert.match(logs, /survived/)
  assert.doesNotMatch(logs, /incomplete|aW5jb21wbGV0ZQ/)
  cli(["retry", run, "build", attempt, String(build.failure.decision)])
  cli(step)
  const done = status()
  assert.equal(done.conclusion, "failed")
  const last = done.jobs[0]
  assert.notEqual(last.attempt, attempt)
  assert.equal(last.failure.memory, "out_of_memory")
  assert.equal(last.memory, "out_of_memory")
  assert.equal(last.outcome, "failed")
  assert.equal(last.exit_code, 0)
  assert.equal(last.artifact, undefined)
  assert.equal(done.jobs[1].state, "blocked")
  assert.equal(free(), 1)
  cli(["artifact", run, "build"], 2)
  assert.equal(existsSync(join(state, "objects/artifacts")), false)
  // A pre-observation receipt predates both the required memory field
  // and native timing counters. Timing without memory is invalid in all
  // formats. Only exact historical replays may omit the observation.
  const db = new DatabaseSync(join(state, "danube.db"))
  const { command } = db
    .prepare("SELECT command FROM transitions WHERE request_key=?")
    .get(`result-${control.attempt}`)
  const legacy = JSON.parse(command)
  delete legacy.result.memory
  delete legacy.result.native
  const graph = JSON.parse(db.prepare("SELECT graph FROM runs WHERE id=?").get(run).graph)
  delete graph.stages[2].jobs[0].report.memory
  delete graph.stages[2].jobs[0].report.native
  db.prepare("UPDATE transitions SET command=? WHERE request_key=?").run(JSON.stringify(legacy), legacy.key)
  db.prepare("UPDATE runs SET graph=? WHERE id=?").run(JSON.stringify(graph), run)
  db.close()
  assert.equal(spawnSync(controller, ["audit"], { cwd: state, env }).status, 1)
  const old = new DatabaseSync(join(state, "danube.db"))
  old.exec("DROP TABLE access_head; DROP TABLE custody_heads")
  old.exec(
    "DROP TABLE session_end_head; DROP TABLE session_ends; DROP TABLE login_head; DROP TABLE check_logins; DROP TABLE github_checks; DROP TABLE github_pushes; DROP TABLE guest_probes; DROP TABLE report_policy; UPDATE installation SET format='danube-dev-12'",
  )
  old.close()
  execFileSync(controller, ["upgrade"], { cwd: state, env })
  execFileSync(controller, ["audit"], { cwd: state, env })
  server = spawn(controller, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  const [base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  const access = JSON.parse(readFileSync(join(state, ".connection.json")))
  const replay = await fetch(`${base}/commands`, {
    method: "POST",
    headers: { authorization: `Bearer ${access.worker}`, "content-type": "application/json" },
    body: JSON.stringify(legacy),
  })
  assert.equal(replay.status, 200)
  assert.equal((await replay.json()).attempt, control.attempt)
  const view = runView.parse(
    await (
      await fetch(`${base}/runs/${run}`, { headers: { authorization: `Bearer ${access.viewer}` } })
    ).json(),
  )
  validate(view, { kind: "run", org: "local", run }, { organizations: [{ id: "local" }] })
  const reason = (id) => view.entities.find((e) => e.id === id).reason
  for (const id of [attempt, last.attempt]) {
    assert.equal(reason(id).code, "out_of_memory")
    assert.equal(reason(id).exitCode, 0)
  }
  assert.equal(reason(control.attempt).code, "nonzero_exit")
  console.log(
    "Passed: real cgroup OOM with shell exit zero, parser outage, retry, artifact withholding, blocked consumer, exit 137, legacy replay and browser reasons",
  )
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill("SIGKILL")
    await once(server, "exit")
  }
  if (enrollment) {
    native.erase(...native.byWorker(enrollment))
  }
  rmSync(cwd, { recursive: true, force: true })
}
