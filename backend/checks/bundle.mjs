import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { checkToolchain } from "./toolchain.mjs"
import { offlineWheel } from "./offline-wheel.mjs"

const root = resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-install-"))
const bundle = join(home, ".local/opt/danube")
const state = join(home, ".local/state/danube")
const checkout = join(home, "checkout")
const worker = join(home, "worker")
const cli = join(bundle, "danube")
const controller = join(bundle, "danube-controller")
const env = {
  HOME: home,
  PATH: "/usr/bin",
  TMPDIR: home,
  DANUBE_BACKEND: bundle,
  DANUBE_EVALUATOR: join(bundle, "danube-evaluate"),
  DANUBE_STATE: state,
  DANUBE_ENROLLMENT: worker,
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const run = (bin, args, cwd = home, expected = 0) => {
  const p = spawnSync(bin, args, { cwd, env, timeout: 60000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, expected, p.stderr)
  return expected ? p.stderr : p.stdout
}
const doctor = (...args) => JSON.parse(run(cli, ["doctor", ...args]))
const systemd = process.env.DANUBE_SYSTEMD === "1"
const tools = process.env.WITH_TOOLS === "1"
const profile = process.env.WITH_WORKER ?? "0"
const kit = profile !== "0"
const extra = {
  python: "python",
  "blood-locked": "blood-0.0.23",
  "blood-static": "blood-static-0.0.23",
  workspace: "workspace-0.0.23",
}[profile]
const unit = `danube-check-${process.pid}`
const options = [
  "--user",
  "--pipe",
  "--collect",
  "--quiet",
  "--property=NoNewPrivileges=yes",
  "--property=UMask=0077",
  "--property=LimitCORE=0",
]
const transient = (name, dir, bin, args, config) => [
  ...options,
  `--unit=${unit}-${name}`,
  `--working-directory=${dir}`,
  "/usr/bin/env",
  "-i",
  ...Object.entries(config).map(([k, v]) => `${k}=${v}`),
  bin,
  ...args,
]
let server
async function stop() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return
  const done = once(server, "exit")
  if (systemd)
    execFileSync("systemctl", ["--user", "stop", `${unit}-controller.service`], { timeout: 10000 })
  else server.kill("SIGKILL")
  await done
}
// Exercise the packaged commands in a private home, without installing
// units or changing the user's existing services. Keep stdout for receipts.
async function watcher(kind, activation) {
  const text = readFileSync(join(home, `danube-${kind}@.service`), "utf8").replaceAll("%i", "verify")
  const field = (name) =>
    text
      .split("\n")
      .find((line) => line.startsWith(`${name}=`))
      .slice(name.length + 1)
  const dir = field("WorkingDirectory")
  const pin = `DANUBE_${kind.toUpperCase()}_ACTIVATION`
  assert.equal(field("EnvironmentFile"), join(home, `.config/danube/${kind}-verify.env`))
  assert.equal(field("Environment"), `DANUBE_STATE=${state} DANUBE_PORT=auto`)
  assert.equal(field("BindsTo"), "danube-controller.service")
  const [bin, ...args] = field("ExecStart")
    .replace("${" + pin + "}", activation)
    .split(" ")
  assert.equal(bin, cli)
  const config = { HOME: home, PATH: "/usr/bin", DANUBE_STATE: state, DANUBE_PORT: "auto" }
  const proc = systemd
    ? spawn("systemd-run", transient(kind, dir, bin, args, config), {
        stdio: ["ignore", "pipe", "inherit"],
      })
    : spawn(bin, args, { cwd: dir, env: config, stdio: ["ignore", "pipe", "inherit"] })
  const exit = once(proc, "exit")
  try {
    const [line] = await once(createInterface({ input: proc.stdout }), "line", {
      signal: AbortSignal.timeout(15000),
    })
    return JSON.parse(line)
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) {
      if (systemd)
        execFileSync("systemctl", ["--user", "stop", `${unit}-${kind}.service`], { timeout: 10000 })
      else proc.kill("SIGKILL")
    }
    await exit
  }
}

async function watchers() {
  const git = (...args) =>
    run("git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], checkout)
  const json = (...args) => JSON.parse(run(cli, args, checkout))
  const hour = (new Date().getUTCHours() + 2) % 24
  writeFileSync(
    join(checkout, "danube/pipelines/nightly.blood"),
    `namespace pipeline
pub fn describe() -> ci.Definition<ci.NoInput> {
    ci.Definition<ci.NoInput> { defaults:ci.NoInput {},fields:[],triggers:ci.daily("main",${hour},0) }
}
pub fn run(mut plan: ci.Plan) needs { ci.Manual,ci.Results } fails { ci.ReadError } {
    let _ = ci.read_form(mut plan,describe())?
    let job = ci.Task { id:"night",label:"Nightly",files:["version"],script:"cat version" }
    plan.stages.push(ci.Stage { label:"First",tasks:[job] })
}`,
  )
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-qm", "Checks")
  const connect = ["connect", "--repository", "catalog", "main"]
  json(...connect, "--expect", json(...connect, "--plan").id)
  const enable = [
    "activate",
    "verify",
    "--connection",
    "catalog",
    "--pipeline",
    "nightly",
    "--input",
    "version",
  ]
  const { activation } = json(...enable, "--expect", json(...enable, "--plan").after.activation)
  const dir = join(home, ".local/share/danube/git")
  mkdirSync(dir, { recursive: true })
  symlinkSync(checkout, join(dir, "verify"))
  const calendar = await watcher("schedule", activation)
  assert.equal(calendar.activation, activation)
  assert.equal(calendar.due, null)
  assert.equal(calendar.cron, `0 ${hour} * * *`)
  const first = await watcher("track", activation)
  assert.equal(first.event.activation, activation)
  assert.equal(first.event.tip.sequence, 1)
  assert.deepEqual(await watcher("track", activation), first)
  assert.deepEqual(json("registration", "verify", "--tips", activation).items, [first])
  assert.deepEqual(json("occurrences", "verify").items, [])
  return first
}

// Only the installed example, tools and fresh Python worker are available
// here. The server already has a distinct enrolled Alpine worker.
let installed
async function wheel(runtime, observer) {
  const cwd = join(home, "river")
  cpSync(join(bundle, "wheel"), cwd, { recursive: true })
  const config = {
    ...env,
    DANUBE_NATIVE_DIR: runtime,
    DANUBE_IMAGE: "62ac3f2f48ceaee3c4216d5d73b805ec647abdc5de07afbf0f7bca0f7369a71d",
    DANUBE_LOCAL_BUDGET: "build",
  }
  delete config.DANUBE_ENROLLMENT
  const command = (file, args) =>
    execFileSync(file, args, {
      cwd,
      env: config,
      encoding: "utf8",
      timeout: 60000,
      stdio: ["ignore", "pipe", "pipe"],
    })
  const git = (...args) =>
    command("git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args])
  const call = (...args) => command(cli, args)
  const json = (...args) => JSON.parse(call(...args))
  const commit = (title) => {
    git("add", ".")
    git("commit", "-qm", title)
    return git("rev-parse", "HEAD").trim()
  }
  git("init", "-q", "-b", "main")
  commit("Sample Python project")
  const files = [
    "pyproject.toml",
    "src/river/__init__.py",
    "src/river/py.typed",
    "tests/greeting.py",
    "tests/fixture.txt",
  ]
  const select = ["--pipeline", "verify", "--input", "name.txt"]
  const tasks = json("tasks", "--pipeline", "verify")
  assert.deepEqual(tasks.tasks[1].dependencies, ["build"])
  const local = ["check", ...select, ...files.flatMap((name) => ["--input", name])]
  call(...local, "--expect", json(...local, "--plan").source, "--retain")
  const repo = ["connect", "--repository", "river", "main"]
  json(...repo, "--expect", json(...repo, "--plan").id)
  const enable = [
    "activate",
    "wheel",
    "--connection",
    "river",
    ...select,
    ...files.flatMap((name) => ["--fixed", name]),
  ]
  const { activation } = json(...enable, "--expect", json(...enable, "--plan").after.activation)
  const track = ["poll", "wheel", "--track", activation]
  await observer?.before(call("view").trim())
  writeFileSync(join(cwd, "name.txt"), "Delta\n")
  const broken = commit("Change package data")
  const { run, event } = json(...track)
  assert.equal(event.subject, broken)
  call("supervise", "--once")
  const { window } = json("diagnose", run, "suite")
  assert.match(call("logs", window.attempt), /AssertionError/)
  const cases = (id) => json("tests", id, "suite").current.attempts[0].cases
  assert.deepEqual(cases(run), [{ name: "greeting", result: "failed" }])
  const products = json("artifact", run, "build", "--list")
  assert.equal(products.length, 2)
  await observer?.failure(run, broken, window.attempt)
  writeFileSync(join(cwd, "name.txt"), "Danube\n")
  const fixed = commit("Restore expected package data")
  json("retry", run, "suite", window.attempt, String(window.decision))
  call("supervise", "--once")
  const failed = json("status", run)
  assert.equal(failed.conclusion, "failed")
  assert.notEqual(failed.jobs[1].attempt, window.attempt)
  assert.deepEqual(json("artifact", run, "build", "--list"), products)
  const next = json(...track)
  assert.equal(next.event.subject, fixed)
  assert.notEqual(next.run, run)
  call("supervise", "--once")
  assert.equal(json("status", next.run).conclusion, "succeeded")
  assert.deepEqual(cases(next.run), [{ name: "greeting", result: "passed" }])
  const member = json("artifact", next.run, "build", "--list").find((m) => m.name.endsWith(".whl"))
  assert.notEqual(member.digest, products.find((m) => m.name === member.name).digest)
  call("artifact", next.run, "build", "--member", member.name, "--out", member.name, "--sha256", member.digest)
  await observer?.corrected(run, next.run, fixed)
  console.log({ wheel: run, fixed: next.run })
  installed = offlineWheel({ cwd, git, commit, call, member, previousRun: run })
}

try {
  mkdirSync(join(home, ".local/opt"), { recursive: true })
  mkdirSync(state, { mode: 0o700, recursive: true })
  mkdirSync(worker, { mode: 0o700 })
  const stage = ["bundle", `OUT=${bundle}`]
  // An isolated checkout can compile new local sources that the tracked
  // bundle inventory would otherwise omit, even under an ignored path.
  const partial = join(home, "partial")
  mkdirSync(join(partial, "compiler/bridge"), { recursive: true })
  cpSync(join(root, "Makefile"), join(partial, "Makefile"))
  run("git", ["init", "-q"], partial)
  writeFileSync(join(partial, ".gitignore"), "compiler/\n")
  writeFileSync(join(partial, "compiler/bridge/extra.blood"), "namespace bridge\n")
  assert.match(run("make", stage, partial, 2), /Untracked compiler inputs.*extra\.blood/s)
  assert.ok(!existsSync(bundle))
  rmSync(join(partial, "compiler/bridge/extra.blood"))
  assert.match(run("make", [...stage, "WITH_GUEST=1"], partial, 2), /Build the trusted VM probe/)
  assert.ok(!existsSync(bundle))
  assert.match(run("make", [...stage, "WITH_GUEST=yes"], partial, 2), /Expected WITH_GUEST/)
  assert.ok(!existsSync(bundle))
  assert.match(run("make", [...stage, "WITH_TOOLS=yes"], partial, 2), /Expected WITH_TOOLS/)
  assert.ok(!existsSync(bundle))
  assert.match(run("make", [...stage, "WITH_WORKER=yes"], partial, 2), /Expected WITH_WORKER/)
  assert.ok(!existsSync(bundle))
  const packageArgs = [
    ...stage,
    `WITH_GUEST=${process.env.WITH_GUEST ?? "0"}`,
    `WITH_TOOLS=${tools ? 1 : 0}`,
    `WITH_WORKER=${profile}`,
  ]
  if (tools) {
    // A changed runtime must fail before the bundle has a manifest.
    const bad = join(home, "bad")
    writeFileSync(join(partial, "libwasmtime.so"), "wrong runtime")
    const failure = run("make", [...packageArgs, `OUT=${bad}`, `DANUBE_WASMTIME_LIB=${partial}`], root, 2)
    assert.match(failure, /checksum|did NOT match/)
    assert.ok(!existsSync(join(bad, "SHA256SUMS")))
    assert.ok(!existsSync(join(bad, "tools")))
  }
  run("make", packageArgs, root)
  run("make", packageArgs, root, 2)
  const fresh = join(home, "native")
  const identity = (dir) => readFileSync(join(dir, "identity"), "utf8")
  if (kit) {
    const source = identity(env.DANUBE_NATIVE_DIR)
    delete env.DANUBE_NATIVE_DIR
    const install = ["worker-install", fresh, ...(extra ? ["--runtime", profile] : [])]
    const expected = ["alpine.tar", "bpack", "bpack.LICENSE", "casket"]
    if (extra) expected.push(`${extra}.tar`)
    assert.deepEqual(readdirSync(join(bundle, "worker")).sort(), expected.sort())
    for (const name of ["casket", "alpine.tar", ...(extra ? [`${extra}.tar`] : [])]) {
      const path = join(bundle, "worker", name)
      renameSync(path, `${path}.saved`)
      assert.match(run(cli, install, home, 2), /Missing or invalid/)
      symlinkSync(`${path}.saved`, path)
      assert.match(run(cli, install, home, 2), /Missing or invalid/)
      rmSync(path)
      writeFileSync(path, "changed")
      assert.match(run(cli, install, home, 2), /Worker kit digest mismatch/)
      if (name.endsWith(".tar")) {
        truncateSync(path, statSync(`${path}.saved`).size + 1)
        assert.match(run(cli, install, home, 2), /Missing or invalid/)
      }
      assert.ok(!existsSync(fresh))
      assert.ok(!readdirSync(home).some((entry) => entry.startsWith(".danube-worker-")))
      renameSync(`${path}.saved`, path)
    }
    for (const destination of [join(state, "nested"), join(bundle, "other")]) {
      assert.match(run(cli, ["worker-install", destination], home, 2), /outside the installation/)
      assert.ok(!existsSync(destination))
    }
    const alias = join(home, "alias")
    mkdirSync(alias)
    chmodSync(alias, 0o755)
    assert.match(run(cli, ["worker-install", join(alias, "native")], home, 2), /private state directory/)
    rmSync(alias, { recursive: true })
    symlinkSync(home, alias)
    env.DANUBE_STATE = join(alias, "native", "state")
    assert.match(run(cli, install, home, 2), /canonical absolute controller state/)
    env.DANUBE_STATE = state
    assert.match(run(cli, ["worker-install", join(alias, "native")], home, 2), /canonical worker parent/)
    rmSync(alias)
    symlinkSync(join(home, "missing"), fresh)
    assert.match(run(cli, install, home, 2), /new directory/)
    rmSync(fresh)
    env.DANUBE_PORT = "auto"
    assert.equal(run(cli, install), `${fresh}\n`)
    delete env.DANUBE_PORT
    const id = identity(fresh)
    assert.match(id, /^[a-f0-9]{64}\n$/)
    assert.notEqual(id, source)
    assert.match(run(cli, install, home, 2), /new directory/)
    assert.equal(identity(fresh), id)
    for (const name of ["attempts", "scratch"]) {
      assert.deepEqual(readdirSync(join(fresh, name)), [])
      assert.equal(statSync(join(fresh, name)).mode & 0o777, 0o700)
    }
    const second = join(home, "second")
    run(cli, ["worker-install", second])
    assert.notEqual(identity(second), id)
    if (extra) {
      assert.ok(existsSync(join(fresh, extra)))
      assert.ok(!existsSync(join(second, extra)))
    }
    env.DANUBE_NATIVE_DIR = extra ? second : fresh
  } else {
    assert.match(run(cli, ["worker-install", fresh], home, 2), /WITH_WORKER=1/)
    assert.ok(!existsSync(fresh))
  }
  if (tools) {
    const relocated = join(home, "relocated")
    renameSync(bundle, relocated)
    const moved = { ...env, DANUBE_BACKEND: relocated, DANUBE_STATE: join(home, "private") }
    delete moved.DANUBE_ENROLLMENT // Exercise the direct worker before enrollment.
    for (const key of ["DANUBE_EVALUATOR", "DANUBE_WASMTIME_LIB", "DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB"]) {
      delete moved[key]
      delete env[key]
    }
    const command = join(relocated, "danube")
    const cwd = join(relocated, "example")
    const offline = {
      HOME: home,
      PATH: "/usr/bin",
      TMPDIR: home,
      DANUBE_BACKEND: relocated,
      DANUBE_PORT: "auto",
    }
    const listed = JSON.parse(execFileSync(command, ["tasks"], { cwd, env: offline, timeout: 60000 }))
    assert.equal(listed.waiting, "version")
    assert.deepEqual(listed.tasks[0].files, ["version"])
    assert.equal(existsSync(join(state, "danube.db")), false)
    const args = ["check", "--input", "version", "--retain"]
    const result = execFileSync(command, args, { cwd, env: moved, encoding: "utf8", timeout: 60000 })
    assert.equal(result, "1.2.3\nBuilding 1.2.3\n")
    // An explicit invalid tool path cannot silently activate the bundled one.
    const bad = spawnSync(command, ["inputs"], {
      cwd,
      env: { ...moved, DANUBE_RUST_LIB: "relative" },
      encoding: "utf8",
    })
    assert.equal(bad.status, 2)
    assert.match(bad.stderr, /DANUBE_RUST_LIB/)
    renameSync(relocated, bundle)
  }
  assert.equal(statSync(bundle).mode & 0o777, 0o700)
  const sums = readFileSync(join(bundle, "SHA256SUMS"), "utf8")
  assert.doesNotMatch(sums, /danube\.db|\/\.blood\/|\.connection|node_modules|scenarios/)
  assert.match(sums, /\.\/flow\/package\.blood/)
  assert.match(sums, /\.\/example\/danube\/pipelines\/check\.blood/)
  assert.equal(sums.includes("./danube-vm-probe"), process.env.WITH_GUEST === "1")
  assert.equal(sums.includes("./tools/blood/blood"), tools)
  assert.equal(sums.includes("./tools/wasmtime/libwasmtime.so"), tools)
  assert.equal(sums.includes("./worker/alpine.tar"), kit)
  assert.equal(sums.includes("./stock/danube/pipelines/check.blood"), profile === "blood-static")
  assert.equal(sums.includes("./wheel/danube/pipelines/verify.blood"), profile === "python")
  assert.equal(sums.includes("./wheel/danube/pipelines/offline.blood"), profile === "python")
  checkToolchain(root, bundle, tools ? { ...env, DANUBE_BLOOD_DIR: join(bundle, "tools/blood") } : env)
  const verify = ["--strict", "--quiet", "-c", "SHA256SUMS"]
  run("sha256sum", verify, bundle)
  const icon = join(bundle, "web/danube.svg")
  const original = readFileSync(icon)
  writeFileSync(icon, "tampered")
  run("sha256sum", verify, bundle, 1)
  writeFileSync(icon, original)
  run("sha256sum", verify, bundle)
  const units = [
    "danube-controller.service",
    "danube-supervisor.service",
    "danube-notify.service",
    "danube-notify@.service",
    "danube-git@.service",
    "danube-track@.service",
    "danube-schedule@.service",
    "danube-import@.service",
    "danube-product@.service",
    "danube-follow@.service",
    "danube-adopt@.service",
    "danube-team-adopt@.service",
    "danube-delegate@.service",
    "danube-github@.service",
    "danube-github-check@.service",
    "danube-pulls@.service",
  ]
  for (const name of units) {
    const text = readFileSync(join(bundle, "units", name), "utf8")
    writeFileSync(join(home, name), text.replaceAll("%h", home))
  }
  execFileSync("systemd-analyze", ["--user", "verify", "--recursive-errors=yes", ...units], {
    cwd: home,
    timeout: 10000,
  })
  run(cli, ["doctor"], home, 2)
  assert.equal(existsSync(join(state, "danube.db")), false)
  run(controller, ["bootstrap"], state)
  const initial = doctor()
  assert.equal(initial.transport, "stdio")
  assert.equal(initial.controller.runs, 0)
  assert.equal(initial.worker, null)
  run(cli, ["worker-admin", worker, "init", env.DANUBE_NATIVE_DIR, "--slots", "1"])
  const args = ["serve", join(bundle, "web")]
  const minimal = {
    HOME: home,
    TMPDIR: home,
    PATH: "/usr/bin",
    ...(tools
      ? { DANUBE_BACKEND: bundle }
      : { DANUBE_EVALUATOR: env.DANUBE_EVALUATOR, DANUBE_WASMTIME_LIB: env.DANUBE_WASMTIME_LIB }),
  }
  server = systemd
    ? spawn("systemd-run", transient("controller", state, controller, args, minimal), {
        stdio: ["ignore", "pipe", "inherit"],
      })
    : spawn(controller, args, { env: minimal, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  const base = once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(15000),
  })
  env.DANUBE_PORT = "auto"
  const health = doctor("--wait")
  const [url] = await base
  assert.equal(health.transport, "loopback")
  assert.deepEqual(health.controller, initial.controller)
  for (const name of ["server.lock", ".connection.json"]) {
    const alias = join(home, "alias")
    linkSync(join(state, name), alias)
    try {
      assert.match(run(cli, ["doctor"], home, 2), /No active controller/)
    } finally {
      rmSync(alias)
    }
    assert.deepEqual(doctor(), health)
  }
  const { viewer, worker: token } = JSON.parse(readFileSync(join(state, ".connection.json")))
  assert.equal(
    (await fetch(`${url}/health`, { headers: { authorization: `Bearer ${viewer}` } })).status,
    401,
  )
  assert.equal((await fetch(`${url}/health`)).status, 401)
  const response = await fetch(`${url}/health`, { headers: { authorization: `Bearer ${token}` } })
  assert.deepEqual(await response.json(), health.controller)
  for (const name of ["index.html", "danube.svg", "assets/index.js", "assets/index.css"]) {
    const file = await fetch(new URL(name === "index.html" ? "/" : `/${name}`, url))
    assert.equal(file.status, 200)
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), readFileSync(join(bundle, "web", name)))
  }
  const ready = doctor("--worker")
  assert.equal(ready.worker.available, true)
  assert.equal(ready.worker.transport, "enrolled")
  assert.equal(ready.worker.capacity.slots, 1)
  linkSync(join(worker, "worker.lock"), join(home, "alias"))
  try {
    assert.match(run(cli, ["worker-admin", worker, "status"], home, 2), /worker lock/)
  } finally {
    rmSync(join(home, "alias"))
  }
  cpSync(join(root, "checks/repository"), checkout, { recursive: true })
  const admission = JSON.parse(
    run(
      cli,
      [
        "run",
        "pack",
        "--pipeline",
        "package",
        "--input",
        "tools/pack.sh",
        "--input",
        "src/message.txt",
        "--enqueue",
      ],
      checkout,
    ),
  )
  const test = JSON.parse(run(cli, ["run", "advisory", "--pipeline", "reports", "--enqueue"], checkout))
  const dynamic = JSON.parse(run(cli, ["check", "--input", "version", "--enqueue"], checkout))
  const tracked = await watchers()
  for (const name of ["source-policy", "registration-verify"]) {
    linkSync(join(state, "locks", name), join(home, "alias"))
    try {
      run(cli, ["registration", "verify", "--tips", tracked.event.activation], checkout, 2)
    } finally {
      rmSync(join(home, "alias"))
    }
  }
  const expected = Buffer.concat([Buffer.from([0, 255]), readFileSync(join(checkout, "src/message.txt"))])
  rmSync(checkout, { recursive: true })
  assert.equal(doctor().controller.active, 4)
  if (profile !== "python" && profile !== "blood-static") {
    delete env.DANUBE_BLOOD_DIR
    delete env.DANUBE_RUST_LIB
  }
  // The scheduler can rotate between the connected project and local work.
  const runs = [admission, test, dynamic, tracked].map(({ run }) => run)
  for (let turn = 0; turn < runs.length; turn++) {
    const args = ["supervise", "--once"]
    if (systemd)
      execFileSync("systemd-run", transient(`worker-${turn}`, bundle, cli, args, env), { timeout: 60000 })
    else run(cli, args, bundle)
    assert.equal(doctor().controller.active, runs.length - turn - 1)
  }
  for (const id of runs) {
    const result = JSON.parse(run(cli, ["status", id]))
    assert.equal(result.conclusion, "succeeded")
    if (id === test.run) assert.equal(result.jobs[0].tests.cases[0].result, "failed")
    if (id === dynamic.run) assert.equal(result.jobs.length, 2)
    if (id === tracked.run) assert.equal(result.checkout.activation, tracked.event.activation)
  }
  const bytes = execFileSync(cli, ["artifact", admission.run, "pack"], { cwd: home, env })
  assert.deepEqual(bytes, expected)
  if (profile === "blood-static") {
    const { staticApp, staticImage } = await import("./static-app.mjs")
    const config = { ...env, DANUBE_NATIVE_DIR: fresh, DANUBE_IMAGE: staticImage, DANUBE_LOCAL_BUDGET: "bulk-build" }
    delete config.DANUBE_ENROLLMENT
    installed = staticApp(home, join(bundle, "stock"), config, fresh)
  } else if (profile === "python") {
    if (process.env.DANUBE_TEST_VIEWER === "1") {
      const { observeWheel } = await import("../../web/checks/wheel.mjs")
      await observeWheel((observer) => wheel(fresh, observer))
    } else await wheel(fresh)
  }
  const final = doctor().controller
  assert.equal(final.runs, profile === "python" ? 10 : profile === "blood-static" ? 6 : 4)
  assert.equal(final.active, 0)
  await stop()
  delete env.DANUBE_PORT
  assert.deepEqual(doctor().controller, final)
  assert.equal(JSON.parse(run(controller, ["audit"], state)).runs, final.runs)
  if (installed) {
    if (profile === "python") rmSync(join(home, "river"), { recursive: true })
    const archive = join(home, "archive")
    const restored = join(home, "restored")
    mkdirSync(restored, { mode: 0o700 })
    const digest = run(controller, ["backup", archive], state).trim()
    run(controller, ["restore", archive, digest], restored)
    assert.equal(JSON.parse(run(controller, ["audit"], restored)).runs, final.runs)
    const logs = execFileSync(cli, ["logs", installed.attempt], {
      cwd: home,
      env: { ...env, DANUBE_STATE: restored },
      encoding: "utf8",
    })
    assert.equal(logs, installed.logs)
  }
  console.log(
    `Passed: isolated development bundle, unit verification, ${systemd ? "transient systemd" : "foreground"} startup, pinned branch and schedule watchers, private health, viewer assets, one-slot Casket, reports and binary export`,
  )
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
