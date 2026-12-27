import { createSignal, For, onSettled, Show } from "solid-js"
import { z } from "zod"
import type { Source } from "./feed"
import { publicRepo, token } from "./validation-values"
import { ThemeButton } from "./theme"
import { InkMotion, PageInk } from "./blood-ink"
import { Badge, DanubeMark, Icon } from "./ui"
import { elapsed } from "./live-overview"
import "./public-board.css"

const count = z.int().min(0).max(16)
const report = z.strictObject({
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  branch: z.string().regex(/^[a-zA-Z0-9_.\/-]{1,160}$/),
  pull: z.int().nonnegative(),
  check: z.int().positive(),
  state: z.enum(["succeeded", "failed", "cancelled"]),
  started: z.iso.datetime(),
  milliseconds: z.int().nonnegative(),
  passed: count,
  failed: count,
  blocked: count,
  cancelled: count,
})
const board = z
  .strictObject({ repository: publicRepo, pipeline: token, checks: z.array(report).max(12) })
  .refine((b) => new Set(b.checks.map((r) => r.check)).size === b.checks.length)
type Report = z.output<typeof report>
function summary(r: Report) {
  return [
    [r.passed, "passed"],
    [r.failed, "failed"],
    [r.blocked, "blocked"],
    [r.cancelled, "cancelled"],
  ]
    .filter(([n]) => n)
    .map((pair) => pair.join(" "))
    .join(" · ")
}
function started(r: Report) {
  return new Date(r.started).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })
}
export function PublicBoard(p: { source: Source }) {
  const [snapshot, setSnapshot] = createSignal<z.output<typeof board>>()
  const [error, setError] = createSignal(false)
  const [refreshed, setRefreshed] = createSignal("")
  const [filter, setFilter] = createSignal("All")
  onSettled(() => {
    const request = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const next = board.parse(await p.source.publicStatus?.(request.signal))
        if (request.signal.aborted) return
        setSnapshot((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next))
        setError(false)
        setRefreshed(new Date().toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }))
      } catch {
        if (!request.signal.aborted) {
          setSnapshot(undefined)
          setError(true)
        }
      }
      if (!request.signal.aborted) timer = setTimeout(refresh, 60000)
    }
    void refresh()
    return () => {
      clearTimeout(timer)
      request.abort()
    }
  })
  const repo = () => `https://github.com/${snapshot()!.repository}`
  const rows = () =>
    snapshot()?.checks.filter(
      (r) => filter() === "All" || (filter() === "Pull requests" ? r.pull > 0 : !r.pull),
    ) ?? []
  return (
    <div class="app public-board">
      <main>
        <PageInk path="/" />
        <div class="public-wrap">
          <div class="public-top">
            <a class="wordmark" href="/public">
              <DanubeMark width={32} />
              Danube
            </a>
            <InkMotion />
            <ThemeButton />
            <a class="button" href="/#signin">
              Sign in
              <Icon name="right" />
            </a>
          </div>
          <Show
            when={snapshot()}
            fallback={
              <p role="status">
                {error() ? "Public checks unavailable. Retrying in a minute." : "Loading public checks…"}
              </p>
            }
          >
            {(data) => (
              <>
                <div class="public-title">
                  <div>
                    <span>Public pipeline</span>
                    <h1 class="pipeline-name">
                      {data().pipeline[0]!.toUpperCase() + data().pipeline.slice(1)}
                    </h1>
                  </div>
                  <a href={repo()} target="_blank" rel="noreferrer">
                    {data().repository} <Icon name="external" />
                  </a>
                </div>
                <div class="public-tools">
                  <h2>Published checks</h2>
                  <nav aria-label="Filter published checks">
                    <For each={["All", "Branches", "Pull requests"]} keyed={false}>
                      {(option) => (
                        <button
                          aria-pressed={option() === filter() ? "true" : "false"}
                          onClick={() => setFilter(option())}
                        >
                          {option()}
                        </button>
                      )}
                    </For>
                  </nav>
                </div>
                <section class="public-results" aria-label="Published checks">
                  <For
                    each={rows()}
                    keyed={(r) => r.check}
                    fallback={<p>No published checks in this view.</p>}
                  >
                    {(r) => (
                      <article>
                        <Badge state={r().state} />
                        <div class="public-ref">
                          <Icon name={r().pull ? "pull" : "branch"} />
                          <strong>{r().pull ? `PR #${r().pull}` : r().branch}</strong>
                        </div>
                        <code>{r().commit.slice(0, 8)}</code>
                        <span class="public-counts">{summary(r())}</span>
                        <span class="public-duration">
                          <Icon name="clock" />
                          {elapsed(r().milliseconds)}
                        </span>
                        <time datetime={r().started} title={new Date(r().started).toString()}>
                          {started(r())}
                        </time>
                        <a
                          href={`${repo()}/commit/${r().commit}`}
                          target="_blank"
                          rel="noreferrer"
                          aria-label={`View commit ${r().commit.slice(0, 8)} on GitHub`}
                        >
                          <Icon name="external" />
                        </a>
                      </article>
                    )}
                  </For>
                </section>
                <footer>
                  <span>Only results reported to GitHub are shown.</span>
                  <span>Updated {refreshed()} · Refreshes every minute</span>
                </footer>
              </>
            )}
          </Show>
        </div>
      </main>
    </div>
  )
}
