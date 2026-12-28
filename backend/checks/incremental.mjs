// Run with a developer kit and workspace-0.0.23. Disposable commits,
// no provider, no real installation, no network or other worker routes.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const home = mkdtempSync(join(tmpdir(), "danube-incremental-"))
const cwd = join(home, "repo")
const state = join(home, "state")
const env = { HOME: home, TMPDIR: home, PATH: "/usr/bin", GIT_CONFIG_NOSYSTEM: "1", DANUBE_STATE: state,
  DANUBE_LOCAL_BUDGET: "bulk-build", DANUBE_IMAGE: "82fd393519955f029895df9abc89a28877aed9ec3d444436b5e375eef92ea61e" }
for (const name of ["DANUBE_BACKEND", "DANUBE_NATIVE_DIR", "DANUBE_WASMTIME_LIB", "DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB"]) {
  assert(process.env[name]?.startsWith("/"), name)
  env[name] = process.env[name]
}
const bin = join(env.DANUBE_BACKEND, "danube")
env.DANUBE_EVALUATOR = join(env.DANUBE_BACKEND, "danube-evaluate")
const git = (...args) => execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=test@example.test", ...args], { cwd, env, encoding: "utf8" }).trim()
const cli = (...args) => execFileSync(bin, args, { cwd, env, encoding: "utf8" })
const controller = (action, input) => execFileSync(bin + "-controller", [action], { cwd: state, env, input, encoding: "utf8" })
function capture(value) {
  writeFileSync(join(cwd, "ui/value"), value)
  git("add", ".")
  git("commit", "-qm", value)
  const args = ["check", "--commit", git("rev-parse", "HEAD"), "--project-trees", "ui", "core"]
  const plan = JSON.parse(cli(...args, "--plan"))
  assert.deepEqual(plan.choices.map(j => j.job), ["core", "ui", "bundle", "verify"])
  assert.deepEqual(plan.trees.map(t => t.root).sort(), ["core", "ui"])
  assert.equal(plan.image, env.DANUBE_IMAGE)
  return [...args, "--retain", "--expect", plan.source]
}
function run(args) {
  const result = spawnSync(bin, args, { cwd, env, encoding: "utf8" })
  const reply = result.stderr + result.stdout
  assert.equal(result.status, 0, reply)
  const id = /^Run: ([a-f0-9-]{36})$/m.exec(reply)?.[1]
  assert(id, reply)
  const status = JSON.parse(cli("status", id))
  assert.equal(status.conclusion, "succeeded")
  return status
}
try {
  for (const dir of [state, join(cwd, "danube/pipelines"), join(cwd, "ui"), join(cwd, "core")])
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  controller("bootstrap")
  git("init", "-q", "-b", "main")
  writeFileSync(join(cwd, "core/value"), "core")
  writeFileSync(join(cwd, "danube/pipelines/check.blood"), `namespace pipeline
priv fn build(id: str) -> ci.Task {
    ci.Task { id:id.clone(),label:id.clone(),runtime:.Some(.Workspace0023),stdout:ci.log_only(),
        trees:[id.clone()],script:"true",artifact:id.clone(),reuse:ci.reusable() }
}
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let core = build("core")
    core.script = r#"cat core/value > "$DANUBE_ARTIFACT""#
    let ui = build("ui")
    ui.script = r#"cat ui/value > "$DANUBE_ARTIFACT""#
    let bundle = build("bundle")
    bundle.trees = ["core"]
    bundle.mounts = [ci.materialize(ci.artifact(core),"a"),ci.materialize(ci.artifact(ui),"b")]
    bundle.script = r#"cat a b > "$DANUBE_ARTIFACT""#
    let verify = build("verify")
    verify.trees = ["core"]
    verify.reuse = .None
    verify.mounts = [ci.materialize(ci.artifact(bundle),"payload")]
    verify.script = r#"cat payload > "$DANUBE_ARTIFACT""#
    plan.stages.push(ci.Stage { label:"Build",tasks:[core,ui] })
    plan.stages.push(ci.Stage { label:"Package",tasks:[bundle] })
    plan.stages.push(ci.Stage { label:"Verify",tasks:[verify] })
}
`)
  const parent = run(capture("one"))
  const next = capture("two")
  const child = run([...next, "--reuse-from", parent.run])
  assert.notEqual(child.source, parent.source)
  assert.equal(child.parent, parent.run)
  assert.equal(child.jobs[0].reused_attempt, parent.jobs[0].attempt)
  assert.equal(child.jobs[0].attempt, null)
  for (let i = 1; i < 4; i++) {
    assert(child.jobs[i].attempt && !child.jobs[i].reused_attempt)
    assert.notEqual(child.jobs[i].artifact.digest, parent.jobs[i].artifact.digest)
  }
  assert.deepEqual(child.jobs[2].artifact, child.jobs[3].artifact)
  assert.deepEqual(JSON.parse(cli("status", parent.run)), parent)
  controller("audit")
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const admission = JSON.parse(db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(child.run).command)
  db.close()
  const submit = command => JSON.parse(controller("stdio", JSON.stringify({ Commit: { 0: command } })))
  assert.deepEqual(admission.refresh, { origin:parent.source, target:child.source, changed:["ui"] })
  assert.equal(submit(admission).Replayed[0].run, child.run)
  const request = { ...admission, key:"different" }
  for (const edit of [{ changed:[] }, { changed:["core"] }, { origin:"c".repeat(64) }]) {
    assert.equal(submit({ ...request, refresh:{ ...request.refresh, ...edit } }), "Conflict")
  }
  const wrongTarget = { ...request, refresh:{ ...request.refresh, target:"a".repeat(64) } }
  const invalid = spawnSync(bin + "-controller", ["stdio"], { cwd:state, env, encoding:"utf8",
    input:JSON.stringify({ Commit:{ 0:wrongTarget } }) })
  assert.equal(invalid.status, 2)
  assert.match(invalid.stderr, /Invalid local controller request/)
  const ordinary = { ...request }
  delete ordinary.refresh
  assert.equal(submit(ordinary), "Conflict")
  assert.equal(submit({ ...request, parent:child.run, revision:child.revision }), "Conflict")
  const queue = [...next.filter(arg => arg !== "--retain"), "--enqueue", "--reuse-from", parent.run, "--key", "again"]
  const receipt = JSON.parse(cli(...queue))
  assert.deepEqual(JSON.parse(cli(...queue)), receipt)
  const assign = { kind:"assign", key:"try", run:receipt.run, job:"ui", revision:1 }
  for (const name of [parent.source, child.source, join("artifacts", parent.jobs[0].artifact.digest)]) {
    const path = join(state, "objects", name)
    const bytes = readFileSync(path)
    try {
      writeFileSync(path, "bad")
      assert.equal(submit(request), "Conflict")
      assert.equal(submit(assign), "Conflict")
      assert.equal(submit(admission).Replayed[0].run, child.run)
    } finally { writeFileSync(path, bytes) }
  }
  assert.equal(JSON.parse(cli("runs")).runs.length, 3)
  writeFileSync(join(cwd, "ui/value"), "not captured")
  cli("supervise", "--once")
  const done = JSON.parse(cli("status", receipt.run))
  assert.equal(done.conclusion, "succeeded")
  assert.equal(done.jobs[0].reused_attempt, parent.jobs[0].attempt)
  assert.deepEqual(done.jobs[3].artifact, child.jobs[3].artifact)
  controller("audit")
  // Change a declared tree but restore the exact product bytes. UI must run;
  // the bundle cannot hit until its direct producer has really finished.
  writeFileSync(join(cwd, "ui/note"), "not consumed")
  const stable = capture("one")
  const same = run([...stable, "--reuse-from", parent.run])
  assert.ok(same.jobs[1].attempt && same.jobs[1].attempt !== parent.jobs[1].attempt)
  assert.equal(same.jobs[2].reused_attempt, parent.jobs[2].attempt)
  assert.equal(same.jobs[2].attempt, null)
  assert.ok(same.jobs[3].attempt && !same.jobs[3].reused_attempt)
  assert.deepEqual(same.jobs[3].artifact, parent.jobs[3].artifact)
  const timing = JSON.parse(cli("timings", same.run))
  assert.deepEqual(timing.jobs[2].steps.map(step => step.phase), ["waiting", "reused"])
  assert.equal(timing.jobs[2].steps[1].from, timing.jobs[1].steps.at(-1).from)
  const journal = new DatabaseSync(join(state, "danube.db"))
  const row = journal.prepare("SELECT command FROM transitions WHERE run=? AND revision=?").get(same.run, timing.jobs[2].steps[1].from)
  const recorded = JSON.parse(row.command)
  assert.deepEqual(recorded.outputs, ["bundle"])
  assert.equal(submit(recorded.request).Replayed[0].run, same.run)
  const rewrite = journal.prepare("UPDATE transitions SET command=? WHERE run=? AND revision=?")
  for (const invalid of [recorded.request, { ...recorded, outputs:["verify"] }]) {
    rewrite.run(JSON.stringify(invalid), same.run, timing.jobs[2].steps[1].from)
    try {
      assert.equal(spawnSync(bin + "-controller", ["audit"], { cwd:state, env }).status, 1)
    } finally { rewrite.run(row.command, same.run, timing.jobs[2].steps[1].from) }
  }
  journal.close()
  controller("audit")
  console.log("Incremental checks: changed products, output hits, replay, refusals, tamper checks and audit passed")
} finally { rmSync(home, { recursive: true, force: true }) }
