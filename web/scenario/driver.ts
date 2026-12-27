import workspace from "../../examples/clients/workspace.json" with { type: "json" }
import activity from "../../examples/clients/activity.json" with { type: "json" }
import run from "../../examples/clients/run-184.json" with { type: "json" }
import type { Source } from "../src/feed.ts"
import type { Target } from "../src/contracts.ts"
import { createHistory, historical } from "./history.ts"
import { createOutput, enrich, rejection, stagesAt, suite } from "./inspection.ts"
import { execution, controlled, parentRows, linkedRun, queueItems } from "./execution.ts"
import { actor, commerce } from "./commerce.ts"
import type { DeliveryTarget } from "../src/delivery.ts"
import { resources } from "./resources.ts"
import { withProducer, producerRun } from "./inspection.ts"

export const modes = [
  "Operator",
  "Cam",
  "Release operator",
  "Status only",
  "Observer",
  "Empty workspace",
  "Signed out",
] as const
export type Mode = (typeof modes)[number]
type Listener = () => void
function listen<T>(set: Set<T>, signal: AbortSignal, fn: T) {
  if (signal.aborted) return
  set.add(fn)
  signal.addEventListener("abort", () => set.delete(fn), { once: true })
}
type Message = { target: Target; send: (packet: unknown) => void; cursor: string; revision?: number }
type DeliveryMessage = {
  target: DeliveryTarget
  cursor: string
  revision?: number
  send: (packet: unknown) => void
}
type RecordRow = { id: string; kind: string }
function project(entities: RecordRow[], changes: { upsert: RecordRow[] }[]) {
  const rows = new Map(entities.map((e) => [e.id, e]))
  for (const change of changes) for (const e of change.upsert) rows.set(e.id, e)
  return [...rows.values()]
}
const reasons = [
  "awaiting_retry",
  "awaiting_retry",
  "awaiting_retry",
  "queued",
  "executing",
  "awaiting_approval",
  "approved",
  "dispatched",
  "succeeded",
]
const operatorSteps = [0, 1, 2, 3, 4, 5, 5, 5, 6]
const observerSteps = [0, 0, 1, 1, 1, 2, 2, 2, 3]
const start = Date.parse(activity.clock)
const reason = (step: number) => (step < 0 ? (step === -2 ? "queued" : "executing") : reasons[step]!)

// A query with expanded summaries has its own cursor namespace. Only the driver
// joins the compact and expanded recordings or synchronizes their timelines.
function expanded(row: RecordRow, step: number, observer: boolean) {
  if (row.kind !== "pipeline") return row
  const template = observer ? workspace.restrictedSidebar : workspace.sidebar
  const pipeline = template.entities.find((e) => e.id === row.id)!
  const visibleRuns = pipeline
    .visibleRuns!.filter((r) => r.id !== "r190" || step >= 2)
    .map((r) => {
      if (r.id !== "r184") return r
      return {
        ...r,
        ...(observer ? {} : { reason: reason(step) }),
        ...(step === 8 ? { state: "finished", conclusion: "succeeded" } : {}),
      }
    })
  const early = step < 0 && row.id === "p1"
  return {
    ...row,
    projectId: pipeline.projectId,
    visibleRuns,
    ...(early
      ? {
          watched: { id: "r184", number: 184, state: "active", sourceCheck: "pending" },
          queuedJobs: step === -2 ? 2 : 0,
        }
      : {}),
  }
}

export function createDriver() {
  const history = createHistory()
  const output = createOutput()
  let logReads = 0
  let rejected = false,
    seconds = 0
  let mode: Mode = "Operator",
    previousViewer: Exclude<Mode, "Signed out"> = "Operator",
    step = 2,
    now = start + 10000
  let origin = 2
  let stalled = false
  const streams = new Set<Message>(),
    packets = new Set<DeliveryMessage>(),
    clocks = new Set<Listener>(),
    rewinds = new Set<(area: "runs" | "delivery") => void>(),
    resets = new Set<Listener>()
  const restricted = () => mode === "Status only" || mode === "Cam" || mode === "Release operator"
  const delivery = commerce(
    () => mode,
    () => now,
    (reset) => {
      if (reset) {
        for (const f of rewinds) f("delivery")
        for (const m of [...packets]) m.send({ type: "view.reset", reason: "resnapshot" })
      }
      now += delivery.stalled ? 13000 : 1000
      tick()
    },
  )
  const actions = execution(
    () => ({ mode, step, now }),
    (s, t) => {
      step = s
      now = Math.max(now, t)
    },
    tick,
  )
  const managed: ReturnType<typeof resources> = resources(
    () => ({
      operator: mode === "Operator",
      mode,
      viewer: mode === "Observer" ? "observer" : actor(mode),
      step,
      now,
      branch: actions.branch,
      review: delivery.access(),
    }),
    (): string => summary().cursor,
    () => {
      now += 1000
      tick()
    },
  )
  function resetCommands() {
    actions.reset()
    for (const f of rewinds) f("runs")
  }
  const track = () => (mode === "Observer" ? activity.observer : activity.operator)
  const counts = () => (mode === "Observer" ? observerSteps : operatorSteps)
  const recording = () => (mode === "Observer" ? run.observer : run.operator)
  const detailCount = () =>
    mode === "Observer"
      ? Number(step >= 5) + Number(step === 8)
      : 3 + (step < 0 ? step : Math.max(0, step - 2))
  const logPosition = () => (mode === "Operator" ? 14 + detailCount() : 0)
  function position(at: number) {
    if (mode === "Observer")
      return { revision: observerSteps[at]! + 1, cursor: `expanded-b${observerSteps[at]! + 1}` }
    const revision = at - origin + 1
    return {
      revision,
      cursor:
        origin === 2 ? `w${revision}` : origin < 0 ? `discovery-a${revision}` : `expanded-a${revision}`,
    }
  }
  function summary(at = step) {
    const raw = runSummary(at)
    const index = delivery.index()
    if (!index) return raw
    const offset = delivery.stamp - 1
    const projected = {
      ...raw,
      delivery: index,
      revision: raw.revision + offset,
      cursor: offset ? `${raw.cursor}-delivery${offset}` : raw.cursor,
    }
    return mode === "Operator" && managed.version ? managed.sidebar(projected) : projected
  }
  function runSummary(at: number) {
    if (mode === "Empty workspace") return workspace.emptySidebar
    if (restricted()) return workspace.restrictedSidebar
    const n = counts()[Math.max(0, at)]!
    const { snapshot, events } = track()
    const observer = mode === "Observer"
    const rows = project(snapshot.entities, events.slice(0, n))
    const base = {
      ...snapshot,
      ...position(at),
      window: observer ? workspace.restrictedSidebar.window : workspace.sidebar.window,
      entities: rows.map((row) =>
        at === -2 && (row.kind === "activity" || row.kind === "server")
          ? { ...row, queuedJobs: 3 }
          : expanded(row, at, observer),
      ),
    }
    const b = actions.branch
    if (!b || mode !== "Operator") return base
    const l = b.linked
    const queued = Number(l?.state === "queued")
    const delta = Number(b.state === "stopping") + Number(!!l) - 1
    return {
      ...base,
      revision: base.revision + b.revision,
      cursor: `branch-${base.cursor}-${b.revision}`,
      entities: base.entities.map((e) => {
        if (e.kind === "activity" || e.kind === "server")
          return {
            ...e,
            queuedJobs: 1 + queued,
            ...(e.kind === "server" && l && l.state !== "queued"
              ? { workersOnline: 3, health: "healthy" }
              : {}),
            ...(e.kind === "activity" ? { activeRuns: 2 + Number(at >= 2) + delta } : {}),
          }
        if (e.id !== "p1") return e
        const row = e as RecordRow & { visibleRuns: { id: string }[] }
        const outcome =
          b.state === "stopping" ? { state: "stopping" } : { state: "finished", conclusion: b.state }
        return {
          ...e,
          activeRuns: 1 + Number(at >= 2) + delta,
          queuedJobs: queued,
          watched: {
            id: "r184",
            number: 184,
            ...outcome,
            sourceCheck: b.state === "stopping" ? "pending" : "failed",
          },
          ...(l ? { latest: "rerun" } : {}),
          visibleRuns: [
            ...row.visibleRuns.map((r) => (r.id === "r184" ? { ...r, ...outcome, reason: b.state } : r)),
            ...(l
              ? [
                  {
                    id: "rerun",
                    number: 191,
                    state: "active",
                    reason: l.state,
                    ref: "refs/heads/main",
                    startedAt: l.startedAt,
                  },
                ]
              : []),
          ],
        }
      }),
    }
  }
  function snapshot(target: Target) {
    if (mode === "Signed out") return workspace.signedOut
    if (target.kind === "activity") return summary()
    if (mode === "Operator") {
      const row = managed.detail(target.org, target.run)
      if (row) return row
    }
    const pipeline = summary().entities.find(
      (e) =>
        e.kind === "pipeline" &&
        "orgId" in e &&
        e.orgId === target.org &&
        "visibleRuns" in e &&
        Array.isArray(e.visibleRuns) &&
        e.visibleRuns.some((v) => v.id === target.run),
    )
    if (!pipeline)
      return mode === "Operator" ? producerRun(historical(target.org, target.run)) : workspace.hidden
    if (target.run === "rerun" && actions.branch?.linked) return linkedRun(actions.branch.linked)
    if (target.run === "r190" && mode === "Operator") return suite(rejected, managed.assignedShards)
    if (target.run !== "r184") {
      const number = target.run === "r31" ? 31 : 190
      return {
        runId: target.run,
        number,
        revision: 1,
        cursor: `summary-${target.run}`,
        entities: [{ kind: "run", id: target.run, state: "active", sourceCheck: "pending" }],
      }
    }
    if (restricted()) return workspace.restrictedRun
    const { snapshot, events } = recording()
    const changes = events.slice(0, detailCount())
    const end = changes.at(-1) ?? snapshot
    const rows = project(snapshot.entities, changes).map((e) =>
      mode === "Operator" ? controlled(enrich(e), step) : e,
    )
    const b = actions.branch
    return {
      ...snapshot,
      cursor: b ? `branch-${end.cursor}-${b.revision}` : end.cursor,
      revision: end.revision + (b?.revision ?? 0),
      entities: withProducer(b ? parentRows(rows, b, step) : rows),
      ...(mode === "Operator" ? { about: workspace.aboutAtOp17, stages: stagesAt(detailCount()) } : {}),
    }
  }
  function pump(m: Message) {
    if (m.target.kind === "activity" && stalled) return
    const snap = snapshot(m.target)
    if (!("cursor" in snap)) {
      m.send(workspace.reset)
      return
    }
    if (m.cursor !== snap.cursor) {
      if (
        m.target.kind === "activity" &&
        (delivery.stamp > 1 || (mode === "Operator" && managed.version)) &&
        m.revision &&
        m.revision < snap.revision
      ) {
        const baseRevision = m.revision
        m.cursor = snap.cursor
        m.send({
          type: "activity.changed",
          cursor: snap.cursor,
          revision: snap.revision,
          baseRevision,
          upsert: snap.entities,
          delivery: delivery.index(),
          ...("window" in snap ? { window: snap.window, next: snap.next } : {}),
        })
      } else if (
        actions.branch &&
        (m.target.kind === "activity" || m.target.run === "r184" || m.target.run === "rerun")
      ) {
        const b = actions.branch
        const child = m.target.kind === "run" && m.target.run === "rerun"
        const n = child ? b.linked!.revision : b.revision
        const prior = child
          ? `linked${n - 1}`
          : m.target.kind === "activity"
            ? position(step).cursor
            : `op${logPosition()}`
        if (m.cursor === (child || n === 1 ? prior : `branch-${prior}-${n - 1}`)) {
          m.cursor = snap.cursor
          m.send({
            type: `${m.target.kind}.changed`,
            baseRevision: snap.revision - 1,
            revision: snap.revision,
            cursor: snap.cursor,
            upsert: snap.entities,
          })
        }
      } else if (m.target.kind === "activity") {
        const from = Array.from({ length: step - origin + 1 }, (_, i) => origin + i).find(
          (i) => position(i).cursor === m.cursor,
        )
        if (from !== undefined && from < step) {
          for (let at = from + 1; at <= step; at++) {
            const previous = position(at - 1)
            const current = position(at)
            if (previous.cursor === current.cursor) continue
            if (at <= 0) {
              m.cursor = current.cursor
              m.send({
                type: "activity.changed",
                ...current,
                baseRevision: previous.revision,
                upsert: summary(at).entities,
              })
              continue
            }
            // Approval and dispatch change the expanded row even when the
            // compact activity projection still says "active, check passed".
            const event = track().events[counts()[at]! - 1]!
            m.cursor = current.cursor
            m.send({
              ...event,
              ...current,
              baseRevision: previous.revision,
              upsert: event.upsert.map((e) => expanded(e, at, mode === "Observer")),
            })
          }
        }
      } else if (m.target.run === "r190" && m.cursor === "suite6" && rejected) {
        m.cursor = rejection.cursor
        m.send(rejection)
      } else if (m.target.run === "r184") {
        const events = recording().events
        const from = events.findIndex((e) => e.cursor === m.cursor)
        if (from >= 0 || m.cursor === recording().snapshot.cursor) {
          for (const change of events.slice(from + 1, detailCount())) {
            m.cursor = change.cursor
            m.send(
              mode === "Operator"
                ? {
                    ...change,
                    upsert: withProducer([
                      ...change.upsert.map(enrich),
                      ...(change.cursor === "op17"
                        ? [controlled(recording().snapshot.entities[0]!, 0)]
                        : []),
                    ]),
                    ...(change.cursor === "op15" ? { stages: stagesAt(1) } : {}),
                  }
                : change,
            )
          }
        }
      }
      if (m.cursor !== snap.cursor) {
        m.send({ type: "view.reset", reason: "cursor_expired" })
        return
      }
    }
    m.revision = snap.revision
    m.send({ type: "view.current", cursor: m.cursor, confirmedAt: new Date(now).toISOString() })
  }
  function pumpPacket(m: DeliveryMessage) {
    if (delivery.stalled) return
    const snap = delivery.read(m.target)
    if (!("cursor" in snap)) {
      m.send(workspace.reset)
      return
    }
    if (m.cursor !== snap.cursor) {
      if (!m.revision || m.revision >= snap.revision) {
        m.send({ type: "view.reset", reason: "resnapshot" })
        return
      }
      const baseRevision = m.revision
      m.cursor = snap.cursor
      m.send(
        structuredClone({
          type: `${m.target.kind}.changed`,
          baseRevision,
          revision: snap.revision,
          cursor: snap.cursor,
          snapshot: snap,
        }),
      )
    }
    m.revision = snap.revision
    m.send({ type: "view.current", cursor: m.cursor, confirmedAt: new Date(now).toISOString() })
  }
  function tick() {
    if (actions.branch?.state === "cancelled") output.stop()
    for (const m of [...streams]) pump(m)
    for (const m of [...packets]) pumpPacket(m)
    output.tick()
    for (const clock of clocks) clock()
  }
  const source: Source = {
    managementAvailable: true,
    resources: async (kind, c) => (mode === "Signed out" ? workspace.signedOut : managed.read(kind, c)),
    planResource: async (a, c) => managed.preview(a, c),
    manage: async (c) => managed.commit(c),
    lookupResource: async (q) => managed.lookup(q),
    download: async (org, id, c) => managed.download(org, id, c),
    submit: async (c) => ("releaseId" in c ? delivery.submit(c) : actions.submit(c)),
    lookup: async (q) => ("releaseId" in q ? delivery.lookup(q) : actions.recover(q)),
    readDelivery: async (t) => structuredClone(delivery.read(t)),
    followDelivery(target, after, signal, send) {
      const m = { target, cursor: after, send }
      listen(packets, signal, m)
      if (!signal.aborted) pumpPacket(m)
    },
    preview: async (q) => actions.preview(q),
    onCommandReset: (signal, fn) => listen(rewinds, signal, fn),
    queue: async (cursor) =>
      mode === "Operator" && cursor === summary().cursor
        ? structuredClone({
            cursor,
            items: [
              ...queueItems(step, actions.branch).map((i) => ({
                ...i,
                ready:
                  i.runId === "r31"
                    ? "2026-12-20T14:30:00Z"
                    : i.runId === "rerun"
                      ? actions.branch?.linked?.startedAt
                      : step < 0
                        ? "2026-12-20T14:31:02Z"
                        : "2026-12-20T14:34:00Z",
                cpu: i.runId === "r31" ? 1 : 4,
                gib: i.runId === "r31" ? 2 : 8,
              })),
              ...managed.waits(),
            ],
          })
        : workspace.hidden,
    now: () => now,
    clock: (signal, fn) => listen(clocks, signal, fn),
    onReset: (signal, fn) => listen(resets, signal, fn),
    signOut: async (signal) => {
      if (!signal.aborted) change("Signed out")
    },
    session: async () => {
      switch (mode) {
        case "Signed out":
          return workspace.signedOut
        case "Empty workspace":
          return { ...workspace.session, organizations: [], resources: ["account"] }
        case "Observer":
          return { ...workspace.restrictedSession, actorId: "observer", resources: ["account"] }
        case "Status only":
          return { ...workspace.restrictedSession, resources: ["account"] }
        case "Cam":
        case "Release operator":
          return { ...workspace.restrictedSession, actorId: actor(mode), resources: ["account"] }
        default:
          return {
            ...workspace.session,
            resources: [
              "projects",
              "artifacts",
              "server",
              "account",
              "administration",
              "access",
              "environments",
              "credentials",
            ],
          }
      }
    },
    read: async (target) => structuredClone(snapshot(target)),
    history: async (q) =>
      structuredClone(
        history.read(q, mode, step, actions.branch?.state ?? reason(step), now, actions.branch, managed),
      ),
    logs: async (q) => {
      logReads++
      return structuredClone(output.read(q, logPosition()))
    },
    followLogs: (q, signal, send) => output.follow(q, logPosition, signal, send),
    onLogsRevoked: output.listen,
    context: async (org) =>
      mode === "Operator" && org === "o1"
        ? { ...workspace.context, serverTime: new Date(now).toISOString() }
        : org === "o1"
          ? delivery.context()
          : workspace.hidden,
    diagnosis: async (org, id) =>
      mode === "Operator" && org === "o1" && id === "r184" && step >= 0 && step <= 2 && !actions.branch
        ? structuredClone(run.diagnosisAtOp17)
        : workspace.hidden,
    follow(target, after, signal, send) {
      const message = { target, send, cursor: after }
      listen(streams, signal, message)
      if (!signal.aborted) pump(message)
    },
  }
  function change(next: Mode) {
    resetCommands()
    logReads = 0
    output.reset()
    rejected = false
    history.expire()
    if (mode !== "Signed out" && next === "Signed out") previousViewer = mode
    mode = next
    managed.viewerChanged()
    delivery.viewerChanged()
    step = next === "Observer" ? 0 : 2
    origin = step
    now = delivery.stamp > 1 ? Math.max(now, start + 10000) : start + (step === 0 ? 0 : 10000)
    stalled = false
    for (const reset of [...resets]) reset()
    tick()
  }
  return {
    source,
    signIn(method: Parameters<typeof managed.admin.signedIn>[0]) {
      if (mode !== "Signed out") return
      managed.admin.signedIn(method, previousViewer)
      change(previousViewer)
    },
    get mode() {
      return mode
    },
    delivery,
    managed,
    actions,
    output,
    get logReads() {
      return logReads
    },
    rejectExpansion() {
      if (mode === "Operator" && step >= 2) {
        rejected = true
        tick()
      }
    },
    expire: history.expire,
    change,
    get step() {
      return step
    },
    get stalled() {
      return stalled
    },
    get canWatchProgress() {
      return (
        mode === "Operator" &&
        !actions.branch &&
        !stalled &&
        step === 2 &&
        now < Date.parse(activity.timeline[3]!.at) - 1000
      )
    },
    progress() {
      if (!this.canWatchProgress) return
      now = Math.min(now + 5000, Date.parse(activity.timeline[3]!.at) - 1000)
      tick()
    },
    replay(discovery = false) {
      managed.replay()
      resetCommands()
      output.rewind()
      history.expire()
      rejected = false
      seconds = 0
      step = discovery && mode === "Operator" ? -3 : 0
      origin = step
      stalled = false
      now = step < 0 ? Date.parse(run.clock) : start
      // Rewind both clocks under new feed lifetimes. Keep the route and shell.
      for (const m of [...streams]) m.send({ type: "view.reset", reason: "resnapshot" })
      tick()
    },
    advance() {
      if (step === 8 || stalled) return
      if (actions.advance()) return
      step++
      now = Math.max(
        now + 1000,
        Date.parse(step < 0 ? run.timeline[step + 3]!.at : activity.timeline[step]!.at),
      )
      tick()
    },
    second() {
      seconds++
      if (step < 0 || seconds === 5 || seconds === 7) this.advance()
      else {
        now += 1000
        for (const clock of clocks) clock()
      }
    },
    toggleStall() {
      if (!stalled) {
        tick()
        stalled = true
        const last = now
        for (const seconds of [5, 10, 12, 13]) {
          now = last + seconds * 1000
          tick()
        }
        for (const m of streams)
          if (m.target.kind === "activity")
            m.send({ type: "view.current", cursor: m.cursor, confirmedAt: new Date(last).toISOString() })
      } else {
        stalled = false
        now += 2000
        tick()
      }
    },
  }
}
