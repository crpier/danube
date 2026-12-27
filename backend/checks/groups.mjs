import * as native from "./native.mjs"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { runView } from "../../web/src/contracts.ts"
import { validate } from "../../web/src/feed.ts"

const root = resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const cwd = mkdtempSync(join(tmpdir(), "danube-groups-"))
const state = join(cwd, "state")
const path = join(cwd, "danube/pipelines/check.blood")
const env = {
  HOME: cwd,
  PATH: "/usr/bin",
  TMPDIR: cwd,
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const source = (policy) => `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let bad = ci.Task { id:"bad", label:"Fails", script:"exit 9" }
    let long = ci.Task { id:"long", label:"Slow", script:"sleep ${policy === "CancelRemaining" ? 12 : 2}; echo done", retry:ci.manual_retry(300) }
    let late = ci.Task { id:"late", label:"Third", script:"echo started" }
    plan.stages.push(ci.Stage { label:"First", tasks:[bad,long.clone(),late], on_failure:.Some(.${policy}) })
    let child = ci.Task { id:"child", label:"Consumer", dependencies:ci.inputs([ci.stdout(long)]), script:"echo consumed" }
    let other = ci.Task { id:"other", label:"Independent", script:"echo independent" }
    plan.stages.push(ci.Stage { label:"Second", tasks:[child,other] })
}`
const cli = (args, code = 0) => {
  const p = spawnSync(bin, args, { cwd, env, timeout: 60000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr)
  return p
}
const status = (id) => JSON.parse(cli(["status", id]).stdout)
const inventory = native.byRun
const runs = []
let child, controller
async function stop(proc) {
  if (proc && proc.signalCode === null && proc.exitCode === null) {
    proc.kill("SIGKILL")
    await once(proc, "exit")
  }
}
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  for (const policy of ["Collect", "StopStarting", "CancelRemaining"]) {
    writeFileSync(path, source(policy))
    const id = JSON.parse(cli(["check", "--enqueue"]).stdout).run
    runs.push(id)
    if (policy === "CancelRemaining") {
      child = spawn(bin, ["supervise", "--once"], { cwd, env })
      const lines = createInterface({ input: child.stderr, signal: AbortSignal.timeout(15000) })
      for await (const line of lines) if (line === "bad: exit 9") break
      await stop(child)
      const before = status(id)
      assert.equal(before.jobs[1].state, "stopping")
      assert.equal(before.jobs[2].state, "cancelled")
      controller = spawn(join(root, "danube-controller"), ["serve"], {
        cwd: state,
        env,
        stdio: ["ignore", "pipe", "inherit"],
      })
      const [base] = await once(createInterface({ input: controller.stdout }), "line", {
        signal: AbortSignal.timeout(5000),
      })
      const { viewer } = JSON.parse(readFileSync(join(state, ".connection.json")))
      const view = runView.parse(
        await (
          await fetch(`${base}/runs/${id}`, { headers: { authorization: `Bearer ${viewer}` } })
        ).json(),
      )
      validate(view, { kind: "run", org: "local", run: id }, { organizations: [{ id: "local" }] })
      assert.equal(view.entities.find((e) => e.id === "long").state, "stopping")
      await stop(controller)
    }
    cli(["supervise", "--once"])
    const after = status(id)
    assert.equal(after.conclusion, "failed")
    const [bad, long, late, consumer, other] = after.jobs
    assert.equal(bad.exit_code, 9)
    assert.equal(late.state, policy === "Collect" ? "finished" : "cancelled")
    if (policy !== "Collect") assert.equal(late.attempt, null)
    assert.equal(other.outcome, "succeeded")
    assert.equal(long.outcome, policy === "CancelRemaining" ? "cancelled" : "succeeded")
    assert.equal(long.failure, undefined)
    if (policy === "CancelRemaining") {
      assert.notEqual(long.exit_code, 0)
      assert.equal(consumer.state, "blocked")
    } else assert.equal(consumer.outcome, "succeeded")
    assert.deepEqual(inventory(id), [])
    if (policy === "StopStarting") {
      const rerun = JSON.parse(cli(["rerun", id, "--enqueue"]).stdout).run
      runs.push(rerun)
      assert.equal(status(rerun).jobs[0].on_failure, "stop_starting")
      cli(["cancel", rerun])
    }
  }
  console.log(
    "Passed: collect, stop starting, cancel remaining, original failure, independent jobs, recovery, browser projection and linked policy",
  )
} finally {
  await stop(child)
  await stop(controller)
  for (const run of runs) for (const id of inventory(run)) native.erase(id)
  rmSync(cwd, { recursive: true, force: true })
}
