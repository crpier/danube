import { test } from "node:test"
import assert from "node:assert/strict"
import Ajv from "ajv/dist/2020.js"
import formats from "ajv-formats"
import schema from "../../spec/contracts/workspace.schema.json" with { type: "json" }
import { createDriver } from "../scenario/driver.ts"
import { clearFilters, decodeHistory, reader } from "../src/history.ts"
import { session, runView } from "../src/contracts.ts"
import { validate } from "../src/feed.ts"

const ajv = formats(new Ajv({ strict: true, strictRequired: false }))
ajv.compile(schema)
function wire(name, raw) {
  const check = ajv.getSchema(`${schema.$id}#/$defs/${name}`)
  assert(check(raw), ajv.errorsText(check.errors))
}
const all = { mine: false }
const store = { ...all, org: "o1", project: "store" }
const pipeline = { ...store, pipeline: "p1" }
const directory = (scope = all) => ({ kind: "directory", scope })
const runs = (filters = {}, scope = all) => ({
  kind: "runs",
  scope,
  filters: { ...clearFilters, ...filters },
  limit: 5,
})
const signal = new AbortController().signal
async function get(driver, q) {
  const source = driver.source
  const viewer = session.parse(await source.session(signal))
  const raw = await source.history(q, signal)
  wire(q.kind === "directory" ? "Directory" : "HistoryPage", raw)
  return decodeHistory(raw, q, viewer)
}
test("directory, personal and history projections agree with live detail at all nine positions", async () => {
  const d = createDriver()
  d.replay()
  for (let i = 0; i < 9; i++) {
    const data = await get(d, directory())
    const own = await get(d, directory({ mine: true }))
    const page = await get(d, runs({ term: "503" }))
    const [row] = page.items
    assert.equal(page.total, 1)
    assert.equal(row.id, "r184")
    assert.deepEqual((await get(d, runs({ term: "91BD7F2" }))).items, [row])
    assert.equal(own.registrations.length, 1)
    assert(own.registrations[0].active.every((r) => r.responsibility))
    assert.equal(own.attention.at(-1).run.id, "tax")
    assert.deepEqual(
      data.attention.map((a) => a.kind),
      i < 3 ? ["retry", "incident"] : i === 5 ? ["review", "incident"] : ["incident"],
    )
    const p = data.registrations[0]
    assert.equal(p.last.id, i === 8 ? "r184" : "ship")
    assert.deepEqual(
      [...p.active, ...p.recent].find((r) => r.id === row.id),
      row,
    )
    const sidebar = await d.source.read({ kind: "activity" }, signal)
    const live = sidebar.entities.find((r) => r.id === "p1")
    assert.equal(live.activeRuns, p.active.length)
    assert.equal(live.visibleRuns.find((r) => r.id === "r184").reason, row.state)
    assert.equal((await get(d, runs({ status: "failed" }, store))).items[0].id, "tax")
    d.advance()
  }
})
test("ambiguous numbers, deep links beyond the first page, branch comparison and never-run configuration", async () => {
  const d = createDriver()
  const ids = (await get(d, runs({ term: "#31" }))).items.map((r) => `${r.orgId}/${r.id}`)
  assert.deepEqual(ids, ["o2/r31", "o1/early"])
  const older = await get(d, runs({ term: "#31", day: "2026-11-18", actor: "Ben" }, pipeline))
  assert.equal(older.items.length, 1)
  const viewer = session.parse(await d.source.session(signal))
  for (const entry of (await get(d, runs({ status: "failed" }))).items.concat(older.items)) {
    const target = { kind: "run", org: entry.orgId, run: entry.id }
    const raw = await d.source.read(target, signal)
    wire("RunSnapshot", raw)
    validate(runView.parse(raw), target, viewer)
    assert.equal(raw.historical.commit, entry.commit)
    assert.equal(raw.number, entry.number)
    assert.equal((await d.source.read({ ...target, org: "o3" }, signal)).status, 404)
  }
  const [p] = (await get(d, directory(pipeline))).registrations
  const main = p.branches.find((b) => b.ref === "main")
  assert.equal(main.latest.id, "r184")
  assert.equal(main.last.id, "ship")
  const [soak] = (await get(d, directory({ ...store, pipeline: "p3" }))).registrations
  assert.equal(soak.last, null)
  assert.match(soak.configuration.unmatched, /manual starts/)
})
test("opaque paging keeps its snapshot across insertion, rejects filter reuse, expiry and scope changes", async () => {
  const d = createDriver()
  d.replay()
  const q = runs()
  const first = await get(d, q)
  const next = { ...q, snapshot: first.snapshot, after: first.next }
  assert.equal((await d.source.history({ ...next, scope: store }, signal)).status, 410)
  assert.equal(
    (await d.source.history({ ...next, filters: { ...q.filters, term: "Ana" } }, signal)).status,
    410,
  )
  d.advance()
  d.advance()
  const second = await get(d, next)
  const third = await get(d, { ...next, after: second.next })
  const items = [...first.items, ...second.items, ...third.items]
  assert.equal(first.total, 14)
  assert.equal(new Set(items.map((r) => r.id)).size, 14)
  assert.equal(third.next, null)
  assert.deepEqual((await get(d, { ...next, after: second.previous })).items, first.items)
  assert.equal((await get(d, q)).total, 15)
  d.expire()
  assert.equal((await d.source.history(next, signal)).status, 410)
  const fresh = await get(d, q)
  d.change("Status only")
  assert.equal(
    (await d.source.history({ ...q, snapshot: fresh.snapshot, after: fresh.next }, signal)).status,
    410,
  )
})
test("restricted search cannot match a hidden field or count a hidden row", async () => {
  const d = createDriver()
  for (const mode of ["Status only", "Observer", "Empty workspace"]) {
    d.change(mode)
    const data = await get(d, directory())
    const page = await get(d, runs())
    assert.equal(page.total, mode === "Status only" ? 2 : mode === "Observer" ? 1 : 0)
    assert.equal(data.attention.length, 0)
    assert.doesNotMatch(
      JSON.stringify([page, data]),
      /503|checkout|91bd7f2|diagnostic|actor|guide|Docs|retry|D7|startedAt|definition|responsibility|tax/,
    )
    for (const filters of [
      { term: "503" },
      { term: "checkout" },
      { term: "91bd7f2" },
      { term: "#31" },
      { ref: "main" },
      { actor: "Operator" },
      { day: "2026-12-20" },
    ]) {
      assert.equal((await get(d, runs(filters))).total, 0)
    }
    assert.equal((await d.source.read({ kind: "run", org: "o1", run: "tax" }, signal)).status, 404)
    assert.equal((await d.source.history(directory({ ...store, pipeline: "p3" }), signal)).status, 404)
  }
})
test("malformed results, mismatched registrations and out-of-scope pages fail closed", async () => {
  const d = createDriver()
  const viewer = session.parse(await d.source.session(signal))
  const page = await get(d, runs())
  for (const change of [
    { total: 0 },
    { previous: "skip" },
    { next: null },
    { items: [page.items[0], page.items[0]] },
    { items: [{ ...page.items[0], orgId: "o3" }] },
    { extra: "x".repeat(1048576) },
  ])
    assert.throws(() => decodeHistory({ ...page, ...change }, runs(), viewer))
  assert.throws(() => decodeHistory(page, runs({}, store), viewer))
  assert.throws(() => decodeHistory(page, runs({ term: "#184" }), viewer))
  assert.throws(() => decodeHistory(page, runs({}, { mine: true }), viewer))
  const data = await get(d, directory())
  data.attention[0].run.state = "failed"
  assert.throws(() => decodeHistory(data, directory(), viewer))
  const bad = await get(d, directory(pipeline))
  bad.registrations[0].branches[0].latest.ref = "wrong"
  assert.throws(() => decodeHistory(bad, directory(pipeline), viewer))
})
test("late queries cannot replace a later search, expired session or narrower viewer", async () => {
  const d = createDriver()
  const viewer = session.parse(await d.source.session(signal))
  const pending = []
  const source = {
    ...d.source,
    history: (q, s) => {
      const raw = d.source.history(q, s)
      return new Promise((resolve) => pending.push(() => resolve(raw)))
    },
  }
  const auth = new AbortController()
  const r = reader(source, viewer, auth.signal, () => auth.abort())
  const seen = []
  const read = (q) => r.load(q, (v) => seen.push(v))
  const old = read(runs())
  const latest = read(runs({ term: "#184" }))
  pending[1]()
  pending[0]()
  await Promise.all([old, latest])
  assert.equal(seen.length, 1)
  assert.equal(seen[0].total, 1)
  const later = read(directory())
  d.change("Status only")
  auth.abort()
  pending[2]()
  await later
  assert.equal(seen.length, 1)
  d.change("Signed out")
  let reset = 0
  await reader(d.source, viewer, signal, () => reset++).load(directory(), assert.fail)
  assert.equal(reset, 1)
})
