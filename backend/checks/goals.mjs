// A dynamic first pass also declares two independently useful local goals.
// Both need the same input. A third consumer requires an ungranted file.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-goals-"))
const cwd = join(home, "repo")
const state = join(home, "state")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_NATIVE_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB"]) {
  env[name] = process.env[name]
}
const call = (args, refusal) => {
  const p = spawnSync(join(root, "danube"), args, { cwd, env, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, refusal ? 2 : 0, p.stderr)
  if (refusal) {
    assert.match(p.stderr, refusal)
    assert.equal(p.stdout, "")
  }
  return p.stdout
}
const json = (...args) => JSON.parse(call(args))
const sha = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const object = (id) => join(state, "objects", id)
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  const file = join(cwd, "version")
  writeFileSync(file, "v1")
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let read = ci.Task { id:"read",label:"Read",input:"version",script:r#"printf '%s' "$1""# }
    plan.stages.push(ci.Stage { label:"Shared",tasks:[read.clone()] })
    let deps = ci.inputs([ci.stdout(read)])
    plan.stages.push(ci.Stage { label:"Check",tasks:[
        ci.Task { id:"unit",label:"Unit",dependencies:deps.clone(),script:r#"test "$2" = v1"# },
        ci.Task { id:"extra",label:"Extra",dependencies:deps.clone(),input:"other",script:"false" },
        ci.Task { id:"lint",label:"Lint",dependencies:deps,script:r#"test "$2" = v1"# },
    ] })
    let _ = ci.value(mut plan,ci.stdout(read))?
    plan.stages.push(ci.Stage { label:"Later",tasks:[ci.Task { id:"later",label:"Later",script:"false" }] })
}`,
  )
  const goals = ["run", "lint", "unit", "--input", "version"]
  const other = ["check", "unit", "lint", "--input", "version"]
  const listed = json("tasks")
  assert.equal(listed.waiting, "read")
  assert.deepEqual(
    listed.tasks.map(({ id, files, dependencies }) => [id, files, dependencies]),
    [
      ["read", ["version"], []],
      ["unit", [], ["read"]],
      ["extra", ["other"], ["read"]],
      ["lint", [], ["read"]],
    ],
  )
  assert.equal(existsSync(state), false)
  const preview = json(...goals, "--plan")
  assert.deepEqual(preview.choices, [
    { job: "read", reason: "prerequisite", via: "unit" },
    { job: "unit", reason: "named" },
    { job: "extra", reason: "skipped" },
    { job: "lint", reason: "named" },
  ])
  assert.equal(preview.waiting, null)
  assert.deepEqual(json(...other, "--plan"), preview)
  call(["run", "unit", "lint", "--plan"], /not explicitly allowed: version/)
  call(["run", "unit", "later", "--plan"], /unknown task/)
  call(
    ["run", "unit", "lint", "read", "--input", "version", "--expect", preview.source],
    /differs from preview/,
  )
  const flags = ["--expect", preview.source, "--key", "pair", "--enqueue"]
  const receipt = json(...goals, ...flags)
  assert.deepEqual(json(...other, ...flags), receipt)
  const snap = JSON.parse(readFileSync(object(preview.source)))
  assert.equal(sha(snap), preview.source)
  assert.deepEqual(snap.goals, ["unit", "lint"])
  assert.deepEqual(snap.files, [{ name: "version", text: "v1" }])
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const command = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(receipt.run).command,
  )
  db.close()
  const send = (cmd) =>
    JSON.parse(
      execFileSync(join(root, "danube-controller"), ["stdio"], {
        env,
        cwd: state,
        input: JSON.stringify({ Commit: { 0: cmd } }),
      }),
    )
  assert.ok(send(command).Replayed)
  for (const change of ["omit", "reorder", "edit"]) {
    const changed = structuredClone(snap)
    const cmd = structuredClone(command)
    if (change === "omit") delete changed.goals
    if (change === "reorder") changed.goals.reverse()
    if (change === "edit") {
      const task = changed.plan.stages[1].tasks[1]
      task.script = "false"
      cmd.graph.stages[1].jobs[1].recipe = sha(task)
    }
    cmd.key = `queue-${change}`
    cmd.source = sha(changed)
    writeFileSync(object(cmd.source), JSON.stringify(changed), { mode: 0o600, flag: "wx" })
    assert.equal(send(cmd), "Conflict")
    rmSync(object(cmd.source))
  }
  writeFileSync(file, "v2")
  call([...goals, ...flags], /differs from preview/)
  call(["supervise", "--once"])
  const done = json("status", receipt.run)
  assert.equal(done.conclusion, "succeeded")
  assert.deepEqual(
    done.jobs.map((job) => job.id),
    ["read", "unit", "lint"],
  )
  assert.equal(done.revision, 10)
  assert.equal(json("doctor").controller.runs, 1)
  console.log(
    "Passed: shared named prerequisites, canonical preview, isolated admission, queued recovery and first-pass cutoff",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
