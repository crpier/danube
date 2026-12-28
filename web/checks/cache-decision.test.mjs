import assert from "node:assert/strict"
import test from "node:test"
import { latestJobs, publishedChecks } from "../src/validation-values.ts"
import { graph, history, jobs, run } from "./dashboard-fixture.mjs"

test("cache reasons cannot override status or carry arbitrary data in any dashboard scope", () => {
  const row = history.items[1]
  for (const cache of [undefined, "inputs_changed", "reused", "pending", "skipped", "unknown", { run }]) {
    const expected = cache === undefined || cache === "inputs_changed"
    const stages = structuredClone(graph.stages)
    stages[0].nodes[0].cache = cache
    const past = { ...row, graph: { ...row.graph, stages } }
    assert.equal(latestJobs.safeParse({ run, jobs, graph: { ...graph, stages } }).success, expected)
    assert.equal(latestJobs.safeParse({ run, jobs, history: { items: [past], before: 0 } }).success, expected)
    const { subject, state, revision } = row.tip
    const { repository, pipeline } = graph.context
    const check = {
      subject,
      state,
      revision,
      run,
      graph: past.graph,
      started: row.started,
      finished: row.finished,
      pull: row.pull,
      number: row.number,
      jobs: jobs.map(({ status: { job, state, outcome } }) => ({ job, state, outcome })),
    }
    assert.equal(publishedChecks.safeParse({ repository, pipeline, checks: [check] }).success, expected)
  }
})
