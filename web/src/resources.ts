import { z } from "zod"
import { key, text, type Session } from "./contracts.ts"
import { bound, type Source } from "./feed.ts"
import { adminViews, adminActions, adminArea, validateAdmin } from "./admin.ts"

const time = z.iso.datetime(),
  count = z.int().nonnegative(),
  positive = z.int().positive()
const branch = z.strictObject({ ref: text, commit: key })
const run = z.strictObject({ id: key, number: positive })
const pipeline = z.strictObject({
  orgId: key,
  id: key,
  name: text,
  project: text,
  definition: key,
  path: text,
  owner: text,
  state: z.enum(["active", "paused", "retired"]),
  manageable: z.boolean(),
  input: z.enum(["suite", "duration", "database", "none"]),
  sources: z.array(branch).min(1).max(20),
  schedule: key.optional(),
})
const schedule = z.strictObject({ id: key, label: text, cron: text, next: z.array(text).length(3) })
const event = z.strictObject({ id: key, commit: key, reason: text, pipeline: text, run: run.optional() })
const repository = z.strictObject({
  orgId: key,
  id: key,
  provider: text,
  name: text,
  project: text,
  branch: text,
  commit: key,
  access: z.enum(["missing", "available", "connected"]),
  isolation: text,
  cpu: positive,
  gib: positive,
  maxAttempts: positive,
  contributors: text,
  helper: text,
  discovery: z.array(z.strictObject({ path: text, ref: text, commit: key, definition: key, key })).max(32),
  merged: z.boolean(),
  gap: key.optional(),
  invalid: text.optional(),
  required: z
    .strictObject({
      source: key,
      branch: text,
      owner: text,
      definition: key,
      proposal: key,
      diagnostic: text,
      jobs: z.array(text),
      proposedJobs: z.array(text),
      run,
      trialPassed: z.boolean(),
    })
    .optional(),
  trials: z
    .array(
      z.strictObject({
        id: key,
        commit: key,
        definition: key,
        summary: text,
        releaseEligible: z.literal(false),
      }),
    )
    .max(100),
  events: z.array(event).max(100),
  history: z.array(text).max(100),
})
const receipt = z.strictObject({
  id: key,
  orgId: key,
  name: text,
  type: z.enum(["OCI image", "JSON file"]),
  project: text,
  pipeline: text,
  definition: key,
  runId: key,
  run: positive,
  job: text,
  jobId: key,
  attempt: positive,
  attemptId: key,
  slot: key,
  commit: key,
  ref: text,
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  size: text,
  accepted: time,
  check: text,
  coverage: text,
  builder: z.strictObject({ id: text, signer: text, level: z.enum(["Build L2", "Build L3"]) }),
  verification: z.enum(["verified", "unavailable", "failed"]),
  payload: z.enum(["available", "expired", "quarantined"]),
  retention: text,
  download: z.boolean(),
  evidence: z.enum(["current", "expired"]),
  use: text,
  decision: text,
  eligible: z.boolean(),
  importPreview: z
    .strictObject({ allowed: z.boolean(), outcome: text, reason: text, consumer: text })
    .optional(),
})
const worker = z.strictObject({
  id: key,
  location: text,
  pool: text,
  isolation: text,
  online: z.boolean(),
  draining: z.boolean(),
  canManage: z.boolean(),
  cpu: positive,
  gib: positive,
  slots: positive,
  assignments: z
    .array(z.strictObject({ run: positive, job: text, cpu: positive, gib: positive, cleanup: z.boolean() }))
    .max(64),
})
const base = { cursor: text, viewer: key, generation: key }
export const resourceView = z.discriminatedUnion("kind", [
  ...adminViews,
  z.strictObject({
    ...base,
    kind: z.literal("projects"),
    repository,
    pipelines: z.array(pipeline).max(200),
    schedules: z.array(schedule).max(20),
  }),
  z.strictObject({
    ...base,
    kind: z.literal("artifacts"),
    items: z.array(receipt).max(200),
    missing: z.array(text).max(20),
  }),
  z.strictObject({
    ...base,
    kind: z.literal("server"),
    workers: z.array(worker).max(100),
    dispatch: text,
    health: z.strictObject({
      usedGiB: count,
      storageGiB: positive,
      backupAt: text,
      restoreTest: text,
      generation: key,
      api: text,
      controller: text,
    }),
    reservations: z
      .array(
        z.strictObject({
          id: text,
          owner: text,
          waiting: text,
          state: text,
          release: text,
          workersHeld: count,
          capacity: positive,
          since: text,
        }),
      )
      .max(100),
    events: z.array(z.strictObject({ at: text, message: text })).max(100),
    oldest: time.optional(),
  }),
])
export type Resource = z.output<typeof resourceView>
export type Kind = Resource["kind"]
export type Projects = Extract<Resource, { kind: "projects" }>
export type Registration = z.output<typeof pipeline>
export type Artifact = z.output<typeof receipt>
export type Server = Extract<Resource, { kind: "server" }>
const database = z.strictObject({
  kind: z.literal("database"),
  backend: z.enum(["SQLite", "MariaDB", "All"]),
  seconds: z.int().min(30).max(1800),
})
const inputs = z.discriminatedUnion("kind", [
  database,
  z.strictObject({ kind: z.literal("duration"), minutes: z.union([z.literal(15), z.literal(60)]) }),
  z.strictObject({ kind: z.literal("suite"), suite: z.enum(["standard", "extended"]) }),
  z.strictObject({ kind: z.literal("none") }),
])
export type Inputs = z.output<typeof inputs>
const org = { orgId: key, target: key }
export const action = z.discriminatedUnion("operation", [
  ...adminActions,
  z.strictObject({
    ...org,
    operation: z.enum([
      "connect",
      "enable",
      "tryProposal",
      "repair",
      "pause",
      "resume",
      "retire",
      "restore",
      "removeSchedule",
    ]),
  }),
  z.strictObject({ ...org, operation: z.literal("trial"), inputs: database }),
  z.strictObject({ ...org, operation: z.literal("schedule"), scheduleId: key }),
  z.strictObject({ ...org, operation: z.literal("start"), ref: text, inputs }),
  z.strictObject({ operation: z.enum(["drain", "admit"]), target: key }),
])
export type Action = z.output<typeof action>
export const resourcePlan = z.strictObject({
  ...base,
  planId: key,
  context: key,
  action,
  expiresAt: time,
  title: text,
  effects: z.array(text).min(1).max(12),
  source: z.strictObject({ ref: text, commit: key, definition: key }).optional(),
  starts: z.union([z.literal(0), z.literal(1)]),
})
export type ResourcePlan = z.output<typeof resourcePlan>
export const resourceCommand = z.strictObject({ planId: key, context: key, key, action })
export type ResourceCommand = z.output<typeof resourceCommand>
export const resourceLookup = resourceCommand.omit({ action: true })
export type ResourceLookup = z.output<typeof resourceLookup> & { action?: never }
export const resourceReceipt = z.strictObject({
  planId: key,
  commandId: key,
  summary: text,
  run: run.extend({ orgId: key }).optional(),
})
export type ResourceReceipt = z.output<typeof resourceReceipt>
export const resourceSchema = z.union([
  resourceView,
  resourcePlan,
  resourceCommand,
  resourceLookup,
  resourceReceipt,
])
function check(v: unknown): asserts v {
  if (!v) throw Error("Inconsistent resource response")
}
const unique = (items: string[]) => check(new Set(items).size === items.length)
function scoped(
  row: { cursor: string; viewer: string; generation: string },
  cursor: string,
  viewer: Session,
) {
  check(row.cursor === cursor && row.viewer === viewer.actorId && row.generation === viewer.generation)
}
export function decodeResource<K extends Kind>(raw: unknown, kind: K, cursor: string, viewer: Session) {
  bound(raw)
  const v = resourceView.parse(raw)
  scoped(v, cursor, viewer)
  check(v.kind === kind && viewer.resources?.includes(kind))
  const authorized = (org: string) => viewer.organizations.some((o) => o.id === org)
  if (v.kind === "projects") {
    const r = v.repository
    check(authorized(r.orgId))
    unique(v.pipelines.map((p) => `${p.orgId}/${p.id}`))
    unique(v.schedules.map((s) => s.id))
    unique(r.events.map((e) => e.id))
    unique(r.trials.map((t) => t.id))
    if (r.access !== "connected")
      check(
        !r.discovery.length && !r.trials.length && !r.events.length && !r.required && !r.gap && !r.merged,
      )
    if (r.required)
      check(
        r.required.definition !== r.required.proposal &&
          r.required.trialPassed ===
            r.trials.some((t) => t.commit === r.required!.source && t.definition === r.required!.proposal),
      )
    for (const p of v.pipelines) {
      check(
        authorized(p.orgId) &&
          (!p.schedule || (p.state !== "retired" && v.schedules.some((s) => s.id === p.schedule))),
      )
      unique(p.sources.map((s) => s.ref))
    }
  } else if (v.kind === "artifacts") {
    unique(v.items.map((i) => `${i.orgId}/${i.id}`))
    unique(v.items.map((i) => `${i.orgId}/${i.runId}/${i.jobId}/${i.attemptId}/${i.slot}`))
    for (const i of v.items) {
      check(authorized(i.orgId))
      if (i.download) check(i.payload === "available" && i.type === "JSON file")
      if (i.eligible || i.importPreview?.allowed)
        check(i.payload === "available" && i.evidence === "current")
      if (i.eligible || i.importPreview?.allowed) check(i.verification === "verified")
      if (i.eligible) check(i.builder.level === "Build L3" && i.ref === "main")
    }
  } else if (v.kind === "server") {
    unique(v.workers.map((w) => w.id))
    unique(v.reservations.map((r) => r.id))
    check(v.health.generation === viewer.generation && v.health.usedGiB <= v.health.storageGiB)
    for (const w of v.workers) {
      check(
        w.assignments.length <= w.slots &&
          w.assignments.reduce((n, a) => n + a.cpu, 0) <= w.cpu &&
          w.assignments.reduce((n, a) => n + a.gib, 0) <= w.gib,
      )
    }
  } else validateAdmin(v, viewer.clientId, authorized)
  return v as Extract<Resource, { kind: K }>
}
export function decodeResourcePlan(raw: unknown, a: Action, cursor: string, v: Session, now: number) {
  bound(raw)
  const p = resourcePlan.parse(raw)
  scoped(p, cursor, v)
  check(
    v.resources?.includes(adminArea(a) ?? ("orgId" in a ? "projects" : "server")) &&
      (!("orgId" in a) || v.organizations.some((o) => o.id === a.orgId)),
  )
  check(Date.parse(p.expiresAt) > now && JSON.stringify(p.action) === JSON.stringify(action.parse(a)))
  const starts = ["trial", "enable", "tryProposal", "start", "repair"].includes(a.operation)
  check(starts === !!p.source && starts === !!p.starts)
  if (a.operation === "start") check(p.source?.ref === a.ref)
  return p
}
export type Management =
  | { state: "sending" | "checking" | "expired" }
  | { state: "unknown"; planId: string }
  | { state: "refused"; reason: string }
  | { state: "done"; receipt: ResourceReceipt }
export function management(source: Source, lifetime: AbortSignal, publish: (s: Management) => void) {
  let pending: ResourceCommand | undefined,
    checking = false
  async function send(c: ResourceCommand, lookup: boolean) {
    if (lifetime.aborted || checking) return
    checking = true
    publish({ state: lookup ? "checking" : "sending" })
    try {
      const { action: _, ...ref } = c
      const raw = lookup ? await source.lookupResource(ref, lifetime) : await source.manage(c, lifetime)
      if (lifetime.aborted) return
      bound(raw)
      const refusal = z
        .strictObject({ error: z.enum(["preview_changed", "forbidden", "expired", "key_reused"]) })
        .safeParse(raw)
      if (refusal.success) {
        if (lookup || refusal.data.error === "expired") return publish({ state: "expired" })
        pending = undefined
        return publish({ state: "refused", reason: refusal.data.error })
      }
      const receipt = resourceReceipt.parse(raw)
      check(receipt.planId === c.planId)
      check(!!receipt.run === ["start", "enable", "repair"].includes(c.action.operation))
      if (receipt.run) check("orgId" in c.action && receipt.run.orgId === c.action.orgId)
      pending = undefined
      publish({ state: "done", receipt })
    } catch {
      if (!lifetime.aborted) publish({ state: "unknown", planId: c.planId })
    } finally {
      checking = false
    }
  }
  return {
    submit(p: ResourcePlan) {
      if (pending || lifetime.aborted || Date.parse(p.expiresAt) <= source.now()) return
      pending = resourceCommand.parse({
        key: crypto.randomUUID(),
        context: p.context,
        planId: p.planId,
        action: p.action,
      })
      return send(pending, false)
    },
    recover() {
      if (pending) return send(pending, true)
    },
  }
}
