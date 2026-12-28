// Run after a fresh independent check. A prediction must not suppress a job,
// and a matching input with a divergent product is a failed experiment.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { readFileSync } from "node:fs"

const [file, run] = process.argv.slice(2)
const preview = JSON.parse(readFileSync(file, "utf8"))
const { before, after, jobs } = preview.comparison
assert.equal(preview.source, after)
assert.match(after, /^[a-f0-9]{64}$/)
for (const id of [before, run]) assert.match(id, /^[a-f0-9-]{36}$/)
assert.notEqual(before, run)
const cli = (...args) => JSON.parse(execFileSync(join(process.env.DANUBE_BACKEND, "danube"), args, { encoding: "utf8" }))
const actual = cli("compare-inputs", before, run)
const status = cli("status", run)
const timing = cli("timings", run)
assert.equal(status.source, after)
assert.equal(status.conclusion, "succeeded")
assert.equal(actual.before, before)
assert.equal(actual.after, run)
assert.equal(timing.run, run)
assert.equal(timing.terminal, true)
assert(!timing.clock_regressed)
assert.deepEqual(actual.jobs.map(r => r.job), jobs.map(r => r.job))
assert.deepEqual(status.jobs.map(r => r.id), jobs.map(r => r.job))
assert.equal(jobs.find(r => r.job === "verify")?.reason, "always_execute")
assert.deepEqual(timing.jobs.map(r => r.job), jobs.map(r => r.job))
const matches = []
let matchedAttemptMs = 0
for (const [i, row] of actual.jobs.entries()) {
  const { job, reason } = row
  const steps = timing.jobs[i].steps
  assert(steps.some(s => s.phase === "bound"), `${job} did not execute`)
  assert(!steps.some(s => s.phase === "reused"))
  assert.notEqual(reason, "output_changed", `Divergent output: ${job}`)
  if (jobs[i].reason === "await_producer") {
    assert.equal(jobs[i].before, row.before)
    assert.equal(jobs[i].after, "")
    assert(["workspace", "dependency", "context", "match"].includes(reason))
  } else assert.deepEqual(row, jobs[i])
  if (reason !== "match") continue
  assert.match(row.before, /^[a-f0-9]{64}$/)
  assert.equal(row.before, row.after)
  matches.push(job)
  for (const step of steps) {
    if (!["assigned", "bound"].includes(step.phase)) continue
    assert(Number.isSafeInteger(step.elapsed_ms) && step.elapsed_ms >= 0)
    matchedAttemptMs += step.elapsed_ms
  }
}
// Do not interpret summed attempt times as elapsed savings on parallel workers.
console.log(JSON.stringify({ run, matches, matchedAttemptMs, elapsedMs: timing.elapsed_ms }))

// Optional third run: the incremental child of BEFORE on the same input as
// the cold control. Compare actual results, not just predicted cache keys.
const childId = process.argv[4]
if (childId !== undefined) {
  assert.match(childId, /^[a-f0-9-]{36}$/)
  assert.notEqual(childId, run)
  assert.ok(!status.parent && !status.borrowed_from)
  const child = cli("status", childId)
  assert.equal(child.parent, before)
  assert.equal(child.source, after)
  assert.equal(child.conclusion, "succeeded")
  const outputs = result => result.jobs.map(({ id, artifact, tests, outcome }) => ({ id, artifact, tests, outcome }))
  assert.deepEqual(outputs(child), outputs(status))
  const reused = child.jobs.filter(job => job.reused_attempt).map(job => job.id)
  assert.ok(reused.length > 0 && reused.every(id => matches.includes(id)))
  console.log(JSON.stringify({ childId, reused, identicalJobs: child.jobs.length }))
}
