// Exercise the checked-in pipeline against actual Danube sources in a private repository.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { sshWorker } from "./ssh-worker.mjs"

const source = resolve(import.meta.dirname, "..")
const ssh = process.argv.includes("--ssh")
const packaged = process.argv.includes("--bundle")
const home = mkdtempSync(join(ssh ? homedir() : tmpdir(), ".danube-self-ci-"))
const root = packaged ? join(home, "install") : source
const cwd = join(home, "checkout")
const state = join(home, "state")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  DANUBE_STATE: state,
  DANUBE_LOCAL_BUDGET: "build",
  DANUBE_IMAGE: "28d18ca63c2fb13679b5db1c5ef7dfa361282d3a767d0e3dbd2bf7d305e058b1",
}
if (packaged) {
  delete env.DANUBE_EVALUATOR
  env.DANUBE_NATIVE_DIR = join(home, "native")
} else {
  for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
    assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
    env[name] = process.env[name]
  }
}
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    env,
    cwd,
    encoding: "utf8",
  }).trim()
function invoke(args, code = 0) {
  const p = spawnSync(join(root, "danube"), args, { cwd, env, encoding: "utf8", timeout: 180000 })
  if (p.error) throw p.error
  assert.equal(p.status, code, `${args.join(" ")}: ${p.stderr} ${p.stdout}`)
  return p
}
const cli = (args, code) => invoke(args, code).stdout
const json = (...args) => JSON.parse(cli(args))
const members = /members:\s*(\[[^\]]+\])/.exec(readFileSync(join(source, "workspace.blood"), "utf8"))
const roots = JSON.parse(members[1]).map((name) => `backend/${name}`)
const manifests = ["backend/workspace.blood", "backend/package.lock"]
const grants = [...manifests.flatMap((name) => ["--input", name]), "--project-trees", ...roots]
const commit = (title) => {
  git("add", ".")
  git("commit", "-qm", title)
  return git("rev-parse", "HEAD")
}
const services = []
function start(program, args, directory) {
  const child = spawn(join(root, program), args, { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] })
  child.diagnostics = ""
  child.stderr.on("data", (chunk) => (child.diagnostics += chunk))
  services.unshift(child)
  return child
}
async function stop() {
  for (const child of services.splice(0)) {
    if (child.exitCode !== null || child.signalCode) continue
    const exited = once(child, "exit")
    child.kill()
    await exited
  }
}
async function until(read) {
  const deadline = Date.now() + 180000
  while (Date.now() < deadline) {
    for (const child of services) assert.equal(child.exitCode, null, child.diagnostics)
    const value = read()
    if (value) return value
    await delay(250)
  }
  assert.fail(services.map((child) => child.diagnostics).join("\n"))
}
let server
try {
  for (const path of [...roots, ...manifests, "danube/pipelines/check.blood"]) {
    cpSync(join(source, "..", path), join(cwd, path), { recursive: true })
  }
  if (packaged) {
    execFileSync("make", ["-s", "bundle", `OUT=${root}`, "WITH_WORKER=blood-locked", "WITH_TOOLS=1"], {
      cwd: source,
    })
    execFileSync("sha256sum", ["--strict", "--quiet", "-c", "SHA256SUMS"], { cwd: root, env })
    const runtime = env.DANUBE_NATIVE_DIR
    assert.equal(cli(["worker-install", runtime, "--runtime", "blood-locked"]), `${runtime}\n`)
  }
  git("init", "-q", "-b", "main")
  commit("Baseline")
  const file = join(cwd, "backend/controller/main.blood")
  const clean = readFileSync(file, "utf8")
  writeFileSync(file, clean + "\npub fn self_check_error() -> bool { 123 }\n")
  const local = json("check", "--changed", "--plan", ...grants)
  const { inputs, digest: pin } = json("inputs")
  assert.deepEqual(inputs, { files: manifests.toSorted(), project_trees: roots.toSorted() })
  assert.equal(
    pin,
    createHash("sha256")
      .update(`danube-project-inputs-v1\n${JSON.stringify(inputs)}`)
      .digest("hex"),
  )
  const reviewed = ["--project-inputs", pin]
  assert.equal(local.choices[0].reason, "input")
  assert.deepEqual(
    local.trees.map((tree) => tree.root),
    roots,
  )
  assert.ok(local.trees.flatMap((tree) => tree.paths).length > 450)
  const result = invoke(["check", "--changed", "--expect", local.source, "--retain", ...reviewed], 3)
  const localRun = /^Run: ([0-9a-f-]+)/m.exec(result.stderr)[1]
  const manual = json("runs", "--active")
  assert.equal(manual.runs.length, 1)
  assert.equal(manual.runs[0].id, localRun)
  assert.equal(manual.runs[0].pipelineId, "two-services")
  assert.equal(manual.runs[0].reason, "awaiting_retry")
  const failure = json("status", localRun).jobs[0].failure
  assert.match(cli(["logs", failure.attempt]), /self_check_error/)
  cli(["finish", localRun, "core", failure.attempt, String(failure.decision)])
  if (ssh) {
    const dir = join(home, "client")
    const supervisor = join(home, "worker")
    const runtime = env.DANUBE_NATIVE_DIR
    for (const path of [dir, supervisor]) mkdirSync(path, { mode: 0o700 })
    delete env.DANUBE_NATIVE_DIR
    delete env.DANUBE_LOCAL_BUDGET
    env.DANUBE_WORKER_DIR = dir
    const worker = json("worker-admin", supervisor, "init", runtime, "--slots", "1", "--budget", "build")
    server = await sshWorker({
      bin: join(root, "danube"),
      runtime,
      supervisor,
      home,
      dir,
      worker: worker.id,
      log: () => {},
    })
  }
  const repo = ["connect", "--repository", "danube", "main"]
  const plan = json(...repo, "--plan")
  json(...repo, "--expect", plan.id)
  const activate = ["activate", "verify", "--connection", "danube", ...grants]
  const { after } = json(...activate, "--plan")
  assert.ok(after.trees.every((tree) => tree.project && !tree.paths.length))
  const { activation } = json(
    "activate",
    "verify",
    "--connection",
    "danube",
    ...reviewed,
    "--expect",
    after.activation,
  )
  const track = ["poll", "verify", "--track", activation]
  const broken = commit("Introduce a type error")
  const controller = start("danube-controller", ["serve"], state)
  await once(createInterface({ input: controller.stdout }), "line", { signal: AbortSignal.timeout(10000) })
  env.DANUBE_PORT = "auto"
  const watcher = start("danube", [...track, "--interval", "5"], cwd)
  const observed = new Map()
  createInterface({ input: watcher.stdout }).on("line", (line) => {
    const receipt = JSON.parse(line)
    observed.set(receipt.event.subject, receipt)
  })
  const supervisor = start("danube", ["supervise"], cwd)
  supervisor.stdout.resume()
  const released = (run) => supervisor.diagnostics.split(`Released: ${run} `).length - 1
  const { run } = await until(() => observed.get(broken))
  assert.equal(json(...track).run, run)
  assert.equal(json("poll", "verify", "--plan").checkout.subject, broken)
  await until(() => released(run) === 1)
  const pending = json("runs", "--active")
  assert.equal(pending.runs.length, 1)
  assert.equal(pending.runs[0].id, run)
  assert.equal(pending.runs[0].pipelineId, "git.verify")
  assert.equal(pending.runs[0].sourceRevision, broken)
  assert.equal(pending.runs[0].reason, "awaiting_retry")
  const failed = json("status", run).jobs[0]
  assert.equal(failed.state, "awaiting_retry", JSON.stringify(failed))
  const { attempt, decision } = failed.failure
  const logs = cli(["logs", attempt])
  assert.match(logs, /self_check_error/, logs)
  assert.deepEqual(json("tests", run, "core").current.attempts[0].cases, [
    { name: "workspace", result: "failed" },
    { name: "core", result: "skipped" },
  ])
  assert.deepEqual(json("diagnose", run, "core").actions, ["retry", "finish"])
  writeFileSync(file, clean)
  const fixed = commit("Fix the controller")
  cli(["retry", run, "core", attempt, String(decision)])
  await until(() => released(run) === 2)
  const again = json("status", run)
  assert.equal(again.conclusion, "failed")
  assert.notEqual(again.jobs[0].attempt, attempt)
  assert.match(cli(["logs", again.jobs[0].attempt]), /self_check_error/)
  const next = await until(() => observed.get(fixed))
  assert.notEqual(next.run, run)
  assert.equal(next.event.subject, fixed)
  rmSync(join(cwd, "backend"), { recursive: true })
  await until(() => released(next.run) === 1)
  const done = json("status", next.run)
  assert.equal(done.conclusion, "succeeded", JSON.stringify(done))
  const output = cli(["logs", done.jobs[0].attempt])
  assert.match(output, /passed=[1-9].*failed=0.*refused=0/)
  assert.deepEqual(json("tests", next.run, "core").current.attempts[0].cases, [
    { name: "workspace", result: "passed" },
    { name: "core", result: "passed" },
  ])
  const history = json("runs")
  assert.deepEqual(
    history.runs.map((r) => [r.id, r.conclusion]),
    [[next.run, "succeeded"], [run, "failed"], [localRun, "failed"]],
  )
  assert.deepEqual(json("runs", "--active").runs, [])
  assert.deepEqual(json("runs", "--before", "3").runs, history.runs.slice(1))
  assert.deepEqual(json("runs", "--number", "2").runs, [history.runs[1]])
  await stop()
  delete env.DANUBE_PORT
  const admin = (cwd, ...args) =>
    execFileSync(join(root, "danube-controller"), args, { cwd, env, encoding: "utf8" }).trim()
  const archive = join(home, "backup")
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  const digest = admin(state, "backup", archive)
  admin(restored, "restore", archive, digest)
  assert.equal(JSON.parse(admin(restored, "audit")).runs, 3)
  env.DANUBE_STATE = restored
  assert.deepEqual(json("runs"), history)
  assert.equal(cli(["logs", done.jobs[0].attempt]), output)
  assert.match(cli(["logs", attempt]), /self_check_error/)
  console.log({ localRun, run, fixed: next.run, output })
} finally {
  await stop()
  await server?.stop()
  rmSync(home, { force: true, recursive: true })
}
