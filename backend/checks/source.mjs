// Real source compilation, staged source selection and Casket execution.
// Only the pipeline source and explicitly granted version file are inputs.
import assert from "node:assert/strict"
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name} to the absolute trusted path`)
}
const parent = mkdtempSync(join(tmpdir(), "danube-source-"))
const cwd = join(parent, "repository")
const state = join(parent, "state")
const scratch = join(parent, "scratch")
const controller = join(root, "danube-controller")
const prog = join(root, "danube")
const path = "danube/pipelines/check.blood"
const source = readFileSync(join(import.meta.dirname, "repository", path), "utf8")
const write = (name, data) => writeFileSync(join(cwd, name), data)
const read = (name) => readFileSync(join(cwd, name), "utf8")
const env = {
  PATH: "/usr/bin",
  HOME: parent,
  TMPDIR: scratch,
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  DANUBE_BLOOD_DIR: process.env.DANUBE_BLOOD_DIR,
  DANUBE_RUST_LIB: process.env.DANUBE_RUST_LIB,
  DANUBE_WASMTIME_LIB: process.env.DANUBE_WASMTIME_LIB,
  DANUBE_NATIVE_DIR: process.env.DANUBE_NATIVE_DIR,
}
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
    encoding: "utf8",
  })
function cli(args, refusal) {
  const p = spawnSync(prog, [...args, "--input", "version"], { cwd, env, timeout: 50000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, refusal ? 2 : 0, p.stderr)
  if (refusal) {
    assert.match(p.stderr, refusal)
    assert.equal(p.stdout, "")
  }
  assert.deepEqual(readdirSync(scratch), [])
  return p
}
const plan = (...args) => JSON.parse(cli(["check", "--plan", ...args]).stdout)
let server
try {
  mkdirSync(state, { mode: 0o700 })
  mkdirSync(scratch, { mode: 0o700 })
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  write(path, source)
  write("version", "1.2.3\n")
  // Neither repository manifest nor other pipeline should be compiled.
  write("danube/package.blood", "invalid package")
  write("workspace.blood", "invalid workspace")
  write("danube/pipelines/other.blood", "invalid pipeline")
  git("init", "-q")
  git("add", ".")
  git("commit", "-qm", "Initial")
  // A stale local compiler must refuse the pinned toolchain offline.
  // Model the mismatch without installing another compiler.
  const mismatch = join(parent, "mismatch")
  cpSync(join(root, "compiler"), join(mismatch, "compiler"), { recursive: true })
  for (const dir of ["flow", "sdk"]) symlinkSync(join(root, dir), join(mismatch, dir))
  const template = join(mismatch, "compiler/workspace.template")
  writeFileSync(
    template,
    readFileSync(template, "utf8").replace(/toolchain: "[0-9.]+"/, 'toolchain: "99.0.0"'),
  )
  env.DANUBE_BACKEND = mismatch
  const wrong = cli(["check", "--plan"], /toolchain 99\.0\.0/)
  assert.doesNotMatch(wrong.stderr, /auto-installing|downloading toolchain/)
  env.DANUBE_BACKEND = root
  const first = plan()
  assert.equal(first.waiting, "version")
  // Two overlapping sandbox builds see the same immutable std store.
  // Neither can publish compiler state to the other or to the host.
  const compile = async (pipeline) => {
    const args = ["check", "--plan", "--pipeline", pipeline, "--input", "version"]
    const { stdout } = await promisify(execFile)(prog, args, { cwd, env, timeout: 50000 })
    return JSON.parse(stdout)
  }
  write("danube/pipelines/sibling.blood", source.replace("Building %s", "Sibling %s"))
  const [same, sibling] = await Promise.all([compile("check"), compile("sibling")])
  assert.deepEqual(same, first)
  assert.notEqual(sibling.module, first.module)
  rmSync(join(cwd, "danube/pipelines/sibling.blood"))
  assert.ok(!readdirSync(parent).includes(".cache"))
  assert.deepEqual(readdirSync(scratch), [])
  assert.equal(plan("--changed").empty, true)
  assert.equal(plan("--staged").empty, true)
  cli(
    ["check", "--plan", "--pipeline", "other"],
    /Compilation failed for danube\/pipelines\/other\.blood \(exit [1-9]\d*\)/,
  )
  cli(["check", "--plan", "--pipeline", "../bad"], /Expected --pipeline NAME/)
  write(path, source.replace("Building %s", "Staged %s"))
  write("version", "2.0.0\n")
  git("add", path, "version")
  const index = readFileSync(join(cwd, ".git/index"))
  const selected = plan("--staged")
  assert.notEqual(selected.module, first.module)
  assert.equal(selected.choices[0].reason, "unknown_impact")
  write(path, source.replace("Building %s", "Working %s"))
  write("version", "3.0.0\n")
  assert.deepEqual(plan("--staged"), selected)
  assert.notEqual(plan("--changed").module, selected.module)
  assert.deepEqual(readdirSync(state), [])
  // The standalone controller independently re-evaluates retained work.
  // Check its allowlisted environment before executing the real binary.
  const wrapped = join(parent, "wrapped")
  mkdirSync(wrapped)
  // A native-only module or a new adjacent source must never enter
  // the authoring workspace. Break both in a private installation.
  symlinkSync(join(root, "compiler"), join(wrapped, "compiler"))
  for (const dir of ["flow", "sdk"]) {
    cpSync(join(root, dir), join(wrapped, dir), { recursive: true })
    writeFileSync(join(wrapped, dir, "unrelated.blood"), "invalid adjacent source")
  }
  writeFileSync(join(wrapped, "sdk/validation.blood"), "invalid native validation")
  writeFileSync(join(wrapped, "flow/graph.blood"), "invalid native graph")
  symlinkSync(controller, join(wrapped, "controller"))
  writeFileSync(
    join(wrapped, "danube-controller"),
    `#!/bin/sh
set -eu
test -z "\${DANUBE_SCRATCH_TEST-}"
if test -n "\${DANUBE_EVALUATOR-}"; then
  test "$TMPDIR" = "\${PWD%/*}/scratch"
  : > ../verified
fi
exec ../wrapped/controller "$@"
`,
    { mode: 0o700 },
  )
  env.DANUBE_SCRATCH_TEST = "private"
  env.DANUBE_BACKEND = wrapped
  const staged = cli(["check", "--staged", "--retain"])
  env.DANUBE_BACKEND = root
  delete env.DANUBE_SCRATCH_TEST
  assert.ok(readdirSync(parent).includes("verified"))
  assert.match(staged.stdout, /Staged 2\.0\.0/)
  assert.doesNotMatch(staged.stderr, /http:/)
  const id = /^Run: ([a-f0-9-]+)/m.exec(staged.stderr)[1]
  const status = () => JSON.parse(execFileSync(prog, ["status", id], { cwd, env, encoding: "utf8" }))
  const finished = status()
  assert.equal(finished.conclusion, "succeeded")
  assert.equal(finished.source, selected.source)
  assert.equal(finished.jobs.length, 2)
  assert.equal(finished.jobs[1].logs, true)
  assert.doesNotMatch(JSON.stringify(finished), /Staged 2\.0\.0|script|stderr|stdout|container/)
  assert.equal(
    execFileSync(prog, ["logs", finished.jobs[1].attempt], { cwd, env, encoding: "utf8" }),
    "Staged 2.0.0\n",
  )
  server = spawn(controller, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  const [url] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = new URL(url).port
  const { viewer } = JSON.parse(readFileSync(join(state, ".connection.json")))
  const headers = { authorization: `Bearer ${viewer}` }
  assert.deepEqual(status(), finished)
  const snapshot = await (await fetch(`${url}/runs/${id}`, { headers })).json()
  assert.equal(snapshot.about.sourceRevision, selected.source)
  assert.equal(snapshot.entities[0].conclusion, "succeeded")
  assert.equal(cli(["resume", id, "all", "--staged"]).stdout, "")
  assert.match(cli(["check", "--changed"]).stdout, /Working 3\.0\.0/)
  assert.deepEqual(readFileSync(join(cwd, ".git/index")), index)
  assert.equal(read("version"), "3.0.0\n")
  assert.equal(read(path), source.replace("Building %s", "Working %s"))
  assert.ok(!readdirSync(cwd).includes(".blood"))
  write(path, source.replace("let version =", 'let _ = std.sys.Env.var("HOME")\n    let version ='))
  cli(["check", "--plan"], /Compilation failed/)
  assert.deepEqual(plan("--staged"), selected)
  write(path, source.replace("let version =", "let _ = ci.graph(plan)\n    let version ="))
  cli(["check", "--plan"], /Compilation failed.*graph/s)
  write(path, " ".repeat(65537))
  cli(["check", "--plan"], /Cannot read bounded file/)
  rmSync(join(cwd, path))
  symlinkSync("other.blood", join(cwd, path))
  cli(["check", "--plan"], /Cannot read bounded file/)
  rmSync(join(cwd, "danube/pipelines"), { recursive: true })
  symlinkSync(".", join(cwd, "danube/pipelines"))
  cli(["check", "--plan"], /real directory/)
  assert.deepEqual(plan("--staged"), selected)
  assert.equal((await (await fetch(`${url}/recent/0`, { headers })).json()).runs.length, 2)
  console.log(
    "Passed: sandboxed source compilation, staged definition and inputs, replay, Casket, denied ambient access and checkout preservation",
  )
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill("SIGKILL")
    await once(server, "exit")
  }
  rmSync(parent, { recursive: true, force: true })
}
