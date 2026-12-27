import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as native from "./native.mjs"

const root = resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const cwd = mkdtempSync(join(tmpdir(), "danube-build-budget-"))
const env = {
  HOME: cwd,
  PATH: "/usr/bin",
  TMPDIR: cwd,
  DANUBE_BACKEND: root,
  DANUBE_STATE: join(cwd, "state"),
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  DANUBE_IMAGE: "62ac3f2f48ceaee3c4216d5d73b805ec647abdc5de07afbf0f7bca0f7369a71d",
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const build = { DANUBE_LOCAL_BUDGET: "build" }
function call(args, extra = {}, status = 0) {
  const proc = spawnSync(bin, args, { cwd, env: { ...env, ...extra }, timeout: 65000, encoding: "utf8" })
  if (proc.error) throw proc.error
  assert.equal(proc.status, status, proc.stderr)
  return status === 2 ? proc.stderr : proc.stdout
}
let run, child
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"verify",label:"Verify temporary data",runtime:.Some(.Python313Uv),artifact:"part",
        script:r#"python -B -c '
from pathlib import Path
import os, time
data = bytearray(96 * 1024 * 1024)
chunk = data[:8 * 1024 * 1024]
Path("part").write_bytes(chunk)
time.sleep(38)
assert Path("part").read_bytes() == chunk
Path(os.environ["DANUBE_ARTIFACT"]).write_bytes(chunk[:1048576])
print("verified")
'"# }
    plan.stages.push(ci.Stage { label:"Check",tasks:[task] })
}`,
  )
  run = JSON.parse(call(["check", "--enqueue"])).run
  const doctor = ["doctor", "--worker"]
  const limits = (config) => JSON.parse(call(doctor, config)).worker.local_limits
  assert.deepEqual(limits(), {
    command_seconds: 15,
    memory_mib: 64,
    scratch_mib: 2,
    tasks: 32,
    cpu_percent: 50,
    stderr_bytes: 2048,
    artifact_bytes: 32768,
  })
  assert.deepEqual(limits(build), {
    command_seconds: 120,
    memory_mib: 512,
    scratch_mib: 64,
    tasks: 64,
    cpu_percent: 100,
    stderr_bytes: 131072,
    artifact_bytes: 1048576,
  })
  for (const extra of [{ DANUBE_LOCAL_BUDGET: "unlimited" }, { ...build, DANUBE_ENROLLMENT: cwd }]) {
    assert.match(call(doctor, extra, 2), /requires a direct local worker/)
  }
  child = spawn(bin, ["supervise", "--once"], { cwd, env: { ...env, ...build }, stdio: "inherit" })
  const exit = once(child, "exit")
  const container = await native.wait(() => native.byRun(run).find(native.started))
  const prepared = native.request(container)
  assert.equal(prepared.budget, "build")
  assert.equal(prepared.worker, "")
  child.kill("SIGKILL")
  await exit
  // Running work retains its original watchdog even after operator restart
  // with default limits, past the old 35-second collection timeout.
  call(["supervise", "--once"])
  const done = JSON.parse(call(["status", run]))
  const job = done.jobs[0]
  assert.equal(job.attempt, prepared.assignment.attempt)
  assert.equal(done.conclusion, "succeeded", JSON.stringify(done))
  assert.equal(job.artifact.bytes, 1048576)
  assert.deepEqual(native.byRun(run), [])
  // The command watchdog has its own diagnostic. The same numeric exit
  // from a script is neither evidence of a timeout nor a memory kill.
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Timeout",tasks:[
        ci.Task { id:"slow",label:"Slow",script:"echo started; sleep 40" },
        ci.Task { id:"control",label:"Control",script:"echo explicit >&2; exit 137" },
    ] })
}`,
  )
  run = JSON.parse(call(["check", "--enqueue"])).run
  call(["supervise", "--once"])
  const [slow, control] = JSON.parse(call(["status", run])).jobs
  for (const result of [slow, control]) {
    assert.equal(result.exit_code, 137)
    assert.equal(result.memory, "no_kill")
  }
  assert.equal(call(["logs", slow.attempt]), "started\nCommand timed out after 15 seconds\n")
  assert.equal(call(["logs", control.attempt]), "explicit\n")
  assert.deepEqual(native.byRun(run), [])
  console.log("Passed: direct build limits, scratch, restart, watchdog deadline and explicit exit 137")
} finally {
  if (child && child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
  if (run) native.erase(...native.byRun(run))
  rmSync(cwd, { recursive: true, force: true })
}
