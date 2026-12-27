import sample from "../../examples/clients/commerce.json" with { type: "json" }
import review from "../../examples/clients/review.json" with { type: "json" }
import delivery from "../../examples/clients/delivery.json" with { type: "json" }
import edges from "../../examples/clients/edge-cases.json" with { type: "json" }
import workspace from "../../examples/clients/workspace.json" with { type: "json" }
import {
  deliveryEnvelope,
  deliveryLookup,
  type DeliveryCommand,
  type DeliveryLookup,
} from "../src/commands.ts"
import type { DeliveryTarget } from "../src/delivery.ts"
import type { Mode } from "./driver.ts"

const rows = review.reviewer.snapshot.entities
const original = rows.find((e) => e.kind === "binding")!
const comparison = rows.find((e) => e.kind === "comparison")!
const evidence = rows.find((e) => e.deploymentId)!
const recorded = delivery.operator.snapshot.entities
const restart = edges.cases.find((e) => e.id === "qa-restart")!
const qa = restart.given
const binding = {
  id: original.id,
  candidateId: original.candidateId!,
  requester: original.requester!,
  target: original.target!,
  expectedGeneration: original.expectedGeneration!,
  config: original.config!,
  policy: original.policy!,
  deadline: original.deadline!,
  registry: sample.registry,
  publicationSubject: sample.publish[0]!.subject,
  acceptance: evidence.id,
  prerequisite: rows.find((e) => e.kind === "evidence" && !e.deploymentId)!.id,
  intermediateCompatibility: comparison.intermediateCompatibility!,
  components: comparison.order!.map((slot, i) => ({
    slot,
    name: sample.components[i]!,
    current: comparison.current![i]!,
    proposed: comparison.proposed![i]!,
    source: original.sourceRevisions![i]!,
  })),
}
const refusal = (code: string, status = 409) => ({
  status,
  code,
  title: "Decision unavailable",
  requestId: "req9",
  type: `urn:danube:${code}`,
})
export const actor = (mode: Mode) =>
  mode === "Cam" ? "cam" : mode === "Release operator" ? "release_operator" : "operator"
const contextFor = (mode: Mode) =>
  mode === "Cam" ? "ctx-cam" : mode === "Release operator" ? "ctx-release" : undefined
export const presets = [
  "Before removal",
  "Billing review",
  "QA restart",
  "QA drift",
  "Partial publication",
  "Partial deployment",
] as const
export type Preset = (typeof presets)[number]
export const results = ["Verified", "Timeout", "Provider rollback", "Target changed"] as const
export type Result = (typeof results)[number]
type Phase =
  | "before"
  | "review"
  | "approved"
  | "expired"
  | "rejected"
  | "superseded"
  | "stale"
  | "restart"
  | "drift"
  | "publication"
  | "published"
  | "deployment"
  | "verified"
type Event =
  | "Remove Ben"
  | "Membership stale"
  | "Refresh membership"
  | "Replace Billing artifact"
  | "Expire approval"
  | "Dispatch publication"
  | "Dispatch rollout"
type Op = {
  id: string
  kind: string
  name: string
  subject: string
  revision: number
  state: string
  observed?: string
  receipt?: string
  reason?: string
}
const pending = (): Op[] => [
  ...sample.publish.map(({ receipt, ...o }) => ({ ...o, revision: 1, state: "waiting" })),
  ...recorded
    .filter((e) => e.kind === "operation")
    .map((e, i) => ({
      id: e.id,
      kind: "component",
      name: sample.components[i]!,
      subject: e.subject!,
      revision: 1,
      state: "waiting",
    })),
]
function publication(complete: boolean): Op[] {
  return pending().map((o) => {
    const r = sample.publish.find((p) => p.id === o.id)
    if (!r) return o
    return !complete && o.kind === "channel"
      ? { ...o, revision: 3, state: "unknown", reason: "reply_lost" }
      : { ...o, revision: 2, state: "verified", observed: o.subject, receipt: r.receipt }
  })
}
function rollout(ops: Op[]): Op[] {
  return ops.map((o) => {
    const r = recorded.find((e) => e.id === o.id)
    if (!r) return o
    return r.receipt
      ? { ...o, revision: 2, state: r.state!, observed: r.observed!, receipt: r.receipt }
      : { ...o, revision: r.revision!, state: r.state!, reason: r.reason! }
  })
}
export function commerce(mode: () => Mode, now: () => number, notify: (reset: boolean) => void) {
  let phase: Phase = "review",
    revision = 1,
    publicRevision = 1,
    decision = 6,
    serial = 0
  let votes = [{ slot: "orders", person: "ana" }]
  let eventNumber = 0
  const record = (entry: { at: string; message: string }) => ({ ...entry, id: `history-${++eventNumber}` })
  let history = sample.history.slice(0, 2).map(record)
  let ops = pending()
  let reason: string | undefined
  let lose = false,
    race = false,
    expired = false,
    stalled = false
  const receipts = new Map<string, { request: DeliveryCommand; reply: unknown }>()
  const full = () => ["Operator", "Cam", "Release operator"].includes(mode())
  const visible = () => full() || mode() === "Status only" || mode() === "Observer"
  const dispatched = () => ["publication", "published", "deployment", "verified"].includes(phase)
  const approved = () => dispatched() || phase === "approved" || phase === "before"
  const state = () =>
    approved()
      ? "approved"
      : phase === "review"
        ? "awaiting_approval"
        : phase === "stale"
          ? "verification_required"
          : ["restart", "drift"].includes(phase)
            ? "blocked"
            : phase
  const deployment = () =>
    phase === "verified" ? "verified" : phase === "deployment" ? "partial" : "waiting"
  const published = () => (phase === "publication" ? "partial" : dispatched() ? "verified" : "waiting")
  const canReview = () => mode() === "Cam" && phase === "review" && !expired
  const canCheck = (o: Op) => mode() === "Release operator" && o.state === "unknown" && !expired
  const handoff = () =>
    dispatched()
      ? "dispatched"
      : phase === "before"
        ? "waiting_for_capacity"
        : phase === "review"
          ? "waiting_for_review"
          : phase === "approved"
            ? "queued"
            : phase === "stale"
              ? "paused"
              : "closed"
  const stamp = () => (full() ? revision : publicRevision)
  const shared = () => ({ orgId: "o1", revision: stamp(), state: state(), deployment: deployment() })
  const ids = { approvalId: "p9", releaseId: "R17" }
  const info = () => ({ name: sample.name, publication: published() })
  const index = () =>
    visible()
      ? [
          {
            ...shared(),
            ...ids,
            ...(full() ? info() : {}),
            canReview: canReview(),
            needsRecovery: ops.some(canCheck),
          },
        ]
      : undefined
  function read(t: DeliveryTarget) {
    if (!visible() || t.org !== "o1" || t.id !== (t.kind === "approval" ? "p9" : "R17"))
      return workspace.hidden
    const base = { ...shared(), cursor: `${t.kind}-${mode().replaceAll(" ", "")}-${stamp()}` }
    if (!full())
      return {
        ...base,
        access: "status",
        kind: t.kind,
        id: t.id,
        ...(t.kind === "approval" && phase === "review" ? { remaining: 1 } : {}),
      }
    return {
      ...base,
      ...ids,
      ...info(),
      access: "packet",
      viewer: actor(mode()),
      binding,
      evidence: {
        id: evidence.id,
        deploymentId: evidence.deploymentId,
        generation: evidence.generation,
        endGeneration: phase === "drift" ? "qa43" : evidence.generation,
        config: evidence.config,
        requiredShards: evidence.requiredShards,
        passedShards: phase === "restart" ? qa.accepted : evidence.passedShards,
        limit: qa.limit,
        result: phase === "restart" ? "incomplete" : phase === "drift" ? "inconclusive" : "verified",
        ...(phase === "restart"
          ? {
              waitingCandidate: qa.waitingCandidate,
              missing: restart.expect.missing,
              sessionClaim: restart.expect.sessionClaim,
            }
          : {}),
        prerequisite: binding.prerequisite,
        prerequisiteResult: "verified",
      },
      review: {
        revision: decision,
        bindingId: binding.id,
        handoff: handoff(),
        votes,
        eligibleSlots: canReview() ? ["billing"] : [],
        ...(canReview()
          ? { eligibility: "Billing team member since the request opened. Ana already fills Orders." }
          : {}),
        allowedActions: canReview()
          ? ["review"]
          : mode() === "Cam" && phase === "approved" && !expired
            ? ["withdraw_vote"]
            : [],
        ...(reason ? { reason } : {}),
      },
      targetClaim: phase === "verified" ? "released" : dispatched() ? "held" : "waiting",
      operations: ops.map((o) => ({ ...o, allowedActions: canCheck(o) ? ["reconcile"] : [] })),
      history,
    }
  }
  function change(next: Phase, message: string, reviewChange = true) {
    const previous = [state(), deployment()]
    phase = next
    if (previous[0] !== state() || previous[1] !== deployment()) publicRevision++
    if (reviewChange) decision++
    revision++
    history = [...history, record({ at: new Date(now()).toISOString(), message })].slice(-100)
  }
  function reset(p: Preset) {
    phase = (
      {
        "Before removal": "before",
        "Billing review": "review",
        "QA restart": "restart",
        "QA drift": "drift",
        "Partial publication": "publication",
        "Partial deployment": "deployment",
      } as const
    )[p]
    decision = phase === "before" ? 5 : dispatched() ? 8 : 6
    reason = undefined
    lose = race = expired = stalled = false
    receipts.clear()
    votes =
      phase === "restart" || phase === "drift"
        ? []
        : [
            { slot: "orders", person: "ana" },
            ...(approved() ? [{ slot: "billing", person: phase === "before" ? "ben" : "cam" }] : []),
          ]
    ops =
      phase === "deployment"
        ? rollout(publication(true))
        : phase === "publication"
          ? publication(false)
          : pending()
    history = sample.history
      .slice(0, !votes.length ? 0 : phase === "before" ? 1 : dispatched() ? 3 : 2)
      .map(record)
    if (dispatched())
      history.push(
        record({
          at: delivery.clock,
          message:
            phase === "deployment"
              ? "Orders verified · Billing reply lost"
              : "Copy and version verified · channel reply lost",
        }),
      )
    revision++
    publicRevision++
    notify(true)
  }
  function options(): Event[] {
    if (phase === "stale") return ["Refresh membership", "Expire approval"]
    if (phase === "published") return ["Dispatch rollout"]
    if (!["review", "before", "approved"].includes(phase)) return []
    const events: Event[] = ["Replace Billing artifact", "Expire approval"]
    if (phase === "before") events.unshift("Remove Ben")
    if (phase === "approved") events.unshift("Dispatch publication")
    if (approved()) events.push("Membership stale")
    return events
  }
  function event(action: Event) {
    if (!options().includes(action)) return
    switch (action) {
      case "Remove Ben":
        votes = votes.filter((v) => v.person !== "ben")
        change("review", "Ben lost Billing access · vote invalidated")
        break
      case "Membership stale":
        change("stale", "Membership verification expired · handoff paused")
        break
      case "Refresh membership":
        if (votes.some((v) => v.person === "ben")) {
          votes = votes.filter((v) => v.person !== "ben")
          change("review", "Membership refreshed · Ben lost Billing access")
        } else change("approved", "Membership refreshed · both reviews confirmed")
        break
      case "Replace Billing artifact":
        change("superseded", "Billing artifact replaced · new review required")
        break
      case "Expire approval":
        change("expired", "Approval expired before handoff")
        break
      case "Dispatch publication":
        ops = publication(false)
        change("publication", "Handoff authorized · channel reply lost")
        break
      case "Dispatch rollout":
        ops = rollout(ops)
        change("deployment", "Orders verified · Billing reply lost", false)
        break
    }
    notify(false)
  }
  function resolve(result: Result) {
    const op = ops.find((o) => o.state === "reconciling")
    if (!op || !results.includes(result) || (result === "Provider rollback" && op.kind !== "component"))
      return
    op.revision++
    switch (result) {
      case "Verified":
        op.state = "verified"
        op.observed = op.subject
        op.receipt =
          op.kind === "channel"
            ? "channel-I"
            : delivery.operator.finalSnapshot.entities.find((e) => e.id === op.id)!.receipt!
        break
      case "Timeout":
        op.state = "unknown"
        op.reason = "timeout"
        break
      case "Provider rollback":
        op.state = "rolled_back"
        op.reason = "provider_rollback"
        op.observed = binding.components[1]!.current
        break
      case "Target changed":
        op.state = "conflict"
        op.reason = "target_changed"
        break
    }
    change(
      result === "Verified" ? (op.kind === "channel" ? "published" : "verified") : phase,
      `${op.name} observation · ${result}`,
      false,
    )
    notify(false)
  }
  function transition(c: DeliveryCommand) {
    if (c.operation === "observe") {
      const op = ops.find((o) => o.id === c.target)
      if (!op || !canCheck(op)) return refusal("reconciliation_required")
      if (op.revision !== c.body.expectedRevision) return refusal("stale_operation")
      op.revision++
      op.state = "reconciling"
      delete op.reason
      change(phase, `${op.name} observation queued`, false)
      return {
        status: 202,
        body: {
          commandId: op.id === "db" && op.revision === 4 ? "cmd10" : `obs${++serial}`,
          result: "observation_queued",
          operationId: op.id,
          revision: op.revision,
        },
      }
    }
    if (c.target !== "p9") return workspace.hidden
    if (race && phase === "review") {
      race = false
      change("superseded", "Billing artifact replaced during review")
    }
    if (phase === "superseded" || c.body.bindingId !== binding.id) return refusal("review_superseded")
    if (c.body.expectedRevision !== decision || now() >= Date.parse(binding.deadline))
      return refusal("stale_decision")
    if (c.body.slot !== "billing") return refusal("ineligible_relationship", 403)
    if (c.operation === "withdraw") {
      if (phase !== "approved" || !votes.some((v) => v.person === "cam")) return refusal("handoff_closed")
      votes = votes.filter((v) => v.person !== "cam")
      change("review", "Cam withdrew the Billing vote")
    } else {
      if (!canReview()) return refusal("stale_decision")
      if (c.body.decision === "reject") {
        if (!c.body.reason?.trim()) return refusal("reason_required", 422)
        reason = c.body.reason.trim()
        change("rejected", "Cam rejected the rollout for Billing")
      } else {
        votes = [...votes, { slot: "billing", person: "cam" }]
        change("approved", "Cam approved for Billing")
      }
    }
    return {
      status: 200,
      body: {
        commandId: decision === 7 && phase === "approved" ? "cmd9" : `decision${++serial}`,
        result: c.operation === "withdraw" ? "vote_withdrawn" : "vote_recorded",
        approvalId: "p9",
        revision: decision,
        state: state(),
      },
    }
  }
  const allowed = (r: DeliveryLookup | DeliveryCommand) =>
    r.orgId === "o1" &&
    r.releaseId === "R17" &&
    mode() === (r.operation === "observe" ? "Release operator" : "Cam")
  function submit(input: DeliveryCommand) {
    const parsed = deliveryEnvelope.safeParse(input)
    if (!parsed.success) return refusal("invalid_command", 400)
    const c = parsed.data
    if (!allowed(c)) return workspace.hidden
    const key = `${actor(mode())}/${c.key}`
    const prior = receipts.get(key)
    if (prior)
      return JSON.stringify(prior.request) === JSON.stringify(c)
        ? structuredClone(prior.reply)
        : refusal("key_reused")
    if (
      expired ||
      c.body.context !== contextFor(mode()) ||
      now() >= Date.parse(workspace.context.expiresAt)
    )
      return refusal("context_expired")
    const reply = transition(c)
    receipts.set(key, { request: c, reply })
    const drop = lose
    lose = false
    notify(false)
    if (drop) throw Error("Lost response")
    return structuredClone(reply)
  }
  function lookup(q: DeliveryLookup) {
    if (!deliveryLookup.safeParse(q).success || !allowed(q)) return workspace.hidden
    const prior = receipts.get(`${actor(mode())}/${q.key}`)
    if (!prior) return expired ? refusal("context_expired") : workspace.hidden
    const c = prior.request
    return c.operation === q.operation && c.target === q.target && c.body.context === q.context
      ? structuredClone(prior.reply)
      : workspace.hidden
  }
  return {
    index,
    access: () => ({ revision: decision, state: state(), votes: structuredClone(votes), phase }),
    read,
    submit,
    lookup,
    event,
    resolve,
    options,
    reset,
    context: () =>
      contextFor(mode())
        ? {
            ...workspace.context,
            context: contextFor(mode()),
            actorId: actor(mode()),
            features: mode() === "Cam" ? ["review"] : ["observe"],
            serverTime: new Date(now()).toISOString(),
          }
        : workspace.hidden,
    get stamp() {
      return stamp()
    },
    get stalled() {
      return stalled
    },
    get checking() {
      return ops.find((o) => o.state === "reconciling")?.kind
    },
    get lost() {
      return lose
    },
    get racing() {
      return race
    },
    toggleLoss() {
      lose = !lose
    },
    toggleRace() {
      race = !race
    },
    toggleStall() {
      stalled = !stalled
      notify(false)
    },
    expire() {
      expired = true
      receipts.clear()
      revision++
      notify(false)
    },
    viewerChanged() {
      lose = race = stalled = false
    },
  }
}
