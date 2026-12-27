import { z } from "zod"
import { cursor, id, key, problem, text, type Session } from "./contracts.ts"
import { bound, type Source } from "./feed.ts"

const reference = { orgId: id<"org">(), projectId: key, pipelineId: id<"pipeline">() }
const outcome = z.enum([
  "active",
  "executing",
  "stopping",
  "queued",
  "cleanup_pending",
  "awaiting_retry",
  "awaiting_approval",
  "approved",
  "dispatched",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
])
const waitingStage = z.enum([
  "waiting",
  "queued",
  "discovering",
  "skipped",
  "blocked",
  "reused",
  "awaiting_approval",
  "approved",
])
export type WaitingStage = z.output<typeof waitingStage>
export const stageTiming = z.union([
  z.strictObject({
    key,
    state: z.enum(["executing", "dispatched"]),
    since: z.iso.datetime(),
    estimate: z
      .strictObject({
        seconds: z.int().positive(),
        samples: z.int().positive().max(20),
        match: z.enum(["same", "similar"]),
      })
      .optional(),
  }),
  z.strictObject({
    key,
    state: z.enum(["succeeded", "failed", "cancelled", "timed_out", "awaiting_retry", "stopping"]),
    seconds: z.int().nonnegative().optional(),
  }),
  z.strictObject({ key, state: waitingStage }),
])
export type StageTiming = z.output<typeof stageTiming>
const column = z.object({ key, label: text })
const job = z.object({ label: text, timing: stageTiming, needs: z.array(key).max(80) })
export type HistoryJob = z.output<typeof job>
const stage = column.extend({ nodes: z.array(job).min(1).max(80) })
export type HistoryStage = z.output<typeof stage>
const entry = z.object({
  ...reference,
  id: id<"run">(),
  number: z.int().positive(),
  state: outcome,
  ref: text.optional(),
  commit: text.optional(),
  subject: text.optional(),
  startedAt: z.iso.datetime().optional(),
  durationSeconds: z.int().nonnegative().optional(),
  stages: z.array(stage).max(32).optional(),
  actor: text.optional(),
  diagnostic: text.optional(),
  responsibility: z.enum(["initiator", "investigator", "reviewer"]).optional(),
})
export type Entry = z.output<typeof entry>
export const completed = (r: Entry) => ["succeeded", "failed", "cancelled", "timed_out"].includes(r.state)
const configuration = z.object({
  definition: key,
  path: text,
  purpose: text,
  triggers: z.array(text).max(32),
  inputs: z.array(text).max(32),
  unmatched: text.optional(),
})
const registration = z.object({
  ...reference,
  project: text,
  name: text,
  defaultRef: text.optional(),
  configuration: configuration.optional(),
  active: z.array(entry).max(10),
  recent: z.array(entry).max(5),
  last: entry.nullable(),
  branches: z
    .array(z.object({ ref: text, latest: entry, last: entry.nullable() }))
    .max(50)
    .optional(),
})
const attention = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("retry"), run: entry, deadline: z.iso.datetime() }),
  z.object({ kind: z.literal("review"), run: entry }),
  z.object({ kind: z.literal("incident"), run: entry }),
])
const directory = z.object({
  kind: z.literal("directory"),
  registrations: z.array(registration).max(200),
  attention: z.array(attention).max(20),
})
export type Directory = z.output<typeof directory>
export type Registration = z.output<typeof registration>
const continuation = cursor<"history">().nullable()
const results = z.object({
  kind: z.literal("runs"),
  stageColumns: z.array(column).max(32).optional(),
  items: z.array(entry).max(200),
  total: z.int().nonnegative(),
  offset: z.int().nonnegative(),
  snapshot: key,
  asOf: z.iso.datetime(),
  previous: continuation,
  next: continuation,
})
export type Results = z.output<typeof results>
export type Scope = { org?: string; project?: string; pipeline?: string; mine: boolean }
export type Filters = {
  term: string
  ref: string
  actor: string
  day: string
  status: "all" | "active" | "failed" | "succeeded" | "awaiting_retry" | "cancelled" | "stopping"
}
export const clearFilters: Filters = { term: "", ref: "", actor: "", day: "", status: "all" }
export type HistoryQuery =
  | { kind: "directory"; scope: Scope }
  | { kind: "runs"; scope: Scope; filters: Filters; limit: number; after?: string; snapshot?: string }

function ensure(value: unknown): asserts value {
  if (!value) throw new Error("Inconsistent history")
}
const runKey = (r: Entry) => `${r.orgId}/${r.id}`
function distinct(rows: Entry[]) {
  ensure(new Set(rows.map(runKey)).size === rows.length)
}
function validateGraph(row: Entry, asOf: string) {
  if (row.durationSeconds !== undefined) ensure(completed(row))
  if (!row.stages) return
  ensure(new Set(row.stages.map((s) => s.key)).size === row.stages.length)
  const seen = new Set<string>()
  let edges = 0
  for (const s of row.stages) {
    for (const { needs } of s.nodes) {
      edges += needs.length
      ensure(edges <= 320 && new Set(needs).size === needs.length && needs.every((id) => seen.has(id)))
    }
    for (const { timing: t } of s.nodes) {
      ensure(!seen.has(t.key) && seen.size < 80)
      seen.add(t.key)
      if ("since" in t) {
        ensure(!completed(row) && Date.parse(t.since) <= Date.parse(asOf))
        if (row.startedAt) ensure(Date.parse(t.since) >= Date.parse(row.startedAt))
      }
      if (row.durationSeconds !== undefined && "seconds" in t && t.seconds !== undefined)
        ensure(t.seconds <= row.durationSeconds)
    }
  }
}
export function decodeHistory(raw: unknown, q: HistoryQuery, viewer: Session) {
  bound(raw)
  const { scope } = q
  function allowed(r: Entry | Registration) {
    ensure(
      viewer.organizations.some((o) => o.id === r.orgId) &&
        (!scope.org || r.orgId === scope.org) &&
        (!scope.project || r.projectId === scope.project) &&
        (!scope.pipeline || r.pipelineId === scope.pipeline),
    )
    if ("id" in r && scope.mine) ensure(r.responsibility)
  }
  if (q.kind === "runs") {
    const page = results.parse(raw)
    if (page.stageColumns)
      ensure(
        scope.pipeline && new Set(page.stageColumns.map((c) => c.key)).size === page.stageColumns.length,
      )
    const end = page.offset + page.items.length
    ensure(page.items.length <= q.limit && end <= page.total && (!!page.items.length || page.total === 0))
    if (page.offset === 0) ensure(!page.previous)
    else ensure(page.previous && page.previous !== page.next)
    if (end === page.total) ensure(!page.next)
    else ensure(page.next)
    ensure(
      q.after
        ? page.snapshot === q.snapshot && q.after !== page.next && q.after !== page.previous
        : page.offset === 0,
    )
    distinct(page.items)
    for (const r of page.items) {
      allowed(r)
      if (r.stages) ensure(scope.pipeline)
      validateGraph(r, page.asOf)
      const f = q.filters
      ensure(!f.ref || r.ref === f.ref)
      ensure(!f.day || r.startedAt?.startsWith(f.day + "T"))
      ensure(!f.actor || r.actor?.toLowerCase() === f.actor.toLowerCase())
      ensure(f.status === "all" || (f.status === "active" ? !completed(r) : r.state === f.status))
      if (/^#\d+$/.test(f.term.trim())) ensure(r.number === Number(f.term.trim().slice(1)))
    }
    return page
  }
  const value = directory.parse(raw)
  const registrations = new Map(value.registrations.map((p) => [`${p.orgId}/${p.pipelineId}`, p]))
  ensure(registrations.size === value.registrations.length && (!scope.pipeline || registrations.size === 1))
  const seen = new Map<string, string>()
  function check(p: Registration, r: Entry) {
    allowed(r)
    ensure(r.orgId === p.orgId && r.pipelineId === p.pipelineId && r.projectId === p.projectId)
    const row = JSON.stringify(r)
    ensure(!seen.has(runKey(r)) || seen.get(runKey(r)) === row)
    seen.set(runKey(r), row)
  }
  for (const p of value.registrations) {
    allowed(p)
    distinct([...p.active, ...p.recent])
    for (const r of p.active) {
      check(p, r)
      ensure(!completed(r))
    }
    for (const r of p.recent) {
      check(p, r)
      ensure(completed(r))
    }
    if (p.last) {
      check(p, p.last)
      ensure(completed(p.last) && p.defaultRef && p.last.ref === p.defaultRef)
    }
    const refs = p.branches ?? []
    ensure(new Set(refs.map((b) => b.ref)).size === refs.length)
    for (const b of refs) {
      check(p, b.latest)
      ensure(b.latest.ref === b.ref)
      if (b.last) {
        check(p, b.last)
        ensure(b.last.ref === b.ref && completed(b.last))
      }
    }
  }
  distinct(value.attention.map((a) => a.run))
  for (const a of value.attention) {
    const p = registrations.get(`${a.run.orgId}/${a.run.pipelineId}`)
    ensure(p)
    check(p, a.run)
    ensure(
      a.run.state ===
        ({ incident: "failed", retry: "awaiting_retry", review: "awaiting_approval" } as const)[a.kind],
    )
  }
  return value
}

// Each mounted query owns one replaceable read. Abort may race delivery.
export function reader(source: Source, viewer: Session, lifetime: AbortSignal, reset: () => void) {
  let request: AbortController | undefined
  function cancel() {
    request?.abort()
  }
  async function load(
    q: HistoryQuery,
    publish: (v: Directory | Results | "Unavailable" | "Expired" | "Disconnected") => void,
  ) {
    cancel()
    request = new AbortController()
    const signal = AbortSignal.any([request.signal, lifetime])
    if (signal.aborted) return
    try {
      const raw = await source.history(q, signal)
      if (signal.aborted) return
      const e = problem.safeParse(raw)
      if (e.success) {
        if (e.data.status === 401) return reset()
        return publish(
          e.data.status === 410 && e.data.code === "cursor_expired" ? "Expired" : "Unavailable",
        )
      }
      publish(decodeHistory(raw, q, viewer))
    } catch {
      if (!signal.aborted) publish("Disconnected")
    }
  }
  return { load, cancel }
}
