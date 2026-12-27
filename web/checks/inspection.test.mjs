import { test } from "node:test"
import assert from "node:assert/strict"
import Ajv from "ajv/dist/2020.js"
import formats from "ajv-formats"
import schema from "../../spec/contracts/workspace.schema.json" with { type: "json" }
import workspace from "../../examples/clients/workspace.json" with { type: "json" }
import { createDriver } from "../scenario/driver.ts"
import { suite } from "../scenario/inspection.ts"
import { frame, session, runView, activityView } from "../src/contracts.ts"
import { apply, subscribe, validate } from "../src/feed.ts"
import { decodePage, openLogs } from "../src/logs.ts"

const ajv = formats(new Ajv({ strict: true, strictRequired: false }))
ajv.compile(schema)
function wire(name, raw) {
  const check = ajv.getSchema(`${schema.$id}#/$defs/${name}`)
  assert(check(raw), ajv.errorsText(check.errors))
}
const viewer = session.parse(workspace.session)
const detail = { kind: "run", org: "o1", run: "r184" }
const job = { org: "o1", run: "r184", job: "jw", attempt: "aw1", service: null }
const settle = () => new Promise((r) => setImmediate(r))

test("discovery publishes nodes and edges together, with no future failure or log read", async () => {
  const d = createDriver()
  d.replay(true)
  const { source } = d
  const live = new Map()
  const controller = new AbortController()
  const targets = [detail, { kind: "activity" }]
  const changes = []
  const recorded = {
    ...source,
    follow(t, c, s, send) {
      source.follow(t, c, s, (raw) => {
        if (raw.type !== "view.current") changes.push(raw)
        send(raw)
      })
    },
  }
  for (const t of targets)
    subscribe(t, {
      source: recorded,
      viewer,
      signal: controller.signal,
      reset: assert.fail,
      publish: (v) => live.set(t, v),
    })
  await settle()
  for (let n = 14; n <= 17; n++) {
    if (n > 14) d.advance()
    for (const t of targets) {
      const raw = await source.read(t)
      wire(t === detail ? "RunSnapshot" : "ActivitySnapshot", raw)
      const state = live.get(t)
      assert.equal(state.status, "Live")
      assert.deepEqual(state.view, (t === detail ? runView : activityView).parse(raw))
      if (n < 17) assert.doesNotMatch(JSON.stringify(raw), /503|retry|checkout.spec/)
    }
    const v = live.get(detail).view
    assert.equal(v.cursor, `op${n}`)
    assert.deepEqual(
      v.stages[1].nodes.map((e) => e.id),
      n === 14 ? ["gb"] : ["ja", "jw"],
    )
    const diagnosis = await source.diagnosis("o1", "r184")
    if (n < 17) assert.deepEqual(diagnosis, workspace.hidden)
    else wire("Diagnosis", diagnosis)
  }
  assert.equal(changes.length, 6)
  for (const packet of changes) wire("Change", packet)
  assert.equal(d.logReads, 0)
  controller.abort()
})
test("the larger suite recording bounds concurrent members at ten", () => {
  const raw = suite(false, 80)
  wire("RunSnapshot", raw)
  const v = runView.parse(raw)
  validate(v, { ...detail, run: "r190" }, viewer)
  assert.equal(v.entities.filter((e) => e.state === "executing").length, 10)
})
test("rejecting a new batch keeps the accepted 80 members and the same dependency graph", async () => {
  const d = createDriver(),
    target = { ...detail, run: "r190" }
  const before = runView.parse(await d.source.read(target))
  const original = structuredClone(before)
  validate(before, target, viewer)
  assert.equal(before.entities.filter((e) => e.kind === "group")[0].members.length, 80)
  let change
  d.source.follow(target, before.cursor, new AbortController().signal, (p) => {
    if (p.type === "run.changed") change = p
  })
  d.rejectExpansion()
  wire("Change", change)
  const after = apply(before, frame.parse(change))
  const raw = await d.source.read(target)
  wire("RunSnapshot", raw)
  assert.deepEqual(after, runView.parse(raw))
  assert.equal(before.stages, after.stages)
  assert.deepEqual(after.entities, before.entities)
  for (const bad of [
    { upsert: [before.entities[1]] },
    { stages: before.stages },
    { rejectedExpansion: { ...change.rejectedExpansion, inputRevision: 5 } },
  ])
    assert.throws(() => apply(before, frame.parse({ ...change, ...bad })))
  assert.deepEqual(before, original)
})
test("wrong graph, job, attempt, report and record identities cannot be spliced into a run", async () => {
  const d = createDriver()
  const raw = await d.source.read(detail)
  for (const change of [
    (v) => v.stages[1].nodes.pop(),
    (v) => v.stages[2].nodes[0].needs.push("gp"),
    (v) => (v.entities.find((e) => e.id === "ja").attempts = ["aw1"]),
    (v) => (v.entities.find((e) => e.id === "aw1").inspection.jobId = "ja"),
    (v) => (v.entities.find((e) => e.id === "aw1").inspection.tests[0].attemptId = "aw2"),
    (v) =>
      v.entities
        .find((e) => e.id === "aw1")
        .inspection.tests.push(v.entities.find((e) => e.id === "aw1").inspection.tests[0]),
    (v) => (v.entities.find((e) => e.id === "aw1").inspection.finishedAt = "2026-12-19T13:00:00Z"),
  ]) {
    const v = structuredClone(raw)
    change(v)
    assert.throws(() => validate(runView.parse(v), detail, viewer))
  }
  const q = { ...job, around: "l2" },
    page = await d.source.logs(q)
  wire("LogPage", page)
  assert.equal(decodePage(page, q).records.at(-1).id, "l2")
  for (const invalid of [
    { attemptId: "aw2" },
    { service: "checkout" },
    { records: [page.records[0]] },
    { records: [...page.records, page.records[1]] },
    { next: page.after },
  ]) {
    assert.throws(() => decodePage({ ...page, ...invalid }, q))
  }
  assert.throws(() => decodePage(page, { ...job, after: "another" }))
  const service = await d.source.logs({ ...job, service: "checkout", tail: true })
  wire("LogPage", service)
  assert.match(service.records.at(-1).text, /\nUpstream/)
  assert.deepEqual(
    await d.source.logs({ ...job, service: "checkout", after: page.next }),
    workspace.expired,
  )
  for (const wrong of [
    { attempt: "aw2" },
    { org: "o2" },
    { job: "ja" },
    { run: "r190" },
    { service: "unknown" },
    { around: "absent" },
  ]) {
    assert.deepEqual(await d.source.logs({ ...q, ...wrong }), workspace.hidden)
  }
  for (const mode of ["Observer", "Status only", "Empty workspace", "Signed out"]) {
    d.change(mode)
    assert.deepEqual(await d.source.logs(q), workspace.hidden)
  }
})
test("pause discards new bytes and resumes by cursor; a gap leaves the run verdict alone", async () => {
  for (const gap of [false, true]) {
    const d = createDriver()
    d.replay(true)
    d.advance()
    d.advance()
    let view
    const reader = openLogs(d.source, job, new AbortController().signal, assert.fail, (s) => (view = s))
    await settle()
    assert.equal(d.output.active, 1)
    assert.equal(view.page.records.at(-1).id, "l1")
    reader.toggle()
    d.advance()
    assert.equal(view.pending, true)
    assert.equal(d.output.active, 0)
    assert.doesNotMatch(JSON.stringify(view), /503/)
    if (gap) d.output.expire()
    reader.toggle()
    await settle()
    if (gap) {
      assert.equal(view.status, "Gap")
      assert.equal(view.page, undefined)
      await reader.load({ tail: true })
      assert.equal(view.page.state, "incomplete")
    } else {
      assert.equal(view.page.state, "complete")
      assert.deepEqual(
        view.page.records.map((r) => r.id),
        ["ready", "l1", "l2"],
      )
    }
    assert.equal((await d.source.read(detail)).cursor, "op17")
    assert.equal(d.output.active, 0)
  }
})
test("unmounted, replaced and revoked log readers discard late reads and follow packets", async () => {
  const d = createDriver()
  const raw = await d.source.logs({ ...job, tail: true })
  const pending = [],
    listeners = [],
    states = []
  const source = {
    ...d.source,
    logs: () => new Promise((resolve) => pending.push(resolve)),
    followLogs: (_q, s, send) => listeners.push({ s, send }),
  }
  const local = new AbortController()
  source.onLogsRevoked(local.signal, () => local.abort())
  const reader = openLogs(source, job, local.signal, assert.fail, (s) => states.push(s))
  void reader.load({ tail: true })
  pending[1]({ ...raw, state: "streaming" })
  await settle()
  assert.equal(listeners.length, 1)
  const count = states.length
  pending[0](workspace.hidden)
  await settle()
  assert.equal(states.length, count)
  void reader.load({ tail: true })
  assert(listeners[0].s.aborted)
  const last = states.length
  d.output.revoke()
  listeners[0].send(raw)
  pending[2](raw)
  await settle()
  assert.equal(states.length, last)
  assert.deepEqual(await d.source.logs({ ...job, tail: true }), workspace.hidden)
})
test("attempt searches keep their filter across pages and discard late results after clearing", async () => {
  const d = createDriver()
  const raw = await d.source.logs({ ...job, tail: true })
  const pending = []
  let view
  const source = {
    ...d.source,
    searchLogs: (query, filter, signal) =>
      new Promise((resolve) => pending.push({ query, filter, signal, resolve })),
  }
  const reader = openLogs(source, job, new AbortController().signal, assert.fail, (s) => (view = s))
  await settle()
  const filter = { text: "needle", stream: "stderr" }
  reader.search(filter)
  pending[0].resolve({ ...raw, more: true, next: "search-position" })
  await settle()
  assert.equal(view.page.next, "search-position")
  void reader.load({ after: view.page.next })
  assert.deepEqual(pending[1].query, { ...job, after: "search-position" })
  assert.deepEqual(pending[1].filter, filter)
  reader.search()
  assert(pending[1].signal.aborted)
  pending[1].resolve(workspace.expired)
  await settle()
  assert.equal(view.status, "Ready")
  assert.equal(view.page.next, raw.next)
  assert.throws(() => decodePage({ ...raw, records: [{ id: "s1", stream: "service", text: "x" }] }, job))
})
test("following keeps at most 100 records; broken continuity requires reconnect", async () => {
  const d = createDriver()
  let send, view
  const raw = await d.source.logs({ ...job, tail: true })
  const source = {
    ...d.source,
    logs: async () => ({ ...raw, state: "streaming" }),
    followLogs: (_q, _s, cb) => (send = cb),
  }
  openLogs(source, job, new AbortController().signal, assert.fail, (s) => (view = s))
  await settle()
  for (let i = 0; i < 130; i++)
    send({
      ...raw,
      state: "streaming",
      after: view.page.next,
      next: `n${i}`,
      records: [{ id: `line${i}`, stream: "stdout", text: "hello" }],
    })
  assert.equal(view.page.records.length, 100)
  assert.equal(view.page.records[0].id, "line30")
  assert.equal(view.status, "Ready")
  send(raw)
  assert.equal(view.status, "Disconnected")
  assert.equal(view.page.next, "n129")
})
