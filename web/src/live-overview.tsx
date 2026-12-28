import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js"
import type { JSX } from "@solidjs/web"
import type { readDeployments } from "./deployments"
import { Badge, Dot, Icon, label } from "./ui"
import {
  jobResult,
  latestJobs,
  runDurations,
  type DashboardTip as Tip,
  type DashboardPage as LatestJobs,
  type DashboardRow as PastRun,
} from "./validation-values"
import type { Source } from "./feed"
import "./live-overview.css"

type Graph = NonNullable<LatestJobs["graph"]>
export const runHref = (tip: Tip) =>
  `#check/${tip.subject.registration}/${tip.subject.activation}/${tip.subject.commit}`
export const tipKey = (tip: Tip) => `${tip.run}/${tip.revision}`
export async function fetchJobs(source: Source, tip: Tip, signal: AbortSignal, before = 0) {
  const { subject, run } = tip
  const page = latestJobs.parse(
    await source.signedEvidence?.(
      { subject, job: "", read: { kind: "jobs", run }, overview: true, before },
      signal,
    ),
  )
  const context = page.graph?.context
  if (page.run !== run || (context && context.revision !== tip.revision)) throw Error("Check moved")
  return page
}

// Links never use a checkout path, arbitrary remote URL, or inferred owner.
const repoUrl = (repo: string) => `https://github.com/${repo}`
export function pipelineTitle(page: LatestJobs | undefined, fallback: string) {
  const id = page?.graph?.context?.pipeline
  return id ? id[0]!.toUpperCase() + id.slice(1) : fallback
}
const sources = { all: "All runs", main: "Main", pulls: "Pull requests", branches: "Other branches" } as const
export type RunSource = keyof typeof sources
const sourceKeys = Object.keys(sources) as RunSource[]
// A PR can target main. Use the recorded trigger, never a commit subject.
function runSource(row: PastRun) {
  return row.pull ? "pulls" : row.branch === "main" ? "main" : "branches"
}
export function sourcePath(source: RunSource) {
  return source === "all" ? "" : `/source/${source}`
}
export function runsHref(tip: Tip, before = 0, source: RunSource = "all") {
  return `#runs/${tip.subject.registration}${before ? `/before/${before}` : ""}${sourcePath(source)}`
}
export function pastHref(tip: Tip, row: PastRun, before = 0, source: RunSource = "all") {
  const path = row.tip.run === tip.run ? runHref(tip) : `${runsHref(tip, before)}/run/${row.tip.run}`
  return path + sourcePath(source)
}
export async function requestTiming(
  source: Source,
  guest: boolean,
  anchor: Tip,
  before: number,
  tip: Tip,
  signal: AbortSignal,
) {
  const value = guest
    ? await source.publicStatus?.(signal, tip.run)
    : await source.signedEvidence?.(
        {
          subject: anchor.subject,
          job: "",
          read: { kind: "jobs", run: anchor.run },
          overview: true,
          before,
          durations: tip.run,
          job_times: true,
        },
        signal,
      )
  const result = runDurations.parse(value)
  if (result.run !== tip.run || result.revision !== tip.revision) throw Error("Timing moved")
  return result
}
type Timing = ReturnType<typeof runDurations.parse>
// View state, scoped to this dashboard mount and exact authorized page object.
// Never carry it across a page replacement, session reset or a new revision.
export type TimingViews = WeakMap<LatestJobs, Map<string, { value: Timing; until: number }>>
type Reader = { source: Source; guest: boolean; signal: AbortSignal; views: TimingViews }
function Strip(p: { row: PastRun; timing?: Timing; pending: boolean; expanded: boolean }) {
  const status = (id: string) => {
    const j = p.row.jobs.find((j) => j.status.job === id)!.status
    return jobResult(j)
  }
  const state = (ids: string[]) => {
    const states = ids.map(status)
    for (const name of [
      "failed",
      "cancelled",
      "running",
      "preparing",
      "queued",
      "waiting",
      "awaiting_retry",
      "stopping",
      "blocked",
    ])
      if (states.some((s) => s === name)) return name
    return states.every((s) => s === "reused") ? "reused" : "succeeded"
  }
  const notRun = (state: string) => state === "reused" || state === "blocked"
  const time = (ms?: number) => (ms === undefined ? "—" : ms < 1000 ? `${ms}ms` : elapsed(ms))
  return (
    <span class="stage-strip">
      <For each={p.row.graph.stages} keyed={(s) => s.nodes[0]!.id}>
        {(s) => {
          const first = () => s().nodes[0]!.id
          const result = () => state(s().nodes.map((n) => n.id))
          const span = () => p.timing?.stages.find((t) => t.first === first())
          const jobTime = (id: string) => time(p.timing?.jobs?.find((j) => j.job === id)?.milliseconds)
          const describe = (id: string) => {
            const state = status(id)
            return `${id} · ${label(state)}` + (notRun(state) ? "" : ` · ${jobTime(id)}`)
          }
          return (
            <span
              class="stage-stop"
              data-status={result()}
              data-multiple={s().nodes.length > 1 ? "" : undefined}
              title={
                p.expanded
                  ? undefined
                  : s()
                      .nodes.map((n) => describe(n.id))
                      .join("\n")
              }
            >
              <span class="stage-label">
                <Show when={result() !== "blocked"} fallback={<span class="blocked-mark" />}>
                  <Dot state={result()} />
                </Show>
                <span class="sr">{label(result())} </span>
                {s().label}
              </span>
              <Show
                when={
                  !p.expanded ||
                  s().nodes.length > 1 ||
                  (span() && time(span()!.milliseconds) !== jobTime(first()))
                }
              >
                <span class="strip-time" data-pending={p.pending && !notRun(result()) ? "" : undefined}>
                  {notRun(result())
                    ? label(result())
                    : span()
                      ? time(span()!.milliseconds)
                      : p.pending
                        ? "…"
                        : time()}
                </span>
              </Show>
              <Show when={p.expanded}>
                <span class="strip-jobs">
                  <For each={s().nodes} keyed={(n) => n.id}>
                    {(n) => {
                      const id = () => n().id
                      const outcome = () => status(id())
                      return (
                        <span class="history-job" data-status={outcome()}>
                          <Show when={outcome() !== "blocked"} fallback={<span class="blocked-mark" />}>
                            <Dot state={outcome()} />
                          </Show>
                          <span class="job-name">
                            <span class="sr">{label(outcome())} </span>
                            {id()}
                          </span>
                          <span
                            class="job-elapsed"
                            data-pending={p.pending && !notRun(outcome()) ? "" : undefined}
                          >
                            {notRun(outcome()) ? label(outcome()) : jobTime(id())}
                          </span>
                        </span>
                      )
                    }}
                  </For>
                </span>
              </Show>
            </span>
          )
        }}
      </For>
    </span>
  )
}
function PerformanceSummary(p: { rows: PastRun[]; times: Map<string, Timing>; pending: Set<string> }) {
  const completed = createMemo(() => p.rows.filter((row) => row.finished && row.tip.state !== "pending"))
  const jobs = createMemo(() => completed().flatMap((row) => row.jobs))
  const cache = createMemo(() => {
    let hits = 0,
      eligible = 0
    for (const row of completed()) {
      for (const { cache } of row.graph.stages.flatMap((stage) => stage.nodes)) {
        if (cache === "reused" || cache === "reused_output") {
          hits++
          eligible++
        } else if (cache === "inputs_changed" || cache === "dependency" || cache === "no_match") eligible++
      }
    }
    return { hits, eligible }
  })
  const timed = createMemo(() =>
    completed()
      .flatMap((row) => {
        const timing = p.times.get(tipKey(row.tip))
        return timing ? [{ number: row.number, ms: timing.milliseconds }] : []
      })
      .sort((a, b) => a.ms - b.ms),
  )
  const loading = () => completed().some((row) => p.pending.has(tipKey(row.tip)))
  const duration = (ms: number) => (ms > 0 && ms < 1000 ? "<1s" : elapsed(ms))
  const median = () => {
    const values = timed(),
      mid = Math.floor(values.length / 2)
    return duration((values[mid]!.ms + values[Math.floor((values.length - 1) / 2)]!.ms) / 2)
  }
  return (
    <div class="run-performance" role="status" aria-atomic="true">
      <Show when={completed().length} fallback="No completed runs in this selection on this page.">
        <span>
          This page · {timed().length} of {completed().length} completed runs timed
          {loading() ? " (loading…)" : ""}
        </span>
        <Show when={timed().at(-1)} fallback={loading() ? null : <span>Timing unavailable</span>}>
          {(slowest) => (
            <>
              <span>
                Median wall time <strong>{median()}</strong>
              </span>
              <span>
                Slowest timed run{" "}
                <strong>
                  #{slowest().number} · {duration(slowest().ms)}
                </strong>
              </span>
            </>
          )}
        </Show>
        <span>
          Jobs reused{" "}
          <strong>
            {jobs().filter((j) => j.status.state === "reused").length} of {jobs().length}
          </strong>
        </span>
        <span>
          Cache hit rate{" "}
          <Show when={cache().eligible} fallback="unavailable">
            <strong>{Math.round((1000 * cache().hits) / cache().eligible) / 10}%</strong> · {cache().hits} of{" "}
            {cache().eligible} eligible jobs
          </Show>
        </span>
      </Show>
    </div>
  )
}
export function RunList(p: {
  tip: Tip
  data: LatestJobs
  source?: RunSource
  preview?: boolean
  before: number
  timing?: Reader
  expanded?: boolean
  toggle?: () => void
}) {
  let list!: HTMLDivElement
  const history = () => p.data.history!
  const source = () => p.source ?? "all"
  const empty = {
    all: "No runs yet.",
    main: "No runs on main on this page.",
    pulls: "No pull request runs on this page.",
    branches: "No runs from other branches on this page.",
  }
  const counts = createMemo(() => {
    const result = { all: history().items.length, main: 0, pulls: 0, branches: 0 }
    for (const row of history().items) result[runSource(row)]++
    return result
  })
  const [performanceOpen, setPerformanceOpen] = createSignal(false)
  const matches = (row: PastRun) => source() === "all" || source() === runSource(row)
  const [snapshot, setSnapshot] = createSignal<{
    page: LatestJobs
    times: Map<string, Timing>
    pending: Set<string>
  }>()
  const current = () => (snapshot()?.page === p.data ? snapshot() : undefined)
  const expanded = () => !!p.expanded
  createEffect(
    () => p.data,
    (page) => {
      const reader = p.timing
      if (!reader || p.preview) return
      const request = new AbortController(),
        signal = AbortSignal.any([reader.signal, request.signal])
      const saved = reader.views.get(page) ?? new Map<string, { value: Timing; until: number }>()
      reader.views.set(page, saved)
      const results = new Map<string, Timing>()
      const pending = page.history!.items.filter((row) => {
          const key = tipKey(row.tip),
            prior = saved.get(key)
          if (!prior || !row.finished || prior.until <= performance.now()) return true
          results.set(key, prior.value)
          return false
        }),
        anchor = p.tip,
        before = p.before
      const remaining = new Set(pending.map((r) => tipKey(r.tip)))
      // Publish a coherent timing column, not one repaint per network packet.
      // Links, outcomes and wall times are usable immediately. A straggler
      // cannot hold back completed rows beyond this first presentation budget.
      let publishedCount = -1
      function publish() {
        if (signal.aborted || publishedCount === remaining.size) return
        publishedCount = remaining.size
        setSnapshot({ page, times: new Map(results), pending: new Set(remaining) })
      }
      publish()
      if (!remaining.size) return
      // Coalesce nearby arrivals without blocking on the slowest visible row.
      let batch: ReturnType<typeof setTimeout> | undefined
      // Do not wait on off-screen history. Keep observation asynchronous:
      // no forced layout on scroll, expansion or response completion.
      const visible = new Set<string>()
      const observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const key = (entry.target as HTMLElement).dataset.timingKey!
          if (entry.isIntersecting) visible.add(key)
          else visible.delete(key)
        }
        flush()
      })
      function flush() {
        if (signal.aborted) return
        const ready = visible.size > 0 && [...visible].every((key) => !remaining.has(key))
        if (!remaining.size || ready) {
          clearTimeout(batch)
          batch = undefined
          publish()
        } else if (batch === undefined && publishedCount !== remaining.size) {
          batch = setTimeout(() => {
            batch = undefined
            publish()
          }, 280)
        }
        if (!remaining.size) observer.disconnect()
      }
      // Leave headroom for navigation and polls under the ingress limits.
      // Allow three starts immediately, then two/s for guests or six/s signed in.
      const spacing = reader.guest ? 500 : 167
      let next = performance.now() - 2 * spacing
      async function pace() {
        const now = performance.now(),
          at = Math.max(now - 2 * spacing, next)
        next = at + spacing
        if (at > now)
          await new Promise<void>((resolve) => {
            const timer = setTimeout(done, at - now)
            function done() {
              clearTimeout(timer)
              signal.removeEventListener("abort", done)
              resolve()
            }
            signal.addEventListener("abort", done, { once: true })
          })
      }
      const { source, guest } = reader
      async function load() {
        while (!signal.aborted && pending.length) {
          // A restored scroll position or a quick scroll to older runs takes
          // priority over unseen rows, without increasing parallelism.
          const index = pending.findIndex((row) => visible.has(tipKey(row.tip)))
          const row = pending.splice(Math.max(0, index), 1)[0]!
          try {
            await pace()
            if (signal.aborted) return
            const value = await requestTiming(source, guest, anchor, before, row.tip, signal)
            if (signal.aborted) return
            if (
              value.stages.some(
                (t) =>
                  !row.graph.stages.some((s) => s.nodes[0]?.id === t.first) || (t.active && !!row.finished),
              ) ||
              value.jobs?.some(
                (t) => !row.jobs.some((j) => j.status.job === t.job) || (t.active && !!row.finished),
              )
            )
              continue
            results.set(tipKey(row.tip), value)
            if (row.finished) saved.set(tipKey(row.tip), { value, until: performance.now() + 15000 })
          } catch {
            /* Timing is optional; the status and link remain usable. */
          } finally {
            remaining.delete(tipKey(row.tip))
            flush()
          }
        }
      }
      // A quick Back → select should not queue a page of background reads
      // ahead of the selected run on the single controller.
      const start = setTimeout(() => {
        for (const row of list.children) observer.observe(row)
        for (let i = 0; i < (guest ? 2 : 3); i++) void load()
      }, 150)
      return () => {
        observer.disconnect()
        clearTimeout(start)
        clearTimeout(batch)
        request.abort()
      }
    },
  )
  return (
    <>
      <Show when={!p.preview}>
        <div class="history-title">
          <nav class="run-sources" aria-label="Run source">
            {sourceKeys.map((key) => (
              <a href={runsHref(p.tip, p.before, key)} aria-current={source() === key ? "page" : undefined}>
                {sources[key]} <span title="Runs on this page">{counts()[key]}</span>
              </a>
            ))}
          </nav>
          <button
            class="button performance-toggle"
            aria-expanded={performanceOpen() ? "true" : "false"}
            onClick={() => setPerformanceOpen(!performanceOpen())}
          >
            Performance
          </button>
          <button class="button" aria-pressed={expanded() ? "true" : "false"} onClick={() => p.toggle?.()}>
            {expanded() ? "Hide jobs" : "Show jobs"}
          </button>
        </div>
        <Show when={performanceOpen()}>
          <PerformanceSummary
            rows={history().items.filter(matches)}
            times={current()?.times ?? new Map()}
            pending={current()?.pending ?? new Set()}
          />
        </Show>
      </Show>
      <div
        ref={(el) => {
          list = el
        }}
        class={
          p.preview
            ? "past-runs"
            : expanded()
              ? "past-runs with-stages expanded-runs"
              : "past-runs with-stages"
        }
      >
        <For
          each={p.preview ? history().items.slice(0, 4) : history().items}
          keyed={(r) => r.tip.run}
          fallback={p.preview ? <p>No runs yet.</p> : undefined}
        >
          {(row) => (
            <a
              data-timing-key={p.preview ? undefined : tipKey(row().tip)}
              hidden={!matches(row())}
              href={pastHref(p.tip, row(), p.before, source())}
            >
              <strong>#{row().number}</strong>
              <Badge state={row().tip.state} />
              <span class="run-event">
                {row().retry ? "Rerun" : row().pull ? "Pull request" : "Branch update"}
              </span>
              <span class="run-ref">
                <Icon name={row().pull ? "pull" : "branch"} />
                {row().pull ? `PR #${row().pull}` : row().branch}
              </span>
              <code>{row().tip.subject.commit.slice(0, 8)}</code>
              <Show when={!p.preview}>
                <Strip
                  pending={!!current()?.pending.has(tipKey(row().tip))}
                  row={row()}
                  timing={current()?.times.get(tipKey(row().tip))}
                  expanded={expanded()}
                />
              </Show>
              <span class="history-duration">
                {row().finished
                  ? elapsed(Date.parse(row().finished) - Date.parse(row().started))
                  : "In progress"}
              </span>
              <time datetime={row().started} title={new Date(row().started).toString()}>
                {new Date(row().started).toLocaleString(undefined, {
                  month: "short",
                  day: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                })}
              </time>
              <Icon name="right" />
            </a>
          )}
        </For>
        <Show when={!p.preview && !counts()[source()]}>
          <p class="empty-runs" role="status">
            {empty[source()]}
          </p>
        </Show>
      </div>
      <Show when={!p.preview && (p.before || history().before)}>
        <div class="paging">
          <Show when={p.before}>
            <a class="button" href={runsHref(p.tip, 0, source())}>
              Newest runs
            </a>
          </Show>
          <Show when={history().before}>
            <a class="button" href={runsHref(p.tip, history().before, source())}>
              Older runs
            </a>
          </Show>
        </div>
      </Show>
    </>
  )
}
export function SourceLinks(p: { tip: Tip; graph?: Graph }) {
  const repo = () => p.graph?.context?.repository
  const branch = () => p.graph?.branch
  const sha = () => p.tip.subject.commit
  return (
    <div class="source-links">
      <Show when={branch()}>
        {(b) => (
          <span>
            <Icon name="branch" />
            {b()}
          </span>
        )}
      </Show>
      <Show when={repo()} fallback={<code title={sha()}>{sha().slice(0, 12)}</code>}>
        {(r) => (
          <a
            href={`${repoUrl(r())}/commit/${sha()}`}
            target="_blank"
            rel="noreferrer"
            title={`View commit ${sha()} on GitHub`}
          >
            <Icon name="commit" />
            <code>{sha().slice(0, 12)}</code>
          </a>
        )}
      </Show>
    </div>
  )
}
export function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return seconds < 60
    ? `${seconds}s`
    : seconds < 3600
      ? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
      : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`
}
function RunTime(p: { context: NonNullable<Graph["context"]>; pending: boolean }) {
  const [now, setNow] = createSignal(Date.now())
  onSettled(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000)
    return () => clearInterval(timer)
  })
  const start = () => Date.parse(p.context.started)
  const end = () => (p.context.finished ? Date.parse(p.context.finished) : p.pending ? now() : undefined)
  const stamp = () =>
    new Date(start()).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })
  const age = () => {
    const mins = Math.floor((now() - start()) / 60000)
    if (mins < 0 || mins >= 1440) return ""
    return mins < 1 ? "just now" : mins < 60 ? `${mins}m ago` : `${Math.floor(mins / 60)}h ago`
  }
  return (
    <div class="check-time">
      <time datetime={p.context.started} title={new Date(start()).toString()}>
        Started {stamp()}
        {age() ? ` · ${age()}` : ""}
      </time>
      <Show when={end()}>
        {(value) => (
          <span title={p.context.finished ? `Finished ${new Date(value()).toString()}` : "Elapsed"}>
            <Icon name="clock" />
            {elapsed(value() - start())}
          </span>
        )}
      </Show>
    </div>
  )
}
function Deployments(p: { source: Source; signal: AbortSignal }) {
  const [data, setData] = createSignal<Awaited<ReturnType<typeof readDeployments>>>()
  let dialog!: HTMLDialogElement
  onSettled(() => {
    const read = p.source.deployments
    if (!read) return
    if (!document.head.querySelector('meta[name="danube-deployments"][content="1"]')) return
    const request = new AbortController()
    const signal = AbortSignal.any([p.signal, request.signal])
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      const value = await read(signal).catch(() => undefined)
      if (signal.aborted) return
      // Don't change a snapshot while someone is reading it.
      if (!dialog?.open) setData(value)
      timer = setTimeout(refresh, 60000)
    }
    void refresh()
    return () => {
      clearTimeout(timer)
      request.abort()
    }
  })
  return (
    <Show when={data()}>
      {(snapshot) => (
        <>
          <button
            class="deployment-link"
            aria-haspopup="dialog"
            title="Deployment history"
            onClick={() => dialog.showModal()}
          >
            Live <code>{snapshot().current.slice(0, 8)}</code>
          </button>
          <dialog
            class="deployments"
            aria-label="Deployment history"
            ref={(el) => {
              dialog = el
            }}
          >
            <div class="title">
              <h2>Deployment history</h2>
              <button class="plain dismiss" aria-label="Close" onClick={() => dialog.close()}>
                <Icon name="close" />
              </button>
            </div>
            <p>
              Current <code>{snapshot().current}</code>
            </p>
            <ol>
              <For each={snapshot().events} fallback={<li>No deployments recorded.</li>}>
                {(row) => (
                  <li>
                    <strong>{row.state === "deployed" ? "Deployed" : "Rolled back"}</strong>{" "}
                    <code title={row.commit}>{row.commit.slice(0, 8)}</code>
                    <Show when={row.state === "rolled_back"}>
                      {" "}
                      to <code title={row.current}>{row.current.slice(0, 8)}</code>
                    </Show>
                    <div>
                      {row.kind === "workspace" ? "Workspace" : "Full"} ·{" "}
                      <time datetime={row.at}>{row.at.slice(0, 19).replace("T", " ")} UTC</time>
                    </div>
                  </li>
                )}
              </For>
            </ol>
          </dialog>
        </>
      )}
    </Show>
  )
}

export function OverviewCard(p: {
  source: Source
  signal: AbortSignal
  tip: Tip
  title: string
  page?: LatestJobs
  actions?: JSX.Element
  unavailable: boolean
  inspect: boolean
  retry: () => void
}) {
  const graph = () => p.page?.graph
  const context = () => graph()?.context
  const link = () => runHref(p.tip)
  const number = () => p.page?.history?.items.find((i) => i.tip.run === p.tip.run)?.number
  const rerun = () =>
    p.page?.history?.items.find(
      (i) =>
        i.retry &&
        i.tip.subject.activation === p.tip.subject.activation &&
        i.tip.subject.commit === p.tip.subject.commit,
    )
  const jobs = () => {
    const page = p.page
    if (!page) return []
    const byId = new Map(page.jobs.map((j) => [j.status.job, j.status]))
    return page.graph
      ? page.graph.stages.flatMap((stage) => stage.nodes.map((n) => byId.get(n.id)!))
      : [...byId.values()]
  }
  const counts = () => {
    const totals = new Map<string, number>()
    for (const job of jobs()) {
      const state = jobResult(job)
      totals.set(state, (totals.get(state) ?? 0) + 1)
    }
    return [...totals]
      .map(([state, count]) => `${count} ${(label(state) ?? state).toLowerCase()}`)
      .join(" · ")
  }
  return (
    <article class="pipeline-entry">
      <div class="pipeline-bar">
        <h2>
          <a href={p.page?.history ? runsHref(p.tip) : link()}>{p.title}</a>
        </h2>
        <span>{context()?.repository}</span>
        <Show when={context()?.repository === "crpier/danube" && context()?.pipeline === "danube"}>
          <Deployments source={p.source} signal={p.signal} />
        </Show>
        <Show when={p.page?.history}>
          <a class="button" href={runsHref(p.tip)}>
            All runs <Icon name="right" />
          </a>
        </Show>
      </div>
      <div class="check-card">
        <div class="check-lead">
          <div class="check-origin">
            <div class="check-title">
              <a href={link()}>Original check</a>
              <Badge state={p.tip.state} />
              <span class="run-number" title={p.tip.run}>
                Run {number() ? `#${number()}` : p.tip.run.slice(0, 8)}
              </span>
              <Show when={rerun()}>
                {(r) => (
                  <a class="retry-link" href={pastHref(p.tip, r())}>
                    Latest rerun #{r().number} <Badge state={r().tip.state} />
                    <Icon name="right" />
                  </a>
                )}
              </Show>
            </div>
            <Show when={context()?.title}>
              {(title) => (
                <div class="change-title">
                  <bdi>{title()}</bdi>
                </div>
              )}
            </Show>
            <div class="trigger">
              <Show when={context()?.tracked}>
                <span>Branch update</span>
              </Show>
              <SourceLinks tip={p.tip} graph={graph()} />
            </div>
          </div>
          <Show when={context()}>{(c) => <RunTime context={c()} pending={p.tip.state === "pending"} />}</Show>
          <a class="button" href={link()}>
            View run <Icon name="right" />
          </a>
        </div>
        <Show
          when={jobs().length}
          fallback={
            <p role="status">
              {!p.inspect
                ? "Job details not shared"
                : p.unavailable
                  ? "Job details unavailable"
                  : p.page
                    ? "No jobs shared"
                    : "Loading jobs…"}{" "}
              <Show when={p.unavailable}>
                <button class="button" onClick={p.retry}>
                  Reload details
                </button>
              </Show>
            </p>
          }
        >
          <div class="job-rollup">
            <strong>{graph() ? "Jobs" : "Shared jobs"}</strong>
            <span>{counts()}</span>
          </div>
          <nav class="job-links" aria-label={`${p.title} jobs`}>
            <For each={jobs()} keyed={(j) => j.job}>
              {(j) => {
                const state = () => jobResult(j())
                return (
                  <a
                    href={`${link()}/job/${j().job}`}
                    data-result={state()}
                    title={`${j().job} · ${label(state())}`}
                    aria-label={`${j().job}: ${label(state())}`}
                  >
                    <Show when={state() !== "blocked"} fallback={<span class="blocked-mark" />}>
                      <Dot state={state()} />
                    </Show>
                    {j().job}
                    {state() === "reused" ? " · Reused" : ""}
                  </a>
                )
              }}
            </For>
          </nav>
        </Show>
        {p.actions}
      </div>
      <Show when={p.page?.history}>
        <h3>Recent runs</h3>
        <RunList tip={p.tip} data={p.page!} preview before={0} />
      </Show>
    </article>
  )
}
