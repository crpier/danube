import { edgeState } from "./edge-state"
import { channel } from "./channel"
import { createEffect, createMemo, createSignal, For, Show, useContext } from "solid-js"
import { historyRunUrl } from "./app"
import { completed, type Entry, type HistoryJob, type Results } from "./history"
import { duration, elapsed, placeStages, progress, type Column } from "./timing"
import { Dot, Icon, label } from "./ui"
import { Workspace, clock } from "./workspace"
import { theme } from "./theme"
import "./history-graphs.css"

function Status(p: { state: string; percent?: number; running?: boolean; name: string; hint?: string }) {
  const title = () => label(p.state)
  return (
    <span class="trace-status" data-state={p.state} data-tip={title()}>
      <Show
        when={p.running}
        fallback={
          <>
            <Dot state={p.state} />
            <span class="sr">{title()}</span>
          </>
        }
      >
        <span
          class="trace-progress"
          role="progressbar"
          aria-label={`${p.name} · ${title()}`}
          aria-valuenow={p.percent}
          aria-valuetext={p.hint}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor">
            <circle cx="12" cy="12" r="11" stroke-width="1.75" />
            <Show when={p.percent !== undefined}>
              <circle
                cx="12"
                cy="12"
                r="4.5"
                stroke-width="9"
                pathLength="100"
                stroke-dasharray="100 100"
                stroke-dashoffset={100 - (p.percent ?? 0)}
                transform="rotate(-90 12 12)"
              />
            </Show>
          </svg>
        </span>
      </Show>
    </span>
  )
}

function Job(p: { job: HistoryJob; at: number; names: Map<string, string> }) {
  const t = () => p.job.timing
  const value = createMemo(() => ("since" in t() ? progress(t(), p.at) : undefined))
  const text = () => {
    const timing = t()
    return "seconds" in timing && timing.seconds !== undefined ? duration(timing.seconds) : value()?.text
  }
  return (
    <div class="trace-job" data-job={t().key} data-state={t().state}>
      <Status
        state={t().state}
        running={!!value()}
        percent={value()?.percent}
        name={p.job.label}
        hint={value() ? `${text()} · ${value()?.reason}` : undefined}
      />
      <div>
        <code title={p.job.label}>{p.job.label}</code>
        <Show when={p.job.needs.length}>
          <span class="sr">Depends on {p.job.needs.map((id) => p.names.get(id)).join(", ")}</span>
        </Show>
        <Show when={text()}>
          <span class="trace-time" title={value()?.reason}>
            {text()}
          </span>
        </Show>
      </div>
    </div>
  )
}

type Edge = {
  d: string
  state: ReturnType<typeof edgeState>
  active: boolean
  pending: boolean
  bank?: string
  inner?: string
  strand?: string
  delay?: number
  speed?: number
}

// Anchor each edge to the rendered job, including on narrow screens and
// after font changes. Only the server's declared prerequisites get a line.
function paths(root: HTMLElement, jobs: HistoryJob[], run: string, blood: boolean) {
  const box = root.getBoundingClientRect()
  const positions = new Map(
    Array.from(root.querySelectorAll<HTMLElement>("[data-job]"), (node) => {
      const rect = node.getBoundingClientRect()
      const icon = node.querySelector(".trace-status")!.getBoundingClientRect()
      const column = node.parentElement!.getBoundingClientRect()
      return [
        node.dataset.job!,
        {
          x: icon.left - box.left - 5,
          y: icon.top - box.top + icon.height / 2,
          vertical: icon.top < rect.top + 2,
          boundary: column.right - box.left,
          start: column.left - box.left,
          end: rect.right - box.left + 8,
          iconEnd: icon.right - box.left + 5,
        },
      ]
    }),
  )
  const edges: Edge[] = []
  for (const job of jobs) {
    const to = positions.get(job.timing.key)
    if (!to) continue
    for (const id of job.needs) {
      const from = positions.get(id)
      if (!from) continue
      const x = from.vertical ? from.iconEnd : from.end
      const mid = (to.x + x) / 2
      const bend = from.boundary
      const radius = Math.min(12, (bend - x) / 2, (to.x - bend) / 2)
      // Route longer dependencies above intervening labels.
      const d =
        to.start > bend + 1
          ? `M${x} ${from.y} Q${bend} ${from.y} ${bend} 5 H${to.start} Q${to.start} ${to.y} ${to.x} ${to.y}`
          : from.vertical
            ? `M${x} ${from.y} H${bend - radius} C${bend + radius} ${from.y} ${bend - radius} ${to.y} ${bend + radius} ${to.y} H${to.x}`
            : `M${x} ${from.y} C${mid} ${from.y} ${mid} ${to.y} ${to.x} ${to.y}`
      const river = blood && !from.vertical && to.start <= bend + 1 && to.x - x > 42
      edges.push({
        ...(river ? channel(x, from.y, to.x, to.y, `${run}/${id}/${job.timing.key}`) : { d }),
        state: edgeState(job.timing.state),
        active: ["executing", "dispatched"].includes(job.timing.state),
        pending: ["waiting", "blocked", "skipped", "discovering"].includes(job.timing.state),
      })
    }
  }
  return edges
}

function Graph(p: { row: Entry; columns: Column[]; at: number }) {
  let root!: HTMLDivElement
  const stages = createMemo(() => placeStages(p.row.stages ?? [], p.columns))
  const names = createMemo(
    () => new Map(stages().flatMap((s) => s.nodes.map((n) => [n.timing.key, n.label] as const))),
  )
  const [edges, draw] = createSignal<Edge[]>([])
  createEffect(
    () => ({ groups: stages(), blood: theme() === "Blood" }),
    ({ groups, blood }) => {
      const jobs = groups.flatMap((s) => s.nodes)
      const resize = new ResizeObserver(() => draw(paths(root, jobs, p.row.id, blood)))
      resize.observe(root)
      for (const n of root.querySelectorAll(".trace-job")) resize.observe(n)
      return () => resize.disconnect()
    },
  )
  return (
    <div
      class="trace-field"
      ref={(el) => {
        root = el
      }}
    >
      <svg aria-hidden="true">
        <For each={edges()} keyed={false}>
          {(e) => (
            <g class={e().active || e().pending ? undefined : "settled-stream"}>
              <Show when={theme() === "Blood" && !e().pending}>
                <path class={e().bank ? "channel-bank" : "channel-bed"} d={e().bank ?? e().d} />
              </Show>
              <Show when={e().inner && !e().pending}>
                <path class="channel-inner" d={e().inner} />
                <path class="channel-strand" d={e().strand} />
              </Show>
              <path
                d={e().d}
                class={
                  theme() !== "Blood"
                    ? e().state
                    : e().pending
                      ? "pending"
                      : e().active
                        ? "channel-line in-flight"
                        : "channel-line"
                }
              />
              <Show when={theme() === "Blood" && !e().pending}>
                <g style={{ "--phase": `${e().delay ?? 0}s`, "--drift": `${e().speed ?? 6}s` }}>
                  <path class="channel-glint" d={e().d} />
                  <Show when={e().strand}>
                    <path class="channel-foam" d={e().strand} />
                  </Show>
                </g>
              </Show>
            </g>
          )}
        </For>
      </svg>
      <For
        each={stages()}
        keyed={(s) => s.key}
        fallback={
          <span class="trace-missing">{p.row.stages ? "No stages" : "Stage details unavailable"}</span>
        }
      >
        {(s) => (
          <div class="trace-stage" style={{ "grid-column": s().index + 1 }}>
            <span class={s().local ? "trace-local" : "sr"}>{s().label}</span>
            <For each={s().nodes} keyed={(job) => job.timing.key}>
              {(j) => <Job job={j()} at={p.at} names={names()} />}
            </For>
          </div>
        )}
      </For>
    </div>
  )
}

function Summary(p: { row: Entry; at: number }) {
  const r = () => p.row
  const seconds = () =>
    r().durationSeconds ?? (!completed(r()) && r().startedAt ? elapsed(r().startedAt!, p.at) : undefined)
  const owner = () =>
    [
      r().actor,
      r().responsibility === "initiator"
        ? "Started by you"
        : r().responsibility === "investigator"
          ? "Assigned to you"
          : r().responsibility
            ? "Your review"
            : "",
    ]
      .filter(Boolean)
      .join(" · ")
  return (
    <div class="trace-meta">
      <div class="trace-title">
        <Status state={r().state} name={`#${r().number}`} />
        <b>#{r().number}</b>
        <Show when={seconds() !== undefined}>
          <span class="trace-total">{duration(seconds()!)}</span>
        </Show>
      </div>
      <strong>{r().subject}</strong>
      <small title={owner()}>
        <Show when={r().ref}>
          <span>
            <Icon name="branch" /> {r().ref} · <code>{r().commit}</code>
          </span>
        </Show>
        <Show when={r().startedAt}>
          {(t) => (
            <time datetime={t()} title={`${t().slice(0, 10)} · ${owner()}`}>
              {clock(t()).slice(0, 5)} UTC
            </time>
          )}
        </Show>
        <span class="sr">{owner()}</span>
      </small>
      <Show when={r().diagnostic}>
        <span class="trace-error">
          {r().state === "failed" || r().state === "awaiting_retry" ? "" : "Earlier attempt · "}
          {r().diagnostic}
        </span>
      </Show>
    </div>
  )
}

export function RunGraphs(p: { page: Results; columns: Column[]; snapshot: boolean }) {
  const w = useContext(Workspace)
  const at = createMemo(() => {
    const stamp = Date.parse(p.page.asOf)
    if (p.snapshot) return stamp
    return Math.max(stamp, w.activity().status === "Live" ? w.time() : (w.activity().confirmed ?? 0))
  })
  const key = (r: Entry) => `${r.orgId}/${r.id}`
  return (
    <div
      class="table traces"
      style={{
        "--count": Math.max(1, p.columns.length),
        "--tracks": p.columns.length === 3 ? "30% 40% 30%" : "repeat(var(--count), minmax(0,1fr))",
      }}
      data-wide={p.columns.length > 3 ? "yes" : undefined}
    >
      <div class="trace-heading" aria-hidden="true">
        <span>Run</span>
        <div>
          <For each={p.columns} keyed={(c) => c.key}>
            {(c) => <span>{c().label}</span>}
          </For>
        </div>
      </div>
      <For each={p.page.items} keyed={key}>
        {(r) => (
          <a class="result trace-row" data-return={`result/${key(r())}`} href={historyRunUrl(r())}>
            <Summary row={r()} at={at()} />
            <Graph row={r()} columns={p.columns} at={at()} />
          </a>
        )}
      </For>
    </div>
  )
}
