import { test } from "node:test"
import assert from "node:assert/strict"
import { createDriver } from "../scenario/driver.ts"
import { estimate } from "../scenario/timing.ts"
import { alignStages, placeStages, progress } from "../src/timing.ts"
import { session } from "../src/contracts.ts"
import { clearFilters, decodeHistory, stageTiming } from "../src/history.ts"

const query = {
  kind: "runs",
  scope: { org: "o1", pipeline: "p1", mine: false },
  filters: clearFilters,
  limit: 5,
}
async function page(d, q = query) {
  return decodeHistory(await d.source.history(q), q, session.parse(await d.source.session()))
}
test("medians prefer matching work and tolerate changes, small samples and outliers", () => {
  const sample = (seconds, profile = "80", pipeline = "p1", key = "shards") => ({
    seconds,
    profile,
    pipeline,
    key,
  })
  const predict = (...rows) => estimate(rows, "p1", "shards", "80")
  assert.equal(predict(sample(4, "80", "p2"), sample(1, "80", "p1", "different"), sample(0)), undefined)
  assert.deepEqual(predict(sample(63, "64"), sample(81)), { seconds: 72, samples: 2, match: "similar" })
  assert.deepEqual(predict(sample(80), sample(90), sample(11000), sample(30, "64")), {
    seconds: 90,
    samples: 3,
    match: "same",
  })
  assert.equal(predict(...Array.from({ length: 40 }, (_, i) => sample(i + 1))).seconds, 11)
})
test("elapsed time cannot complete a stage or estimate an idle wait", () => {
  const since = "2026-12-20T14:00:00Z",
    start = Date.parse(since)
  const t = { key: "build", state: "executing", since }
  assert.equal(progress(t, start).percent, undefined)
  assert.match(progress(t, start).text, /No estimate/)
  t.estimate = { seconds: 60, samples: 3, match: "same" }
  assert.equal(progress(t, start + 30000).percent, 50)
  assert.equal(progress(t, start + 60000).percent, 95)
  assert.equal(progress(t, start + 65000).text, "1m 5s · 5s over")
  for (const state of ["queued", "awaiting_retry", "awaiting_approval", "skipped", "reused", "succeeded"]) {
    assert(!stageTiming.safeParse({ ...t, state }).success)
    assert.equal(progress({ key: t.key, state }, start), undefined)
  }
  assert(!stageTiming.safeParse({ ...t, estimate: { ...t.estimate, samples: 0 } }).success)
})
test("new columns append, renamed keys stay aligned, repeated titles and reordered stages stay distinct", () => {
  const row = (...pairs) => ({
    stages: pairs.map(([key, label]) => ({ label, key, nodes: [] })),
  })
  const initial = alignStages({ items: [row(["a", "Setup"], ["b", "Tests"], ["d", "Publish"])] })
  const next = alignStages(
    { items: [row(["b", "Tests"], ["c", "Tests"], ["a", "Prepare"]), row(["a", "Setup"])] },
    initial,
  )
  assert.deepEqual(
    next.map((c) => [c.key, c.label]),
    [
      ["a", "Prepare"],
      ["b", "Tests"],
      ["d", "Publish"],
      ["c", "Tests"],
    ],
  )
  assert.deepEqual(alignStages({ items: [{}] }, next), next)
  const stages = row(["b", "Tests"], ["a", "Setup"], ["d", "Publish"]).stages
  const placed = placeStages(stages, initial)
  assert.deepEqual(
    placed.map((s) => s.index),
    [0, 1, 2],
  )
  assert.deepEqual(
    placed.map((s) => s.local),
    [true, true, false],
  )
})
test("graph, directory and comparison agree from discovery through retry, approval and dispatch", async () => {
  const d = createDriver()
  d.replay(true)
  for (let i = -3; i <= 8; i++) {
    const r = (await page(d)).items.find((v) => v.id === "r184")
    const detail = await d.source.read({ kind: "run", org: "o1", run: "r184" })
    assert.deepEqual(
      r.stages.map((s) => s.label),
      detail.stages.map((s) => s.label),
    )
    const members = r.stages[1].nodes
    assert.deepEqual(
      r.stages[2].nodes[0].needs,
      members.map((n) => n.timing.key),
    )
    const web = members.at(-1).timing
    const { stages, durationSeconds, ...summary } = r
    const [directory] = (await page(d, { kind: "directory", scope: query.scope })).registrations
    assert.deepEqual(
      [...directory.active, ...directory.recent].find((v) => v.id === r.id),
      summary,
    )
    if (i === -1) assert.equal(progress(web, d.source.now()).percent, 57)
    if (i === 2) assert.equal(web.seconds, 42)
    if (i === 4) assert.equal(progress(web, d.source.now()).percent, 0)
    if (i === 8) {
      assert.equal(r.durationSeconds, 420)
      assert.equal(web.seconds, 57)
      assert.equal(r.stages[2].nodes[0].timing.seconds, 110)
    }
    d.advance()
  }
  assert.equal(d.logReads, 0)
})
test("filtered estimates are independent of paging; a continued page freezes its clocks; scope reset clears history", async () => {
  const d = createDriver()
  const first = await page(d),
    stage = first.items[0].stages[1].nodes[1].timing
  assert.deepEqual(stage.estimate, { seconds: 109, samples: 3, match: "similar" })
  const filtered = await page(d, { ...query, filters: { ...clearFilters, term: "#190" } })
  assert.deepEqual(filtered.items[0], first.items[0])
  const second = await page(d, { ...query, after: first.next, snapshot: first.snapshot })
  d.progress()
  const old = await page(d, { ...query, after: second.previous, snapshot: second.snapshot })
  assert.equal(old.asOf, first.asOf)
  assert.equal(progress(stage, Date.parse(old.asOf)).percent, 2)
  assert.equal(progress(stage, d.source.now()).percent, 7)
  d.change("Status only")
  const restricted = await page(d)
  assert.equal(restricted.stageColumns, undefined)
  for (const row of restricted.items) assert(!row.stages && !row.startedAt && !row.durationSeconds)
})
test("duplicate keys, running clocks on completed work and impossible totals are refused", async () => {
  const d = createDriver(),
    raw = await d.source.history(query)
  const viewer = session.parse(await d.source.session())
  for (const corrupt of [
    (v) => v.stageColumns.push(v.stageColumns[0]),
    (v) => v.items[0].stages.push(v.items[0].stages[0]),
    (v) => (v.items[0].durationSeconds = 3),
    (v) => (v.items[2].durationSeconds = 1),
    (v) => (v.items[2].stages[1] = v.items[0].stages[1]),
    (v) => v.items[0].stages[1].nodes.push(v.items[0].stages[1].nodes[0]),
    (v) => v.items[2].stages[1].nodes[0].needs.push("web"),
    (v) => v.items[2].stages[1].nodes[0].needs.push("unknown"),
    (v) => (v.items[0].stages[1].nodes[0].timing.since = v.items[2].startedAt),
  ]) {
    const page = structuredClone(raw)
    corrupt(page)
    assert.throws(() => decodeHistory(page, query, viewer))
  }
})
test("parallel clocks advance independently; a peer finishing or waiting for retry does not stop or double-count work", async () => {
  const d = createDriver()
  const lanes = async (id, key) =>
    (await page(d)).items
      .find((r) => r.id === id)
      .stages.find((s) => s.key === key)
      .nodes.map((s) => s.timing)
  const [api, web] = await lanes("r190", "build")
  assert.equal(api.estimate.seconds, 74)
  assert.equal(web.estimate.seconds, 109)
  for (let i = 0; i < 16; i++) d.progress()
  assert.equal(progress(api, d.source.now()).text, "1m 23s · 9s over")
  assert.equal(progress(web, d.source.now()).text, "1m 23s / ~1m 49s")
  assert.equal((await page(d)).items[0].durationSeconds, undefined)
  d.replay(true)
  d.advance()
  d.advance()
  const [a, b] = await lanes("r184", "build")
  assert.equal(a.seconds, 32)
  assert.equal(progress(b, d.source.now()).text, "32s / ~56s")
  d.advance()
  const [passed, waiting] = await lanes("r184", "build")
  assert.deepEqual(passed, a)
  assert.equal(waiting.state, "awaiting_retry")
  assert.equal(waiting.seconds, 42)
})
