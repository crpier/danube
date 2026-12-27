import { test } from "node:test"
import assert from "node:assert/strict"
import Ajv from "ajv/dist/2020.js"
import formats from "ajv-formats"
import { createDriver } from "../scenario/driver.ts"
import { activityView, runView, session } from "../src/contracts.ts"
import { subscribe, validate } from "../src/feed.ts"
import { clearFilters, decodeHistory } from "../src/history.ts"
import { decodeResource, decodeResourcePlan, management } from "../src/resources.ts"
import { schema } from "./resource-schema.mjs"
import wireSchema from "../../spec/contracts/resources.schema.json" with { type: "json" }
import workspace from "../../spec/contracts/workspace.schema.json" with { type: "json" }
import { createHash } from "node:crypto"

const ajv = formats(new Ajv({ strict: true, strictRequired: false }))
assert.deepEqual(schema, wireSchema, "Regenerate with node checks/resource-schema.mjs")
const validateWire = ajv.compile(wireSchema)
ajv.compile(workspace)
function wire(raw, name) {
  const check = name ? ajv.getSchema(`${workspace.$id}#/$defs/${name}`) : validateWire
  assert(check(raw), ajv.errorsText(check.errors))
}
const activity = { kind: "activity" }
const project = (operation, target = "repo-304", fields = {}) => ({
  orgId: "o1",
  target,
  operation,
  ...fields,
})
const start = project("start", "p3", { ref: "main", inputs: { kind: "duration", minutes: 60 } })
const trial = project("trial", "repo-304", { inputs: { kind: "database", backend: "SQLite", seconds: 30 } })
const request = ({ context, planId, action }) => ({ key: `key-${planId}`, context, planId, action })
const settle = () => new Promise((r) => setImmediate(r))
async function setup() {
  const d = createDriver(),
    s = d.source
  const viewer = session.parse(await s.session())
  let state,
    reads = 0
  const local = new AbortController()
  subscribe(activity, {
    source: {
      ...s,
      read: (t) => {
        reads++
        return s.read(t)
      },
    },
    viewer,
    signal: local.signal,
    publish: (v) => (state = v),
    reset: assert.fail,
  })
  await settle()
  async function current() {
    const raw = await s.read(activity)
    wire(raw, "ActivitySnapshot")
    assert.equal(state.status, "Live")
    assert.deepEqual(state.view, activityView.parse(raw))
    assert.equal(reads, 1)
    const q = await s.queue(raw.cursor)
    wire(q, "Queue")
    assert.equal(
      q.items.filter((i) => i.reason !== "stopping").length,
      raw.entities.find((e) => e.kind === "server").queuedJobs,
    )
    return raw.cursor
  }
  async function read(kind = "projects") {
    const cursor = await current()
    const raw = await s.resources(kind, cursor)
    wire(raw)
    return decodeResource(raw, kind, cursor, viewer)
  }
  async function preview(a) {
    const c = await current()
    const raw = await s.planResource(a, c)
    wire(raw)
    return decodeResourcePlan(raw, a, c, viewer, s.now())
  }
  async function submit(a) {
    const c = request(await preview(a))
    wire(c)
    const r = await s.manage(c)
    wire(r)
    assert.deepEqual(await s.manage(c), r)
    await current()
    return r
  }
  async function history(q = { kind: "directory", scope: { mine: false } }) {
    const raw = await s.history(q)
    wire(raw, q.kind === "runs" ? "HistoryPage" : "Directory")
    return decodeHistory(raw, q, viewer)
  }
  return { d, s, current, viewer, read, preview, submit, history }
}
test("connection starts nothing; a trial cannot satisfy required validation or enter registered history", async () => {
  const { d, s, read, preview, submit, current, history } = await setup()
  d.managed.event("Remove App access")
  assert.equal((await read()).repository.access, "missing")
  assert.equal((await s.planResource(project("connect"), await current())).status, 404)
  d.managed.event("Restore App access")
  const connect = await preview(project("connect"))
  assert.equal(connect.starts, 0)
  assert.equal((await s.manage(request(connect))).run, undefined)
  assert.equal((await history()).registrations.length, 3)
  await submit(trial)
  assert.equal((await history()).registrations.length, 3)
  assert.equal((await read()).repository.trials[0].releaseEligible, false)
  const initial = await submit(project("enable"))
  assert.equal(initial.run.number, 1)
  d.managed.event("Simulate required PR")
  const before = (await read()).repository.required
  await submit(project("tryProposal"))
  const after = (await read()).repository.required
  assert.deepEqual(after, { ...before, trialPassed: true })
  assert.equal(after.definition, "D7")
  const failure = (await history()).attention.find((a) => a.run.id === after.run.id)
  assert.equal(failure.run.state, "failed")
  assert.equal(failure.run.commit, "C18")
  const target = { kind: "run", org: "o1", run: failure.run.id }
  const raw = await s.read(target)
  wire(raw, "RunSnapshot")
  validate(runView.parse(raw), target, session.parse(await s.session()))
  assert.match(raw.historical.diagnostic, /currency/)
  d.managed.event("Merge soak")
  d.managed.event("Invalid update")
  const v = await read()
  assert.match(v.repository.invalid, /D9/)
  assert.equal(v.pipelines.find((p) => p.id === "P42").definition, "D7")
  assert.equal(v.repository.events.filter((e) => e.commit === "C21" && e.run).length, 1)
  assert.equal(v.repository.events.find((e) => e.pipeline === "soak").run, undefined)
  assert.equal((await history()).registrations.find((p) => p.pipelineId === "P43").active.length, 0)
})
test("repair reconciles the tip once, and restoring a registration never restores schedules", async () => {
  const { d, s, submit, read, preview, history, current } = await setup()
  await submit(project("connect"))
  d.managed.event("Merge soak")
  const seen = (await read()).repository.events
  assert(!seen.some((e) => e.run))
  assert.equal((await preview(project("enable"))).source.commit, "C21")
  await submit(project("enable"))
  d.managed.event("Miss a push")
  const a = project("repair")
  const first = request(await preview(a)),
    second = request(await preview(a))
  const r = await s.manage(first)
  assert.deepEqual(await s.manage(first), r)
  assert.equal((await s.manage(second)).error, "preview_changed")
  assert.equal((await s.planResource(a, await current())).status, 404)
  await submit(project("schedule", "P43", { scheduleId: "schedule1" }))
  const manual = project("start", "P43", { inputs: trial.inputs, ref: "main" })
  await submit(manual)
  await submit(project("pause", "P43"))
  assert.equal((await s.planResource(manual, await current())).status, 404)
  await submit(project("retire", "P43"))
  await submit(project("restore", "P43"))
  const v = await read(),
    p = v.pipelines.find((i) => i.id === "P43")
  assert.equal(p.state, "paused")
  assert.equal(p.schedule, undefined)
  assert.deepEqual(
    v.repository.events.filter((e) => e.commit === "C21"),
    seen,
  )
  assert.equal(v.repository.events.filter((e) => e.commit === "C23" && e.run).length, 1)
  assert.equal((await history()).registrations.find((p) => p.pipelineId === "P43").active.length, 1)
  await submit(project("resume", "P43"))
  const runs = await history({
    kind: "runs",
    scope: { pipeline: "P43", org: "o1", mine: true },
    limit: 5,
    filters: clearFilters,
  })
  assert.equal(runs.total, 1)
  assert.equal(runs.items[0].commit, "C23")
  d.advance()
  d.advance()
  d.managed.event("Complete queued checks")
  await current()
  assert.equal((await history()).registrations.find((p) => p.pipelineId === "P43").last.state, "succeeded")
})
test("manual start binds source and typed inputs; lookup cannot submit a second run", async () => {
  const { d, s, preview, current, history } = await setup()
  for (const a of [
    { ...start, orgId: "o2" },
    { ...start, ref: "missing" },
    { ...start, inputs: { kind: "none" } },
    { ...start, inputs: { kind: "duration", minutes: 61 } },
    { ...start, publish: true },
  ]) {
    assert.equal((await s.planResource(a, await current())).status, 404)
  }
  const p = await preview(start)
  assert.deepEqual(p.source, { ref: "main", commit: "91bd7f2", definition: "D4" })
  const modified = { ...request(p), action: { ...start, inputs: { kind: "duration", minutes: 15 } } }
  assert.equal((await s.manage(modified)).error, "preview_changed")
  d.managed.race()
  assert.equal((await s.manage(request(p))).error, "preview_changed")
  const fresh = await preview(start)
  let last,
    submits = 0,
    lookups = 0
  const tracker = management(
    {
      ...s,
      manage: (c) => {
        submits++
        return s.manage(c)
      },
      lookupResource: (q) => {
        lookups++
        wire(q)
        assert(!("action" in q))
        return s.lookupResource(q)
      },
    },
    new AbortController().signal,
    (state) => (last = state),
  )
  d.managed.drop()
  await Promise.all([tracker.submit(fresh), tracker.submit(fresh)])
  assert.equal(last.state, "unknown")
  const row = (await history()).registrations.find((p) => p.pipelineId === "p3")
  assert.equal(row.active.length, 1)
  assert.equal(row.active[0].state, "queued")
  const target = { kind: "run", org: "o1", run: row.active[0].id }
  const raw = await s.read(target)
  wire(raw, "RunSnapshot")
  assert.equal(raw.entities.length, 1)
  assert.equal(raw.about.definition, "D4")
  d.advance()
  await Promise.all([tracker.recover(), tracker.recover()])
  assert.equal(last.receipt.run.id, target.run)
  assert.equal(submits, 1)
  assert.equal(lookups, 1)
})
test("changed action, mismatched receipt and expired preview never cause another start", async () => {
  const { s, viewer, preview, history } = await setup()
  const p = await preview(start)
  const decode = (raw, now = s.now()) => decodeResourcePlan(raw, start, p.cursor, viewer, now)
  assert.throws(() => decode(p, Date.parse(p.expiresAt)))
  for (const action of [{ ...start, target: "p1" }, { ...start, operation: "connect" }, trial])
    assert.throws(() => decode({ ...p, action }))
  assert.throws(() => decode({ ...p, source: { ...p.source, ref: "other" } }))
  let state, command
  const tracker = management(
    {
      ...s,
      manage: async (c) => {
        command = c
        const r = await s.manage(c)
        return { ...r, run: { ...r.run, orgId: "o2" } }
      },
    },
    new AbortController().signal,
    (v) => (state = v),
  )
  await tracker.submit(p)
  assert.equal(state.state, "unknown")
  assert.equal((await s.manage({ ...command, action: trial })).error, "key_reused")
  await tracker.recover()
  assert.equal(state.receipt.run.orgId, "o1")
  assert.equal((await history()).registrations.find((row) => row.pipelineId === "p3").active.length, 1)
})
test("receipt custody, checks, consumer grants and downloads have independent decisions", async () => {
  const { d, s, read, current, viewer } = await setup()
  const v = await read("artifacts")
  const find = (id) => v.items.find((i) => i.id === id)
  assert.equal(find("api-preview").digest, find("api-v1").digest)
  assert.notDeepEqual(find("api-preview").builder, find("api-v1").builder)
  assert.equal(find("routes-28").payload, "expired")
  assert.equal(find("web-v2"), undefined)
  d.advance()
  d.advance()
  assert(!(await read("artifacts")).items.some((i) => i.id === "web-v2"))
  d.advance()
  const review = await read("artifacts")
  assert.equal(review.items.find((i) => i.id === "web-v2").attemptId, "aw2")
  assert.deepEqual(
    review.items.filter((i) => i.eligible).map((i) => i.id),
    ["web-v2", "api-v1"],
  )
  for (const i of review.items) {
    const t = { org: i.orgId, kind: "run", run: i.runId }
    const raw = await s.read(t)
    wire(raw, "RunSnapshot")
    const detail = runView.parse(raw)
    validate(detail, t, viewer)
    assert(detail.entities.find((e) => e.id === i.jobId).attempts.includes(i.attemptId))
    assert.deepEqual(detail.entities.find((e) => e.id === i.attemptId).inspection.outputReceipts, [i.id])
  }
  for (const policy of ["granted", "consumer", "revoked", "expired", "restricted", "quarantine"]) {
    d.managed.policy(policy)
    const f = (await read("artifacts")).items.find((i) => i.id === "routes-30")
    assert.equal(!!f.importPreview?.allowed, policy === "granted")
    assert.equal(f.download, !["restricted", "quarantine"].includes(policy))
    const file = await s.download(f.orgId, f.id, await current())
    if (f.download) assert.equal(`sha256:${createHash("sha256").update(file).digest("hex")}`, f.digest)
    else assert.equal(file.status, 404)
  }
})
test("drain keeps assignments, invalidates a concurrent plan and leaves cooperative capacity ineligible", async () => {
  const { d, s, read, submit, current, preview } = await setup()
  const a = { operation: "drain", target: "worker-3" }
  const workers = async () => (await read("server")).workers
  const original = (await workers())[2]
  assert.equal(original.assignments.length, 2)
  const suite = await s.read({ kind: "run", org: "o1", run: "r190" })
  assert.deepEqual(
    original.assignments.map((a) => a.job),
    suite.entities.filter((e) => e.state === "executing").map((e) => e.label),
  )
  assert.equal((await s.planResource({ ...a, target: "worker-2" }, await current())).status, 404)
  const stale = request(await preview(a))
  await submit(a)
  assert.equal((await s.manage(stale)).error, "preview_changed")
  d.advance()
  const v = await read("server")
  assert.equal(v.workers[2].draining, true)
  assert.deepEqual(v.workers[2].assignments, original.assignments)
  assert.match(v.dispatch, /Waiting for isolated/)
  assert.equal(v.reservations[0].workersHeld, 0)
  assert.equal((await s.queue(await current())).items.length, 2)
  d.advance()
  assert.equal((await workers())[1].assignments[0].run, 184)
  assert.equal((await s.queue(await current())).items.length, 1)
  await submit({ ...a, operation: "admit" })
  assert.equal((await workers())[2].draining, false)
  d.advance()
  assert.equal((await workers())[1].assignments.length, 0)
})
test("wrong scope, duplicate records, false eligibility and late command replies fail closed", async () => {
  const { d, s, read, viewer, preview } = await setup()
  const p = await preview(start)
  const v = await read("artifacts")
  const bad = (raw) => assert.throws(() => decodeResource(raw, "artifacts", v.cursor, viewer))
  bad({ ...v, items: [...v.items, v.items[0]] })
  bad({ ...v, viewer: "other" })
  bad({ ...v, generation: "g5" })
  bad({ ...v, cursor: "old" })
  bad({ ...v, items: v.items.map((i) => ({ ...i, eligible: true })) })
  const lifetime = new AbortController()
  let done, state
  const tracker = management(
    { ...s, manage: () => new Promise((r) => (done = r)) },
    lifetime.signal,
    (v) => (state = v),
  )
  const pending = tracker.submit(p)
  lifetime.abort()
  d.change("Status only")
  done({ error: "forbidden" })
  await pending
  assert.equal(state.state, "sending")
  assert.equal((await s.manage(request(p))).error, "forbidden")
  for (const kind of ["projects", "server", "artifacts"])
    assert.equal((await s.resources(kind, "x1")).status, 404)
  assert.equal((await s.download("o2", "routes-30", "x1")).status, 404)
  const restricted = session.parse(await s.session())
  assert.throws(() => decodeResource(v, "artifacts", v.cursor, restricted))
})
