import { z } from "zod"
import { key, runView, visible, type Detail } from "./contracts.ts"
import { estimate, type Sample } from "./estimate.ts"
import type { HistoryQuery, Scope } from "./history.ts"

export const recent = z.object({
  revision: z.int().positive(),
  active: z.int().nonnegative(),
  runs: z.array(runView).max(32),
})
type Window = z.output<typeof recent>
const local = "two-services"
const token = /^[a-z0-9][a-z0-9-]{0,95}$/
const identity = key.refine((id) => {
  const [kind, ...names] = id.split(".")
  return (
    id === local ||
    (names.length === (kind === "git" ? 1 : kind === "trial" ? 2 : -1) && names.every((n) => token.test(n)))
  )
})
function pipeline(pipelineId: string) {
  const [kind, first, second] = identity.parse(pipelineId).split(".")
  const name = kind === "trial" ? `Trial: ${first} / ${second}` : kind === "git" ? first! : "Local checks"
  return { orgId: "local", projectId: "local", pipelineId, project: "Local development", name }
}
function inScope(scope: Scope, id: string) {
  return (
    (!scope.org || scope.org === "local") &&
    (!scope.project || scope.project === "local") &&
    (!scope.mine || id === local) &&
    (!scope.pipeline || scope.pipeline === id)
  )
}
function groups<T extends { pipelineId: string }>(rows: T[]) {
  const byId = new Map<string, T[]>()
  for (const row of rows) {
    const group = byId.get(row.pipelineId)
    if (group) group.push(row)
    else byId.set(row.pipelineId, [row])
  }
  if (!rows.length) byId.set(local, [])
  return byId
}
const result = (v: Detail) => v.entities.find((e) => e.kind === "run")!

const sidebar = recent.extend({ runs: z.array(visible.safeExtend({ pipelineId: identity })).max(32) })
export function activity(raw: unknown) {
  const data = sidebar.parse(raw)
  const { revision, runs, active } = data
  if (
    new Set(runs.map((r) => r.id)).size !== runs.length ||
    runs.some((r, i) => i > 0 && runs[i - 1]!.number <= r.number) ||
    runs.filter((r) => r.state !== "finished").length > active
  )
    throw Error("Inconsistent activity window")
  const byId = groups(runs)
  return {
    revision,
    cursor: String(revision),
    next: null,
    window: { order: [...byId.keys()], pinned: [], anchor: null },
    entities: [
      { kind: "activity", id: "total", scope: "all_accessible", pipelines: byId.size, activeRuns: active },
      ...[...byId].map(([id, rows]) => ({
        kind: "pipeline",
        ...pipeline(id),
        id,
        activeRuns: rows.filter((r) => r.state !== "finished").length,
        latest: rows[0]?.id ?? null,
        visibleRuns: rows.slice(0, 10),
      })),
    ],
  }
}

// A local event replaces the entire window. Compute removals against the
// last accepted view, even on reconnect after skipping several revisions.
export function activityChange(
  baseRevision: number,
  previous: readonly string[],
  v: ReturnType<typeof activity>,
) {
  return {
    type: "activity.changed",
    baseRevision,
    revision: v.revision,
    cursor: v.cursor,
    upsert: v.entities,
    remove: previous.filter((id) => !v.window.order.includes(id)),
    window: v.window,
    next: v.next,
  }
}

function entry(v: Detail, samples: Sample[], graph: boolean) {
  const run = result(v)
  const about = v.about!
  const source = pipeline(about.pipelineId)
  const jobs = v.entities.filter((e) => e.kind === "job")
  const attempts = v.entities.filter((e) => e.kind === "attempt")
  const startedAt = about.startedAt
  const ends = attempts.flatMap((a) =>
    a.inspection?.finishedAt ? [Date.parse(a.inspection.finishedAt)] : [],
  )
  const retry = jobs
    .filter((j) => j.state === "awaiting_retry")
    .sort((a, b) => Date.parse(a.retryDeadline!) - Date.parse(b.retryDeadline!))[0]
  const failed = retry ?? jobs.find((j) => j.conclusion === "failed")
  const stages = graph
    ? v.stages!.map((stage, i) => ({
        key: `stage-${i}`,
        label: stage.label,
        nodes: stage.nodes.map(({ id, needs }) => {
          const job = jobs.find((j) => j.id === id)!
          const info = attempts.find((a) => a.id === job.attempts?.at(-1))?.inspection
          const state = job.reusedFrom ? "reused" : (job.conclusion ?? job.state)
          const seconds =
            info?.finishedAt && (job.state === "finished" || job.state === "awaiting_retry")
              ? Math.round((Date.parse(info.finishedAt) - Date.parse(info.startedAt)) / 1000)
              : undefined
          const timing =
            state === "executing"
              ? {
                  key: id,
                  state,
                  since: info?.startedAt ?? startedAt,
                  estimate: estimate(samples, source.pipelineId, id, about.sourceRevision),
                }
              : { key: id, state, ...(seconds === undefined ? {} : { seconds }) }
          return { label: job.label, needs, timing }
        }),
      }))
    : undefined
  return {
    ...source,
    id: v.runId,
    number: v.number,
    state: run.conclusion ?? (retry && run.state === "active" ? "awaiting_retry" : run.state),
    deadline: retry?.retryDeadline,
    startedAt,
    ref: about.ref,
    commit: about.sourceRevision,
    actor: source.pipelineId === local ? "local" : undefined,
    responsibility: source.pipelineId === local ? "initiator" : undefined,
    subject: jobs.map((j) => j.label).join(" · "),
    diagnostic: failed
      ? (attempts.find((a) => a.id === failed.attempts?.at(-1))?.reason?.message ?? `${failed.label} failed`)
      : v.rejectedExpansion?.message,
    durationSeconds:
      run.conclusion && ends.length
        ? Math.round((Math.max(...ends) - Date.parse(startedAt)) / 1000)
        : undefined,
    stages,
  }
}

function entries(data: Window, graph: boolean) {
  const samples: Sample[] = []
  return data.runs
    .slice()
    .reverse()
    .map((v) => {
      const row = entry(v, samples, graph)
      for (const stage of row.stages ?? []) {
        for (const { timing } of stage.nodes) {
          if (timing.state === "succeeded" && "seconds" in timing && timing.seconds)
            samples.unshift({
              pipeline: row.pipelineId,
              key: timing.key,
              profile: row.commit,
              seconds: timing.seconds,
            })
        }
      }
      return row
    })
    .reverse()
}

type Row = ReturnType<typeof entry>
const active = (r: Row) => ["active", "stopping", "awaiting_retry"].includes(r.state)
function registration(id: string, rows: Row[]) {
  const refs = [...new Set(rows.map((r) => r.ref))]
  // Only local checks have a known default. The branch at admission need
  // not be the repository default (and may be a tag or pull request).
  const defaultRef = id === local ? "local" : undefined
  return {
    ...pipeline(id),
    defaultRef,
    active: rows.filter(active).slice(0, 10),
    recent: rows.filter((r) => !active(r)).slice(0, 5),
    last: rows.find((r) => r.ref === defaultRef && !active(r)) ?? null,
    branches: refs.map((ref) => ({
      ref,
      latest: rows.find((r) => r.ref === ref)!,
      last: rows.find((r) => r.ref === ref && !active(r)) ?? null,
    })),
  }
}

// Keep continued pages on the original immutable window. Expire old
// windows explicitly instead of changing the meaning of an offset.
export function localHistory() {
  const windows = new Map<string, { data: Window; asOf: string }>()
  return (q: HistoryQuery, latest: Window) => {
    if (q.kind === "directory") {
      const rows = entries(latest, false)
      const registrations = [...groups(rows)]
        .filter(([id]) => inScope(q.scope, id))
        .map(([id, members]) => registration(id, members))
      if (q.scope.pipeline && !registrations.length)
        return {
          status: 404,
          code: "missing",
          title: "Outside recent history",
          type: "local",
          requestId: "local",
        }
      return {
        kind: q.kind,
        registrations,
        attention: rows
          .filter((r) => inScope(q.scope, r.pipelineId) && r.state === "awaiting_retry")
          .slice(0, 20)
          .map((run) => ({ kind: "retry", run, deadline: run.deadline })),
      }
    }
    const snapshot = q.snapshot ?? `local-${latest.revision}`
    if (!q.snapshot && !windows.has(snapshot)) {
      if (windows.size >= 8) windows.delete(windows.keys().next().value!)
      windows.set(snapshot, { data: latest, asOf: new Date().toISOString() })
    }
    const saved = windows.get(snapshot)
    if (!saved)
      return {
        status: 410,
        code: "cursor_expired",
        title: "History window expired",
        type: "local",
        requestId: snapshot,
      }
    const f = q.filters
    const term = f.term.trim().toLowerCase()
    const rows = entries(saved.data, !!q.scope.pipeline).filter(
      (r) =>
        inScope(q.scope, r.pipelineId) &&
        (!f.ref || r.ref === f.ref) &&
        (!f.day || r.startedAt.startsWith(f.day + "T")) &&
        (!f.actor || f.actor.toLowerCase() === r.actor) &&
        (f.status === "all" || (f.status === "active" ? active(r) : f.status === r.state)) &&
        (/^#\d+$/.test(term)
          ? r.number === Number(term.slice(1))
          : [r.name, r.subject, r.commit, r.id, `#${r.number}`, r.ref, r.actor, r.diagnostic]
              .join(" ")
              .toLowerCase()
              .includes(term)),
    )
    const offset = Number(q.after ?? 0)
    return {
      kind: q.kind,
      offset,
      total: rows.length,
      items: rows.slice(offset, offset + q.limit),
      previous: offset ? String(Math.max(0, offset - q.limit)) : null,
      next: offset + q.limit < rows.length ? String(offset + q.limit) : null,
      snapshot,
      asOf: saved.asOf,
    }
  }
}
