import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as native from "./native.mjs"

// Use a SHA-256 repository and long member names. Both the commands sent
// to Git and its response exceed a pipe, even for an all-empty inventory.
export function projectSize(home, env, remember, authorize) {
  const cwd = join(home, "project")
  const backend = env.DANUBE_BACKEND
  const bin = join(backend, "danube")
  const opts = { cwd, env, encoding: "utf8", stdio: "pipe", timeout: 90000 }
  const cli = (...args) => execFileSync(bin, args, opts)
  const json = (...args) => JSON.parse(cli(...args))
  const git = (...args) =>
    execFileSync(
      "/usr/bin/git",
      ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args],
      opts,
    )
  const commit = () => {
    git("add", ".")
    git("commit", "-qm", "Project inputs")
    return git("rev-parse", "HEAD").trim()
  }
  const dir = `src/${"a".repeat(90)}/${"b".repeat(80)}`
  const member = (n) => `${dir}/${String(n).padStart(4, "0")}`
  mkdirSync(join(cwd, dir), { recursive: true })
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  git("init", "-q", "--object-format=sha256", "-b", "main")
  const content = (n) => Buffer.alloc(8192, n % 256)
  const digest = createHash("sha256")
  for (let i = 0; i < 1024; i++) {
    const data = content(i)
    writeFileSync(join(cwd, member(i)), data)
    digest.update(data)
  }
  const expected = digest.digest("hex")
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"verify",label:"Verify",trees:["src"],
        script:r#"cat ${dir}/* | sha256sum | cut -d' ' -f1"# }
    plan.stages.push(ci.Stage { label:"First",tasks:[task] })
}`,
  )
  const definition = commit()
  const args = ["activate", "size", definition, "main", "--binary-tree", "src"]
  const plan = json(...args, "--plan").after
  const { activation } = json(...args, "--expect", plan.activation)
  if (authorize) authorize(activation)
  const check = ["check", "--changed", "--binary-tree", "src", "--plan"]
  assert.equal(json(...check).empty, true)
  git("update-index", "--assume-unchanged", member(0))
  writeFileSync(join(cwd, member(0)), content(1))
  assert.equal(json(...check).choices[0].reason, "input")
  git("update-index", "--no-assume-unchanged", member(0))
  git("add", member(0))
  const staged = ["check", "--staged", "--binary-tree", "src", "--plan"]
  const preview = json(...staged)
  assert.equal(preview.trees[0].paths.length, 1024)
  writeFileSync(join(cwd, member(0)), Buffer.alloc(8193))
  assert.equal(json(...staged).source, preview.source)
  git("add", member(0))
  assert.throws(() => cli(...staged), /workspace limits/)
  commit()
  assert.throws(() => cli("poll", "size"), /workspace limits/)
  writeFileSync(join(cwd, member(0)), content(0))
  writeFileSync(join(cwd, member(1024)), "")
  commit()
  assert.throws(() => cli("poll", "size"), /1024 entries/)
  rmSync(join(cwd, member(1024)))
  const tip = commit()
  const admission = json("poll", "size")
  const run = admission.receipt.run
  remember(run)
  assert.equal(admission.checkout.subject, tip)
  assert.equal(admission.inputs.length, 1024)
  rmSync(cwd, { recursive: true })
  mkdirSync(cwd)
  cli("supervise", "--once")
  const done = json("status", run)
  assert.equal(done.conclusion, "succeeded", JSON.stringify(done))
  assert.equal(cli("logs", done.jobs[0].attempt).trim(), expected)
  assert.deepEqual(native.byRun(run), [])
  const ctl = (...args) =>
    execFileSync(join(backend, "danube-controller"), args, { ...opts, cwd: env.DANUBE_STATE })
  const archive = join(home, "project-backup")
  const manifest = ctl("backup", archive).trim()
  const restored = join(home, "project-restored")
  mkdirSync(restored, { mode: 0o700 })
  const copy = { ...opts, cwd: restored, env: { ...env, DANUBE_STATE: restored } }
  execFileSync(join(backend, "danube-controller"), ["restore", archive, manifest], copy)
  execFileSync(join(backend, "danube-controller"), ["audit"], copy)
  assert.equal(execFileSync(bin, ["logs", done.jobs[0].attempt], copy).trim(), expected)
  console.log({ run, linked: Boolean(authorize), files: 1024, bytes: 8388608, digest: expected })
}

if (import.meta.main) {
  const home = mkdtempSync(join(tmpdir(), "danube-project-size-"))
  const backend = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
  const env = {
    HOME: home,
    TMPDIR: home,
    PATH: "/usr/bin",
    DANUBE_BACKEND: backend,
    DANUBE_EVALUATOR: join(backend, "danube-evaluate"),
    DANUBE_NATIVE_DIR: process.env.DANUBE_NATIVE_DIR,
    DANUBE_BLOOD_DIR: process.env.DANUBE_BLOOD_DIR,
    DANUBE_RUST_LIB: process.env.DANUBE_RUST_LIB,
    DANUBE_WASMTIME_LIB: process.env.DANUBE_WASMTIME_LIB,
    DANUBE_STATE: join(home, "state"),
    DANUBE_LOCAL_BUDGET: "build",
  }
  let run
  try {
    projectSize(home, env, (id) => (run = id))
  } finally {
    if (run) for (const id of native.byRun(run)) native.erase(id)
    rmSync(home, { recursive: true, force: true })
  }
}
