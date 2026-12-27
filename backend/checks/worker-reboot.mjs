import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { wait } from "./native.mjs"
import { workerVM } from "./worker-vm.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-reboot-"))
const state = join(home, "state")
const cwd = join(home, "checkout")
const dir = join(home, "worker")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_WORKER_DIR: dir,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB"])
  env[name] = process.env[name]
const cli = (args, code = 0, config = env) => {
  const p = spawnSync(bin, args, { cwd, env: config, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, code, `${args.join(" ")}: ${p.stderr}${p.stdout}`)
  return code ? p.stderr : p.stdout
}
const json = (...args) => JSON.parse(cli(args))
let vm,
  server,
  driver,
  diagnostics = ""
const log = (chunk) => (diagnostics += chunk)
const boot = (disk) => workerVM({ bin, dir, disk, log })
async function kill(child) {
  if (!child || child.exitCode !== null || child.signalCode) return
  const done = once(child, "exit")
  child.kill("SIGKILL")
  await done
}
async function serve() {
  await kill(server)
  server = spawn(controller, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  await once(createInterface({ input: server.stdout }), "line", { signal: AbortSignal.timeout(10000) })
  env.DANUBE_PORT = "auto"
}

// Lose the driver connection immediately before one specific write.
// The next driver has to discover the worker's or controller's prior commit.
async function disconnect(run, path) {
  const file = join(state, ".connection.json")
  const original = readFileSync(file)
  const access = JSON.parse(original)
  let dropped
  const relay = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    if (req.url === path) {
      assert.equal(dropped, undefined)
      dropped = JSON.parse(body)
      res.destroy()
      return
    }
    const reply = await fetch(`http://127.0.0.1:${access.port}${req.url}`, {
      method: req.method,
      body: body || undefined,
      headers: { authorization: req.headers.authorization, "content-type": "application/json" },
    })
    const value = await reply.text()
    res.writeHead(reply.status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(value),
    })
    res.end(value)
  })
  relay.listen(0, "127.0.0.1")
  await once(relay, "listening")
  try {
    writeFileSync(file, JSON.stringify({ ...access, port: relay.address().port }))
    const child = spawn(bin, ["drain", run], { cwd, env, timeout: 30000 })
    let err = ""
    child.stderr.on("data", (chunk) => (err += chunk))
    assert.deepEqual(await once(child, "exit"), [2, null], err)
    assert.equal(dropped?.run, run, err)
    return dropped
  } finally {
    writeFileSync(file, original)
    relay.closeAllConnections()
    relay.close()
  }
}

try {
  for (const path of [dir, state]) mkdirSync(path, { mode: 0o700 })
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  const source = readFileSync(join(import.meta.dirname, "repository/danube/pipelines/services.blood"), "utf8")
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    source.replace("sibling, bad, wait, exits", "sibling").replace("sleep 4", "sleep 10"),
  )
  mkdirSync(join(cwd, "src"))
  writeFileSync(join(cwd, "src/message.txt"), "worker payload\n")
  execFileSync(controller, ["bootstrap"], { cwd: state, env })
  vm = await boot("fresh")
  const launched = vm.boot
  const worker = vm.worker
  const { generation } = json("workers", "restrict")
  const doctor = () => json("doctor", "--worker").worker
  const { pin, image } = doctor()
  json("workers", "allow", generation, "0", pin, image)
  const flags = ["--input", "src/message.txt", "--enqueue"]
  const { run } = json("check", ...flags)
  const next = json("run", "sibling", ...flags).run
  const status = (id = run) => json("status", id)
  const budget = () => json("workers", "budget", pin)
  await serve()
  driver = spawn(bin, ["supervise", "--once"], { cwd, env })
  driver.stderr.on("data", log)
  const exited = once(driver, "exit", { signal: AbortSignal.timeout(60000) })
  const container = await wait(async () => {
    assert.equal(driver.exitCode, null)
    return vm.running()
  })
  const { attempt, state: phase } = status().jobs[0]
  assert.equal(phase, "running")
  const record = () => vm.admin("attempt", attempt)
  const active = await record()
  assert.equal(active.bound.container, container)
  assert.equal(active.launch_boot, launched)
  assert.equal(active.phase, "start_issued")
  const confirm = (rev, id, first) => vm.admin("confirm-reboot", worker, rev, attempt, id, first)
  assert.equal((await vm.admin("drain", worker, "1")).state, "draining")
  assert.equal(await confirm("2", container, launched), null)
  await wait(async () => {
    assert.equal(driver.exitCode, null)
    return vm.client(container)
  })
  assert.equal(await vm.running(), container)
  await vm.stop()
  assert.equal((await exited)[0], 2)
  assert.equal(budget().free, 0)
  cli(["cancel", run])
  await serve()
  assert.equal(status().state, "stopping")
  assert.match(cli(["drain", run], 2), /SSH worker/)
  assert.equal(status(next).revision, 1)
  assert.equal(budget().held[0].attempt, attempt)
  const direct = { ...env, DANUBE_WORKER_DIR: undefined, DANUBE_NATIVE_DIR: process.env.DANUBE_NATIVE_DIR }
  assert.match(cli(["drain", run], 2, direct), /identity changed/)
  vm = await boot("reopen")
  const reboot = { launched, observed: vm.boot }
  assert.notEqual(vm.boot, launched)
  assert.equal(vm.worker, worker)
  assert.deepEqual(await record(), active)
  assert.equal(doctor().pin, pin)
  assert.equal(doctor().capacity.free, 0)
  assert.match(cli(["drain", run], 2), /collection/)
  assert.equal(await confirm("1", container, launched), null)
  assert.equal(await confirm("2", "0".repeat(64), launched), null)
  assert.equal(await confirm("2", container, vm.boot), null)
  assert.equal(await vm.admin("confirm-reboot", "0".repeat(64), "2", attempt, container, launched), null)
  assert.equal(await vm.admin("confirm-reboot", worker, "2", next, container, launched), null)
  for (const [fault, undo] of [
    ["missing", "restore"],
    ["result", "clear"],
  ]) {
    await vm.fault(fault, container)
    assert.equal(await confirm("2", container, launched), null)
    await vm.fault(undo, container)
  }
  assert.deepEqual(await record(), active)
  assert.deepEqual((await confirm("2", container, launched)).reboot, reboot)
  assert.deepEqual((await confirm("2", container, launched)).reboot, reboot)
  assert.deepEqual((await vm.admin("status")).held, [attempt])
  assert.equal(budget().free, 0)
  const intent = join(state, "locks", `cleanup-${attempt}`)
  renameSync(intent, join(home, "intent"))
  assert.match(cli(["drain", run], 2), /original driver intent/)
  renameSync(join(home, "intent"), intent)
  await vm.fault("result", container)
  cli(["drain", run], 2)
  assert.equal((await record()).phase, "start_issued")
  await vm.fault("clear", container)
  await vm.fault("block", container)
  cli(["drain", run], 2)
  assert.equal((await record()).phase, "removing")
  await vm.stop()
  vm = await boot("reopen")
  assert.ok(![launched, reboot.observed].includes(vm.boot))
  assert.equal((await record()).phase, "removing")
  assert.deepEqual((await vm.admin("status")).held, [attempt])
  assert.equal(doctor().capacity.free, 0)
  assert.equal(budget().held[0].attempt, attempt)
  assert.equal(status().state, "stopping")
  assert.equal(status(next).revision, 1)
  await vm.fault("release", container)
  const retire = await disconnect(run, "/dev/commands")
  assert.equal(retire.kind, "retire")
  assert.deepEqual(retire.reboot, reboot)
  assert.equal((await record()).phase, "retired")
  assert.equal(budget().free, 0)
  assert.equal(status().state, "stopping")
  await serve()
  const cleanup = await disconnect(run, "/dev/workers/cleanup")
  assert.equal(cleanup.container, container)
  assert.equal(budget().free, 0)
  assert.equal(status().conclusion, "cancelled")
  const job = status().jobs[0]
  assert.equal(job.attempt, attempt)
  assert.deepEqual(job.reboot, reboot)
  assert.equal(job.logs, false)
  for (const field of ["artifact", "exit_code", "memory", "service", "tests", "interrupted_attempt"])
    assert.equal(job[field], undefined)
  await serve()
  cli(["supervise", "--once"])
  assert.equal(budget().free, 1)
  assert.equal(status(next).revision, 1)
  assert.equal(doctor().available, false)
  const enabled = await vm.admin("enable", worker, "2")
  assert.equal(enabled.state, "ready")
  cli(["supervise", "--once"])
  const fresh = status(next)
  assert.equal(fresh.conclusion, "succeeded")
  assert.equal(fresh.jobs[0].service.state, "ready")
  const records = new Map([
    [attempt, run],
    [fresh.jobs[0].attempt, next],
  ])
  const ids = await vm.retired(records, "fixture", enabled)
  assert.ok(ids.has(container))
  assert.equal(budget().free, 1)
  await kill(server)
  delete env.DANUBE_PORT
  execFileSync(controller, ["audit"], { cwd: state, env })
  assert.deepEqual(status().jobs[0], job)
  const archive = join(home, "archive")
  const digest = execFileSync(controller, ["backup", archive], { cwd: state, env, encoding: "utf8" }).trim()
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  const cold = { ...env, DANUBE_STATE: restored }
  execFileSync(controller, ["restore", archive, digest], { cwd: restored, env: cold })
  execFileSync(controller, ["audit"], { cwd: restored, env: cold })
  assert.deepEqual(JSON.parse(cli(["status", run], 0, cold)).jobs[0], job)
  console.log(
    JSON.stringify({
      exercise: "worker-reboot",
      worker,
      run,
      attempt,
      container,
      reboot,
      recovered: vm.boot,
      digest,
      next,
      containers: [...ids],
    }),
  )
} catch (error) {
  console.error(diagnostics.slice(-2500))
  throw error
} finally {
  await kill(driver)
  await kill(server)
  await vm?.stop()
  rmSync(home, { recursive: true, force: true })
}
