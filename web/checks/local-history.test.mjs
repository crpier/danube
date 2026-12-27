import assert from "node:assert/strict"
import { test } from "node:test"
import { activityView, frame } from "../src/contracts.ts"
import { apply, validate } from "../src/feed.ts"
import { clearFilters, decodeHistory } from "../src/history.ts"
import { activity, activityChange, localHistory, recent } from "../src/local-history.ts"

const viewer = { organizations: [{ id: "local" }] }
const target = { kind: "activity" }
const summary = (number, pipelineId) => ({
  id: `run-${number}`,
  number,
  pipelineId,
  state: "active",
})

test("local sidebar replaces dropped registrations and keeps trials separate from checks", () => {
  const first = activityView.parse(activity({ revision: 1, active: 0, runs: [] }))
  const replace = (previous, next) => {
    const change = activityChange(previous.revision, previous.window.order, activity(next))
    const result = apply(previous, frame.parse(change))
    validate(result, target, viewer)
    return result
  }
  const runs = [
    summary(3, "trial.river.verify"),
    summary(2, "git.verify"),
    summary(1, "two-services"),
  ]
  const mixed = replace(first, { revision: 4, active: 3, runs })
  assert.deepEqual(mixed.window.order, runs.map((r) => r.pipelineId))
  const newer = replace(mixed, {
    revision: 40,
    active: 35,
    runs: Array.from({ length: 32 }, (_, i) => summary(35 - i, "git.verify")),
  })
  assert.deepEqual(newer.window.order, ["git.verify"])
  assert.equal(newer.entities.length, 2)
  assert.equal(newer.entities[0].activeRuns, 35)
  assert.equal(newer.entities[1].activeRuns, 32)
  assert.equal(newer.entities[1].visibleRuns.length, 10)
  for (const id of ["git.", "git.unknown.name", "trial.verify", "total"])
    assert.throws(() => activity({ revision: 2, active: 1, runs: [summary(1, id)] }))
})

function run(number, pipelineId, ref, seconds) {
  const id = `run-${number}`
  const start = "2024-01-01T12:00:00Z"
  const finished = !!seconds
  const result = finished ? { state: "finished", conclusion: "succeeded" } : {}
  return {
    runId: id,
    number,
    cursor: `${id}.2`,
    revision: 2,
    about: {
      projectId: "local",
      pipelineId,
      definition: "v1",
      trigger: "rerun",
      sourceRevision: "same",
      ref,
      startedAt: start,
    },
    stages: [{ label: "Test", nodes: [{ id: "test", needs: [] }] }],
    entities: [
      { kind: "run", id, state: "active", sourceCheck: finished ? "passed" : "pending", ...result },
      { kind: "job", id: "test", label: "Test", attempts: ["attempt"], state: "executing", ...result },
      {
        kind: "attempt",
        id: "attempt",
        number: 1,
        state: finished ? "finished" : "running",
        outcome: finished ? "succeeded" : undefined,
        inspection: {
          jobId: "test",
          input: "same",
          image: "image",
          worker: "local",
          startedAt: start,
          finishedAt: finished ? new Date(Date.parse(start) + seconds * 1000).toISOString() : undefined,
          outputReceipts: [],
          services: [],
          tests: [],
          readLogs: false,
          coverage: "missing",
        },
      },
    ],
  }
}

test("local history scopes refs, actor attribution, filters and estimates to the recorded pipeline", () => {
  const data = recent.parse({
    revision: 9,
    active: 1,
    runs: [
      run(4, "git.verify", "main"),
      run(3, "trial.river.verify", "main", 90),
      run(2, "git.verify", "feature", 6),
      run(1, "two-services", "local", 40),
    ],
  })
  const history = localHistory()
  const read = (q) => decodeHistory(history(q, data), q, viewer)
  const scope = { org: "local", pipeline: "git.verify", mine: false }
  const q = { kind: "runs", scope, filters: clearFilters, limit: 5 }
  const { registrations } = read({ kind: "directory", scope })
  assert.equal(registrations.length, 1)
  assert.deepEqual(registrations[0].branches.map((b) => b.ref), ["main", "feature"])
  assert.equal(registrations[0].last, null)
  const page = read(q)
  assert.deepEqual(page.items.map((r) => r.number), [4, 2])
  assert.equal(page.items[0].responsibility, undefined)
  assert.deepEqual(page.items[0].stages[0].nodes[0].timing.estimate, {
    seconds: 6,
    samples: 1,
    match: "same",
  })
  assert.equal(read({ ...q, filters: { ...clearFilters, ref: "feature" } }).total, 1)
  assert.equal(read({ ...q, scope: { mine: true } }).items[0].number, 1)
  assert.equal(history({ kind: "directory", scope: { ...scope, pipeline: "git.absent" } }, data).status, 404)
})
