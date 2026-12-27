import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-trees-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
const env = {
  HOME: home,
  PATH: "/usr/bin",
  TMPDIR: home,
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    env,
    cwd,
    encoding: "utf8",
  }).trim()
function cli(args, refusal) {
  const p = spawnSync(join(root, "danube"), args, { cwd, env, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, refusal ? 2 : 0, `${args.join(" ")}: ${p.stderr}`)
  if (refusal) {
    assert.match(p.stderr, refusal)
    assert.equal(p.stdout, "")
  }
  return p.stdout
}
const json = (...args) => JSON.parse(cli(args))
const write = (name, data) => writeFileSync(join(cwd, name), data)
const remove = (name) => rmSync(join(cwd, name))
const check = ["check", "--tree", "src", "--tree", "src2"]
const plan = (...flags) => json(...check, "--plan", ...flags)
const named = ["run", "build", "--tree", "src"]
try {
  for (const name of ["src/lib", "src2", "danube/pipelines"])
    mkdirSync(join(cwd, name), { recursive: true })
  git("init", "-q", "-b", "main")
  write(".gitignore", "src/ignored\n")
  write("src/ignored", "secret")
  write("src2/file", "other")
  write("src/lib/data", "committed")
  write("src/old", "original")
  write(
    "danube/pipelines/check.blood",
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task=ci.Task { id:"build",label:"Build",trees:["src"],script:r#"test ! -e src2 && test ! -e src/ignored && test ! -e .git || exit 1
        cat src/lib/data
        find src -type f | sort"# }
    let sibling=ci.Task { id:"other",label:"Other",trees:["src2"],script:"test ! -e src; cat src2/file" }
    plan.stages.push(ci.Stage { label:"First",tasks:[task.clone(),sibling] })
    plan.stages.push(ci.Stage { label:"Second",tasks:[ci.Task {
        id:"test",label:"Test",dependencies:ci.inputs([ci.stdout(task)]),script:"test ! -e src"
    }] })
}`,
  )
  git("add", ".")
  git("commit", "-qm", "Source")
  const base = git("rev-parse", "HEAD")
  const { inputs, digest } = json("inputs")
  assert.deepEqual(inputs, { files: [], project_trees: ["src", "src2"] })
  const reviewed = ["run", "build", "--project-inputs", digest]
  assert.deepEqual(json(...reviewed, "--plan"), json("run", "build", "--project-tree", "src", "--plan"))
  cli([...reviewed, "--retain"], /require a worker with a build budget/)
  const entry = "danube/pipelines/check.blood"
  const original = readFileSync(join(cwd, entry), "utf8")
  // An unselected task also needs review. No access to its new path is needed
  // to discover the change, even if the directory does not exist.
  write(entry, original.replace('trees:["src2"]', 'trees:["missing"]'))
  cli([...reviewed, "--plan"], /Project inputs changed/)
  assert.deepEqual(json("inputs").inputs.project_trees, ["missing", "src"])
  assert.deepEqual(json("inputs", "--commit", base), { inputs, digest })
  write(entry, original)
  cli(["check", "--tree", "src", "--plan"], /not explicitly allowed: src2/)
  cli(["run", "build", "--input", "src/lib/data", "--plan"], /not explicitly allowed: src/)
  cli(["run", "build", "--tree", "src/lib", "--plan"], /not explicitly allowed: src/)
  assert.ok(plan("--changed").empty)
  git("update-index", "--assume-unchanged", "src/old")
  remove("src/old")
  assert.deepEqual(
    plan("--changed").choices.map((c) => c.reason),
    ["input", "skipped", "downstream"],
  )
  git("update-index", "--no-assume-unchanged", "src/old")
  write("src/lib/data", "staged\n")
  write("src/new", "added")
  git("add", "-A", "src")
  write("src/lib/data", "working\n")
  write("src/untracked", "new")
  const index = readFileSync(join(cwd, ".git/index"))
  const staged = plan("--staged")
  assert.deepEqual(staged.trees, [{ root: "src", paths: ["src/lib/data", "src/new"] }])
  assert.deepEqual(
    staged.choices.map((c) => c.reason),
    ["input", "skipped", "downstream"],
  )
  const working = plan("--changed")
  assert.deepEqual(working.trees[0].paths, ["src/lib/data", "src/new", "src/untracked"])
  assert.deepEqual(working.trees[0].untracked, ["src/untracked"])
  cli([...check, "--changed", "--enqueue"], /Untracked files.*--expect/)
  assert.notEqual(working.source, staged.source)
  assert.doesNotMatch(JSON.stringify(working), /secret|working|ignored|other-source/)
  assert.deepEqual(plan("--commit", base).trees[0].paths, ["src/lib/data", "src/old"])
  write("src/untracked", "changed again")
  cli([...check, "--changed", "--expect", working.source, "--enqueue"], /differs from preview/)
  assert.ok(!existsSync(state))
  const queued = json(...check, "--staged", "--expect", staged.source, "--enqueue").run
  assert.deepEqual(readFileSync(join(cwd, ".git/index")), index)
  symlinkSync("../src2/file", join(cwd, "src/link"))
  cli([...named, "--plan"], /regular directory member/)
  assert.deepEqual(plan("--staged"), staged)
  git("add", "src/link")
  cli([...check, "--staged", "--plan"], /regular staged file/)
  git("reset", "-q", "HEAD", "--", "src/link")
  remove("src/link")
  write("src/.env", "ignored only when explicitly excluded")
  cli([...named, "--plan"], /Unsafe path/)
  remove("src/.env")
  renameSync(join(cwd, "src/lib"), join(cwd, "away"))
  symlinkSync("../away", join(cwd, "src/lib"))
  cli([...named, "--plan"], /real input directory|regular directory member/)
  remove("src/lib")
  renameSync(join(cwd, "away"), join(cwd, "src/lib"))
  for (let i = 0; i < 61; i++) write(`src/f${i}`, "x")
  const full = json(...named, "--plan")
  assert.equal(full.trees[0].paths.length, 64)
  assert.match(cli([...named, "--expect", full.source]), /^working\n/)
  write("src/overflow", "x")
  cli([...named, "--plan"], /1 to 64/)
  remove("src/overflow")
  for (let i = 0; i < 16; i++) write(`src/f${i}`, "a".repeat(8192))
  cli([...named, "--plan"], /128 KiB/)
  rmSync(cwd, { recursive: true })
  mkdirSync(cwd)
  cli(["supervise", "--once"])
  const done = json("status", queued)
  assert.equal(done.conclusion, "succeeded")
  assert.deepEqual(
    done.jobs.map((j) => j.id),
    ["build", "test"],
  )
  assert.equal(cli(["logs", done.jobs[0].attempt]), "staged\nsrc/lib/data\nsrc/new\n")
  console.log(
    "Passed: exact Git directory grants, staged add/delete, dirty and untracked files, preview pin, isolation, symlinks, budgets, 64-file Casket and checkout-free replay",
  )
} finally {
  rmSync(home, { force: true, recursive: true })
}
