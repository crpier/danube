import { test } from "node:test"
import assert from "node:assert/strict"
import Ajv from "ajv/dist/2020.js"
import formats from "ajv-formats"
import schema from "../../spec/contracts/workspace.schema.json" with { type: "json" }
import sample from "../../examples/clients/workspace.json" with { type: "json" }
import activity from "../../examples/clients/activity.json" with { type: "json" }
import run from "../../examples/clients/run-184.json" with { type: "json" }
import { createDriver } from "../scenario/driver.ts"
import { subscribe, validate, apply } from "../src/feed.ts"
import { activityView, runView, session, frame } from "../src/contracts.ts"

const ajv = formats(new Ajv({ strict: true, strictRequired: false }))
ajv.compile(schema)
function wire(name, packet) {
  const check = ajv.getSchema(`${schema.$id}#/$defs/${name}`)
  assert(check(packet), `${name}: ${ajv.errorsText(check.errors)}`)
}
const all = { kind: "activity" }
const detail = { kind: "run", org: "o1", run: "r184" }
const viewer = session.parse(sample.session)
const settle = () => new Promise((resolve) => setImmediate(resolve))

test("operator and observer: delivered snapshots agree with incremental projections at every step", async () => {
  for (const mode of ["Operator", "Observer"]) {
    const driver = createDriver()
    driver.change(mode)
    driver.replay()
    const source = driver.source
    const signal = new AbortController().signal
    const actor = await source.session(signal)
    wire("Session", actor)
    if (mode === "Operator") {
      wire("Context", await source.context("o1", signal))
      wire("Diagnosis", await source.diagnosis("o1", "r184", signal))
    }
    for (const target of [all, detail]) {
      driver.replay()
      const local = new AbortController()
      let state
      const packets = []
      const checking = {
        ...source,
        follow: (t, c, s, send) =>
          source.follow(t, c, s, (packet) => {
            packets.push(packet)
            send(packet)
          }),
      }
      subscribe(target, {
        source: checking,
        viewer: session.parse(actor),
        signal: local.signal,
        publish: (s) => {
          state = s
        },
        reset: assert.fail,
      })
      await settle()
      for (let step = 0; step <= 8; step++) {
        if (step) driver.advance()
        const raw = await source.read(target, signal)
        wire(target === all ? "ActivitySnapshot" : "RunSnapshot", raw)
        assert.equal(state.status, "Live")
        assert.deepEqual(state.view, (target === all ? activityView : runView).parse(raw))
        if (mode === "Observer")
          assert.doesNotMatch(
            JSON.stringify(state.view),
            /worker|queuedJobs|r31|retry|refs\/heads|artifactId|91bd7f2/,
          )
      }
      for (const packet of packets) wire(packet.type === "view.current" ? "Current" : "Change", packet)
      local.abort()
    }
  }
})

test("a same-actor restriction fences both old snapshots and in-flight frames", async () => {
  const driver = createDriver()
  const values = new Map()
  const pending = []
  const sends = []
  const old = new AbortController()
  const delayed = {
    ...driver.source,
    read: async (t) => {
      const saved = await driver.source.read(t, old.signal)
      return new Promise((resolve) => pending.push(() => resolve(saved)))
    },
    follow(t, c, signal, send) {
      sends.push(send)
    },
  }
  const options = (t, source, signal, viewer) => ({
    source,
    signal,
    viewer,
    publish: (s) => values.set(t.kind, s),
    reset: () => old.abort(),
  })
  const reload = [all, detail].map((t) => subscribe(t, options(t, delayed, old.signal, viewer)))
  await settle()
  pending.splice(0).forEach((f) => f())
  await settle()
  assert.equal(values.get("run").view.cursor, "op17")
  reload.forEach((f) => f())
  await settle()
  old.abort()
  values.clear()
  driver.change("Status only")
  const signal = new AbortController().signal
  const restricted = session.parse(await driver.source.session(signal))
  assert.equal(restricted.actorId, viewer.actorId)
  for (const target of [all, detail]) subscribe(target, options(target, driver.source, signal, restricted))
  await settle()
  pending.forEach((f) => f())
  sends.forEach((send) => send(run.operator.events[3]))
  await settle()
  assert.equal(values.get("activity").view.cursor, "x1")
  assert.equal(values.get("run").view.cursor, "x2")
  assert.doesNotMatch(
    JSON.stringify([...values.values()]),
    /checkout|aw1|r31|worker|queuedJobs|artifactId|91bd7f2/,
  )
})

test("compact a1 → a3 and b1 → b2 match the scoped windows, including worker loss", async () => {
  const driver = createDriver()
  assert.deepEqual(await driver.source.read(all), sample.sidebar)
  for (const mode of ["Operator", "Observer"]) {
    driver.change(mode)
    driver.replay()
    const { snapshot, events } = mode === "Operator" ? activity.operator : activity.observer
    let rows = new Map(snapshot.entities.map((e) => [e.id, e]))
    for (let i = 0; i < 3; i++) {
      if (i) driver.advance()
      if (i && (mode === "Operator" || i === 2)) {
        for (const row of events[mode === "Operator" ? i - 1 : 0].upsert) rows.set(row.id, row)
      }
      const expanded = await driver.source.read(all)
      assert.deepEqual(
        expanded.entities.map(({ projectId, visibleRuns, ...rest }) => rest),
        [...rows.values()],
      )
      if (i === 2 && mode === "Operator") assert.deepEqual(expanded.entities, sample.sidebar.entities)
    }
  }
})

test("base, membership, reference and endpoint violations fail before publishing", async () => {
  const view = activityView.parse(sample.sidebar)
  const change = { type: "activity.changed", cursor: "w2", baseRevision: 1, revision: 2, upsert: [] }
  const { window } = view
  for (const invalid of [
    { window },
    { next: "k" },
    { baseRevision: 5 },
    { cursor: "w1" },
    { remove: ["p2"] },
    { window: { ...window, pinned: ["no"] }, next: null },
    { remove: ["p1"], upsert: [view.entities[2]] },
    { upsert: [view.entities[1], view.entities[1]] },
  ])
    assert.throws(() => validate(apply(view, frame.parse({ ...change, ...invalid })), all, viewer))
  assert.equal(view.cursor, "w1")
  const shifted = apply(
    view,
    frame.parse({ ...change, window: { ...window, order: ["p1", "p3"] }, next: "list2", remove: ["p2"] }),
  )
  validate(shifted, all, viewer)
  const totals = { ...shifted.entities[0], activeRuns: 4 }
  const offscreen = apply(
    shifted,
    frame.parse({ ...change, baseRevision: 2, revision: 3, cursor: "w3", upsert: [totals] }),
  )
  validate(offscreen, all, viewer)
  assert.equal(offscreen.window, shifted.window)
  assert.equal(offscreen.next, "list2")
  assert.equal(offscreen.entities[2], view.entities[2])
  const raw = await createDriver().source.read(detail)
  assert.throws(() => validate(runView.parse(raw), { ...detail, run: "r190" }, viewer))
  raw.stages = structuredClone(raw.stages)
  raw.stages[0].nodes[0].needs = ["gp"]
  assert.throws(() => validate(runView.parse(raw), detail, viewer))
})

function harness() {
  const controller = new AbortController()
  const streams = [],
    snapshots = [],
    states = []
  let now = Date.parse(sample.context.serverTime),
    tick
  const source = {
    now: () => now,
    clock: (_, cb) => {
      tick = cb
    },
    read: () => new Promise((resolve) => snapshots.push(resolve)),
    follow: (_, cursor, signal, send) => streams.push({ cursor, signal, send }),
  }
  const refresh = subscribe(all, {
    viewer,
    source,
    signal: controller.signal,
    publish: (s) => states.push(s),
    reset: () => controller.abort(),
  })
  return {
    streams,
    snapshots,
    states,
    refresh,
    latest: () => states.at(-1),
    advance(ms) {
      now += ms
      tick()
    },
  }
}

test("confirmations must be fresh, increasing and scoped; resume only the stalled feed", async () => {
  const h = harness()
  h.snapshots[0](sample.sidebar)
  await settle()
  const first = h.streams[0]
  const confirm = { type: "view.current", cursor: "w1", confirmedAt: sample.context.serverTime }
  for (const invalid of [
    { cursor: "a3" },
    { confirmedAt: "2026-12-20T14:32:11Z" },
    { confirmedAt: "2026-12-20T14:31:57Z" },
  ])
    first.send({ ...confirm, ...invalid })
  assert.equal(h.latest().status, "Catching up")
  first.send(confirm)
  h.advance(11999)
  assert.equal(h.latest().status, "Live")
  h.advance(1)
  assert.equal(h.latest().status, "Stale")
  assert(first.signal.aborted)
  assert.equal(h.streams[1].cursor, "w1")
  h.streams[1].send(confirm)
  assert.equal(h.latest().status, "Stale")
  h.advance(3000)
  h.streams[1].send({ ...confirm, confirmedAt: "2026-12-20T14:32:25Z" })
  assert.equal(h.latest().status, "Live")
})

test("same-task replacements, duplicate frames, gap recovery, reset and late packets", async () => {
  const h = harness()
  h.snapshots[0](sample.sidebar)
  await settle()
  const send = h.streams[0].send
  const row = sample.sidebar.entities[2]
  const { watched, ...without } = row
  const c = { type: "activity.changed", baseRevision: 1, revision: 2, cursor: "w2", upsert: [without] }
  send(c)
  send(c)
  send({ ...c, baseRevision: 2, revision: 3, cursor: "w3", upsert: [] })
  assert.equal(h.latest().view.cursor, "w3")
  assert.equal(h.latest().view.entities[2].watched, undefined)
  send({ ...c, cursor: "gap" })
  assert.equal(h.latest().status, "Refreshing")
  h.refresh()
  h.snapshots[2](sample.restrictedSidebar)
  await settle()
  h.snapshots[1](sample.sidebar)
  send(c)
  await settle()
  assert.equal(h.latest().view.cursor, "x1")
  const second = h.streams[1]
  second.send(sample.reset)
  assert(second.signal.aborted)
  const count = h.states.length
  second.send({ type: "view.reset", reason: "cursor_expired" })
  assert.equal(h.states.length, count)
})

test("lost positions resnapshot, oversized data and scope mismatches stay unavailable", async () => {
  const h = harness()
  h.snapshots[0](sample.sidebar)
  await settle()
  h.streams[0].send({ type: "view.reset", reason: "cursor_expired" })
  h.snapshots[1]({ ...sample.sidebar, unknown: "界".repeat(400000) })
  await settle()
  assert.equal(h.latest().status, "Disconnected")
  assert(!h.latest().view)
  assert.throws(() =>
    validate(activityView.parse(sample.sidebar), all, session.parse(sample.restrictedSession)),
  )
  assert.throws(() => apply(activityView.parse(sample.sidebar), frame.parse(run.operator.events[3])))
})
