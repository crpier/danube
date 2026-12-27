import { createContext, createMemo, createSignal } from "solid-js"
import {
  context,
  diagnosis,
  problem,
  type Session,
  type Activity,
  type Detail,
  type Diagnosis,
  type Node,
} from "./contracts.ts"
import { subscribe, type Source, type FeedState } from "./feed.ts"
import { reader, type Filters, type Scope } from "./history.ts"
import { openLogs, type LogState, type LogTarget } from "./logs.ts"
import { tracker, locked, decodePlan, decodeQueue, type Entry, type PreviewQuery } from "./commands.ts"
import { watchDelivery, type Delivery, type DeliveryTarget } from "./delivery.ts"
import {
  decodeResource,
  decodeResourcePlan,
  management,
  type Action,
  type Kind,
  type Management,
  type Artifact,
} from "./resources.ts"

export function status(node: Node) {
  if (node.kind === "job" && node.reusedFrom) return "reused"
  if (node.kind === "group")
    return node.membership === "pending" ? "discovering" : node.members!.length ? "expanded" : "empty"
  return node.kind === "job" ? (node.conclusion ?? node.state) : node.state
}
export function describe(view: Detail) {
  const run = view.entities.find((e) => e.kind === "run")!
  const jobs = view.entities.filter((e) => e.kind === "job")
  const retry = jobs.find((j) => j.state === "awaiting_retry")
  const gate = view.entities.find((e) => e.kind === "gate")
  const stage =
    run.conclusion ??
    retry?.state ??
    jobs.find((j) => j.state !== "finished")?.state ??
    (gate?.state === "waiting" ? undefined : gate?.state) ??
    run.state
  return { run, jobs, retry, stage }
}
export function createWorkspace(source: Source, viewer: Session, signal: AbortSignal, reset: () => void) {
  const locations = new Map<
    string,
    {
      scope: Scope
      filters: Filters
      after?: string
      snapshot?: string
      top: number
      focus?: string
    }
  >()
  signal.addEventListener("abort", () => locations.clear(), { once: true })
  const [activity, setActivity] = createSignal<FeedState<Activity>>({ status: "Loading" })
  const [detail, setDetail] = createSignal<FeedState<Detail>>({ status: "Loading" })
  const [failure, setFailure] = createSignal<Diagnosis>()
  const [authority, setAuthority] = createSignal<ReturnType<typeof context.parse>>()
  const [entries, publish] = createSignal<ReadonlyMap<string, Entry>>(new Map())
  const commands = tracker(source, signal, reset, publish)
  const [change, report] = createSignal<Management>()
  const manage = management(source, signal, report)
  const [artifactFilter, filterArtifacts] = createSignal("")
  const [revoked, revoke] = createSignal(false)
  const logScope = new AbortController()
  source.onLogsRevoked(signal, () => {
    logScope.abort()
    revoke(true)
  })
  const [time, setTime] = createSignal(source.now())
  const [org, setOrg] = createSignal("")
  const [filter, setFilter] = createSignal("")
  source.clock(signal, () => setTime(source.now()))
  let reloadActivity = () => {}
  queueMicrotask(() => {
    if (!signal.aborted)
      reloadActivity = subscribe(
        { kind: "activity" },
        { source, viewer, signal, reset, publish: setActivity },
      )
  })
  const summary = createMemo(() => activity().view)
  const totals = createMemo(() => summary()?.entities.find((e) => e.kind === "activity"))
  const server = createMemo(() => summary()?.entities.find((e) => e.kind === "server"))
  const rows = createMemo(() => {
    const view = summary()
    if (!view) return []
    const index = new Map(view.entities.filter((e) => e.kind === "pipeline").map((e) => [e.id, e]))
    return view.window.order.map((id) => index.get(id)!)
  })
  const view = createMemo(() => detail().view)
  const entry = createMemo(() => entries().get(`${org()}/${view()?.runId}`))
  const selected = createMemo(() => {
    const v = view()
    if (!v) return
    const { run, stage } = describe(v)
    const row = rows().find(
      (p) =>
        p.orgId === org() &&
        (v.historical
          ? p.id === v.historical.pipelineId && p.projectId === v.historical.projectId
          : p.visibleRuns.some((r) => r.id === run.id)),
    )
    const watched = row?.watched
    const mismatch =
      watched?.id === run.id &&
      (watched.state !== run.state ||
        watched.sourceCheck !== run.sourceCheck ||
        watched.conclusion !== run.conclusion)
    return { row, run, stage, mismatch }
  })
  const evidence = createMemo(() => {
    const v = view(),
      d = failure()
    if (!v || !d || d.runId !== v.runId) return
    const { retry, run } = describe(v)
    const attempt = v.entities.find((e) => e.id === d.attemptId)
    if (
      retry?.id === d.jobId &&
      retry.attempts?.includes(d.attemptId) &&
      retry.decisionRevision === d.decisionRevision &&
      retry.retryDeadline === d.retryDeadline &&
      run.sourceCheck === d.sourceCheck &&
      attempt?.kind === "attempt" &&
      attempt.outcome === d.attemptOutcome &&
      attempt.number === d.attemptNumber
    )
      return d
  })
  const ready = createMemo(() => {
    const c = authority()
    return !!(
      c &&
      c.orgId === org() &&
      c.features.includes("runs") &&
      Date.parse(c.expiresAt) > time() &&
      detail().status === "Live" &&
      activity().status === "Live" &&
      !selected()?.mismatch &&
      !locked(entry())
    )
  })
  async function scoped<T>(
    local: AbortSignal,
    read: (s: AbortSignal) => Promise<unknown>,
    decode: (v: unknown) => T,
  ) {
    const active = AbortSignal.any([signal, local])
    const raw = await read(active)
    if (active.aborted) throw Error("Cancelled")
    const error = problem.safeParse(raw)
    if (error.success && error.data.status === 401) reset()
    return decode(raw)
  }
  function loadContext(
    org: string,
    active: AbortSignal,
    accept: (c: ReturnType<typeof context.parse>) => void,
  ) {
    // A read-only viewer may be able to inspect the run without a command context.
    void source
      .context(org, active)
      .then((raw) => {
        if (active.aborted) return
        const error = problem.safeParse(raw)
        if (error.success) {
          if (error.data.status === 401) reset()
          return
        }
        const c = context.parse(raw)
        if (c.orgId !== org || c.actorId !== viewer.actorId || c.clientId !== viewer.clientId) reset()
        else accept(c)
      })
      .catch(() => {
        /* No commands can be enabled without a validated context. */
      })
  }
  function watch(org: string, run: string) {
    const controller = new AbortController()
    const active = AbortSignal.any([controller.signal, signal])
    setOrg(org)
    setAuthority(undefined)
    setFailure(undefined)
    loadContext(org, active, setAuthority)
    let request = 0
    const load = () => {
      const generation = ++request
      void source
        .diagnosis(org, run, active)
        .then((raw) => {
          if (active.aborted || request !== generation) return
          const error = problem.safeParse(raw)
          if (error.success && error.data.status === 401) {
            reset()
            return
          }
          const parsed = diagnosis.safeParse(raw)
          setFailure(parsed.success ? parsed.data : undefined)
        })
        .catch(() => {
          if (!active.aborted && request === generation) setFailure(undefined)
        })
    }
    let awaiting = false
    const refresh = subscribe(
      { kind: "run", org, run },
      {
        source,
        viewer,
        signal: active,
        reset,
        publish: (s) => {
          if (s.status === "Refreshing") {
            request++
            setFailure(undefined)
          }
          const next = !!s.view?.entities.some((e) => e.kind === "job" && e.state === "awaiting_retry")
          if (next && !awaiting) load()
          awaiting = next
          setDetail(s)
        },
      },
    )
    return {
      refresh,
      dispose() {
        controller.abort()
        setDetail({ status: "Loading" })
        setFailure(undefined)
        setOrg("")
        setAuthority(undefined)
      },
    }
  }
  return {
    manage,
    managementAvailable: source.managementAvailable,
    searchableLogs: !!source.searchLogs,
    signOut: () => source.signOut(signal),
    change,
    artifactFilter,
    filterArtifacts,
    resources: <K extends Kind>(kind: K, cursor: string, local: AbortSignal) =>
      scoped(
        local,
        (s) => source.resources(kind, cursor, s),
        (raw) => decodeResource(raw, kind, cursor, viewer),
      ),
    planResource: (a: Action, cursor: string, local: AbortSignal) =>
      scoped(
        local,
        (s) => source.planResource(a, cursor, s),
        (raw) => decodeResourcePlan(raw, a, cursor, viewer, source.now()),
      ),
    download: async (item: Artifact, cursor: string, local: AbortSignal) => {
      if (!item.download) throw Error("Unavailable")
      const payload = await scoped(
        local,
        (s) => source.download(item.orgId, item.id, cursor, s),
        (raw) => {
          if (typeof raw !== "string" || raw.length > 65536) throw Error("Unavailable")
          return new TextEncoder().encode(raw)
        },
      )
      const hash = await crypto.subtle.digest("SHA-256", payload)
      const digest = Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("")
      if (
        signal.aborted ||
        local.aborted ||
        `sha256:${digest}` !== item.digest ||
        activity().status !== "Live" ||
        summary()?.cursor !== cursor
      )
        throw Error("Unavailable")
      return payload
    },
    deliveryIndex: () => summary()?.delivery,
    deliveryEntry: (org: string, release: string) => entries().get(`${org}/releases/${release}`),
    delivery: (
      target: DeliveryTarget,
      local: AbortSignal,
      publish: (s: FeedState<Delivery>) => void,
      accept: (c: ReturnType<typeof context.parse>) => void,
    ) => {
      const active = AbortSignal.any([signal, local])
      loadContext(target.org, active, accept)
      return watchDelivery(target, { source, viewer, signal: active, publish, reset })
    },
    commands,
    entry,
    ready,
    authority,
    org,
    preview: (q: PreviewQuery, original: Detail, local: AbortSignal) =>
      scoped(
        local,
        (s) => source.preview(q, s),
        (raw) => decodePlan(raw, q, original),
      ),
    queue: (cursor: string, local: AbortSignal) =>
      scoped(
        local,
        (s) => source.queue(cursor, s),
        (raw) =>
          decodeQueue(
            raw,
            cursor,
            viewer.organizations.map((o) => o.id),
          ),
      ),
    revoked,
    logs: (target: LogTarget, local: AbortSignal, publish: (state: LogState) => void, around?: string) =>
      openLogs(source, target, AbortSignal.any([signal, local, logScope.signal]), reset, publish, around),
    locations,
    historyReader: () => reader(source, viewer, signal, reset),
    viewer,
    activity,
    detail,
    time,
    rows,
    totals,
    server,
    watch,
    selected,
    view,
    evidence,
    filter,
    setFilter,
    reload: () => reloadActivity(),
  }
}
export const Workspace = createContext<ReturnType<typeof createWorkspace>>()
export function clock(ms: number | string) {
  return new Date(ms).toISOString().slice(11, 19)
}
export const branch = (ref?: string) => ref?.replace(/^refs\/heads\//, "")
