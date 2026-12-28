import { edgeState } from "./edge-state"
import { channel } from "./channel"
import { theme } from "./theme"
import { BloodInk } from "./blood-ink"
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack, useContext } from "solid-js"
import type { Detail, Node } from "./contracts"
import { branch, clock, describe, status, Workspace } from "./workspace"
import { Badge, Dot, Icon, label, Unavailable } from "./ui"
import { useLocation, useNavigate } from "@solidjs/router"
import { attempts, Inspection, Members } from "./inspection"
import { runPath, selection, type Selection } from "./run-path"
import { RunActions, ExecutionStatus } from "./execution"

export function layout(stages: NonNullable<Detail["stages"]>) {
  const height = Math.max(2, ...stages.map((s) => s.nodes.length)) * 110
  // Route the bend through the visible gap instead of hiding most of the
  // curve behind the two node cards. Keep the ends under the card centers.
  const shoulder = theme() === "Blood" ? 0 : 350 / stages.length
  const positions = new Map<string, { x: number; y: number }>()
  const paths: { d: string; to: string; flow?: ReturnType<typeof channel> }[] = []
  const columns = stages.map((s, i) => ({
    label: s.label,
    nodes: s.nodes.map((n, j) => {
      const x = ((i + 0.5) * 1000) / stages.length
      const y = ((j + 0.5) * height) / s.nodes.length
      for (const id of n.needs) {
        const from = positions.get(id)!
        const mid = (from.x + x) / 2
        paths.push({
          d: `M${from.x} ${from.y} H${from.x + shoulder} C${mid} ${from.y} ${mid} ${y} ${x - shoulder} ${y} H${x}`,
          to: n.id,
          flow: theme() === "Blood" ? channel(from.x, from.y, x, y, `${id}/${n.id}`) : undefined,
        })
      }
      positions.set(n.id, { x, y })
      return n
    }),
  }))
  return { columns, height, paths }
}

function Inspector(p: {
  node: Node
  needs: string[]
  close: () => void
  selection?: Selection
  org: string
  run: string
  base: string
}) {
  const w = useContext(Workspace)
  const job = () => (p.node.kind === "job" ? p.node : undefined)
  const history = createMemo(() => (job() ? attempts(job()!, w.view()!.entities) : []))
  const chosen = createMemo(() =>
    p.selection ? history().find((a) => a.id === p.selection!.attempt) : history().at(-1),
  )
  const group = () => (p.node.kind === "group" ? p.node : undefined)
  return (
    <section class="inspector" aria-label="Stage details" tabindex="-1">
      <div class="bar">
        <Dot state={chosen()?.outcome ?? status(p.node)} />
        <h2>
          <code>{p.node.label}</code>
        </h2>
        <Show when={chosen()} fallback={<span>{label(status(p.node))}</span>}>
          {(a) => (
            <>
              <span>Attempt {a().number}</span>
              <b class={a().outcome === "failed" ? "failed" : ""}>
                {label(a().outcome ?? a().state)}
                {a().reason?.exitCode !== undefined ? ` · exit ${a().reason?.exitCode}` : ""}
              </b>
            </>
          )}
        </Show>
        <Show when={job()?.retryDeadline}>
          {(deadline) => <span class="deadline">Retry by {clock(deadline()).slice(0, 5)} UTC</span>}
        </Show>
        <button class="plain dismiss" aria-label="Close stage details" onClick={p.close}>
          <Icon name="close" />
        </button>
      </div>
      <Show
        when={chosen()}
        fallback={
          <div class="facts">
            <Show when={p.needs.length}>
              <p>
                Depends on <code>{p.needs.join(", ")}</code>
              </p>
            </Show>
            <Show when={job()?.artifactId}>
              {(id) => (
                <p>
                  Artifact receipt <a href={`/orgs/${p.org}/artifacts/${id()}`}>{id()}</a>
                </p>
              )}
            </Show>
            <Show when={job()?.reusedFrom}>
              {(source) => (
                <p>
                  Reused from <a href={`/orgs/${p.org}/runs/${source().runId}`}>original run</a> · producer{" "}
                  {source().attemptId}. No new attempt.
                </p>
              )}
            </Show>
            <Show when={job()?.reservedAttemptNumber}>
              {(n) => <p>Attempt {n()} reserved · awaiting worker assignment</p>}
            </Show>
            <Show when={group()}>{(g) => <Members node={g()} base={p.base} />}</Show>
            <Show when={p.node.kind === "gate" && p.node.state === "waiting"}>
              <p>Deployment waits for validation to complete.</p>
            </Show>
            <For each={p.node.kind === "gate" ? p.node.artifactIds : undefined}>
              {(id) => (
                <p>
                  Release input <a href={`/orgs/${p.org}/artifacts/${id}`}>{id}</a>
                </p>
              )}
            </For>
            <Show when={!p.needs.length}>
              <p>No prerequisites.</p>
            </Show>
          </div>
        }
      >
        {(a) => (
          <Inspection
            job={job()!}
            attempt={a()}
            history={history()}
            selection={p.selection}
            org={p.org}
            run={p.run}
            base={p.base}
          />
        )}
      </Show>
    </section>
  )
}

function Graph(p: { view: Detail; openInitially: boolean; org: string }) {
  const workspace = useContext(Workspace)
  const location = useLocation()
  const navigate = useNavigate()
  const base = () => runPath(location.pathname)
  const exact = () => location.pathname !== base()
  const target = createMemo(() => selection(location.pathname))
  const stages = createMemo(() => p.view.stages!)
  const graph = createMemo(() => layout(stages()))
  const nodes = createMemo(
    () =>
      new Map(
        p.view.entities
          .filter((e) => e.kind === "group" || e.kind === "job" || e.kind === "gate")
          .map((e) => [e.id, e]),
      ),
  )
  const needs = (entry: { needs: string[] }) => entry.needs.map((id) => nodes().get(id)!.label)
  function running(node: Node) {
    if (workspace.detail().status !== "Live") return false
    return node.kind === "group"
      ? node.members?.some((id) => status(nodes().get(id)!) === "executing")
      : status(node) === "executing"
  }
  function connection(node: Node) {
    const state = status(node)
    if (theme() === "Blood") return state === "waiting" ? "dashed" : ""
    if (node.kind === "group" && running(node)) return "in-flight"
    return edgeState(state)
  }
  function nodeLabel(node: Node) {
    if (node.kind === "group" && node.members?.length) {
      const active = node.members.filter((id) => status(nodes().get(id)!) === "executing").length
      return `${node.members.length} members${active ? ` · ${active} running` : ""}`
    }
    return label(status(node))
  }
  const [local, select] = createSignal(
    untrack(() =>
      p.openInitially
        ? (describe(p.view).retry?.id ?? describe(p.view).jobs.find((j) => j.conclusion === "failed")?.id)
        : undefined,
    ),
  )
  const picked = () => (exact() ? target()?.job : local())
  const available = (node: Node) =>
    !exact() || (node.kind === "job" && node.attempts?.includes(target()!.attempt))
  const current = createMemo(() => {
    const id = picked()
    if (!id) return
    const selected = nodes().get(id)
    if (!selected || !available(selected)) return
    const entries = graph().columns.flatMap((c) => c.nodes)
    return (
      entries.find((n) => n.id === id) ??
      entries.find((n) => {
        const parent = nodes().get(n.id)
        return parent?.kind === "group" && parent.members?.includes(id)
      })
    )
  })
  const buttons = new Map<string, HTMLButtonElement>()
  function pick(id?: string) {
    select(id)
    if (exact()) navigate(base(), { scroll: false })
  }
  function close() {
    buttons.get(current()?.id ?? "")?.focus()
    pick()
  }
  createEffect(
    () => location.pathname,
    (path) => {
      if (path === runPath(path)) return
      const frame = requestAnimationFrame(() => {
        const el = document.querySelector<HTMLElement>(".inspector")
        el?.focus({ preventScroll: true })
        el?.scrollIntoView({ block: "nearest" })
      })
      return () => cancelAnimationFrame(frame)
    },
  )
  return (
    <div
      onKeyDown={(e) => {
        if (e.key === "Escape" && picked()) close()
      }}
    >
      <Show when={p.view.rejectedExpansion}>
        {(e) => (
          <div class="error" role="status">
            <h2>Expansion rejected</h2>
            {e().message}
            <p>
              Evaluation {e().evaluation} · {e().operation} · showing accepted revision {e().inputRevision}
            </p>
          </div>
        )}
      </Show>
      <DependencyGraph
        graph={graph()}
        nodes={nodes()}
        state={status}
        running={running}
        connection={connection}
        nodeLabel={nodeLabel}
        needs={needs}
        current={current()?.id}
        buttons={buttons}
        close={close}
        pick={pick}
      />
      <Show
        when={current()}
        fallback={
          <Show when={exact()}>
            <p class="facts">
              Attempt unavailable. <a href={base()}>Return to graph</a>
            </p>
          </Show>
        }
      >
        {(entry) => (
          <Inspector
            node={nodes().get(picked()!)!}
            needs={needs(entry())}
            close={close}
            selection={target()}
            base={base()}
            org={p.org}
            run={p.view.runId}
          />
        )}
      </Show>
    </div>
  )
}
export function Run(p: { org: string; id: string }) {
  const w = useContext(Workspace)
  const location = useLocation()
  let refresh = () => {}
  let first = true
  onSettled(() => {
    const subscription = w.watch(p.org, p.id)
    refresh = subscription.refresh
    return subscription.dispose
  })
  createEffect(
    () => w.rows().some((row) => row.orgId === p.org && row.visibleRuns.some((r) => r.id === p.id)),
    (visible, wasVisible) => {
      if (visible && wasVisible === false && untrack(w.detail).status === "Unavailable") refresh()
    },
  )
  createEffect(
    () => w.selected()?.mismatch,
    (mismatch) => {
      if (!mismatch) return
      const timer = setTimeout(() => {
        if (w.selected()?.mismatch) {
          w.reload()
          refresh()
        }
      }, 250)
      return () => clearTimeout(timer)
    },
  )
  const view = () => (w.view()?.runId === p.id ? w.view() : undefined)
  const row = () => w.selected()?.row
  const summary = () => row()?.visibleRuns.find((r) => r.id === p.id)
  return (
    <Show when={view()} fallback={<Unavailable status={w.detail().status} retry={() => refresh()} />}>
      {(detail) => {
        const initial = first
        first = false
        const info = createMemo(() => describe(detail()))
        const about = () => detail().about
        const ref = () => branch(about()?.ref ?? detail().historical?.ref ?? summary()?.ref)
        const started = () => about()?.startedAt ?? summary()?.startedAt
        const elapsed = () => Math.max(0, Math.floor((w.time() - Date.parse(started()!)) / 1000))
        const stage = () => (detail().stages ? info().stage : (summary()?.reason ?? info().stage))
        const target = () => selection(location.pathname)
        const producer = () =>
          info().jobs.find((j) => j.id === target()?.job && j.attempts?.includes(target()!.attempt))
        const receipts = () =>
          detail().entities.flatMap((e) => (e.kind === "attempt" ? (e.inspection?.outputReceipts ?? []) : []))
        return (
          <>
            <section class="run-head">
              <Show when={row()}>
                {(r) => (
                  <small class="mobile">
                    {r().project} / {r().name}
                  </small>
                )}
              </Show>
              <div class="title">
                <h1 tabindex="-1">Run #{detail().number}</h1>
                <Badge state={stage()} />
                <RunActions />
                <Show when={w.viewer.resources?.includes("artifacts") && receipts().length}>
                  {(n) => (
                    <a class="button" href={`/orgs/${p.org}/artifacts/${receipts()[0]}`}>
                      Artifacts · {n()}
                    </a>
                  )}
                </Show>
              </div>
              <div class="meta">
                <Show when={ref()}>
                  <span>
                    <Icon name="branch" />
                    {ref()}
                  </span>
                </Show>
                <Show when={about()?.sourceRevision ?? detail().historical?.commit}>
                  {(revision) => (
                    <span>
                      <Icon name="commit" />
                      <code>{revision()}</code>
                    </span>
                  )}
                </Show>
                <Show when={started() && info().run.state === "active"}>
                  <span>
                    <Icon name="clock" />
                    {Math.floor(elapsed() / 60)}m {elapsed() % 60}s
                  </span>
                </Show>
                <span>Validation {info().run.sourceCheck}</span>
                <Show when={detail().stages}>
                  <span>
                    Revision {detail().revision}
                    {detail().entities.some((e) => e.kind === "group" && e.membership === "pending")
                      ? " · Discovery pending"
                      : ""}
                  </span>
                </Show>
                <Show when={about()}>
                  {(a) => (
                    <span>
                      {label(a().trigger)} ·{" "}
                      <code title="Pipeline definition">
                        <span class="sr">Definition </span>
                        {a().definition}
                      </code>
                    </span>
                  )}
                </Show>
              </div>
              <ExecutionStatus />
            </section>
            <Show
              when={detail().stages}
              fallback={
                <section class="page">
                  <h2>Run status</h2>
                  <Show when={location.pathname !== runPath(location.pathname)}>
                    <Show when={producer()} fallback={<p>Attempt unavailable.</p>}>
                      {(job) => (
                        <div class="inspector">
                          <h3>
                            {job().label} · Attempt {target()!.attempt}
                          </h3>
                          <Inspection
                            job={job()}
                            history={attempts(job(), detail().entities)}
                            attempt={attempts(job(), detail().entities).find(
                              (t) => t.id === target()!.attempt,
                            )!}
                            selection={target()}
                            org={p.org}
                            run={p.id}
                            base={runPath(location.pathname)}
                          />
                        </div>
                      )}
                    </Show>
                  </Show>
                  <Show when={detail().historical}>
                    {(past) => (
                      <>
                        <h3>{past().subject}</h3>
                        <p>
                          {past().actor} · {past().startedAt.slice(0, 10)} · {clock(past().startedAt)} UTC
                        </p>
                        <Show when={past().diagnostic}>
                          {(message) => <article class="error">{message()}</article>}
                        </Show>
                      </>
                    )}
                  </Show>
                  <p>
                    {summary()?.reason === "cleanup_pending"
                      ? "Waiting for cleanup before assignment."
                      : summary()?.reason === "queued"
                        ? "Queued · awaiting assignment. No worker held."
                        : "Only summary information is available for this run."}
                  </p>
                  <Show when={summary()?.reason === "queued" && w.server()}>
                    <a href="/server/queue">View queue</a>
                  </Show>
                </section>
              }
            >
              <Graph view={detail()} openInitially={initial} org={p.org} />
            </Show>
          </>
        )
      }}
    </Show>
  )
}

// Both the complete workspace and the scoped reader use the same graph.
export function DependencyGraph<T extends { id: string; label: string }>(p: {
  graph: ReturnType<typeof layout>
  nodes: Map<string, T>
  state: (node: T) => string
  running: (node: T) => boolean | undefined
  connection: (node: T) => string
  timingPending?: boolean
  jobDuration?: (id: string) => string | undefined
  stageDuration?: (first: string) => string | undefined
  nodeLabel: (node: T) => string | undefined
  needs: (entry: { needs: string[] }) => string[]
  current: string | undefined
  buttons: Map<string, HTMLButtonElement>
  close: () => void
  pick: (id: string) => void
}) {
  return (
    <section
      class="graph"
      aria-label="Dependency graph"
      style={`--columns:${p.graph.columns.length};--height:${p.graph.height}px`}
    >
      <BloodInk />
      <svg class="edges" viewBox={`0 0 1000 ${p.graph.height}`} preserveAspectRatio="none" aria-hidden="true">
        <For each={p.graph.paths} keyed={false}>
          {(edge) => (
            <>
              <Show
                when={p.state(p.nodes.get(edge().to)!) !== "waiting" && edge().flow}
                fallback={<path d={edge().d} class={p.connection(p.nodes.get(edge().to)!)} />}
              >
                {(flow) => (
                  <g
                    class="river-link"
                    style={{ "--phase": `${flow().delay}s`, "--drift": `${flow().speed}s` }}
                  >
                    <path d={flow().bank} class="bank" />
                    <path d={flow().inner} class="inner" />
                    <path d={flow().strand} class="strand" />
                    <path d={flow().d} class="channel-line" />
                    <path d={flow().d} class="glint" />
                  </g>
                )}
              </Show>
              <Show when={p.running(p.nodes.get(edge().to)!)}>
                <path class="edge-pulse" d={edge().flow?.d ?? edge().d} pathLength="100" />
              </Show>
            </>
          )}
        </For>
      </svg>
      <For each={p.graph.columns} keyed={false}>
        {(column) => (
          <div class="stage">
            <h2>
              {column().label}
              <Show
                when={p.stageDuration?.(column().nodes[0]!.id)}
                fallback={
                  <Show when={p.timingPending}>
                    <span aria-hidden="true" class="stage-slot" />
                  </Show>
                }
              >
                {(text) => (
                  <span
                    class="stage-time"
                    title="Elapsed from first assignment to last completion; overlapping jobs count once"
                  >
                    <Icon name="clock" />
                    {text()}
                  </span>
                )}
              </Show>
            </h2>
            <div class="nodes">
              <For each={column().nodes} keyed={(n) => n.id}>
                {(entry) => {
                  const node = () => p.nodes.get(entry().id)!
                  return (
                    <button
                      class="node"
                      aria-expanded={p.current === node().id ? "true" : "false"}
                      ref={(n) => {
                        p.buttons.set(node().id, n)
                      }}
                      onClick={() => (p.current === node().id ? p.close() : p.pick(node().id))}
                    >
                      <Dot state={p.state(node())} />
                      <code>{node().label}</code>
                      <span>
                        {p.nodeLabel(node())}
                        <Show
                          when={p.jobDuration?.(node().id)}
                          fallback={
                            <Show
                              when={
                                p.timingPending && !["blocked", "reused", "waiting"].includes(p.state(node()))
                              }
                            >
                              <span aria-hidden="true" class="job-slot" />
                            </Show>
                          }
                        >
                          {(text) => (
                            <span
                              class="job-time"
                              title="Time assigned to a worker, excluding queue and retry waits"
                            >
                              <Icon name="clock" />
                              {text()}
                            </span>
                          )}
                        </Show>
                      </span>
                      <Show when={entry().needs.length}>
                        <span class="sr">Depends on {p.needs(entry()).join(", ")}</span>
                      </Show>
                    </button>
                  )
                }}
              </For>
            </div>
          </div>
        )}
      </For>
    </section>
  )
}
