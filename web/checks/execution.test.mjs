import { test } from "node:test"
import assert from "node:assert/strict"
import Ajv from "ajv/dist/2020.js"
import formats from "ajv-formats"
import schema from "../../spec/contracts/workspace.schema.json" with { type: "json" }
import run from "../../examples/clients/run-184.json" with { type: "json" }
import w from "../../examples/clients/workspace.json" with { type: "json" }
import { createDriver } from "../scenario/driver.ts"
import { tracker, decodeReply, decodePlan, decodeQueue } from "../src/commands.ts"
import { activityView, runView, session } from "../src/contracts.ts"
import { subscribe } from "../src/feed.ts"
import { decodeHistory } from "../src/history.ts"
import { decodeResource } from "../src/resources.ts"

const ajv = formats(new Ajv({ strict: true, strictRequired: false }))
ajv.compile(schema)
function wire(name, raw) {
  const check = ajv.getSchema(`${schema.$id}#/$defs/${name}`)
  assert(check(raw), `${name}: ${ajv.errorsText(check.errors)}`)
}
const viewer = session.parse(w.session)
const detail = { kind: "run", org: "o1", run: "r184" }
const child = { ...detail, run: "rerun" }
const activity = { kind: "activity" }
const base = { orgId: "o1", runId: "r184" }
const retry = { ...base, key: "k-retry", operation: "retry", target: "jw", body: run.retry.body }
const finish = { ...retry, key: "close", operation: "finishFailed" }
const cancel = {
  ...base,
  key: "stop",
  operation: "cancel",
  target: "r184",
  body: { context: "ctx-op", expectedControlRevision: 2 },
}
const reference = (c) => ({
  orgId: c.orgId,
  runId: c.runId,
  key: c.key,
  target: c.target,
  operation: c.operation,
  context: c.body.context,
})
const entity = (v, id) => v.entities.find((e) => e.id === id)
const settle = () => new Promise((r) => setImmediate(r))
async function watch(d, target) {
  let state,
    reads = 0
  const local = new AbortController()
  const source = {
    ...d.source,
    read: (t) => {
      reads++
      return d.source.read(t)
    },
  }
  subscribe(target, {
    source,
    viewer,
    signal: local.signal,
    publish: (v) => (state = v),
    reset: assert.fail,
  })
  await settle()
  return async () => {
    const raw = await d.source.read(target)
    wire(target === activity ? "ActivitySnapshot" : "RunSnapshot", raw)
    assert.equal(state.status, "Live")
    assert.deepEqual(state.view, (target === activity ? activityView : runView).parse(raw))
    assert.equal(reads, 1, "incremental projection must stay mounted")
    return state.view
  }
}
async function queue(d) {
  const a = await d.source.read(activity)
  const q = await d.source.queue(a.cursor)
  wire("Queue", q)
  const rows = decodeQueue(q, a.cursor, ["o1", "o2"]).items
  assert.equal(rows.filter((i) => i.reason !== "stopping").length, entity(a, "total").queuedJobs)
  return rows
}
async function resource(d, kind) {
  const { cursor } = await d.source.read(activity)
  return decodeResource(
    await d.source.resources(kind, cursor),
    kind,
    cursor,
    session.parse(await d.source.session()),
  )
}
async function directory(d) {
  const q = { kind: "directory", scope: { mine: false } }
  const raw = await d.source.history(q)
  wire("Directory", raw)
  const data = decodeHistory(raw, q, viewer)
  const total = entity(await d.source.read(activity), "total")
  assert.equal(
    data.registrations.reduce((n, r) => n + r.active.length, 0),
    total.activeRuns,
  )
  return data
}
test("lost retry, double submission and lookup after assignment keep exactly two attempts", async () => {
  const d = createDriver()
  const view = await watch(d, detail),
    sidebar = await watch(d, activity)
  let current,
    submits = 0,
    lookups = 0
  const source = {
    ...d.source,
    submit: (c) => {
      submits++
      return d.source.submit(c)
    },
    lookup: (q) => {
      lookups++
      wire("Lookup", q)
      return d.source.lookup(q)
    },
  }
  const t = tracker(
    source,
    new AbortController().signal,
    assert.fail,
    (entries) => (current = entries.get("o1/r184")),
  )
  d.actions.toggleLoss()
  const { key, ...intent } = retry
  const sent = t.submit(intent)
  assert.equal(current.outcome.state, "sending")
  t.submit(intent)
  await sent
  assert.equal(current.outcome.state, "unconfirmed")
  assert.equal(entity(await view(), "jw").reservedAttemptNumber, 2)
  assert.equal(entity(await view(), "aw2"), undefined)
  assert.equal(entity(await sidebar(), "p1").queuedJobs, 1)
  assert.equal((await queue(d))[1].reason, "capacity")
  d.advance()
  assert.equal(entity(await view(), "aw2").state, "running")
  await Promise.all([t.recover("o1", "r184"), t.recover("o1", "r184")])
  assert.equal(current.outcome.state, "committed")
  assert.equal(current.outcome.receipt.commandId, "cmd7")
  await t.submit(intent)
  assert.equal(submits, 1)
  assert.equal(lookups, 1)
  assert.deepEqual(await source.submit(current.command), run.retry.response)
  assert.deepEqual(entity(await view(), "jw").attempts, ["aw1", "aw2"])
  assert.equal(entity(await view(), "aw1").outcome, "failed")
  assert.equal(entity(await sidebar(), "p1").queuedJobs, 0)
  assert.equal((await source.submit({ ...finish, key: current.command.key })).code, "key_reused")
  assert.equal((await source.submit(finish)).code, "stale_decision")
})
test("exclusive deadline, competing decisions, context expiry and malformed commands", async () => {
  for (const first of [finish, retry]) {
    const d = createDriver()
    const second = first === finish ? retry : finish
    const [a, b] = await Promise.all([d.source.submit(first), d.source.submit(second)])
    wire("Receipt", a.body)
    assert.equal(b.code, "stale_decision")
    assert.deepEqual(await d.source.lookup(reference(second)), b)
    assert.deepEqual(await d.source.submit(first), a)
  }
  const d = createDriver()
  for (const bad of [
    { body: { ...retry.body, extra: 1 } },
    { body: cancel.body },
    { scope: "o1" },
    { target: "ja" },
    { orgId: "o2" },
  ])
    assert([400, 404].includes((await d.source.submit({ ...retry, key: "invalid", ...bad })).status))
  assert.equal((await d.source.read(detail)).cursor, "op17")
  d.actions.toggleRace()
  const late = await d.source.submit(retry)
  wire("Problem", late)
  assert.equal(late.code, "retry_closed")
  assert.equal(d.source.now(), Date.parse(run.diagnosisAtOp17.retryDeadline))
  const closed = await d.source.read(detail)
  assert.equal(entity(closed, "jw").conclusion, "failed")
  assert.equal(entity(closed, "gp").state, "blocked")
  assert.equal(entity(closed, "aw2"), undefined)
  d.actions.expire()
  assert.equal(decodeReply(await d.source.lookup(reference(retry)), retry, true).state, "inspect_history")
  assert.equal((await d.source.submit(retry)).code, "context_expired")
  assert.equal((await d.source.read(detail)).cursor, closed.cursor)
})
test("cancel before reservation, while queued or during execution preserves capacity until confirmed cleanup", async () => {
  for (const step of [2, 3, 4]) {
    const d = createDriver()
    for (let i = 2; i < step; i++) d.advance()
    const view = await watch(d, detail),
      sidebar = await watch(d, activity)
    wire("Cancel", cancel.body)
    const result = await d.source.submit(cancel)
    wire("Receipt", result.body)
    assert.equal(decodeReply(result, cancel).receipt.cleanup, "unconfirmed")
    const stopping = await view()
    assert.equal(entity(stopping, "r184").state, "stopping")
    assert.equal(entity(stopping, "r184").workerHeld, step === 4)
    const holds = (await resource(d, "server")).workers[1].assignments
    assert.equal(holds.length, Number(step === 4))
    if (step === 4) assert(holds[0].cleanup)
    assert.equal(entity(stopping, "aw2")?.state, step === 4 ? "stopping" : undefined)
    assert.equal(entity(await sidebar(), "total").activeRuns, 3)
    assert.equal((await queue(d)).length, step === 4 ? 2 : 1)
    assert.equal((await directory(d)).registrations[0].active[1].state, "stopping")
    assert.equal((await d.source.submit(retry)).code, "stale_decision")
    assert.deepEqual(await d.source.submit(cancel), result)
    d.advance()
    const final = await view()
    assert.equal(entity(final, "r184").cleanup, "confirmed")
    assert.deepEqual((await resource(d, "server")).workers[1].assignments, [])
    assert.equal(entity(final, "r184").conclusion, "cancelled")
    assert.equal(entity(final, "aw2")?.outcome, step === 4 ? "cancelled" : undefined)
    assert.equal(entity(final, "aw1").outcome, "failed")
    assert.equal(entity(await sidebar(), "total").activeRuns, 2)
    assert.equal((await queue(d)).length, 1)
    assert.equal((await directory(d)).registrations[0].last.state, "cancelled")
    d.toggleStall()
    assert.deepEqual(await view(), final)
  }
})
test("linked runs bind reviewed selection, reuse only verified work, and require fresh approval", async () => {
  for (const selection of ["failed", "all"]) {
    const d = createDriver()
    const view = await watch(d, detail),
      sidebar = await watch(d, activity)
    const q = { ...base, selection }
    assert.equal((await d.source.preview(q)).status, 404)
    await d.source.submit(finish)
    const prior = await view()
    assert.equal(entity(prior, "r184").conclusion, "failed")
    const raw = await d.source.preview(q)
    wire("Plan", raw)
    const plan = decodePlan(raw, q, prior)
    for (const invalid of [
      { inheritedApprovals: 1 },
      { sourceRevision: "other" },
      { definition: "D8" },
      { orgId: "o2" },
      { jobs: raw.jobs.slice(0, -1) },
    ])
      assert.throws(() => decodePlan({ ...raw, ...invalid }, q, prior))
    for (const id of ["gp", "jw"]) {
      const jobs = raw.jobs.map((j) => ({ ...j, action: j.id === id ? "reuse" : "execute" }))
      assert.throws(() => decodePlan({ ...raw, jobs }, q, prior))
    }
    assert.deepEqual(
      plan.jobs.filter((j) => j.action === "reuse").map((j) => j.id),
      selection === "failed" ? ["jd", "ja"] : [],
    )
    const c = {
      ...base,
      key: "start",
      target: "r184",
      operation: "rerun",
      body: { context: "ctx-op", selection, planId: plan.planId },
    }
    wire("Rerun", c.body)
    assert.equal(
      (
        await d.source.submit({
          ...c,
          key: "mismatch",
          body: { ...c.body, selection: selection === "all" ? "failed" : "all" },
        })
      ).code,
      "plan_changed",
    )
    const accepted = await d.source.submit(c)
    wire("Receipt", accepted.body)
    assert.equal(decodeReply(accepted, c).receipt.inheritedApprovals, 0)
    assert.deepEqual(await d.source.submit(c), accepted)
    assert.equal(entity(await sidebar(), "p1").latest, "rerun")
    const linked = await watch(d, child)
    const api = entity(await linked(), "new-api")
    assert.equal(api.reusedFrom?.runId, selection === "failed" ? "r184" : undefined)
    assert(!api.attempts)
    assert.equal((await queue(d))[1].jobId, selection === "failed" ? "new-web" : "new-plan")
    d.actions.togglePool()
    assert.equal((await queue(d))[1].reason, "isolation_unavailable")
    d.advance()
    assert.equal((await linked()).revision, 1)
    d.actions.togglePool()
    d.advance()
    assert.equal(entity(await linked(), "new-web").state, "executing")
    const server = await resource(d, "server")
    assert(server.workers[1].online)
    assert.deepEqual(
      server.workers[1].assignments.map((a) => a.job),
      (await linked()).entities.filter((e) => e.state === "executing").map((e) => e.label),
    )
    assert(!(await resource(d, "artifacts")).items.some((i) => i.runId === "rerun"))
    d.advance()
    assert.equal(entity(await linked(), "new-gate").state, "awaiting_approval")
    assert.equal(entity(await linked(), "rerun").sourceCheck, "passed")
    const inventory = (await resource(d, "artifacts")).items
    const passing = await linked()
    const ids = entity(passing, "new-gate").artifactIds
    assert.deepEqual(
      inventory
        .filter((i) => i.eligible)
        .map((i) => i.id)
        .sort(),
      [...ids].sort(),
    )
    for (const id of ids) {
      const i = inventory.find((item) => item.id === id)
      const owner = i.runId === "rerun" ? passing : prior
      assert.deepEqual(entity(owner, i.jobId).attempts, [i.attemptId])
      assert.deepEqual(entity(owner, i.attemptId).inspection.outputReceipts, [id])
    }
    assert.deepEqual(entity(await view(), "aw1"), entity(prior, "aw1"))
    assert.equal(entity(await view(), "r184").conclusion, "failed")
    const attention = (await directory(d)).attention
    assert.equal(attention[0].run.id, "r184")
    assert(attention.some((a) => a.kind === "review" && a.run.id === "rerun"))
    await sidebar()
  }
})
test("lost close, stop and rerun replies resolve by original reference after later events", async () => {
  for (const operation of ["finishFailed", "cancel", "rerun"]) {
    const d = createDriver()
    let c = operation === "cancel" ? cancel : finish
    if (operation === "rerun") {
      await d.source.submit(finish)
      const plan = await d.source.preview({ ...base, selection: "failed" })
      c = {
        ...base,
        key: "start",
        target: "r184",
        operation,
        body: { context: "ctx-op", selection: "failed", planId: plan.planId },
      }
    }
    d.actions.toggleLoss()
    await assert.rejects(d.source.submit(c), /lost reply/)
    d.advance()
    const after = await d.source.read(detail)
    const ref = reference(c)
    for (const change of [
      { target: "other" },
      { context: "other" },
      { operation: "retry" },
      { runId: "rerun" },
      { orgId: "o2" },
    ])
      assert.deepEqual(await d.source.lookup({ ...ref, ...change }), w.hidden)
    const original = await d.source.lookup(ref)
    assert.equal(decodeReply(original, c, true).state, "committed")
    assert.deepEqual(await d.source.submit(c), original)
    assert.deepEqual(await d.source.read(detail), after)
  }
})
test("queue rejects stale, duplicate, hidden or inconsistent waits", async () => {
  const d = createDriver()
  await d.source.submit(retry)
  const { cursor } = await d.source.read(activity)
  const q = await d.source.queue(cursor)
  assert.throws(() => decodeQueue(q, "expired", ["o1", "o2"]))
  assert.throws(() => decodeQueue(q, cursor, ["o1"]))
  for (const extra of [q.items[0], { ...q.items[1], jobId: "x", workerHeld: true }])
    assert.throws(() => decodeQueue({ ...q, items: [...q.items, extra] }, cursor, ["o1", "o2"]))
  d.advance()
  assert.deepEqual(await d.source.queue(cursor), w.hidden)
})
test("a superseded preview cannot create a run or silently widen reuse", async () => {
  const d = createDriver()
  await d.source.submit(finish)
  const p = await d.source.preview({ ...base, selection: "failed" })
  d.actions.invalidate()
  const c = {
    ...base,
    key: "start",
    target: "r184",
    operation: "rerun",
    body: { context: "ctx-op", selection: "failed", planId: p.planId },
  }
  assert.equal((await d.source.submit(c)).code, "plan_changed")
  assert.deepEqual(await d.source.read(child), w.hidden)
  assert.equal(entity(await d.source.read(detail), "r184").linked, undefined)
})
test("restricted sessions cannot read queue, submit, preview or recover; delayed receipts are discarded", async () => {
  const d = createDriver()
  const signal = new AbortController()
  let deliver,
    updates = 0
  const t = tracker(
    { ...d.source, submit: () => new Promise((r) => (deliver = r)) },
    signal.signal,
    assert.fail,
    () => updates++,
  )
  const pending = t.submit(retry)
  signal.abort()
  deliver(run.retry.response)
  await pending
  assert.equal(updates, 1)
  const wrong = { ...run.retry.response, body: { ...run.retry.response.body, attemptId: "aw2" } }
  assert.throws(() => decodeReply(wrong, retry))
  assert.throws(() => decodeReply(run.finishFailed.response, retry))
  for (const mode of ["Status only", "Observer", "Empty workspace", "Signed out"]) {
    d.change(mode)
    assert.deepEqual(await d.source.submit(retry), w.hidden)
    assert.deepEqual(await d.source.lookup(reference(retry)), w.hidden)
    assert.deepEqual(await d.source.preview({ ...base, selection: "all" }), w.hidden)
    assert.deepEqual(await d.source.queue("x1"), w.hidden)
  }
})
