// Inspect a retained run. Never approve a preview, download or execute artifacts.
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
const prerequisites = ["native", "frontend", "danube", "danube-controller", "danube-evaluate", "danube-report"]
const ids = [...prerequisites, "browser", "package", "verify"]
assert.deepEqual(status.jobs.map((j) => j.id).sort(), ids.sort())
const jobs = new Map(status.jobs.map((j) => [j.id, j]))
for (const [id, job] of jobs) {
  assert.equal(job.outcome, "succeeded", id)
  assert.equal(job.tests.coverage, "complete", id)
  assert.deepEqual(job.tests.cases, [{ name: id, result: "passed" }])
  const expected = id === "package" ? [...prerequisites, "browser"] :
    id === "verify" ? ["package"] : id === "browser" ? ["frontend"] : []
  assert.deepEqual(job.dependencies.toSorted(), expected.sort(), id)
  const bound = timings.jobs.find((j) => j.job === id).steps.find((s) => s.phase === "bound" && s.attempt === job.attempt)
  assert.ok(bound.native.restricted_us > 0 && !bound.native.qemu_us && !bound.native.casket_us)
  assert.ok(job.artifact.bytes > 0)
}
const logs = (id) => cli("logs", jobs.get(id).attempt)
assert.match(logs("native"), /picked=([1-9]\d*) executed=\1 passed=\1 failed=0 skipped=0 refused=0/)
assert.match(logs("frontend"), /pass [1-9]\d*\s+.*fail 0/)
assert.match(logs("browser"), /[1-9]\d* layout checks, [1-9]\d* axe scans/)
assert.match(logs("verify"), /Start 2: CLI, controller, authorization and packaged viewer verified/)
assert.deepEqual(jobs.get("package").artifact, jobs.get("verify").artifact)
console.log({ run, source: status.source, verified: jobs.get("verify").artifact })
