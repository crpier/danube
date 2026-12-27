import * as native from "./native.mjs"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const home = mkdtempSync(join(tmpdir(), "danube-slots-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
const worker = join(home, "worker")
const env = {
  HOME: home,
  PATH: "/usr/bin",
  TMPDIR: home,
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  DANUBE_ENROLLMENT: worker,
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const runtime = env.DANUBE_NATIVE_DIR
const cli = (args, code = 0, config = env) => {
  const p = spawnSync(bin, args, { cwd, env: config, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr)
  return code === 0 ? p.stdout : p.stderr
}
const status = (id) => JSON.parse(cli(["status", id]))
const admin = (...args) => ["worker-admin", worker, ...args]
const supervise = ["supervise", "--once"]
let id, driver, vm
const inventory = () => native.byWorker(id)
async function kill(proc) {
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    const closed = once(proc, "exit")
    proc.kill("SIGKILL")
    await closed
  }
}
async function exercise() {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  mkdirSync(worker, { mode: 0o700 })
  if (process.argv[2] === "--browser-vm") {
    const { workerVM } = await import("./worker-vm.mjs")
    let diagnostics = ""
    try {
      vm = await workerVM({ bin, dir: worker, log: (chunk) => (diagnostics += chunk) })
    } catch (error) {
      console.error(diagnostics.slice(-1500))
      throw error
    }
    delete env.DANUBE_NATIVE_DIR
    delete env.DANUBE_ENROLLMENT
    env.DANUBE_WORKER_DIR = worker
  } else {
    for (const slots of ["0", "3", "-1", "01"])
      assert.match(cli(admin("init", runtime, "--slots", slots), 2), /slots/)
    const init = JSON.parse(cli(admin("init", runtime, "--slots", "1")))
    assert.equal(init.slots, 1)
    id = init.id
  }
  mkdirSync(state, { mode: 0o700 })
  execFileSync(join(root, "danube-controller"), ["bootstrap"], { cwd: state, env })
  const { generation } = JSON.parse(cli(["workers", "restrict"]))
  const capacity = () => JSON.parse(cli(["doctor", "--worker"])).worker
  const { pin, image } = capacity()
  if (vm || process.argv[2] === "--browser-pair") {
    const { browserPair } = await import("./browser-pair.mjs")
    return browserPair({ home, state, cwd, cli, env, generation, pin, image, vm })
  }
  if (process.argv[2] === "--retry") {
    const { workerRetry } = await import("./worker-retry.mjs")
    return workerRetry({ home, state, cwd, cli, env, generation, pin, image })
  }
  cli(["workers", "allow", generation, "0", pin, image])
  const path = join(cwd, "danube/pipelines/services.blood")
  writeFileSync(path, readFileSync(path, "utf8").replace("sibling, bad, wait, exits", "sibling"))
  const flags = ["check", "--pipeline", "services", "--input", "src/message.txt", "--enqueue"]
  const run = JSON.parse(cli(flags)).run
  const next = JSON.parse(cli(["run", "sibling", ...flags.slice(1)])).run
  const snap = status(run)
  assert.match(snap.worker, /^[a-f0-9]{64}$/)
  assert.equal(capacity().pin, snap.worker)
  assert.equal(capacity().available, true)
  const direct = { ...env }
  delete direct.DANUBE_ENROLLMENT
  assert.match(cli(["resume", run], 2, direct), /Worker identity changed/)
  cli(supervise, 0, direct)
  assert.deepEqual(status(run), snap)
  driver = spawn(bin, supervise, { cwd, env })
  let diagnostics = ""
  driver.stderr.on("data", (chunk) => (diagnostics += chunk))
  const container = await native.wait(() => inventory().find(native.started))
  await kill(driver)
  const first = status(run)
  assert.equal(first.jobs[0].state, "running", diagnostics)
  assert.equal(first.jobs[1].state, "queued")
  assert.deepEqual(inventory(), [container])
  assert.match(cli(["resume", next], 2), /capacity exhausted/)
  assert.equal(status(next).revision, 1)
  await native.wait(() => native.state(container) === "exited")
  assert.equal(capacity().capacity.free, 0)
  assert.equal(capacity().available, false)
  assert.match(cli(["resume", next], 2), /capacity exhausted/)
  assert.equal(status(next).revision, 1)
  cli(["workers", "withdraw", generation, "1", pin])
  assert.equal(JSON.parse(cli(["queue"])).ready[0].state, "bound")
  assert.match(cli(supervise, 2), /withdrawn/)
  const paused = status(run)
  assert.equal(paused.jobs[0].attempt, first.jobs[0].attempt)
  assert.equal(paused.jobs[0].outcome, "succeeded")
  assert.equal(paused.jobs[1].state, "queued")
  assert.deepEqual(inventory(), [])
  assert.equal(capacity().authorized, false)
  cli(["workers", "allow", generation, "2", pin, image])
  cli(admin("drain", id, "1"))
  assert.match(cli(supervise, 2), /Worker draining/)
  assert.deepEqual(status(run), paused)
  const { daemon } = capacity().capacity
  assert.match(daemon, /^[a-f0-9]{64}$/)
  assert.deepEqual(capacity().capacity, { state: "draining", slots: 1, free: 1, daemon })
  assert.equal(capacity().available, false)
  cli(admin("enable", id, "2"))
  cli(supervise)
  const result = status(run)
  assert.equal(result.conclusion, "succeeded")
  assert.deepEqual(
    result.jobs.slice(0, 2).map((j) => j.service.state),
    ["ready", "ready"],
  )
  assert.equal(status(next).revision, 1)
  cli(supervise)
  assert.equal(status(next).conclusion, "succeeded")
  assert.deepEqual(inventory(), [])
  cli(admin("revoke", id, "3"))
  assert.match(cli(["doctor", "--worker"], 2), /Inactive/)
  assert.match(cli(["resume", run], 2), /Inactive/)
  console.log(
    "Passed: local enrollment, one-slot service execution, no admission while full, exited container custody, original attempt after SIGKILL, drain, enable and revoke",
  )
}
try {
  await exercise()
} finally {
  await kill(driver)
  await vm?.stop()
  if (id) for (const container of inventory()) native.erase(container)
  rmSync(home, { recursive: true, force: true })
}
