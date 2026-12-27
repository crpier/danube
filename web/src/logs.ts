import { z } from "zod"
import { cursor, id, key, problem } from "./contracts.ts"
import { bound, type Source } from "./feed.ts"
import type { Cursor } from "../../spec/contracts/browser"

export type LogTarget = { org: string; run: string; job: string; attempt: string; service: string | null }
type Position = { after: Cursor<"logs"> } | { around: string } | { before: string } | { tail: true }
export type LogQuery = LogTarget & Position
export type LogFilter = { text: string; stream?: "stdout" | "stderr" }
const record = z.object({
  id: id<"record">(),
  stream: z.enum(["stdout", "stderr", "service"]),
  text: z.string().max(8192),
  at: z.iso.datetime().optional(),
  level: z.enum(["info", "warn", "error"]).optional(),
})
const page = z.object({
  attemptId: id<"attempt">(),
  service: key.nullable(),
  after: cursor<"logs">().nullable(),
  next: cursor<"logs">(),
  records: z.array(record).max(50),
  earlier: z.boolean(),
  more: z.boolean(),
  state: z.enum(["streaming", "complete", "incomplete"]),
})
export type LogPage = z.output<typeof page>
const output = z.object({ run: key, job: key })
export function committedPage(raw: unknown, q: LogQuery, filter?: LogFilter) {
  const scope = output.parse(raw)
  const result = decodePage(raw, q)
  if (
    scope.run !== q.run ||
    scope.job !== q.job ||
    result.state !== "complete" ||
    result.records.some(
      (line) =>
        (line.stream === "service") !== !!q.service ||
        (filter?.stream && line.stream !== filter.stream) ||
        (filter && !line.text.includes(filter.text)) ||
        !new RegExp(`^${line.stream}-[1-9][0-9]{0,4}$`).test(line.id) ||
        Number(line.id.slice(line.stream.length + 1)) > 16384,
    )
  )
    throw Error("Invalid committed output")
  return result
}
function appendPage(old: LogPage, next: LogPage): LogPage {
  const rows = old.records.concat(next.records)
  if (new Set(rows.map((r) => r.id)).size !== rows.length) throw Error("Repeated log record")
  return { ...next, earlier: old.earlier || rows.length > 100, records: rows.slice(-100) }
}
export type LogState = {
  page?: LogPage
  paused: boolean
  pending: boolean
  status: "Loading" | "Ready" | "Gap" | "Unavailable" | "Disconnected"
}
export function decodePage(raw: unknown, q: LogQuery) {
  bound(raw)
  const p = page.parse(raw)
  if (
    p.attemptId !== q.attempt ||
    p.service !== q.service ||
    (!q.service && p.records.some((r) => r.stream === "service")) ||
    ("after" in q && p.after !== q.after) ||
    ("around" in q && !p.records.some((r) => r.id === q.around)) ||
    ("before" in q && p.records.some((r) => r.id === q.before)) ||
    (p.more && !p.records.length) ||
    (p.records.length && p.next === p.after) ||
    new Set(p.records.map((r) => r.id)).size !== p.records.length
  )
    throw Error("Invalid log position")
  return p
}
// One visible page plus a bounded tail. Pausing discards incoming bytes;
// resume reads from the last rendered cursor, including any retention gap.
export function openLogs(
  source: Source,
  target: LogTarget,
  signal: AbortSignal,
  reset: () => void,
  publish: (s: LogState) => void,
  around?: string,
) {
  let state: LogState = { status: "Loading", paused: false, pending: false }
  let request = new AbortController()
  let filter: LogFilter | undefined
  function update(s: LogState) {
    state = s
    publish(s)
  }
  function fail(raw: unknown) {
    bound(raw)
    const result = problem.safeParse(raw)
    if (!result.success) return false
    request.abort()
    if (result.data.status === 401) reset()
    else
      update({ status: result.data.status === 410 ? "Gap" : "Unavailable", paused: false, pending: false })
    return true
  }
  function disconnect() {
    request.abort()
    update({ ...state, status: "Disconnected" })
  }
  function startFollow(active: AbortSignal) {
    const current = state.page!
    if (current.state !== "streaming" || current.more) return
    source.followLogs({ ...target, after: current.next }, active, (raw) => {
      if (active.aborted) return
      try {
        if (fail(raw)) return
        if (state.paused) {
          request.abort()
          update({ ...state, pending: true })
          return
        }
        const old = state.page!
        const next = decodePage(raw, { ...target, after: old.next })
        update({ ...state, page: appendPage(old, next) })
        if (next.more || next.state !== "streaming") request.abort()
      } catch {
        disconnect()
      }
    })
  }
  async function load(pos: Position, append = false) {
    if (signal.aborted) return
    request.abort()
    request = new AbortController()
    const active = AbortSignal.any([signal, request.signal])
    const old = append ? state.page : undefined
    update({ status: "Loading", page: old, paused: false, pending: false })
    const q = { ...target, ...pos }
    try {
      const raw =
        filter && source.searchLogs
          ? await source.searchLogs(q, filter, active)
          : await source.logs(q, active)
      if (active.aborted || fail(raw)) return
      const next = decodePage(raw, q)
      update({ status: "Ready", page: old ? appendPage(old, next) : next, paused: false, pending: false })
      startFollow(active)
    } catch {
      if (!active.aborted) disconnect()
    }
  }
  void load(around ? { around } : { tail: true })
  return {
    load,
    search(next?: LogFilter, position: Position = { tail: true }) {
      if (!source.searchLogs) return
      filter = next
      void load(position)
    },
    toggle() {
      if (!state.page || signal.aborted) return
      if (state.pending) void load({ after: state.page.next }, true)
      else update({ ...state, paused: !state.paused })
    },
    resume() {
      if (state.page) void load({ after: state.page.next }, true)
      else void load(around && !filter ? { around } : { tail: true })
    },
  }
}
