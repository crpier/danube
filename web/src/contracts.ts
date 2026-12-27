import { z } from "zod"
import { validator } from "./validation-values.ts"
import type { Cursor, Id, Revision } from "../../spec/contracts/browser"

// Never probe for dynamic code generation under the client's script policy.
z.config({ jitless: true })

// Decode only the fields used by the workspace. Never forward a raw DTO.
export const text = z.string().min(1).max(2048)
export const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/)
export const id = <K extends string>() => key.transform((v) => v as Id<K>)
const positive = z.int().positive()
const count = z.int().nonnegative()
const utc = z.iso.datetime()
const ids = z
  .array(key)
  .max(512)
  .refine((a) => new Set(a).size === a.length)
const orgId = id<"org">()
const runId = id<"run">()
const pipelineId = id<"pipeline">()
export const cursor = <F extends string>() => text.transform((v) => v as Cursor<F>)
export const revision = <F extends string>() => positive.transform((v) => v as Revision<F>)

export const session = z.object({
  signedView: z.enum(["directory", "check", "branches"]).optional(),
  inspectLatest: z.literal(true).optional(),
  follow: z.array(validator).min(1).max(50).optional(),
  installationId: id<"installation">(),
  generation: id<"generation">(),
  actorId: id<"actor">(),
  clientId: id<"client">(),
  organizations: z.array(z.object({ id: orgId, name: text })),
  requirements: z.array(key).length(0),
  resources: z
    .array(
      z.enum([
        "projects",
        "server",
        "artifacts",
        "administration",
        "access",
        "account",
        "environments",
        "credentials",
      ]),
    )
    .max(8)
    .refine((items) => new Set(items).size === items.length)
    .optional(),
})
export type Session = z.output<typeof session>
export const context = z
  .object({
    orgId,
    actorId: id<"actor">(),
    clientId: id<"client">(),
    context: id<"context">(),
    serverTime: utc,
    expiresAt: utc,
    features: ids,
  })
  .refine((c) => Date.parse(c.expiresAt) > Date.parse(c.serverTime))
const common = {
  id: runId,
  state: z.enum(["active", "stopping", "finished"]),
  conclusion: z.enum(["succeeded", "failed", "cancelled", "timed_out"]).optional(),
}
const finality = (v: { state: string; conclusion?: string }) =>
  (v.state === "finished") === (v.conclusion !== undefined)
const check = z.enum(["pending", "passed", "failed"])
export const visible = z
  .object({
    ...common,
    number: positive,
    ref: text.optional(),
    reason: text.optional(),
    startedAt: utc.optional(),
  })
  .refine(finality)
export type Visible = z.output<typeof visible>
const pipeline = z.object({
  kind: z.literal("pipeline"),
  id: pipelineId,
  orgId,
  projectId: key,
  project: text,
  name: text,
  activeRuns: count,
  queuedJobs: count.optional(),
  latest: runId.nullable(),
  watched: z
    .object({ ...common, number: positive, sourceCheck: check, attention: text.optional() })
    .refine(finality)
    .optional(),
  visibleRuns: z.array(visible).max(10),
})
export type Pipeline = z.output<typeof pipeline>
const activityEntity = z.discriminatedUnion("kind", [
  pipeline,
  z.object({
    kind: z.literal("activity"),
    id: key,
    scope: z.literal("all_accessible"),
    pipelines: count,
    activeRuns: count,
    queuedJobs: count.optional(),
  }),
  z.object({
    kind: z.literal("server"),
    id: key,
    scope: z.literal("installation"),
    health: z.enum(["healthy", "degraded", "unavailable"]),
    workersOnline: count,
    workersEnrolled: count,
    queuedJobs: count,
  }),
])
const window = z.object({
  order: z.array(pipelineId).max(200),
  pinned: z.array(pipelineId).max(20),
  anchor: pipelineId.nullable(),
})
const next = cursor<"activity list">().nullable()
const job = z
  .object({
    kind: z.literal("job"),
    id: key,
    label: text,
    state: z.enum([
      "waiting",
      "queued",
      "executing",
      "retry_delay",
      "awaiting_retry",
      "stopping",
      "reconciling",
      "finished",
    ]),
    conclusion: z.enum(["succeeded", "failed", "cancelled", "blocked", "skipped"]).optional(),
    artifactId: key.optional(),
    reusedFrom: z.object({ runId, jobId: key, attemptId: key }).optional(),
    attempts: ids.optional(),
    reservedAttemptNumber: positive.optional(),
    decisionRevision: revision<"job decision">().optional(),
    retryDeadline: utc.optional(),
  })
  .refine(finality)
  .refine(
    (j) =>
      (j.state === "awaiting_retry"
        ? !!(j.retryDeadline && j.decisionRevision && j.attempts?.length)
        : !j.retryDeadline) &&
      (!j.reservedAttemptNumber || j.state === "queued") &&
      (!j.artifactId || j.conclusion === "succeeded"),
  )
const gate = z.object({
  kind: z.literal("gate"),
  id: key,
  label: text,
  state: z.enum([
    "waiting",
    "blocked",
    "awaiting_approval",
    "approved",
    "rejected",
    "dispatched",
    "verified",
  ]),
  waitingFor: ids.optional(),
  artifactIds: ids.optional(),
})
const group = z
  .object({
    kind: z.literal("group"),
    id: key,
    label: text,
    membership: z.enum(["pending", "complete"]),
    members: ids.optional(),
  })
  .refine((v) => (v.membership === "complete") === !!v.members)
export type Node = z.output<typeof job> | z.output<typeof gate> | z.output<typeof group>
const report = z.object({
  id: id<"test">(),
  attemptId: id<"attempt">(),
  name: text,
  result: z.enum(["passed", "failed", "skipped"]),
  file: text.optional(),
  line: positive.optional(),
  message: text.optional(),
  logRecord: id<"record">().optional(),
})
const inspection = z
  .object({
    jobId: id<"job">(),
    worker: key,
    input: key,
    image: key,
    startedAt: utc,
    finishedAt: utc.optional(),
    outputReceipts: ids,
    services: ids,
    readLogs: z.boolean(),
    coverage: z.enum(["pending", "complete", "partial", "missing"]),
    reportRole: z.enum(["required", "diagnostic"]).optional(),
    reportStatus: z.enum(["complete", "missing", "invalid"]).optional(),
    tests: z.array(report).max(100),
  })
  .refine(
    (v) =>
      (!v.finishedAt || Date.parse(v.startedAt) <= Date.parse(v.finishedAt)) &&
      (v.coverage === "complete" || v.coverage === "partial" || !v.tests.length) &&
      new Set(v.tests.map((t) => t.id)).size === v.tests.length,
  )
const attempt = z
  .object({
    kind: z.literal("attempt"),
    id: id<"attempt">(),
    number: positive,
    state: z.enum(["assigned", "preparing", "running", "collecting", "stopping", "finished"]),
    outcome: z.enum(["succeeded", "failed", "cancelled", "timed_out", "lost"]).optional(),
    reason: z
      .object({
        code: text,
        exitCode: z.int().optional(),
        message: text.optional(),
        logRecord: id<"record">().optional(),
      })
      .optional(),
    inspection: inspection.optional(),
  })
  .refine(
    (a) =>
      (a.state === "finished") === !!a.outcome &&
      (!a.reason || !!a.outcome) &&
      (!a.inspection ||
        (!!a.outcome === !!a.inspection.finishedAt && a.inspection.tests.every((t) => t.attemptId === a.id))),
  )
export type Attempt = z.output<typeof attempt>
const rejection = z.object({ evaluation: key, inputRevision: positive, operation: key, message: text })
const runEntity = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("run"),
      ...common,
      sourceCheck: check,
      allowedActions: ids.optional(),
      controlRevision: revision<"run control">().optional(),
      cleanup: z.enum(["unconfirmed", "confirmed"]).optional(),
      workerHeld: z.boolean().optional(),
      closure: z.enum(["operator_closed", "window_expired"]).optional(),
      parent: runId.optional(),
      linked: runId.optional(),
    })
    .refine(finality)
    .refine(
      (v) =>
        !v.cleanup || (v.cleanup === "unconfirmed" ? v.state === "stopping" : v.conclusion === "cancelled"),
    )
    .refine((v) => !v.allowedActions?.includes("cancel") || (v.controlRevision && v.state === "active"))
    .refine((v) => !v.workerHeld || v.cleanup === "unconfirmed")
    .refine((v) => v.parent !== v.id && v.linked !== v.id)
    .refine((v) => !v.closure || v.conclusion === "failed")
    .refine(
      (v) => !v.allowedActions?.includes("preview_linked_rerun") || (v.conclusion === "failed" && !v.linked),
    ),
  job,
  gate,
  group,
  attempt,
])
const about = z.object({
  projectId: key,
  pipelineId,
  definition: key,
  trigger: text,
  ref: text,
  sourceRevision: text,
  startedAt: utc,
})
const stages = z
  .array(
    z.object({
      label: text,
      nodes: z
        .array(z.object({ id: key, needs: ids }))
        .min(1)
        .max(80),
    }),
  )
  .min(1)
  .max(32)
export const diagnosis = z.object({
  runId,
  jobId: id<"job">(),
  attemptId: id<"attempt">(),
  jobLabel: text,
  jobState: z.literal("awaiting_retry"),
  attemptNumber: positive,
  attemptOutcome: z.literal("failed"),
  sourceCheck: z.literal("pending"),
  decisionRevision: revision<"job decision">(),
  retryDeadline: utc,
  failure: z.object({ code: text, exitCode: z.int().optional() }),
  evidence: z
    .array(
      z.object({
        kind: z.literal("test"),
        id: key,
        message: text,
        file: text.optional(),
        line: positive.optional(),
      }),
    )
    .max(32),
  allowedActions: ids,
  truncated: z.boolean(),
})
export type Diagnosis = z.output<typeof diagnosis>
const activityPosition = { cursor: cursor<"activity">(), revision: revision<"activity">() }
export const approvalState = z.enum([
  "awaiting_approval",
  "approved",
  "rejected",
  "expired",
  "superseded",
  "verification_required",
  "blocked",
])
export const progress = z.enum(["waiting", "partial", "verified"])
const deliveryIndex = z
  .array(
    z.strictObject({
      orgId,
      approvalId: id<"approval">(),
      releaseId: id<"release">(),
      revision: positive,
      name: text.optional(),
      state: approvalState,
      deployment: progress,
      publication: progress.optional(),
      canReview: z.boolean(),
      needsRecovery: z.boolean(),
    }),
  )
  .max(50)
export type DeliveryItem = z.output<typeof deliveryIndex>[number]
const runPosition = { cursor: cursor<"run">(), revision: revision<"run">() }
export const activityView = z.object({
  ...activityPosition,
  delivery: deliveryIndex.optional(),
  entities: z.array(activityEntity).max(202),
  window,
  next,
})
export const runView = z.object({
  ...runPosition,
  entities: z.array(runEntity).min(1).max(1024),
  runId,
  number: positive,
  about: about.optional(),
  stages: stages.optional(),
  rejectedExpansion: rejection.optional(),
  historical: z
    .object({
      pipelineId,
      projectId: key,
      subject: text,
      ref: text,
      commit: text,
      actor: text,
      startedAt: utc,
      diagnostic: text.optional(),
    })
    .optional(),
})
export type Activity = z.output<typeof activityView>
export type Detail = z.output<typeof runView>
export type View = Activity | Detail
export type Target = { kind: "activity" } | { kind: "run"; org: string; run: string }
const controls = [
  z.object({ type: z.literal("view.current"), cursor: text, confirmedAt: utc }),
  z.object({
    type: z.literal("view.reset"),
    reason: z.enum(["reauthorize", "cursor_expired", "resnapshot"]),
  }),
] as const
export const header = z.discriminatedUnion("type", [
  ...controls,
  z.object({
    type: z.enum(["activity.changed", "run.changed", "approval.changed", "release.changed"]),
    cursor: text,
    revision: positive,
    baseRevision: positive,
  }),
])
export const frame = z.discriminatedUnion("type", [
  ...controls,
  z
    .object({
      type: z.literal("activity.changed"),
      delivery: deliveryIndex.optional(),
      ...activityPosition,
      baseRevision: revision<"activity">(),
      upsert: z.array(activityEntity).max(202),
      remove: ids.optional(),
      window: window.optional(),
      next: next.optional(),
    })
    .refine((c) => (c.window === undefined) === (c.next === undefined)),
  z.object({
    type: z.literal("run.changed"),
    ...runPosition,
    baseRevision: revision<"run">(),
    upsert: z.array(runEntity).max(1024),
    stages: stages.optional(),
    rejectedExpansion: rejection.optional(),
    remove: ids.optional(),
    window: z.never().optional(),
    next: z.never().optional(),
  }),
])
export type Change = Extract<z.output<typeof frame>, { baseRevision: number }>
export const problem = z.object({ status: z.int(), code: text, type: text, title: text, requestId: text })
