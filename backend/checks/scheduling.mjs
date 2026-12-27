import * as native from "./native.mjs"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { createInterface } from "node:readline"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const cwd = mkdtempSync(join(tmpdir(), "danube-scheduling-"))
const env = {
  HOME: cwd,
  PATH: "/usr/bin",
  TMPDIR: cwd,
  DANUBE_BACKEND: root,
  DANUBE_STATE: join(cwd, "state"),
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const cli = (...args) => {
  const p = spawnSync(bin, args, { cwd, env, timeout: 60000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, 0, p.stderr)
  return p.stdout
}
let child, id
const status = () => JSON.parse(cli("status", id))
const inventory = () => native.byRun(id)
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results, ci.Logging } fails { ci.ReadError } {
    ci.log(mut plan, .Info, "scheduler", "Starting discovery", [])
    let slow = ci.Task { id:"long", label:"Slow sibling", script:"sleep 7; echo long" }
    let fast = ci.Task { id:"fast", label:"Discover", script:"echo fast" }
    plan.stages.push(ci.Stage { label:"First", tasks:[slow, fast.clone()] })
    let value = std.text.trim(ci.value(mut plan, ci.stdout(fast))?)
    ci.log(mut plan, .Debug, "scheduler", "Advancing", [])
    let short = ci.Task { id:"child", label:"Use $value", dependencies:ci.inputs([ci.stdout(fast)]), script:"echo child" }
    plan.stages.push(ci.Stage { label:"Second", tasks:[short.clone()] })
    let _ = ci.value(mut plan, ci.stdout(short))?
    ci.log(mut plan, .Debug, "scheduler", "Advancing", [])
    let final = ci.Task { id:"final", label:"Final", dependencies:ci.inputs([ci.stdout(short)]), script:"echo final" }
    plan.stages.push(ci.Stage { label:"Third", tasks:[final.clone()] })
    let answer = std.text.trim(ci.value(mut plan, ci.stdout(final))?)
    ci.log(mut plan, .Error, "scheduler", "Command output", [ci.field("answer", answer)])
    for _ in 0..15 { ci.log(mut plan, .Debug, "scheduler", "Verbose", []) }
}`,
  )
  id = JSON.parse(cli("check", "--enqueue")).run
  const messages = () => JSON.parse(cli("logs", "--pipeline", id)).records
  assert.equal(messages().length, 1)
  child = spawn(bin, ["supervise", "--once"], { cwd, env })
  const closed = once(child, "close")
  const lines = createInterface({ input: child.stderr, signal: AbortSignal.timeout(20000) })
  const seen = []
  for await (const line of lines) {
    seen.push(line)
    if (line === "child: exit 0") break
  }
  assert.ok(
    seen.includes("fast: exit 0") && seen.includes("child: exit 0") && !seen.includes("long: exit 0"),
    seen.join("\n"),
  )
  child.kill("SIGKILL")
  await closed
  const before = status()
  const committed = messages()
  assert.ok(committed.length >= 2)
  assert.equal(before.jobs[0].state, "running")
  assert.equal(before.jobs[2].outcome, "succeeded")
  assert.ok(
    inventory().some(
      (key) => native.request(key).assignment.attempt === before.jobs[0].attempt && native.started(key),
    ),
  )
  assert.ok(inventory().length <= 2)
  cli("supervise", "--once")
  const after = status()
  assert.equal(after.conclusion, "succeeded")
  assert.equal(after.jobs.length, 4)
  const log = messages()
  assert.deepEqual(log.slice(0, committed.length), committed)
  assert.deepEqual(
    log.slice(0, 4).map((r) => [r.position, r.pass]),
    [
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
    ],
  )
  assert.deepEqual(log[1].message, log[2].message)
  assert.equal(log[3].message.level, "error")
  assert.deepEqual(log[3].message.fields, [{ name: "answer", value: "final" }])
  assert.equal(log.length, 13)
  assert.deepEqual(log[12].message, { kind: "truncated" })
  assert.doesNotMatch(JSON.stringify(after), /Starting discovery|Advancing|Verbose/)
  for (const [i, job] of before.jobs.entries()) {
    if (job.attempt) assert.equal(after.jobs[i].attempt, job.attempt)
  }
  assert.deepEqual(inventory(), [])
  // Lose the module during the turn. The discovery receipt must wait
  // for replay while the other job reports and retires normally.
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let slow = ci.Task { id:"long", label:"Slow sibling", script:"sleep 4; echo long" }
    let fast = ci.Task { id:"fast", label:"Discover", script:"sleep 2; echo fast" }
    plan.stages.push(ci.Stage { label:"First", tasks:[slow, fast.clone()] })
    let value = std.text.trim(ci.value(mut plan, ci.stdout(fast))?)
    let next = ci.Task { id:"child", label:"Use $value", script:"echo child" }
    plan.stages.push(ci.Stage { label:"Second", tasks:[next] })
}`,
  )
  id = JSON.parse(cli("check", "--enqueue")).run
  const objects = join(env.DANUBE_STATE, "objects")
  const module = join(objects, JSON.parse(readFileSync(join(objects, status().source))).module)
  const wasm = readFileSync(module)
  child = spawn(bin, ["supervise", "--once"], { cwd, env })
  const interrupted = once(child, "close")
  let diagnostics = ""
  child.stderr.on("data", (chunk) => (diagnostics += chunk))
  await native.wait(() => inventory().filter(native.started).length === 2)
  rmSync(module)
  assert.equal((await interrupted)[0], 2, diagnostics)
  assert.match(diagnostics, /retained source unavailable/i)
  assert.equal(existsSync(join(env.DANUBE_STATE, "locks/current-local")), false)
  const deferred = status()
  assert.equal(deferred.source_issue, "module")
  assert.deepEqual(
    deferred.jobs.map((job) => job.outcome),
    ["succeeded", "succeeded"],
  )
  assert.deepEqual(inventory(), [])
  assert.equal(JSON.parse(cli("queue")).ready[0].state, "source_blocked")
  writeFileSync(module, wasm, { mode: 0o600 })
  cli("supervise", "--once")
  const resumed = status()
  assert.equal(resumed.conclusion, "succeeded")
  assert.equal(resumed.jobs[2].id, "child")
  for (const [i, job] of deferred.jobs.entries()) assert.equal(resumed.jobs[i].attempt, job.attempt)
  console.log(
    "Passed: concurrent replay through three waits, bounded typed logs, interrupted collector recovery and deferred replay after module loss",
  )
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  if (id) for (const name of inventory()) native.erase(name)
  rmSync(cwd, { recursive: true, force: true })
}
