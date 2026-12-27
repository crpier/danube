// The plan command needs a compiled guest and evaluator. No controller,
// Casket, network, hosted credentials or changes to the caller's repository.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
const cwd = mkdtempSync(join(tmpdir(), "danube-selection-"))
const env = {
  PATH: "/usr/bin",
  HOME: cwd,
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_PIPELINE: join(root, "check.wasm"),
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  DANUBE_WASMTIME_LIB: process.env.DANUBE_WASMTIME_LIB,
}
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim()
const write = (name, value) => writeFileSync(join(cwd, name), value)
const read = (name) => readFileSync(join(cwd, name))
const remove = (name) => rmSync(join(cwd, name))
function invoke(args, refusal) {
  const proc = spawnSync(join(root, "danube"), args, { cwd, env, encoding: "utf8", timeout: 10000 })
  if (proc.error) throw proc.error
  assert.equal(proc.status, refusal ? 2 : 0, proc.stderr)
  if (refusal) {
    assert.match(proc.stderr, refusal)
    assert.equal(proc.stdout, "")
  }
  return proc
}
const grants = ["--input", "api", "--input", "web"]
const plan = (...args) => JSON.parse(invoke(["check", ...args, "--plan", ...grants]).stdout)

try {
  // An offline user can inspect the initial graph before supplying any
  // input files, even if the configured controller is down.
  env.DANUBE_PORT = "auto"
  const overview = invoke(["--help"]).stdout
  assert.match(overview, /danube help start/)
  assert.equal(overview, invoke(["help"]).stdout)
  assert.equal(invoke(["help", "check"]).stdout, invoke(["run", "--help"]).stdout)
  assert.match(invoke(["worker-install", "-h"]).stdout, /DANUBE_NATIVE_DIR/)
  assert.match(invoke(["checks", "--help"]).stdout, /sign-browser/)
  assert.match(invoke(["help", "roster"]).stdout, /first-reader/)
  for (const topic of ["git", "retry", "logs"]) assert.ok(invoke(["help", topic]).stdout.length > 100)
  invoke(["help", "missing"], /Unknown help topic/)
  const tasks = JSON.parse(invoke(["tasks"]).stdout)
  assert.equal(tasks.waiting, null)
  assert.deepEqual(
    tasks.tasks.map(({ id, dependencies, files }) => [id, dependencies, files]),
    [
      ["api", [], ["api"]],
      ["web", [], ["web"]],
      ["verify", ["api", "web"], []],
    ],
  )
  assert.doesNotMatch(JSON.stringify(tasks), /script|grep|printf/)
  assert.deepEqual(JSON.parse(invoke(["inputs"]).stdout).inputs.files, ["api", "web"])
  for (const option of ["--enqueue", "--retain", "--plan", "--changed"]) {
    invoke(["tasks", option], /Usage: danube tasks/)
  }
  invoke(["tasks", "--input", "api"], /Usage: danube tasks/)
  invoke(["status", "missing"], /No active controller/)
  delete env.DANUBE_PORT
  git("init", "-q", "-b", "main")
  write("api", "1.0.0\n")
  write("web", "1.0.0\n")
  git("add", "api", "web")
  git("commit", "-qm", "Initial")
  const base = git("rev-parse", "HEAD")
  assert.equal(plan("--changed").empty, true)
  assert.equal(plan("--staged").empty, true)
  assert.match(invoke(["check", "--changed", ...grants]).stderr, /No affected checks/)
  write("api", "2.0.0\n")
  git("add", "api")
  write("api", "3.0.0\n")
  const index = read(".git/index")
  const staged = plan("--staged")
  assert.deepEqual(staged.choices, [
    { job: "api", reason: "input", via: "api" },
    { job: "web", reason: "prerequisite", via: "verify" },
    { job: "verify", reason: "downstream", via: "api" },
  ])
  assert.equal(staged.base, base)
  const working = plan("--changed")
  write("api", "4.0.0\n")
  assert.deepEqual(plan("--staged"), staged)
  assert.notEqual(plan("--changed").source, working.source)
  assert.deepEqual(read(".git/index"), index)
  assert.equal(read("api").toString(), "4.0.0\n")
  assert.equal(git("show", ":api"), "2.0.0")
  const named = JSON.parse(invoke(["run", "api", "--plan", "--input", "api"]).stdout)
  assert.deepEqual(
    named.choices.map((c) => c.reason),
    ["named", "skipped", "skipped"],
  )
  assert.doesNotMatch(JSON.stringify(named), /4\.0\.0|script|stdout|grep/)
  const pair = plan("web", "api")
  assert.deepEqual(
    pair.choices.map((c) => c.reason),
    ["named", "named", "skipped"],
  )
  assert.deepEqual(JSON.parse(invoke(["run", "api", "web", "--plan", ...grants]).stdout), pair)
  assert.deepEqual(
    plan("verify", "api").choices.map((c) => c.reason),
    ["named", "prerequisite", "named"],
  )
  invoke(["run", "api", "missing", "--plan", ...grants], /unknown task/)
  invoke(["check", "api", "api", "--plan"], /distinct task/)
  invoke(["run", "api", "all", "--plan"], /all or named/)
  invoke(["check", "api", "web", "--staged", "--plan"], /change scope/)
  invoke(["run", "api", "web", "--plan", "--input", "api"], /not explicitly allowed: web/)
  invoke(["check", "--plan", "--changed", "--staged"], /conflicting/)
  invoke(["check", "--plan", "--since", "--help"], /reference/)
  invoke(["check", "--plan", "--since", "does-not-exist"], /Git rev-parse/)
  invoke(["check", "--plan", "--staged", "--input", "api"], /not explicitly allowed: web/)
  invoke(["run", "missing", "--plan"], /unknown task/)
  write("new\npath", "unknown\n")
  assert.ok(plan("--changed").choices.every((c) => c.reason === "unknown_impact"))
  assert.deepEqual(plan("--staged"), staged)
  git("add", "new\npath")
  assert.ok(plan("--staged").choices.every((c) => c.reason === "unknown_impact"))
  git("rm", "-fq", "new\npath")
  git("switch", "-qc", "feature")
  git("add", "api")
  git("commit", "-qm", "Change API")
  assert.equal(plan("--changed").empty, true)
  const branch = plan("--since", "main")
  assert.equal(branch.base, base)
  assert.deepEqual(branch.choices, staged.choices)
  git("update-index", "--assume-unchanged", "web")
  write("web", "5.0.0\n")
  assert.equal(plan("--changed").choices[1].reason, "input")
  git("update-index", "--no-assume-unchanged", "web")
  remove("api")
  symlinkSync("web", join(cwd, "api"))
  git("add", "api")
  invoke(["check", "--plan", "--staged", ...grants], /regular staged file/)
  invoke(["check", "--plan", "--changed", ...grants], /Cannot read bounded file/)
  remove("api")
  write("api", Buffer.from([255]))
  git("add", "api")
  invoke(["check", "--plan", "--staged", ...grants], /non-UTF-8/)
  write("api", "x".repeat(8193))
  git("add", "api")
  invoke(["check", "--plan", "--staged", ...grants], /size limit/)
  git("rm", "-fq", "api")
  invoke(["check", "--plan", "--staged", ...grants], /regular staged file/)
  env.DANUBE_PIPELINE = join(root, "fanout.wasm")
  const pending = JSON.parse(invoke(["tasks"]).stdout)
  assert.equal(pending.waiting, "discover")
  assert.deepEqual(
    pending.tasks.map((task) => task.id),
    ["discover"],
  )
  write("components", "api\nweb\n")
  const discovery = JSON.parse(invoke(["check", "--plan", "--input", "components"]).stdout)
  assert.equal(discovery.waiting, "discover")
  assert.equal(discovery.choices.length, 1)
  console.log(
    "Passed: staged, worktree and merge-base plans, exact file grants, widening, refusal and Git preservation",
  )
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
