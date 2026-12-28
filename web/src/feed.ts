import type { readDeployments } from "./deployments.ts"
import {
  activityView,
  runView,
  frame,
  header,
  problem,
  type Target,
  type Session,
  type Change,
  type View,
  type Detail,
  type Activity,
} from "./contracts.ts"
import type { HistoryQuery } from "./history.ts"
import type { LogFilter, LogQuery } from "./logs.ts"
import type { Command, Lookup, PreviewQuery } from "./commands.ts"
import type { DeliveryTarget } from "./delivery.ts"
import type { Action, Kind, ResourceCommand, ResourceLookup } from "./resources.ts"

export type Transport = "Polling" | "Streaming" | "Reconnecting" | "Unavailable"
export type ReportTransport = (mode: Transport) => void
export type Receive = (packet: unknown) => string | void
export interface Source {
  readonly managementAvailable: boolean
  deployments?(signal: AbortSignal): ReturnType<typeof readDeployments>
  publicStatus?(signal: AbortSignal, timing?: string): Promise<unknown>
  publicEnabled?(): boolean
  githubLogin?(): boolean
  revokeGithubSessions?(signal: AbortSignal): Promise<void>
  signedLogin?(step: "challenge" | "sign-in", body: unknown, signal: AbortSignal): Promise<unknown>
  signedEvidence?(body: unknown, signal: AbortSignal): Promise<unknown>
  signedBuild?(
    body: {
      subject: { activation: string; registration: string; commit: string }
      run: string
      key: string
      job: string
    },
    signal: AbortSignal,
  ): Promise<403 | 409 | string>
  retryPacket?(login: unknown, invitation: unknown): unknown
  signedRetry?(body: unknown, signal: AbortSignal): Promise<{ receipt: unknown; digest: string | null }>
  signedCheck?(signal: AbortSignal): Promise<unknown>
  signOut(signal: AbortSignal): Promise<void>
  resources(kind: Kind, cursor: string, signal: AbortSignal): Promise<unknown>
  planResource(a: Action, cursor: string, signal: AbortSignal): Promise<unknown>
  manage(c: ResourceCommand, signal: AbortSignal): Promise<unknown>
  lookupResource(q: ResourceLookup, signal: AbortSignal): Promise<unknown>
  download(org: string, id: string, cursor: string, signal: AbortSignal): Promise<unknown>
  readDelivery(target: DeliveryTarget, signal: AbortSignal): Promise<unknown>
  followDelivery(
    target: DeliveryTarget,
    after: string,
    signal: AbortSignal,
    receive: Receive,
    report?: ReportTransport,
    fallback?: boolean,
  ): void
  submit(command: Command, signal: AbortSignal): Promise<unknown>
  lookup(query: Lookup, signal: AbortSignal): Promise<unknown>
  preview(query: PreviewQuery, signal: AbortSignal): Promise<unknown>
  queue(cursor: string, signal: AbortSignal): Promise<unknown>
  onCommandReset(signal: AbortSignal, reset: (area: "runs" | "delivery") => void): void
  session(signal: AbortSignal): Promise<unknown>
  context(org: string, signal: AbortSignal): Promise<unknown>
  read(target: Target, signal: AbortSignal): Promise<unknown>
  history(query: HistoryQuery, signal: AbortSignal): Promise<unknown>
  diagnosis(org: string, run: string, signal: AbortSignal): Promise<unknown>
  logs(query: LogQuery, signal: AbortSignal): Promise<unknown>
  searchLogs?(query: LogQuery, filter: LogFilter, signal: AbortSignal): Promise<unknown>
  followLogs(query: LogQuery, signal: AbortSignal, receive: (packet: unknown) => void): void
  onLogsRevoked(signal: AbortSignal, revoke: () => void): void
  follow(
    target: Target,
    after: string,
    signal: AbortSignal,
    receive: Receive,
    report?: ReportTransport,
    fallback?: boolean,
    previousOrder?: readonly string[],
  ): void
  now(): number
  clock(signal: AbortSignal, tick: () => void): void
  onReset(signal: AbortSignal, reset: (reason?: "logout") => void): void
}

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error("Inconsistent view")
}
export function bound(payload: unknown) {
  // Keep the decoded-value bound even for sources that bypass the byte transport.
  const json = JSON.stringify(payload)
  requireValid(json && json.length <= 1048576 && new TextEncoder().encode(json).length <= 1048576)
}
function unique(ids: readonly string[]) {
  requireValid(new Set(ids).size === ids.length)
}
export function validate(view: View, target: Target, viewer: Session) {
  unique(view.entities.map((e) => e.id))
  if ("window" in view) {
    requireValid(target.kind === "activity")
    const { order, pinned, anchor } = view.window
    unique(order)
    unique(pinned)
    const rows = view.entities.filter((e) => e.kind === "pipeline")
    const totals = view.entities.filter((e) => e.kind === "activity")
    const servers = view.entities.filter((e) => e.kind === "server")
    requireValid(totals.length === 1 && totals[0]!.pipelines >= order.length && servers.length <= 1)
    if (view.delivery) {
      unique(view.delivery.map((r) => `${r.orgId}/${r.approvalId}`))
      unique(view.delivery.map((r) => `${r.orgId}/${r.releaseId}`))
      for (const row of view.delivery)
        requireValid(
          viewer.organizations.some((o) => o.id === row.orgId) &&
            (!row.canReview || (row.name && row.state === "awaiting_approval")) &&
            (!row.needsRecovery ||
              (row.name && (row.deployment === "partial" || row.publication === "partial"))),
        )
    }
    requireValid(servers.every((s) => s.workersOnline <= s.workersEnrolled))
    requireValid(rows.length === order.length && pinned.every((id) => order.includes(id)))
    unique(rows.flatMap((p) => p.visibleRuns.map((r) => `${p.orgId}/${r.id}`)))
    requireValid(anchor === null || order.includes(anchor))
    for (const row of rows) {
      requireValid(order.includes(row.id) && viewer.organizations.some((o) => o.id === row.orgId))
      unique(row.visibleRuns.map((r) => r.id))
      requireValid(row.visibleRuns.filter((r) => r.state !== "finished").length <= row.activeRuns)
    }
  } else {
    requireValid(
      target.kind === "run" &&
        target.run === view.runId &&
        viewer.organizations.some((o) => o.id === target.org),
    )
    const runs = view.entities.filter((e) => e.kind === "run")
    requireValid(runs.length === 1 && runs[0]!.id === view.runId)
    if (view.historical) requireValid(runs[0]!.state === "finished" && !view.stages && !view.about)
    const byId = new Map(view.entities.map((e) => [e.id, e]))
    const owned = new Set<string>()
    for (const entity of view.entities) {
      if (entity.kind === "job") {
        if (entity.reusedFrom)
          requireValid(
            entity.conclusion === "succeeded" &&
              !entity.attempts?.length &&
              entity.reusedFrom.runId === runs[0]!.parent &&
              entity.reusedFrom.runId !== view.runId,
          )
        let last = 0
        for (const id of entity.attempts ?? []) {
          const a = byId.get(id)
          requireValid(!owned.has(id) && a?.kind === "attempt" && a.number > last)
          if (a.inspection) requireValid(a.inspection.jobId === entity.id)
          owned.add(id)
          last = a.number
        }
        if (entity.reservedAttemptNumber) requireValid(entity.reservedAttemptNumber > last)
      }
      if (entity.kind === "group")
        requireValid(entity.members?.every((j) => byId.get(j)?.kind === "job") ?? true)
      if (entity.kind === "gate") requireValid(entity.waitingFor?.every((id) => byId.has(id)) ?? true)
    }
    requireValid(view.entities.every((e) => e.kind !== "attempt" || owned.has(e.id)))
    const earlier = new Set<string>()
    for (const stage of view.stages ?? []) {
      for (const node of stage.nodes) {
        const e = byId.get(node.id)
        requireValid(
          (e?.kind === "job" || e?.kind === "gate" || e?.kind === "group") &&
            node.needs.every((n) => earlier.has(n)),
        )
      }
      for (const node of stage.nodes) {
        requireValid(!earlier.has(node.id))
        earlier.add(node.id)
      }
    }
    if (view.stages) {
      const covered = new Set(earlier)
      for (const e of view.entities)
        if (e.kind === "group" && earlier.has(e.id))
          for (const id of e.members ?? []) {
            requireValid(!covered.has(id))
            covered.add(id)
          }
      requireValid(
        view.entities.every(
          (e) =>
            e.kind === "run" ||
            e.kind === "attempt" ||
            covered.has(e.id) ||
            (e.kind === "group" && e.members?.length && e.members.every((id) => earlier.has(id))),
        ),
      )
    }
  }
}
function replace<E extends { id: string; kind: string }>(entities: E[], upsert: E[], remove: string[] = []) {
  unique([...upsert.map((e) => e.id), ...remove])
  const copy = new Map<string, E>(entities.map((e) => [e.id, e]))
  for (const id of remove) requireValid(copy.delete(id))
  for (const e of upsert) {
    const old = copy.get(e.id)
    requireValid(!old || old.kind === e.kind)
    copy.set(e.id, e)
  }
  return [...copy.values()]
}
export function apply(previous: View, c: Change): View {
  requireValid(
    previous.revision === c.baseRevision && c.revision > c.baseRevision && previous.cursor !== c.cursor,
  )
  if ("window" in previous) {
    requireValid(c.type === "activity.changed")
    return {
      ...previous,
      revision: c.revision,
      cursor: c.cursor,
      entities: replace(previous.entities, c.upsert, c.remove),
      ...(c.delivery ? { delivery: c.delivery } : {}),
      ...(c.window ? { window: c.window, next: c.next! } : {}),
    }
  }
  requireValid(c.type === "run.changed")
  if (c.rejectedExpansion)
    requireValid(
      !c.stages &&
        (!c.upsert.length ||
          (c.upsert.length === 1 &&
            c.upsert[0]?.kind === "run" &&
            c.upsert[0].id === previous.runId &&
            c.upsert[0].state === "finished" &&
            c.upsert[0].conclusion === "failed" &&
            c.upsert[0].sourceCheck === "failed")) &&
        !c.remove?.length &&
        c.rejectedExpansion.inputRevision === previous.revision,
    )
  return {
    ...previous,
    ...(c.stages ? { stages: c.stages } : {}),
    ...(c.rejectedExpansion ? { rejectedExpansion: c.rejectedExpansion } : {}),
    revision: c.revision,
    cursor: c.cursor,
    entities: replace(previous.entities, c.upsert, c.remove),
  }
}
export type FeedState<V> = {
  transport?: Transport
  gap?: boolean
  status: "Loading" | "Catching up" | "Live" | "Stale" | "Refreshing" | "Unavailable" | "Disconnected"
  view?: V
  confirmed?: number
}
export type Options<V> = {
  source: Source
  viewer: Session
  signal: AbortSignal
  publish: (state: FeedState<V>) => void
  reset: () => void
}
export function subscribe(target: { kind: "activity" }, opts: Options<Activity>): () => void
export function subscribe(target: Extract<Target, { kind: "run" }>, opts: Options<Detail>): () => void
export function subscribe(target: Target, opts: Options<Activity> | Options<Detail>) {
  const { source, viewer } = opts
  return watchProjection<View>(opts as Options<View>, {
    kind: target.kind,
    read: (signal) => source.read(target, signal),
    follow: (cursor, signal, send, report, fallback, view) =>
      source.follow(
        target,
        cursor,
        signal,
        send,
        report,
        fallback,
        "window" in view ? view.window.order : undefined,
      ),
    decode: (raw) => {
      const view = target.kind === "activity" ? activityView.parse(raw) : runView.parse(raw)
      validate(view, target, viewer)
      return view
    },
    change: (view, raw) => {
      const packet = frame.parse(raw)
      requireValid("baseRevision" in packet && packet.type === `${target.kind}.changed`)
      const next = apply(view, packet)
      validate(next, target, viewer)
      return next
    },
  })
}
type Positioned = { cursor: string; revision: number }
export function watchProjection<V extends Positioned>(
  opts: Options<V>,
  adapter: {
    kind: "approval" | "release" | "activity" | "run"
    read: (signal: AbortSignal) => Promise<unknown>
    follow: (
      cursor: string,
      signal: AbortSignal,
      send: Receive,
      report: ReportTransport,
      fallback: boolean,
      view: V,
    ) => void
    decode: (raw: unknown) => V
    change: (previous: V, raw: unknown) => V
  },
) {
  const { source, signal, reset } = opts
  // The committed position is synchronous, independent of the renderer's flush.
  let state: FeedState<V> = { status: "Loading" }
  let connection = new AbortController()
  let since = source.now()
  let missed = 0
  let resetsWithoutConfirmation = 0
  const recent = new Map<string, number>()
  function update(s: FeedState<V>) {
    state = s
    opts.publish(s)
  }
  function rotate() {
    connection.abort()
    connection = new AbortController()
    return AbortSignal.any([signal, connection.signal])
  }
  function follow(active: AbortSignal) {
    since = source.now()
    adapter.follow(
      state.view!.cursor,
      active,
      (raw) => {
        if (active.aborted) return
        try {
          bound(raw)
          const packet = header.parse(raw)
          if (packet.type === "view.reset") {
            if (packet.reason === "reauthorize") reset()
            else void read(true)
            return
          }
          const view = state.view!
          if (packet.type === "view.current") {
            const time = Date.parse(packet.confirmedAt)
            const age = source.now() - time
            if (
              packet.cursor !== view.cursor ||
              age < 0 ||
              age >= 12000 ||
              time <= (state.confirmed ?? -Infinity)
            )
              return
            missed = 0
            resetsWithoutConfirmation = 0
            update({ ...state, status: "Live", view, confirmed: time, gap: false })
            return view.cursor
          }
          requireValid(packet.type === `${adapter.kind}.changed`)
          if (recent.get(packet.cursor) === packet.revision) return view.cursor
          requireValid(!recent.has(packet.cursor))
          const next = adapter.change(view, raw)
          recent.set(next.cursor, next.revision)
          if (recent.size > 64) recent.delete(recent.keys().next().value!)
          update({ ...state, view: next })
          return next.cursor
        } catch {
          void read(true)
        }
      },
      (transport) => {
        if (active.aborted) return
        if (transport === "Unavailable") {
          connection.abort()
          update({ status: "Unavailable" })
          return
        }
        if (transport === "Reconnecting") update({ ...state, status: "Disconnected", transport })
        else if (state.transport !== transport) update({ ...state, transport })
      },
      missed >= 2,
      state.view!,
    )
  }
  async function read(gap = false) {
    if (signal.aborted) return
    const active = rotate()
    // A server repeatedly expiring even a just-issued cursor must not
    // drive an unbounded snapshot loop. An explicit refresh can try again.
    if (gap && ++resetsWithoutConfirmation > 2) {
      connection.abort()
      update({ status: "Disconnected" })
      return
    }
    if (!gap) resetsWithoutConfirmation = 0
    update({ status: state.view ? "Refreshing" : "Loading", gap })
    try {
      const raw = await adapter.read(active)
      if (active.aborted) return
      bound(raw)
      const error = problem.safeParse(raw)
      if (error.success) {
        if (error.data.status === 401) reset()
        else update({ status: "Unavailable" })
        return
      }
      const view = adapter.decode(raw)
      recent.clear()
      recent.set(view.cursor, view.revision)
      update({ view, status: "Catching up", gap })
      follow(active)
    } catch {
      if (!active.aborted) update({ status: "Disconnected" })
    }
  }
  source.clock(signal, () => {
    if (signal.aborted || !state.view) return
    const now = source.now()
    if (now - Math.max(state.confirmed ?? since, since) >= 12000) {
      update({ ...state, status: "Stale" })
      missed++
      follow(rotate())
    }
  })
  void read()
  return () => void read()
}
