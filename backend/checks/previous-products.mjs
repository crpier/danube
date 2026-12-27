import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

// Fork an offline dev-17 state before the suite opens. Use a real
// predecessor to consume a Git artifact and retain a new product while
// the second stage waits for a retry decision.
export function previousProducts({
  old,
  current,
  home,
  state,
  cwd,
  env,
  select,
  call,
  json,
  run,
  artifact,
}) {
  const fork = join(home, "products")
  cpSync(state, fork, { recursive: true })
  select(old, fork)
  env.DANUBE_LOCAL_BUDGET = "build"
  const entry = join(cwd, "danube/pipelines/products.blood")
  writeFileSync(
    entry,
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let copy = ci.Task { id:"copy",label:"Copy",artifact:"copy",
        mounts:[ci.materialize(ci.imported("api"),"in.bin")],
        script:r#"cat in.bin > "$DANUBE_ARTIFACT"
            echo extra >> "$DANUBE_ARTIFACT""# }
    let unit = ci.Task { id:"unit",label:"Test",retry:ci.manual_retry(300),
        mounts:[ci.materialize(ci.artifact(copy),"copy.bin")],
        script:r#"test -s copy.bin
            awk 'BEGIN { for (i=1;i<=128;i++) printf "%063d\\n",i }' >&2
            exit 9"# }
    plan.stages.push(ci.Stage { label:"Build",tasks:[copy] })
    plan.stages.push(ci.Stage { label:"Test",tasks:[unit] })
}`,
  )
  const args = ["check", "--pipeline", "products", "--import", "api", run, "pack", artifact, "--retain"]
  const failed = call("danube", args, 3)
  rmSync(entry)
  const id = /^Run: ([0-9a-f-]+)/m.exec(failed)[1]
  const status = () => json("status", id)
  const before = status()
  const [copy, unit] = before.jobs
  assert.equal(unit.state, "awaiting_retry")
  assert.notEqual(copy.artifact.digest, artifact)
  const { attempt, decision } = unit.failure
  const stderr = Array.from({ length: 128 }, (_, i) => String(i + 1).padStart(63, "0") + "\n").join("")
  const sealed = `danube-stderr-v1 ${id} unit ${attempt}\n${stderr}`
  const digest = createHash("sha256").update(sealed).digest("hex")
  const objects = join(fork, "objects")
  assert.equal(readFileSync(join(objects, digest), "utf8"), sealed)
  select(current, fork)
  const upgrade = (...flags) => call("danube-controller", ["upgrade", ...flags])
  const preview = JSON.parse(upgrade("--plan"))
  assert.equal(preview.active, 1)
  assert.equal(preview.first_retry.attempt, attempt)
  assert.deepEqual(preview.products, { imports: 1, shared: 0, reused_jobs: 0, produced: 1 })
  for (const [object, reason] of [
    [`artifacts/${artifact}`, /Unavailable imported or reused inputs/],
    [`artifacts/${copy.artifact.digest}`, /Invalid stored artifact/],
    [digest, /Missing or invalid diagnostic/],
  ]) {
    const path = join(objects, object)
    const saved = readFileSync(path)
    writeFileSync(path, saved.subarray(0, -1))
    for (const flags of [["--plan"], []]) {
      assert.match(call("danube-controller", ["upgrade", ...flags], 1), reason)
      const db = new DatabaseSync(join(fork, "danube.db"), { readOnly: true })
      assert.equal(db.prepare("SELECT format FROM installation").get().format, "danube-dev-17")
      db.close()
    }
    writeFileSync(path, saved)
  }
  assert.deepEqual(JSON.parse(upgrade("--plan")), preview)
  upgrade()
  assert.deepEqual(status(), before)
  assert.equal(call("danube", ["logs", attempt], 0), stderr.trim())
  call("danube", ["retry", id, "unit", attempt, String(decision)])
  call("danube", ["resume", id], 1)
  assert.equal(status().conclusion, "failed")
  assert.equal(status().jobs[0].attempt, copy.attempt)
  call("danube-controller", ["audit"])
  delete env.DANUBE_LOCAL_BUDGET
  select(old, state)
}
