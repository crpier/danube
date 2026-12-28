// Inspect a retained run. Never approve a preview, download or execute artifacts.
import { isDeepStrictEqual } from "node:util"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { join } from "node:path"

const run = process.argv[2]
assert.match(run ?? "", /^[a-f0-9-]{36}$/, "Expected a retained run ID")
const cli = (...args) => execFileSync(join(process.env.DANUBE_BACKEND, "danube"), args, { encoding: "utf8" })
const status = JSON.parse(cli("status", run))
assert.equal(status.run, run)
assert.equal(status.retained, true)
assert.equal(status.conclusion, "succeeded")
assert.equal(status.image, "82fd393519955f029895df9abc89a28877aed9ec3d444436b5e375eef92ea61e")
const timings = JSON.parse(cli("timings", run))
assert.equal(timings.run, run)
assert.equal(timings.terminal, true)
assert.equal(timings.clock_regressed ?? false, false)
// Only opt in explicitly to checking a selective child. Never let a linked
// run with borrowed evidence satisfy the normal all-executed assertion.
const parentId = process.argv[3]
const selected = process.argv[4]
const hosted = process.argv[5] === "--hosted"
const incremental = ["--frontend-change", "--backend-change", "--controller-change", "--outside-inputs"].includes(selected)
if (hosted) assert.ok(incremental && !status.parent && status.borrowed_from && status.checkout && status.worker)
else assert.equal(status.borrowed_from, undefined)
if (incremental) assert.ok(parentId)
let parent
if (parentId !== undefined) {
  assert.match(parentId, /^[a-f0-9-]{36}$/)
  assert.equal(hosted ? status.borrowed_from : status.parent, parentId)
  parent = JSON.parse(cli("status", parentId))
  assert.equal(parent.run, parentId)
  assert.ok(["succeeded", "failed"].includes(parent.conclusion))
  if (incremental) {
    assert.notEqual(parent.source, status.source)
    if (hosted) {
      assert.equal(parent.borrowed_from, undefined)
      assert.notEqual(parent.checkout.subject, status.checkout.subject)
      assert.deepEqual({ ...parent.checkout, subject: status.checkout.subject }, status.checkout)
    }
    assert.equal(parent.conclusion, "succeeded")
    assert(!parent.parent && parent.jobs.every(job => job.attempt && !job.reused_attempt))
  } else assert.equal(parent.source, status.source)
  assert.equal(parent.image, status.image)
  assert.equal(parent.worker, status.worker)
}
const prerequisites = ["native", "frontend", "danube", "danube-controller", "danube-evaluate", "danube-report"]
const ids = [...prerequisites, "browser", "package", "verify"]
assert.deepEqual(status.jobs.map((j) => j.id).sort(), ids.sort())
const reuse = new Map()
if (parent) {
  assert.ok(incremental || ids.includes(selected))
  assert.deepEqual(parent.jobs.map((j) => j.id).sort(), ids)
  // Derive hits from the change fixture and exact producer outputs,
  // never from the consumer status or a planner response.
  for (const id of [...prerequisites, "browser", "package"]) {
    const old = parent.jobs.find((j) => j.id === id)
    const rebuild = selected === "--frontend-change" ? id === "frontend" || id === "package" :
      selected === "--controller-change" ? id === "native" || id === "danube-controller" :
      selected === "--backend-change" ? prerequisites.includes(id) && id !== "frontend" : id === selected
    if (!rebuild && old.outcome === "succeeded" && old.attempt && old.dependencies.every((dep) => {
      if (reuse.has(dep)) return true
      const prior = parent.jobs.find(j => j.id === dep)
      const current = status.jobs.find(j => j.id === dep)
      return incremental && isDeepStrictEqual(prior.artifact, current.artifact) && isDeepStrictEqual(prior.tests, current.tests)
    }))
      reuse.set(id, old)
  }
  assert.ok(reuse.size > 0)
}
const jobs = new Map(status.jobs.map((j) => [j.id, j]))
for (const [id, job] of jobs) {
  assert.equal(job.outcome, "succeeded", id)
  assert.equal(job.tests.coverage, "complete", id)
  assert.deepEqual(job.tests.cases, [{ name: id, result: "passed" }])
  const expected = id === "package" ? [...prerequisites, "browser"] :
    id === "verify" ? ["package"] : id === "browser" ? ["frontend"] : []
  assert.deepEqual(job.dependencies.toSorted(), expected.sort(), id)
  const steps = timings.jobs.find((j) => j.job === id).steps
  if (reuse.has(id)) {
    const old = reuse.get(id)
    assert.equal(old.outcome, "succeeded")
    assert.ok(old.attempt)
    assert.equal(job.reused_attempt, old.attempt)
    assert.equal(job.attempt, null)
    assert.equal(job.logs, false)
    assert.deepEqual(job.artifact, old.artifact)
    assert.deepEqual(job.tests, old.tests)
    const late = job.dependencies.some(dep => !reuse.has(dep) || timings.jobs.find(j => j.job === dep).steps.length > 1)
    assert.deepEqual(steps.map((s) => s.phase), late ? ["waiting", "reused"] : ["reused"])
  } else {
    assert.ok(job.attempt && !job.reused_attempt)
    if (parent) assert.notEqual(job.attempt, parent.jobs.find((j) => j.id === id).attempt)
    const bound = steps.find((s) => s.phase === "bound" && s.attempt === job.attempt)
    assert.ok(bound.native.restricted_us > 0 && !bound.native.qemu_us && !bound.native.casket_us)
  }
  assert.ok(job.artifact.bytes > 0)
}
const logs = (id) => cli("logs", jobs.get(id).attempt ?? jobs.get(id).reused_attempt)
assert.match(logs("native"), /picked=([1-9]\d*) executed=\1 passed=\1 failed=0 skipped=0 refused=0/)
assert.match(logs("frontend"), /pass [1-9]\d*\s+.*fail 0/)
assert.match(logs("browser"), /[1-9]\d* layout checks, [1-9]\d* axe scans/)
assert.match(logs("verify"), /Start 2: CLI, controller, authorization and packaged viewer verified/)
assert.deepEqual(jobs.get("package").artifact, jobs.get("verify").artifact)
console.log({ run, elapsed_ms: timings.elapsed_ms, reused: [...reuse.keys()],
  source: status.source, verified: jobs.get("verify").artifact })
