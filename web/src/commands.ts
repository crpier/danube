import { z } from "zod"
import { key, text, problem, id, revision, type Detail } from "./contracts.ts"
import { bound, type Source } from "./feed.ts"

const positive = z.int().positive()
const orgId = id<"org">()
const runId = id<"run">()
const jobId = id<"job">()
const context = id<"context">()
const planId = id<"plan">()
const controlRevision = revision<"run control">()
const decisionRevision = revision<"job decision">()
const guard = { orgId, runId, key: id<"command key">() }
const decision = z.strictObject({ context, expectedDecisionRevision: decisionRevision })
const choice = z.enum(["failed", "all"])
export const envelope = z.discriminatedUnion("operation", [
  z.strictObject({ ...guard, target: jobId, operation: z.literal("retry"), body: decision }),
  z.strictObject({ ...guard, target: jobId, operation: z.literal("finishFailed"), body: decision }),
  z.strictObject({
    ...guard,
    target: runId,
    operation: z.literal("cancel"),
    body: z.strictObject({ context, expectedControlRevision: controlRevision }),
  }),
  z.strictObject({
    ...guard,
    target: runId,
    operation: z.literal("rerun"),
    body: z.strictObject({ context, planId, selection: choice }),
  }),
])
const commonDelivery = { orgId, key: id<"command key">(), releaseId: id<"release">() }
const ballot = {
  context,
  expectedRevision: revision<"approval decision">(),
  bindingId: id<"binding">(),
  slot: id<"slot">(),
}
const approval = { ...commonDelivery, target: id<"approval">() }
export const deliveryEnvelope = z.discriminatedUnion("operation", [
  z.strictObject({
    ...approval,
    operation: z.literal("vote"),
    body: z.strictObject({ ...ballot, decision: z.enum(["approve", "reject"]), reason: text.optional() }),
  }),
  z.strictObject({ ...approval, operation: z.literal("withdraw"), body: z.strictObject(ballot) }),
  z.strictObject({
    ...commonDelivery,
    target: id<"operation">(),
    operation: z.literal("observe"),
    body: z.strictObject({ context, expectedRevision: revision<"operation">() }),
  }),
])
export const deliveryLookup = z.strictObject({
  ...commonDelivery,
  target: key,
  operation: z.enum(["vote", "withdraw", "observe"]),
  context,
})
export type ExecutionCommand = z.output<typeof envelope>
export type DeliveryCommand = z.output<typeof deliveryEnvelope>
export type Command = ExecutionCommand | DeliveryCommand
type WithoutKey<C> = C extends Command ? Omit<C, "key"> : never
export type Intent = WithoutKey<Command>
export const lookup = z.strictObject({
  ...guard,
  target: key,
  context,
  operation: z.enum(["retry", "finishFailed", "cancel", "rerun"]),
})
export type ExecutionLookup = z.output<typeof lookup>
export type DeliveryLookup = z.output<typeof deliveryLookup>
export type Lookup = ExecutionLookup | DeliveryLookup
export const previewQuery = z.strictObject({ orgId, runId, selection: choice })
export type PreviewQuery = z.output<typeof previewQuery>
const plan = z.strictObject({
  ...previewQuery.shape,
  planId,
  definition: key,
  sourceRevision: key,
  expiresAt: z.iso.datetime(),
  inheritedApprovals: z.literal(0),
  jobs: z
    .array(
      z.strictObject({
        id: key,
        label: text,
        action: z.enum(["reuse", "execute", "unknown", "blocked"]),
        reason: text,
      }),
    )
    .min(1)
    .max(100),
})
export type Plan = z.output<typeof plan>
const queue = z.object({
  cursor: text,
  items: z
    .array(
      z.object({
        orgId: key,
        runId: key,
        number: positive,
        jobId: key,
        label: text,
        reason: z.enum(["capacity", "cleanup_pending", "stopping", "isolation_unavailable"]),
        explanation: text,
        workerHeld: z.boolean(),
        ready: z.iso.datetime().optional(),
        cpu: positive.optional(),
        gib: positive.optional(),
      }),
    )
    .max(200),
})
export type Queue = z.output<typeof queue>
export function decodeQueue(raw: unknown, cursor: string, orgs: readonly string[]) {
  bound(raw)
  const q = queue.parse(raw)
  if (
    q.cursor !== cursor ||
    q.items.some(
      (i) =>
        !orgs.includes(i.orgId) ||
        i.workerHeld !== (i.reason === "stopping") ||
        !!i.ready !== !!i.cpu ||
        !!i.cpu !== !!i.gib,
    ) ||
    new Set(q.items.map((i) => `${i.orgId}/${i.runId}/${i.jobId}`)).size !== q.items.length
  )
    throw Error("Invalid queue")
  return q
}
export function decodePlan(raw: unknown, q: PreviewQuery, original: Detail) {
  bound(raw)
  const p = plan.parse(raw)
  const nodes = original.entities.filter((e) => e.kind === "job" || e.kind === "gate")
  const actions = new Map(p.jobs.map((j) => [j.id, j]))
  if (
    p.orgId !== q.orgId ||
    p.runId !== q.runId ||
    p.runId !== original.runId ||
    p.sourceRevision !== original.about?.sourceRevision ||
    p.definition !== original.about.definition ||
    p.selection !== q.selection ||
    actions.size !== p.jobs.length ||
    nodes.length !== p.jobs.length ||
    nodes.some((n) => {
      const job = actions.get(n.id)
      return (
        job?.label !== n.label ||
        (job.action === "reuse" && (n.kind !== "job" || n.conclusion !== "succeeded"))
      )
    }) ||
    !p.jobs.some((j) => j.action === "execute") ||
    (p.selection === "all" && p.jobs.some((j) => j.action === "reuse"))
  )
    throw Error("Invalid plan")
  return p
}
const commandId = id<"command">()
const job = { commandId, jobId, decisionRevision }
const receipt = z.discriminatedUnion("result", [
  z.strictObject({
    commandId,
    result: z.literal("vote_recorded"),
    approvalId: id<"approval">(),
    revision: revision<"approval decision">(),
    state: z.enum(["awaiting_approval", "approved", "rejected"]),
  }),
  z.strictObject({
    commandId,
    result: z.literal("vote_withdrawn"),
    approvalId: id<"approval">(),
    revision: revision<"approval decision">(),
    state: z.literal("awaiting_approval"),
  }),
  z.strictObject({
    commandId,
    result: z.literal("observation_queued"),
    operationId: id<"operation">(),
    revision: revision<"operation">(),
  }),
  z.strictObject({ ...job, result: z.literal("retry_queued"), reservedAttemptNumber: positive }),
  z.strictObject({ ...job, result: z.literal("failure_committed") }),
  z.strictObject({
    commandId,
    result: z.literal("stop_requested"),
    runId,
    controlRevision,
    cleanup: z.literal("unconfirmed"),
  }),
  z.strictObject({
    commandId,
    result: z.literal("rerun_queued"),
    runId,
    newRunId: runId,
    number: positive,
    inheritedApprovals: z.literal(0),
  }),
])
export type Receipt = z.output<typeof receipt>
export type Outcome =
  | { state: "sending" | "unconfirmed" | "checking" | "inspect_history" }
  | { state: "refused"; code: string }
  | { state: "committed"; receipt: Receipt }
export type Entry = { command: Command; outcome: Outcome }
export function decodeReply(raw: unknown, c: Command, recovery = false): Outcome {
  bound(raw)
  const error = problem.safeParse(raw)
  if (error.success) {
    const { status, code } = error.data
    if (status === 409 && code === "context_expired") return { state: "inspect_history" }
    if (code === "command_pending" || ![400, 403, 404, 409, 422].includes(status))
      return { state: "unconfirmed" }
    if (recovery && (status === 403 || status === 404)) return { state: "inspect_history" }
    return { state: "refused", code }
  }
  const response = z.strictObject({ status: z.int(), body: receipt }).parse(raw)
  const r = response.body
  const ok =
    response.status === (["finishFailed", "vote", "withdraw"].includes(c.operation) ? 200 : 202) &&
    ((c.operation === "vote" &&
      r.result === "vote_recorded" &&
      r.approvalId === c.target &&
      r.revision === c.body.expectedRevision + 1 &&
      (c.body.decision === "reject") === (r.state === "rejected")) ||
      (c.operation === "withdraw" &&
        r.result === "vote_withdrawn" &&
        r.approvalId === c.target &&
        r.revision === c.body.expectedRevision + 1) ||
      (c.operation === "observe" &&
        r.result === "observation_queued" &&
        r.operationId === c.target &&
        r.revision === c.body.expectedRevision + 1) ||
      (c.operation === "retry" &&
        r.result === "retry_queued" &&
        r.jobId === c.target &&
        r.decisionRevision === c.body.expectedDecisionRevision + 1) ||
      (c.operation === "finishFailed" &&
        r.result === "failure_committed" &&
        r.jobId === c.target &&
        r.decisionRevision === c.body.expectedDecisionRevision + 1) ||
      (c.operation === "cancel" &&
        r.result === "stop_requested" &&
        r.runId === c.runId &&
        r.controlRevision === c.body.expectedControlRevision + 1) ||
      (c.operation === "rerun" &&
        r.result === "rerun_queued" &&
        r.runId === c.runId &&
        r.newRunId !== r.runId))
  if (!ok) throw Error("Receipt does not match command")
  return { state: "committed", receipt: r }
}
export const locked = (entry?: Entry) =>
  !!entry && ["sending", "checking", "unconfirmed", "inspect_history"].includes(entry.outcome.state)
// Synchronous guard before any transport call. The scope lasts across route
// changes. Losing the response only permits lookup of the original reference.
export function tracker(
  source: Source,
  signal: AbortSignal,
  reset: () => void,
  publish: (entries: ReadonlyMap<string, Entry>) => void,
) {
  const entries = new Map<string, Entry>()
  const epochs = { runs: new AbortController(), delivery: new AbortController() }
  const area = (command: Command) => ("runId" in command ? "runs" : "delivery")
  source.onCommandReset(signal, (scope) => {
    epochs[scope].abort()
    epochs[scope] = new AbortController()
    for (const [id, entry] of entries) if (area(entry.command) === scope) entries.delete(id)
    if (!signal.aborted) publish(new Map(entries))
  })
  signal.addEventListener("abort", () => entries.clear(), { once: true })
  const address = (c: Intent) => `${c.orgId}/${"runId" in c ? c.runId : `releases/${c.releaseId}`}`
  function update(command: Command, outcome: Outcome) {
    entries.set(address(command), { command, outcome })
    publish(new Map(entries))
  }
  async function send(command: Command, recovery: boolean) {
    const active = AbortSignal.any([signal, epochs[area(command)].signal])
    update(command, { state: recovery ? "checking" : "sending" })
    const { body, ...ref } = command
    try {
      const raw = recovery
        ? await source.lookup({ ...ref, context: body.context }, active)
        : await source.submit(command, active)
      if (active.aborted) return
      bound(raw)
      const error = problem.safeParse(raw)
      if (
        error.success &&
        (error.data.status === 401 || ("releaseId" in command && [403, 404].includes(error.data.status)))
      ) {
        reset()
        return
      }
      update(command, decodeReply(raw, command, recovery))
    } catch {
      if (!active.aborted) update(command, { state: "unconfirmed" })
    }
  }
  return {
    submit(intent: Intent) {
      const old = entries.get(address(intent))
      if (signal.aborted || locked(old)) return
      const command = ("runId" in intent ? envelope : deliveryEnvelope).parse({
        ...intent,
        key: crypto.randomUUID(),
      })
      if (
        old?.outcome.state === "committed" &&
        old.command.operation === command.operation &&
        old.command.target === command.target &&
        JSON.stringify(old.command.body) === JSON.stringify(command.body)
      )
        return
      return send(command, false)
    },
    recover(org: string, run: string) {
      const current = entries.get(`${org}/${run}`)
      if (!signal.aborted && current?.outcome.state === "unconfirmed") return send(current.command, true)
    },
  }
}
