import { test } from "node:test"
import assert from "node:assert/strict"
import Ajv from "ajv/dist/2020.js"
import formats from "ajv-formats"
import { createDriver } from "../scenario/driver.ts"
import { scenes, setupDriver, recoveryDriver } from "../scenario/setup.ts"
import { decodeSetup, decodeRecovery } from "../src/setup.ts"
import { decodeResource, decodeResourcePlan } from "../src/resources.ts"
import { session } from "../src/contracts.ts"
import { setup } from "./resource-schema.mjs"
import resources from "../../spec/contracts/resources.schema.json" with { type: "json" }
import installation from "../../spec/contracts/setup.schema.json" with { type: "json" }

assert.deepEqual(setup, installation)
const ajv = formats(new Ajv({ strict: true })),
  validate = ajv.compile(resources),
  validateSetup = ajv.compile(installation)
const wire = (value, check = validate) => {
  assert(check(value), ajv.errorsText(check.errors))
  return value
}
const grant = { operation: "grantLogs", orgId: "o1", target: "validate", subject: "val", delegation: "d4" }
const binding = (operation, revision = 7) => ({ operation, revision, target: "qa-copy", orgId: "o1" })
const observe = { operation: "observeCopy", target: "t21", receipt: "api-v1", orgId: "o1" }
const retry = { operation: "retryNotification", target: "notice-181" }
const decision = (v, id, scope, action) =>
  v.people
    .find((p) => p.id === id)
    .scopes.find((s) => s.id === scope)
    .decisions.find((d) => d.action === action)
function harness() {
  const d = createDriver(),
    s = d.source
  const cursor = async () => (await s.read({ kind: "activity" })).cursor
  const viewer = async () => session.parse(await s.session())
  async function read(kind) {
    const c = await cursor()
    return decodeResource(wire(await s.resources(kind, c)), kind, c, await viewer())
  }
  async function preview(action) {
    const c = await cursor()
    const raw = await s.planResource(action, c)
    if (raw.status === 404) return
    const { planId, context } = decodeResourcePlan(wire(raw), action, c, await viewer(), s.now())
    return wire({ action, planId, context, key: `key-${planId}` })
  }
  async function commit(action) {
    const c = await preview(action)
    assert(c, JSON.stringify(action))
    const r = wire(await s.manage(c))
    assert.deepEqual(await s.manage(c), r)
    const { action: _, ...ref } = c
    assert.deepEqual(await s.lookupResource(wire(ref)), r)
    return r
  }
  return { d, s, viewer, read, cursor, preview, commit, a: d.managed.admin }
}
test("personal sessions survive narrower access; admin snapshots and old commands do not", async () => {
  const { d, s, read, preview, commit, cursor, viewer } = harness()
  const revoke = { operation: "revokeSession", target: "cli-2" }
  assert.equal(await preview({ ...revoke, target: "browser-1" }), undefined)
  await commit(revoke)
  assert.deepEqual(
    (await read("account")).sessions.map((r) => r.state),
    ["active", "revoked"],
  )
  const cmd = await preview(grant),
    v = await read("access")
  for (const name of ["Status only", "Empty workspace", "Observer", "Cam", "Release operator"]) {
    d.change(name)
    const me = await read("account")
    assert.equal(me.sessions.length, 1)
    assert.deepEqual(me.notifications, [])
    const narrowed = await viewer()
    assert.throws(() => decodeResource(v, "access", v.cursor, narrowed))
    for (const kind of ["access", "environments", "credentials", "administration"])
      assert.equal((await s.resources(kind, await cursor())).status, 404)
    assert.equal((await s.manage(cmd)).error, "forbidden")
    await s.signOut(new AbortController().signal)
    d.signIn("OIDC")
    assert.equal(d.mode, name)
    assert.deepEqual((await viewer()).resources, ["account"])
    assert.equal((await read("account")).sessions[0].method, "OIDC")
  }
  d.change("Operator")
  assert.equal((await s.manage(cmd)).error, "preview_changed")
  await s.signOut(new AbortController().signal)
  assert.equal((await s.session()).status, 401)
  assert.equal((await s.resources("account", "w1")).status, 401)
})
test("one pipeline delegation retains g8, excludes self-grants, and expires at confirmation", async () => {
  const { a, s, read, preview, commit } = harness()
  for (const altered of [
    { orgId: "o2" },
    { target: "billing" },
    { subject: "pat" },
    { delegation: "g8" },
    { descendants: true },
  ])
    assert.equal(await preview({ ...grant, ...altered }), undefined)
  const one = await commit(grant)
  assert.equal(decision(await read("access"), "val", "billing", "Read job logs").result, "allowed")
  assert.equal(decision(await read("access"), "val", "orders", "Read job logs").result, "denied")
  assert.equal(await preview(grant), undefined)
  await commit({ ...grant, operation: "removeLogs" })
  const v = await read("access")
  assert.equal(decision(v, "val", "billing", "View status").result, "allowed")
  assert.equal(decision(v, "val", "billing", "Read job logs").result, "denied")
  const c = await preview(grant)
  a.expire()
  assert.equal((await s.manage(c)).error, "preview_changed")
  const after = await read("access")
  assert.equal(after.delegation.state, "expired")
  assert.equal(after.delegation.grant, "absent")
  assert.equal(await preview(grant), undefined)
  const log = await read("administration")
  assert(log.events.some((e) => e.outcome.includes(one.commandId)))
  assert.match(log.events[0].outcome, /Refused/)
  a.selectAccess("Val suspended")
  assert(
    (await read("access")).people
      .find((p) => p.id === "val")
      .scopes.flatMap((s) => s.decisions)
      .every((x) => x.result === "denied"),
  )
  assert.equal(await preview(grant), undefined)
  a.selectAccess("Owner missing")
  assert.equal((await read("access")).service.state, "suspended")
  await commit({ operation: "revokeService", target: "svc7", orgId: "o1" })
  assert.equal((await read("access")).service.state, "revoked")
})
test("review explanation follows the approval revision, stale directory and membership period", async () => {
  const { a, d, s, read } = harness()
  const billing = async (id) => decision(await read("access"), id, "commerce", "Approve for Billing")
  assert.equal((await billing("cam")).result, "allowed")
  assert.equal((await billing("dev")).result, "denied")
  d.delivery.reset("Before removal")
  assert.equal((await billing("ben")).result, "recorded")
  d.delivery.event("Membership stale")
  assert.equal((await billing("cam")).result, "paused")
  d.delivery.event("Refresh membership")
  a.selectAccess("Ben rejoins")
  const v = await read("access")
  assert(v.teams.find((t) => t.id === "billing").members.includes("ben"))
  assert.equal((await billing("ben")).result, "denied")
  assert.equal(v.review.slots.find((s) => s.id === "billing").reviewer, undefined)
  const packet = await s.readDelivery({ kind: "approval", org: "o1", id: "p9" })
  assert.equal(v.review.revision, packet.review.revision)
})
test("branch denial covers all operations; authority, export and provider are separate checks", async () => {
  const { a, read, preview, commit } = harness()
  const branch = (await read("environments")).workloads[0]
  assert.equal(branch.message, "Operation unavailable for this workload.")
  assert(branch.operations.every((d) => d.result === "denied"))
  a.advance("withdraw")
  a.advance("issue")
  assert.equal((await read("credentials")).issued, undefined)
  a.selectQA("stale")
  assert.equal(await preview(binding("rotateBinding")), undefined)
  a.advance("refresh")
  a.advance("offline")
  assert.equal(await preview(binding("rotateBinding")), undefined)
  a.advance("online")
  await commit(binding("rotateBinding"))
  a.advance("issue")
  assert.equal((await read("credentials")).issued.version, "v5")
  await commit(binding("revokeBinding", 8))
  a.advance("send")
  assert.equal((await read("environments")).transfer.writes, 0)
})
test("rotation preserves the issued version, revocation leaves two deadlines and one uncertain write", async () => {
  const { a, s, read, preview, commit } = harness()
  const old = await preview(binding("rotateBinding"))
  a.advance("issue")
  assert.equal((await s.manage(old)).error, "preview_changed")
  const issued = (await read("credentials")).issued
  await commit(binding("rotateBinding"))
  assert.deepEqual((await read("credentials")).issued, issued)
  a.advance("send")
  assert.equal(await preview(binding("revokeBinding")), undefined)
  await commit(binding("revokeBinding", 8))
  a.advance("sessionEnd")
  const pending = await read("credentials")
  assert.equal(pending.write, "unknown")
  assert.equal(issued.version, "v4")
  assert.equal(issued.sessionUntil, pending.asOf)
  assert(Date.parse(pending.asOf) < Date.parse(issued.registryUntil))
  a.advance("registryEnd")
  assert.equal((await read("credentials")).write, "unknown")
  assert(!a.options().includes("send"))
  assert.equal(await preview({ ...observe, receipt: "api-preview" }), undefined)
  await commit(observe)
  const result = (await read("environments")).transfer
  assert.equal(result.observed, result.digest)
  assert.equal(result.writes, 1)
  assert.equal(result.deployments, 0)
  assert.equal(await preview(observe), undefined)
})
test("delivery replay cannot repeat the original failure or retry an uncertain notification", async () => {
  const { a, d, s, read, preview, commit } = harness()
  const target = { kind: "run", org: "o1", run: "tax" }
  const before = await s.read(target)
  await commit(retry)
  assert.equal(await preview(retry), undefined)
  a.deliver("unknown")
  assert.equal(await preview(retry), undefined)
  await commit({ operation: "markRead", target: "notice-181" })
  d.advance()
  const n = (await read("account")).notifications
  assert.equal(n[0].status, "suppressed")
  assert.equal(n[1].status, "unknown")
  assert(n[1].read)
  assert.deepEqual(await s.read(target), before)
})
test("notification retries recheck the route and stop after one provider retry", async () => {
  for (const outcome of ["suppressed", "failed", "accepted"]) {
    const { a, read, preview, commit } = harness()
    await commit(retry)
    a.deliver(outcome)
    const n = (await read("account")).notifications.find((n) => n.id === retry.target)
    assert.equal(n.attempts, outcome === "suppressed" ? 1 : 2)
    assert.equal(n.status, outcome)
    assert.equal(await preview(retry), undefined)
  }
})
test("invalid credential fields, grants, session and observation projections fail closed", async () => {
  const { a, read, viewer } = harness()
  const v = await viewer()
  const bad = (row) => assert.throws(() => decodeResource(row, row.kind, row.cursor, v))
  a.selectQA("revoked")
  const b = await read("credentials")
  bad({ ...b, value: "forbidden" })
  bad({ ...b, canRotate: true })
  bad({ ...b, issued: undefined })
  const env = await read("environments")
  bad({ ...env, transfer: { ...env.transfer, state: "verified", observed: "other" } })
  const me = await read("account")
  bad({ ...me, sessions: me.sessions.slice(1) })
  const access = await read("access")
  bad({ ...access, service: { ...access.service, owner: undefined } })
})
test("setup isolates public failure states, pinned worker identity, verified recovery and one first run", async () => {
  const d = setupDriver(),
    read = () => decodeSetup(wire(d.read(), validateSetup))
  const command = (operation) => {
    const { revision, context } = read()
    return wire({ revision, context, key: `key-${revision}`, operation }, validateSetup)
  }
  const commit = async (operation) => {
    const c = command(operation),
      result = wire(await d.submit(c), validateSetup)
    assert.deepEqual(await d.submit(c), result)
    return read()
  }
  for (const scene of Object.keys(scenes)) {
    d.reset(scene)
    read()
  }
  for (const scene of ["missing", "used", "expired", "new"]) {
    d.reset(scene)
    assert.equal(read().status, undefined)
    assert.equal((await d.submit(command("organization"))).error, "refused")
  }
  d.event("expire")
  d.event("register")
  assert.equal(read().phase, "expired")
  d.event("reissue")
  d.event("register")
  d.event("proof")
  d.event("signIn")
  assert.deepEqual(read().status.grants, ["Installation operator"])
  assert(!(await commit("organization")).status.maintainer)
  await commit("project")
  const local = command("local")
  d.event("noKvm")
  assert.equal((await d.submit(local)).error, "refused")
  assert.equal((await d.submit(command("local"))).error, "refused")
  await commit("remote")
  d.event("redeem")
  d.event("disconnect")
  assert.equal((await d.submit(command("smoke"))).error, "refused")
  d.event("reconnect")
  d.event("reconcile")
  assert.equal(read().status.worker.id, "remote-1")
  await commit("smoke")
  await commit("backup")
  d.event("fail")
  assert.equal(read().status.backup, undefined)
  await commit("retry")
  d.event("copy")
  assert.equal(read().status.backup, "B2")
  assert.equal((await d.submit(command("connect"))).error, "refused")
  d.event("drill")
  d.event("authorize")
  assert.equal((await commit("connect")).status.run, undefined)
  const enable = command("enable")
  d.drop()
  await assert.rejects(d.submit(enable))
  const { operation, ...ref } = enable
  assert.equal(wire(await d.lookup(ref), validateSetup).operation, operation)
  assert.equal(read().status.run.jobs.filter((j) => j.attempt).length, 0)
  assert.equal((await d.submit(command("enable"))).error, "refused")
  d.event("assign")
  d.event("finish")
  d.event("clean")
  const final = read()
  assert.equal(final.phase, "passed")
  assert.equal(final.status.run.number, 1)
  assert.equal(final.status.run.jobs.length, 2)
  assert.equal(final.status.run.deployments, 0)
  assert.throws(() => decodeSetup({ ...final, status: { ...final.status, drilled: false } }))
  d.reset("new")
  assert.equal((await d.lookup(ref)).error, "unavailable")
})
test("isolated recovery cannot reopen dispatch, ordinary sessions or replay a publication", () => {
  const d = recoveryDriver()
  for (let i = 0; i < 4; i++) {
    const v = decodeRecovery(wire(d.read(), validateSetup))
    assert.equal(v.oldContextAccepted || v.ordinarySignIn || v.dispatch, false)
    assert.equal(v.writes, 0)
    assert.equal(v.publication, i === 3 ? "verified" : "unknown")
    assert.throws(() => decodeRecovery({ ...v, dispatch: true }))
    d.next()
  }
})
