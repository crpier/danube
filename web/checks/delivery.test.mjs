import { test } from "node:test"
import assert from "node:assert/strict"
import Ajv from "ajv/dist/2020.js"
import formats from "ajv-formats"
import schema from "../../spec/contracts/workspace.schema.json" with { type: "json" }
import review from "../../examples/clients/review.json" with { type: "json" }
import delivery from "../../examples/clients/delivery.json" with { type: "json" }
import { createDriver } from "../scenario/driver.ts"
import { decodeDelivery, applyDelivery, watchDelivery } from "../src/delivery.ts"
import { session, activityView } from "../src/contracts.ts"
import { subscribe } from "../src/feed.ts"
import { decodeReply, tracker } from "../src/commands.ts"

const ajv = formats(new Ajv({ strict: true, strictRequired: false }))
ajv.compile(schema)
function wire(name, raw) {
  const check = ajv.getSchema(`${schema.$id}#/$defs/${name}`)
  assert(check(raw), `${name}: ${ajv.errorsText(check.errors)}`)
}
const approval = { org: "o1", kind: "approval", id: "p9" }
const release = { org: "o1", kind: "release", id: "R17" }
const activity = { kind: "activity" }
const base = { orgId: "o1", releaseId: "R17" }
const vote = { ...base, key: "k-vote-cam", operation: "vote", target: "p9", body: review.review.body }
const observe = {
  ...base,
  key: "k-read-db",
  operation: "observe",
  target: "db",
  body: delivery.reconcile.body,
}
const channel = { ...observe, key: "read-channel", target: "channel" }
const withdraw = {
  ...base,
  operation: "withdraw",
  target: "p9",
  key: "withdraw",
  body: { bindingId: "b9", slot: "billing", context: "ctx-cam", expectedRevision: 7 },
}
const reference = ({ body, ...c }) => ({ ...c, context: body.context })
const op = (p, id) => p.operations.find((o) => o.id === id)
const settle = () => new Promise((r) => setImmediate(r))
async function watch(d, t = approval) {
  const { source } = d
  const viewer = session.parse(await source.session())
  const local = new AbortController()
  let state,
    index,
    reads = 0
  const opts = {
    viewer,
    signal: local.signal,
    reset: assert.fail,
    source: {
      ...source,
      readDelivery: (t) => {
        reads++
        return source.readDelivery(t)
      },
      followDelivery: (t, c, s, send) =>
        source.followDelivery(t, c, s, (p) => {
          wire(
            p.type === "view.current" ? "Current" : p.type === "view.reset" ? "Reset" : "DeliveryChange",
            p,
          )
          send(p)
        }),
    },
  }
  watchDelivery(t, { ...opts, publish: (s) => (state = s) })
  subscribe(activity, { ...opts, publish: (s) => (index = s) })
  await settle()
  return {
    local,
    get state() {
      return state
    },
    get index() {
      return index
    },
    async read() {
      const raw = await source.readDelivery(t)
      wire("DeliverySnapshot", raw)
      const summary = await source.read(activity)
      wire("ActivitySnapshot", summary)
      assert.equal(state.status, "Live")
      assert.equal(index.status, "Live")
      assert.deepEqual(index.view, activityView.parse(summary))
      assert.equal(state.view.revision, index.view.delivery[0].revision)
      assert.deepEqual(state.view, decodeDelivery(raw, t, viewer))
      assert.equal(reads, 1)
      return state.view
    },
  }
}
test("reviewer removal preserves Orders, changes the personal count and requires one confirmed vote", async () => {
  const d = createDriver()
  d.change("Cam")
  d.delivery.reset("Before removal")
  const w = await watch(d)
  const before = await w.read()
  assert.equal(before.state, "approved")
  assert.equal(w.index.view.delivery[0].canReview, false)
  d.delivery.event("Remove Ben")
  const after = await w.read()
  assert.deepEqual(after.binding, before.binding)
  assert.deepEqual(after.review.votes, [{ slot: "orders", person: "ana" }])
  assert.deepEqual(after.review.eligibleSlots, ["billing"])
  assert(w.index.view.delivery[0].canReview)
  assert.equal(
    (await d.source.submit({ ...vote, key: "old", body: { ...vote.body, expectedRevision: 5 } })).code,
    "stale_decision",
  )
  assert.equal(
    (await d.source.submit({ ...vote, key: "wrong", body: { ...vote.body, slot: "orders" } })).status,
    403,
  )
  wire("Vote", vote.body)
  const [accepted, loser] = await Promise.all([
    d.source.submit(vote),
    d.source.submit({ ...vote, key: "other" }),
  ])
  assert.deepEqual(accepted, review.review.response)
  assert.equal(loser.code, "stale_decision")
  wire("Receipt", accepted.body)
  assert.equal(w.index.view.delivery[0].canReview, false)
  const queued = await w.read()
  assert.equal(queued.review.handoff, "queued")
  assert.equal(queued.publication, "waiting")
  assert.equal(queued.deployment, "waiting")
  wire("Withdraw", withdraw.body)
  const result = await d.source.submit(withdraw)
  wire("Receipt", result.body)
  assert.equal(decodeReply(result, withdraw).receipt.state, "awaiting_approval")
  assert.deepEqual((await w.read()).review.votes, after.review.votes)
  assert.deepEqual(await d.source.submit(vote), accepted)
  assert.equal(
    (await d.source.submit({ ...vote, body: { ...vote.body, decision: "reject" } })).code,
    "key_reused",
  )
  const reject = {
    ...vote,
    key: "deny",
    body: { ...vote.body, expectedRevision: 8, decision: "reject", reason: "Need more evidence" },
  }
  assert.equal(decodeReply(await d.source.submit(reject), reject).receipt.state, "rejected")
  d.delivery.event("Dispatch publication")
  assert.equal((await w.read()).review.handoff, "closed")
})
test("lost vote and observation recover once without replaying either command or rewinding the feed", async () => {
  for (const c of [vote, observe]) {
    const d = createDriver()
    d.change(c === vote ? "Cam" : "Release operator")
    if (c === observe) d.delivery.reset("Partial deployment")
    const w = await watch(d, c === vote ? approval : release)
    let entry,
      submits = 0,
      lookups = 0
    const t = tracker(
      {
        ...d.source,
        submit: (q) => {
          submits++
          return d.source.submit(q)
        },
        lookup: (q) => {
          lookups++
          wire("DeliveryLookup", q)
          assert.deepEqual(q, reference(entry.command))
          return d.source.lookup(q)
        },
      },
      w.local.signal,
      assert.fail,
      (entries) => (entry = entries.get("o1/releases/R17")),
    )
    d.delivery.toggleLoss()
    const { key, ...intent } = c
    await Promise.all([t.submit(intent), t.submit(intent)])
    assert.equal(entry.outcome.state, "unconfirmed")
    if (c === vote) d.delivery.event("Dispatch publication")
    else d.delivery.resolve("Verified")
    const newer = await w.read()
    assert.equal(newer.review.handoff, "dispatched")
    await Promise.all([t.recover("o1", "releases/R17"), t.recover("o1", "releases/R17")])
    assert.equal(submits, 1)
    assert.equal(lookups, 1)
    assert.deepEqual(
      entry.outcome.receipt,
      c === vote ? review.review.response.body : delivery.reconcile.response.body,
    )
    assert.deepEqual(await w.read(), newer)
    assert.equal(newer.review.votes.filter((v) => v.person === "cam").length, 1)
    if (c === observe) assert.equal(newer.deployment, "verified")
    else assert.equal((await d.source.submit(withdraw)).code, "stale_decision")
  }
})
test("changed binding, expired window, stale membership and QA drift block dispatch", async () => {
  const d = createDriver()
  d.change("Cam")
  d.delivery.toggleRace()
  assert.equal((await d.source.submit(vote)).code, "review_superseded")
  assert.equal((await d.source.readDelivery(approval)).state, "superseded")
  d.delivery.reset("Before removal")
  d.delivery.event("Membership stale")
  assert.equal((await d.source.readDelivery(approval)).review.handoff, "paused")
  d.delivery.event("Refresh membership")
  assert.deepEqual((await d.source.readDelivery(approval)).review.eligibleSlots, ["billing"])
  d.delivery.event("Expire approval")
  assert.equal((await d.source.readDelivery(approval)).state, "expired")
  for (const preset of ["QA restart", "QA drift"]) {
    d.delivery.reset(preset)
    const w = await watch(d)
    const view = await w.read()
    assert.equal(view.state, "blocked")
    assert.equal(view.evidence.passedShards, preset === "QA drift" ? 80 : 79)
    if (preset === "QA restart") assert.deepEqual(view.evidence.missing, [80])
    assert.equal(view.evidence.result, preset === "QA drift" ? "inconclusive" : "incomplete")
    assert.deepEqual(view.review.allowedActions, [])
    assert.equal((await d.source.submit(vote)).code, "stale_decision")
    d.delivery.event("Dispatch publication")
    assert.equal((await w.read()).publication, "waiting")
    w.local.abort()
  }
})
test("publication gap permits only channel observation, then a separate rollout with immutable receipts", async () => {
  const d = createDriver()
  d.change("Release operator")
  d.delivery.reset("Partial publication")
  const w = await watch(d, release)
  const gap = await w.read()
  assert.equal(gap.publication, "partial")
  assert.equal(gap.deployment, "waiting")
  assert(w.index.view.delivery[0].needsRecovery)
  for (const target of ["do", "db", "copy", "version"]) {
    assert.equal(
      (await d.source.submit({ ...channel, target, key: `read-${target}` })).code,
      "reconciliation_required",
    )
  }
  wire("Observe", channel.body)
  const reply = await d.source.submit(channel)
  wire("Receipt", reply.body)
  assert.equal(op(await w.read(), "channel").state, "reconciling")
  d.delivery.event("Dispatch rollout")
  assert.equal((await w.read()).deployment, "waiting")
  d.delivery.resolve("Verified")
  const ready = await w.read()
  assert.equal(ready.publication, "verified")
  assert.equal(ready.deployment, "waiting")
  d.delivery.event("Dispatch rollout")
  const partial = await w.read()
  for (const id of ["copy", "version"]) assert.deepEqual(op(partial, id), op(gap, id))
  assert.equal(op(partial, "do").receipt, "ro17")
  assert.equal(op(partial, "db").state, "unknown")
  assert.deepEqual(await d.source.submit(observe), delivery.reconcile.response)
  d.delivery.resolve("Verified")
  const final = await w.read()
  assert.equal(final.targetClaim, "released")
  assert.equal(final.deployment, "verified")
  assert.equal(op(final, "db").receipt, "rb9")
  assert.deepEqual(op(final, "do"), op(partial, "do"))
  assert.deepEqual(await d.source.lookup(reference(channel)), reply)
  assert.deepEqual(await d.source.submit(observe), delivery.reconcile.response)
})
test("timeout, rollback and conflict retain the target and cannot imply verified deployment", async () => {
  for (const result of ["Timeout", "Provider rollback", "Target changed"]) {
    const d = createDriver()
    d.change("Release operator")
    d.delivery.reset("Partial deployment")
    const w = await watch(d, release)
    const first = await w.read()
    await d.source.submit(observe)
    d.delivery.resolve(result)
    const v = await w.read()
    const billing = op(v, "db")
    assert.equal(
      billing.state,
      { Timeout: "unknown", "Provider rollback": "rolled_back", "Target changed": "conflict" }[result],
    )
    assert.equal(billing.observed, result === "Provider rollback" ? "billing-B8" : undefined)
    assert.deepEqual(billing.allowedActions, result === "Timeout" ? ["reconcile"] : [])
    assert.equal(v.deployment, "partial")
    assert.equal(v.targetClaim, "held")
    assert.deepEqual(op(v, "do"), op(first, "do"))
    if (result === "Timeout") {
      assert.equal((await d.source.submit({ ...observe, key: "late" })).code, "stale_operation")
      const again = { ...observe, key: "again", body: { ...observe.body, expectedRevision: 5 } }
      assert.equal(decodeReply(await d.source.submit(again), again).receipt.revision, 6)
      d.delivery.resolve("Verified")
      assert.equal((await w.read()).deployment, "verified")
    }
  }
})
test("narrowing scope drops pending views, receipts and operation details, including delayed packets", async () => {
  const d = createDriver()
  d.change("Cam")
  let send, state
  const old = new AbortController()
  const source = {
    ...d.source,
    followDelivery: (t, c, s, f) => {
      send = f
    },
  }
  watchDelivery(approval, {
    source,
    viewer: session.parse(await source.session()),
    signal: old.signal,
    publish: (v) => (state = v),
    reset: assert.fail,
  })
  await settle()
  old.abort()
  state = undefined
  await d.source.submit(vote)
  for (const mode of ["Operator", "Status only", "Observer", "Release operator"]) {
    d.change(mode)
    assert.equal((await d.source.lookup(reference(vote))).status, 404)
    assert.equal((await d.source.submit(vote)).status, 404)
    if (mode !== "Release operator") assert.equal((await d.source.submit(observe)).status, 404)
    if (mode === "Status only" || mode === "Observer") {
      for (const target of [approval, release]) {
        const w = await watch(d, target)
        const v = await w.read()
        assert.doesNotMatch(
          JSON.stringify(v),
          /cam|billing|ben|orders|receipt|b9|cfg9|aws|verified-queue|allowedActions/i,
        )
        const restricted = session.parse(await d.source.session())
        assert.throws(() => decodeDelivery({ ...v, votes: [] }, target, restricted))
        w.local.abort()
      }
    }
  }
  send({ type: "view.reset", reason: "reauthorize" })
  assert.equal(state, undefined)
})
test("malformed evidence, privilege, identity, component and continuity claims are rejected", async () => {
  const d = createDriver()
  d.change("Release operator")
  d.delivery.reset("Partial deployment")
  const viewer = session.parse(await d.source.session())
  const raw = await d.source.readDelivery(release)
  for (const mutate of [
    (v) => (v.viewer = "cam"),
    (v) => (v.review.bindingId = "b10"),
    (v) => (v.binding.candidateId = "R18"),
    (v) => (v.review.votes[1].person = "ana"),
    (v) => (v.review.votes[1].person = v.binding.requester),
    (v) => (v.evidence.endGeneration = "qa43"),
    (v) => (v.evidence.passedShards = 79),
    (v) => (op(v, "do").observed = "orders-O16"),
    (v) => (op(v, "do").allowedActions = ["reconcile"]),
    (v) => (op(v, "db").subject = "billing-B8"),
    (v) => (v.targetClaim = "released"),
    (v) => (v.deployment = "verified"),
    (v) => v.operations.pop(),
  ]) {
    const bad = structuredClone(raw)
    mutate(bad)
    assert.throws(() => decodeDelivery(bad, release, viewer))
  }
  await d.source.submit(observe)
  const next = await d.source.readDelivery(release)
  const change = {
    type: "release.changed",
    cursor: next.cursor,
    revision: next.revision,
    baseRevision: raw.revision,
    snapshot: next,
  }
  const initial = decodeDelivery(raw, release, viewer)
  assert.throws(() => applyDelivery(initial, { ...change, baseRevision: 99 }, release, viewer))
  op(next, "do").receipt = "different"
  assert.throws(() => applyDelivery(initial, change, release, viewer))
})
test("detail loses freshness independently and reconnection cannot replace a newer decision", async () => {
  const d = createDriver()
  d.change("Cam")
  const w = await watch(d)
  d.delivery.toggleStall()
  assert.equal(w.state.status, "Stale")
  assert.equal(w.index.status, "Live")
  d.delivery.toggleStall()
  assert.equal((await w.read()).state, "awaiting_approval")
  d.delivery.toggleLoss()
  await assert.rejects(d.source.submit(vote))
  d.delivery.expire()
  assert.equal(decodeReply(await d.source.lookup(reference(vote)), vote, true).state, "inspect_history")
  assert.equal((await w.read()).state, "approved")
})
