import sample from "../../examples/clients/history.json" with { type: "json" }
import workspace from "../../examples/clients/workspace.json" with { type: "json" }
import type { HistoryQuery, Scope } from "../src/history.ts"
import type { Mode } from "./driver.ts"
import type { Branch } from "./execution.ts"
import { columns, historyTiming } from "./timing.ts"
import type { resources } from "./resources.ts"
import execution from "../../examples/clients/execution.json" with { type: "json" }

type Registration = (typeof sample.registrations)[number] | typeof sample.status.registration
type Row = (typeof sample.status.runs)[number] & Partial<(typeof sample.operator)[number]>
type Record = Row & { orgId: string; projectId: string; stages?: { key: string }[] }
type Search = Extract<HistoryQuery, { kind: "runs" }>
type Snapshot = { id: string; query: string; asOf: string; expires: number; items: Record[] }
const done = (r: Record) => ["failed", "succeeded", "cancelled"].includes(r.state)
function includes(p: Registration, s: Scope) {
  return (
    (!s.org || s.org === p.orgId) &&
    (!s.project || s.project === p.projectId) &&
    (!s.pipeline || s.pipeline === p.pipelineId)
  )
}
function matches(row: Record, { filters: f }: Search) {
  if (f.status !== "all" && (f.status === "active" ? done(row) : row.state !== f.status)) return false
  if (f.actor && row.actor?.toLowerCase() !== f.actor.toLowerCase()) return false
  if (f.day && !row.startedAt?.startsWith(f.day + "T")) return false
  if (f.ref && row.ref !== f.ref) return false
  const term = f.term.trim().toLowerCase()
  if (/^#\d+$/.test(term)) return row.number === Number(term.slice(1))
  return (
    !term ||
    String(row.number) === term ||
    [row.commit, row.subject, row.diagnostic, row.ref, row.actor].some((v) =>
      v?.toLowerCase().includes(term),
    )
  )
}
export function createHistory() {
  const pages = new Map<string, { snapshot: Snapshot; offset: number }>()
  let serial = 0
  function token(snapshot: Snapshot, offset: number) {
    const key = `page-${++serial}`
    pages.set(key, { snapshot, offset })
    if (pages.size > 64) pages.delete(pages.keys().next().value!)
    return key
  }
  function paginate(q: Search, items: Record[], now: number, graphs: boolean) {
    if (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > 200) return workspace.hidden
    const query = JSON.stringify([q.scope, q.filters, q.limit])
    const page = q.after ? pages.get(q.after) : undefined
    if (
      q.after &&
      (!page ||
        page.snapshot.query !== query ||
        page.snapshot.id !== q.snapshot ||
        page.snapshot.expires <= now)
    )
      return workspace.expired
    const offset = page?.offset ?? 0
    const snap = page?.snapshot ?? {
      id: `history-${++serial}`,
      query,
      asOf: new Date(now).toISOString(),
      items: items.filter((r) => matches(r, q)),
      expires: now + 300000,
    }
    const total = snap.items.length
    const rows = snap.items.slice(offset, offset + q.limit)
    return {
      kind: "runs",
      ...(graphs
        ? {
            stageColumns: columns(
              q.scope.pipeline!,
              rows.some((r) => r.stages?.some((s) => s.key === "shards")),
            ),
          }
        : {}),
      asOf: snap.asOf,
      snapshot: snap.id,
      offset,
      total,
      items: rows,
      previous: offset > 0 ? token(snap, offset - q.limit) : null,
      next: offset + q.limit < total ? token(snap, offset + q.limit) : null,
    }
  }
  function read(
    q: HistoryQuery,
    mode: Mode,
    step: number,
    state: string,
    now: number,
    branch?: Branch,
    managed?: ReturnType<typeof resources>,
  ) {
    if (mode === "Signed out") return workspace.signedOut
    const operator = mode === "Operator"
    const graphs = operator && q.kind === "runs" && !!q.scope.pipeline
    const linked = branch?.linked
    const catalog: Registration[] = operator
      ? (managed?.directory() ?? sample.registrations)
      : mode === "Empty workspace"
        ? []
        : [sample.status.registration]
    // Choose the recorded projection before matching any filter or building a count.
    const entries: Row[] = operator
      ? [
          ...(managed?.runs.map(({ definition, ...row }) => row) ?? []),
          ...(linked ? [{ ...execution.linked, state: linked.state, startedAt: linked.startedAt }] : []),
          ...sample.operator,
        ]
      : sample.status.runs
    const registrations = catalog.filter((p) => includes(p, q.scope))
    if ((q.scope.pipeline || q.scope.project) && !registrations.length) return workspace.hidden
    const items: Record[] = []
    for (const entry of entries) {
      const p = registrations.find((p) => p.pipelineId === entry.pipelineId)
      if (!p || (entry.id === "r190" && step < 2)) continue
      const row = {
        ...entry,
        orgId: p.orgId,
        projectId: p.projectId,
        ...(graphs ? historyTiming(entry.id, step, managed?.assignedShards ?? 2, branch) : {}),
      }
      if (row.id === "r184") {
        row.state = operator ? state : step === 8 ? "succeeded" : "active"
        if (step < 0) delete row.diagnostic
      }
      if (!q.scope.mine || row.responsibility) items.push(row)
    }
    if (q.kind === "runs") return paginate(q, items, now, graphs)
    const directory = registrations.flatMap<unknown>((p) => {
      const runs = items.filter((r) => r.pipelineId === p.pipelineId)
      if (q.scope.mine && !runs.length) return []
      const active = runs.filter((r) => !done(r))
      const recent = runs.filter(done).slice(0, 5)
      const base = {
        orgId: p.orgId,
        projectId: p.projectId,
        pipelineId: p.pipelineId,
        project: p.project,
        name: p.name,
        active,
        recent,
        last: null,
      }
      if (!("configuration" in p)) return [base]
      const last = runs.find((r) => done(r) && r.ref === p.defaultRef) ?? null
      const branches = [...new Set(runs.map((r) => r.ref))].map((ref) => ({
        ref,
        latest: runs.find((r) => r.ref === ref),
        last: runs.find((r) => r.ref === ref && done(r)) ?? null,
      }))
      return [
        {
          ...base,
          defaultRef: p.defaultRef,
          last,
          ...(q.scope.pipeline ? { branches, configuration: p.configuration } : {}),
        },
      ]
    })
    const attention = operator
      ? sample.attention.flatMap((a) => {
          const run = items.find((r) => r.id === a.runId)
          if (
            !run ||
            (a.kind === "retry" && run.state !== "awaiting_retry") ||
            (a.kind === "review" && run.state !== "awaiting_approval")
          )
            return []
          return [{ kind: a.kind, run, ...(a.deadline ? { deadline: a.deadline } : {}) }]
        })
      : []
    const failed = items.find((r) => r.id === "r184" && r.state === "failed")
    if (failed) attention.unshift({ kind: "incident", run: failed })
    for (const run of items)
      if (run.projectId === "catalog" && run.state === "failed")
        attention.unshift({ kind: "incident", run })
    const review = items.find((r) => r.id === "rerun" && r.state === "awaiting_approval")
    if (review) attention.push({ kind: "review", run: review })
    return { kind: "directory", registrations: directory, attention }
  }
  return { read, expire: () => pages.clear() }
}
export function historical(org: string, id: string) {
  const row = sample.operator.find((r) => r.id === id)
  const registration = sample.registrations.find((p) => p.orgId === org && p.pipelineId === row?.pipelineId)
  if (!row || !registration || !["succeeded", "failed"].includes(row.state)) return workspace.hidden
  const { pipelineId, subject, ref, commit, actor, startedAt, diagnostic } = row
  return {
    runId: id,
    number: row.number,
    revision: 1,
    cursor: `summary-${id}`,
    historical: {
      pipelineId,
      projectId: registration.projectId,
      subject,
      ref,
      commit,
      actor,
      startedAt,
      ...(diagnostic ? { diagnostic } : {}),
    },
    entities: [
      {
        kind: "run",
        id,
        state: "finished",
        conclusion: row.state,
        sourceCheck: row.state === "failed" ? "failed" : "passed",
      },
    ],
  }
}
