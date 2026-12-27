import { z } from "zod"
import { approvalState, id, key, progress, revision, text, type Session } from "./contracts.ts"
import { watchProjection, type Options } from "./feed.ts"

export type DeliveryTarget = { kind: "approval" | "release"; org: string; id: string }
const positive = z.int().positive()
const slot = id<"slot">()
const binding = z.strictObject({
  id: id<"binding">(),
  candidateId: id<"release">(),
  requester: id<"actor">(),
  target: text,
  expectedGeneration: key,
  config: key,
  policy: key,
  deadline: z.iso.datetime(),
  registry: text,
  publicationSubject: key,
  components: z
    .array(z.strictObject({ slot, name: text, current: key, proposed: key, source: key }))
    .min(1)
    .max(32),
  acceptance: key,
  prerequisite: key,
  intermediateCompatibility: z.literal("verified"),
})
const evidence = z.strictObject({
  id: key,
  deploymentId: key,
  generation: key,
  endGeneration: key,
  config: key,
  requiredShards: positive,
  passedShards: z.int().nonnegative(),
  limit: positive,
  result: z.enum(["verified", "inconclusive", "incomplete"]),
  waitingCandidate: key.optional(),
  missing: z.array(positive).min(1).max(100).optional(),
  sessionClaim: z.literal("held").optional(),
  prerequisite: key,
  prerequisiteResult: z.literal("verified"),
})
const review = z.strictObject({
  revision: revision<"approval decision">(),
  bindingId: id<"binding">(),
  handoff: z.enum([
    "waiting_for_capacity",
    "waiting_for_review",
    "queued",
    "paused",
    "dispatched",
    "closed",
  ]),
  votes: z.array(z.strictObject({ slot, person: id<"actor">() })).max(32),
  eligibleSlots: z.array(slot).max(32),
  allowedActions: z.array(z.enum(["review", "withdraw_vote"])).max(2),
  reason: text.optional(),
  eligibility: text.optional(),
})
const op = z.strictObject({
  id: id<"operation">(),
  kind: z.enum(["component", "copy", "version", "channel"]),
  name: text,
  subject: key,
  revision: revision<"operation">(),
  state: z.enum(["waiting", "verified", "unknown", "reconciling", "rolled_back", "conflict"]),
  observed: key.optional(),
  receipt: key.optional(),
  reason: z.enum(["reply_lost", "timeout", "target_changed", "provider_rollback"]).optional(),
  allowedActions: z.array(z.literal("reconcile")).max(1),
})
export type Operation = z.output<typeof op>
const common = {
  orgId: id<"org">(),
  revision: positive,
  cursor: text,
  state: approvalState,
  deployment: progress,
}
const status = z.strictObject({
  ...common,
  access: z.literal("status"),
  kind: z.enum(["approval", "release"]),
  id: key,
  remaining: z.int().nonnegative().optional(),
})
const packet = z.strictObject({
  ...common,
  access: z.literal("packet"),
  viewer: id<"actor">(),
  name: text,
  approvalId: id<"approval">(),
  releaseId: id<"release">(),
  binding,
  evidence,
  review,
  publication: progress,
  targetClaim: z.enum(["waiting", "held", "released"]),
  operations: z.array(op).max(35),
  history: z.array(z.strictObject({ id: key, at: z.iso.datetime(), message: text })).max(100),
})
const projection = z.discriminatedUnion("access", [packet, status])
export type Packet = z.output<typeof packet>
export type Delivery = z.output<typeof projection>
function check(value: unknown): asserts value {
  if (!value) throw Error("Inconsistent delivery projection")
}
const unique = (values: string[]) => new Set(values).size === values.length
export function decodeDelivery(raw: unknown, target: DeliveryTarget, viewer: Session): Delivery {
  const v = projection.parse(raw)
  check(v.orgId === target.org && viewer.organizations.some((o) => o.id === target.org))
  if (v.access === "status") {
    check(v.kind === target.kind && v.id === target.id)
    return v
  }
  check(
    v.viewer === viewer.actorId && (target.kind === "approval" ? v.approvalId : v.releaseId) === target.id,
  )
  const { binding: b, evidence: e, review: r, operations: ops } = v
  check(unique(v.history.map((h) => h.id)))
  check(
    b.id === r.bindingId &&
      b.candidateId === v.releaseId &&
      e.id === b.acceptance &&
      e.prerequisite === b.prerequisite,
  )
  check(
    e.passedShards <= e.requiredShards &&
      (e.result === "verified"
        ? e.generation === e.endGeneration && e.passedShards === e.requiredShards
        : e.result === "inconclusive"
          ? e.generation !== e.endGeneration
          : e.passedShards < e.requiredShards),
  )
  check((v.state === "blocked") === (e.result !== "verified"))
  if (e.result === "incomplete") {
    check(
      e.waitingCandidate &&
        e.sessionClaim === "held" &&
        e.missing &&
        e.missing.length === e.requiredShards - e.passedShards,
    )
    check(new Set(e.missing).size === e.missing.length && e.missing.every((n) => n <= e.requiredShards))
  } else check(!e.waitingCandidate && !e.missing && !e.sessionClaim)
  const slots = b.components.map((c) => c.slot)
  check(unique(slots) && unique(r.votes.map((x) => x.slot)) && unique(r.votes.map((x) => x.person)))
  check(r.votes.every((x) => slots.includes(x.slot) && x.person !== b.requester))
  check(
    unique(r.eligibleSlots) &&
      r.eligibleSlots.every((s) => slots.includes(s) && !r.votes.some((x) => x.slot === s)),
  )
  const canVote = r.allowedActions.includes("review"),
    canWithdraw = r.allowedActions.includes("withdraw_vote")
  check(canVote === r.eligibleSlots.length > 0 && unique(r.allowedActions))
  if (canVote)
    check(
      r.eligibility &&
        v.state === "awaiting_approval" &&
        v.viewer !== b.requester &&
        !r.votes.some((x) => x.person === v.viewer),
    )
  if (canWithdraw)
    check(
      v.state === "approved" && r.handoff !== "dispatched" && r.votes.some((x) => x.person === v.viewer),
    )
  if (v.state === "approved")
    check(
      r.votes.length === slots.length &&
        ["queued", "waiting_for_capacity", "dispatched"].includes(r.handoff),
    )
  else if (v.state === "awaiting_approval")
    check(r.handoff === "waiting_for_review" && r.votes.length < slots.length)
  else check(r.handoff === "closed" || r.handoff === "paused")
  check(unique(ops.map((o) => o.id)) && unique(ops.flatMap((o) => (o.receipt ? [o.receipt] : []))))
  const components = ops.filter((o) => o.kind === "component")
  const pub = ops.filter((o) => o.kind !== "component")
  check(
    components.length === slots.length &&
      components.every(
        (o, i) => o.name === b.components[i]!.name && o.subject === b.components[i]!.proposed,
      ),
  )
  check(
    pub.length === 3 &&
      unique(pub.map((o) => o.kind)) &&
      pub.every((o) => o.subject === b.publicationSubject),
  )
  for (const o of ops) {
    if (o.state === "verified") check(o.observed === o.subject && o.receipt && !o.reason)
    else check(!o.receipt)
    if (o.state === "unknown") check(o.reason === "reply_lost" || o.reason === "timeout")
    if (o.state === "waiting" || o.state === "reconciling") check(!o.observed && !o.reason)
    if (o.state === "rolled_back")
      check(o.observed && o.observed !== o.subject && o.reason === "provider_rollback")
    if (o.state === "conflict") check(o.reason === "target_changed")
    if (o.allowedActions.length) check(o.state === "unknown" && r.handoff === "dispatched")
  }
  const result = (rows: Operation[]) =>
    rows.every((o) => o.state === "verified")
      ? "verified"
      : rows.every((o) => o.state === "waiting")
        ? "waiting"
        : "partial"
  check(result(pub) === v.publication && result(components) === v.deployment)
  if (v.publication !== "verified") check(v.deployment === "waiting")
  if (r.handoff !== "dispatched") check(v.publication === "waiting" && v.targetClaim === "waiting")
  else
    check(v.state === "approved" && v.targetClaim === (v.deployment === "verified" ? "released" : "held"))
  return v
}
const change = z.strictObject({
  type: z.enum(["approval.changed", "release.changed"]),
  baseRevision: positive,
  revision: positive,
  cursor: text,
  snapshot: z.unknown(),
})
export function applyDelivery(previous: Delivery, raw: unknown, target: DeliveryTarget, viewer: Session) {
  const c = change.parse(raw)
  const next = decodeDelivery(c.snapshot, target, viewer)
  check(
    c.type === `${target.kind}.changed` &&
      previous.revision === c.baseRevision &&
      next.revision === c.revision &&
      next.cursor === c.cursor &&
      next.cursor !== previous.cursor &&
      c.revision > c.baseRevision &&
      next.access === previous.access,
  )
  if (next.access === "packet" && previous.access === "packet") {
    check(
      next.approvalId === previous.approvalId &&
        JSON.stringify(next.binding) === JSON.stringify(previous.binding),
    )
    check(next.review.revision >= previous.review.revision)
    if (next.review.revision === previous.review.revision) {
      check(
        previous.state === next.state &&
          previous.review.handoff === next.review.handoff &&
          JSON.stringify(previous.review.votes) === JSON.stringify(next.review.votes),
      )
    }
    for (const prior of previous.operations) {
      const current = next.operations.find((o) => o.id === prior.id)
      check(
        current &&
          prior.subject === current.subject &&
          prior.kind === current.kind &&
          prior.revision <= current.revision,
      )
      if (prior.revision === current.revision)
        check(prior.state === current.state && prior.observed === current.observed)
      if (prior.state === "verified")
        check(current.receipt === prior.receipt && current.state === "verified")
    }
  }
  return next
}
export function watchDelivery(target: DeliveryTarget, opts: Options<Delivery>) {
  return watchProjection(opts, {
    kind: target.kind,
    read: (signal) => opts.source.readDelivery(target, signal),
    follow: (after, signal, receive, report, fallback) =>
      opts.source.followDelivery(target, after, signal, receive, report, fallback),
    decode: (raw) => decodeDelivery(raw, target, opts.viewer),
    change: (prev, raw) => applyDelivery(prev, raw, target, opts.viewer),
  })
}
