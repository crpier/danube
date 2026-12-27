import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-wheel-"))
const cwd = join(home, "checkout")
const image = "62ac3f2f48ceaee3c4216d5d73b805ec647abdc5de07afbf0f7bca0f7369a71d"
const env = {
  PATH: "/usr/bin",
  HOME: home,
  TMPDIR: home,
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_STATE: join(home, "state"),
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
function cli(args, code = 0, pin = image) {
  const proc = spawnSync(join(root, "danube"), args, {
    cwd,
    env: { ...env, DANUBE_IMAGE: pin || undefined },
    timeout: 60000,
    encoding: "utf8",
  })
  if (proc.error) throw proc.error
  assert.equal(proc.status, code, `${args.join(" ")}: ${proc.stderr}`)
  return proc
}
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
  })
const files = [
  "name.txt",
  "pyproject.toml",
  "src/river/__init__.py",
  "src/river/py.typed",
  "tests/fixture.txt",
  "tests/greeting.py",
  "tests/package.py",
]
const grants = files.flatMap((file) => ["--input", file])
const plan = (...args) => JSON.parse(cli(["check", ...grants, "--plan", ...args]).stdout)
const status = (run) => JSON.parse(cli(["status", run], 0, null).stdout)
const write = (file, text) => writeFileSync(join(cwd, file), text)
try {
  const fixture = join(import.meta.dirname, "wheel")
  cpSync(fixture, cwd, { recursive: true, filter: (path) => path !== join(fixture, "danube") })
  git("init", "-q")
  git("add", ".")
  git("commit", "-qm", "Sample project")
  cpSync(join(fixture, "danube"), join(cwd, "danube"), { recursive: true })
  assert.ok(plan("--changed").choices.every((c) => c.reason === "unknown_impact"))
  git("add", "danube")
  git("commit", "-qm", "Add offline wheel validation")
  assert.match(cli(["check", ...grants, "--plan"], 2, null).stderr, /Runtime mismatch/)
  assert.match(cli(["check", ...grants, "--plan"], 2, "python:latest").stderr, /supported image/)
  assert.equal(existsSync(env.DANUBE_STATE), false)
  write("tests/greeting.py", readFileSync(join(cwd, "tests/greeting.py"), "utf8") + "\nassert hello()\n")
  assert.deepEqual(
    plan("--changed").choices.map((c) => c.reason),
    ["prerequisite", "prerequisite", "input", "skipped"],
  )
  write("tests/fixture.txt", "Delta\n")
  assert.deepEqual(
    plan("--changed").choices.map((c) => c.reason),
    ["prerequisite", "prerequisite", "input", "input"],
  )
  write("name.txt", "Delta\n")
  git("add", ".")
  write("name.txt", "Working copy\n")
  write("tests/fixture.txt", "Working copy\n")
  const index = readFileSync(join(cwd, ".git/index"))
  const staged = plan("--staged")
  const working = plan("--changed")
  assert.notEqual(staged.source, working.source)
  assert.equal(staged.image, image)
  const run = JSON.parse(cli(["check", ...grants, "--staged", "--enqueue"]).stdout).run
  const dirty = JSON.parse(cli(["check", ...grants, "--changed", "--enqueue"]).stdout).run
  assert.equal(status(run).source, staged.source)
  assert.equal(status(dirty).source, working.source)
  assert.deepEqual(readFileSync(join(cwd, ".git/index")), index)
  assert.equal(readFileSync(join(cwd, "name.txt"), "utf8"), "Working copy\n")
  write("tests/fixture.txt", "Edited after submission\n")
  cli(["supervise", "--once"], 0, null)
  assert.equal(status(run).revision, 1)
  assert.match(cli(["resume", run], 2, null).stderr, /Image changed/)
  cli(["supervise", "--once"])
  const done = status(run)
  if (done.conclusion !== "succeeded") {
    for (const job of done.jobs.filter((j) => j.logs)) console.error(cli(["logs", job.attempt]).stderr)
    assert.fail(JSON.stringify(done))
  }
  assert.equal(done.image, image)
  cli(["supervise", "--once"])
  assert.equal(status(dirty).conclusion, "succeeded")
  assert.equal(cli(["artifact", run, "generate"]).stdout, "NAME = 'Delta'\n")
  assert.equal(cli(["artifact", dirty, "generate"]).stdout, "NAME = 'Working copy'\n")
  assert.deepEqual(readFileSync(join(cwd, ".git/index")), index)
  assert.equal(readFileSync(join(cwd, "tests/fixture.txt"), "utf8"), "Edited after submission\n")
  for (const test of done.jobs.slice(2)) assert.equal(test.tests.cases[0].result, "passed")
  const artifact = done.jobs[1].artifact
  const wheel = "river-0.1.0-py3-none-any.whl"
  const source = "river-0.1.0.tar.gz"
  const distributions = JSON.parse(cli(["artifact", run, "build", "--list"], 0, null).stdout)
  assert.deepEqual(
    distributions.map((d) => d.name),
    [wheel, source],
  )
  for (const { name, digest, bytes } of distributions) {
    cli(["artifact", run, "build", "--member", name, "--out", name, "--sha256", digest], 0, null)
    const data = readFileSync(join(cwd, name))
    assert.equal(data.length, bytes)
    assert.equal(createHash("sha256").update(data).digest("hex"), digest)
    assert.equal(data.subarray(0, 2).toString("hex"), name === wheel ? "504b" : "1f8b")
  }
  assert.equal(readFileSync(join(cwd, "name.txt"), "utf8"), "Working copy\n")
  assert.equal(existsSync(join(cwd, "src/river/generated.py")), false)
  assert.equal(existsSync(join(cwd, "dist")), false)
  assert.match(cli(["rerun", run, "--job", "package", "--enqueue"], 2, null).stderr, /Image changed/)
  const rerun = JSON.parse(cli(["rerun", run, "--job", "package", "--enqueue"]).stdout).run
  rmSync(join(cwd, "src"), { recursive: true })
  cli(["supervise", "--once"])
  const result = status(rerun)
  assert.equal(result.image, image)
  assert.equal(result.jobs[1].reused_attempt, done.jobs[1].attempt)
  assert.equal(result.jobs[1].artifact.digest, artifact.digest)
  assert.equal(result.conclusion, "succeeded")
  if (process.env.DANUBE_TEST_BUNDLE) {
    console.log(
      JSON.stringify({
        exercise: "wheel",
        image,
        staged: { run, source: staged.source, module: done.jobs[0].artifact },
        working: { run: dirty, source: working.source, module: status(dirty).jobs[0].artifact },
        artifact,
        distributions,
        rerun,
      }),
    )
  }
  console.log(
    "Passed: pinned Python and uv, offline source distribution and wheel, generator, independent test selection, staged snapshot, image fences and verified reuse",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
