import { createSignal, For, onSettled, Show } from "solid-js"
import { Badge, Dot, Icon, label } from "./ui"
import { latestJobs, type Activity, type LatestJobs } from "./validation-values"
import type { Source } from "./feed"
import "./live-overview.css"

type Tip = NonNullable<Activity["branches"][number]["latest"]>
type Graph = NonNullable<LatestJobs["graph"]>
export const runHref = (tip: Tip) =>
  `#check/${tip.subject.registration}/${tip.subject.activation}/${tip.subject.commit}`
export const tipKey = (tip: Tip) => `${tip.run}/${tip.revision}`
export async function fetchJobs(source: Source, tip: Tip, signal: AbortSignal) {
  const { subject, run } = tip
  const page = latestJobs.parse(
    await source.signedEvidence?.({ subject, job: "", read: { kind: "jobs", run }, overview: true }, signal),
  )
  const context = page.graph?.context
  if (page.run !== run || (context && context.revision !== tip.revision)) throw Error("Check moved")
  return page
}

// Links never use a checkout path, arbitrary remote URL, or inferred owner.
const repoUrl = (repo: string) => `https://github.com/${repo}`
export function pullUrl(graph: Graph | undefined, row: { registration: string; activation: string }) {
  const c = graph?.context
  const pr = c?.pulls?.find(
    ({ validator: v, number }) =>
      v.registration === row.registration &&
      v.activation === row.activation &&
      v.registration.startsWith(`pr-${number}-`),
  )
  return c?.repository && pr ? `${repoUrl(c.repository)}/pull/${pr.number}` : undefined
}
export function SourceLinks(p: { tip: Tip; graph?: Graph }) {
  const repo = () => p.graph?.context?.repository
  const branch = () => p.graph?.branch
  const sha = () => p.tip.subject.commit
  return (
    <div class="source-links">
      <Show when={repo()}>
        {(r) => (
          <a href={repoUrl(r())} target="_blank" rel="noreferrer" title="Open repository on GitHub">
            {r()} <Icon name="external" />
          </a>
        )}
      </Show>
      <Show when={branch()}>
        {(b) => (
          <Show
            when={
              repo() &&
              b()
                .split("/")
                .every((part) => part && part !== "." && part !== "..")
            }
            fallback={
              <span>
                <Icon name="branch" />
                {b()}
              </span>
            }
          >
            <a
              href={`${repoUrl(repo()!)}/tree/${b().split("/").map(encodeURIComponent).join("/")}`}
              target="_blank"
              rel="noreferrer"
              title="Open branch on GitHub"
            >
              <Icon name="branch" />
              {b()}
            </a>
          </Show>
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
function elapsed(ms: number) {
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
export function OverviewCard(p: {
  tip: Tip
  title: string
  page?: LatestJobs
  unavailable: boolean
  inspect: boolean
  retry: () => void
}) {
  const graph = () => p.page?.graph
  const context = () => graph()?.context
  const link = () => runHref(p.tip)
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
      const state = job.outcome ?? job.state
      totals.set(state, (totals.get(state) ?? 0) + 1)
    }
    return [...totals]
      .map(([state, count]) => `${count} ${(label(state) ?? state).toLowerCase()}`)
      .join(" · ")
  }
  return (
    <article class="check-card" data-result={p.tip.state}>
      <div class="check-lead">
        <div class="check-origin">
          <div class="check-title">
            <a href={link()}>{p.title}</a>
            <a href={link()} aria-label={`View ${p.title} run: ${label(p.tip.state)}`}>
              <Badge state={p.tip.state} />
            </a>
            <a class="run-number" href={link()} title={p.tip.run}>
              Run {p.tip.run.slice(0, 8)}
            </a>
          </div>
          <Show when={context()?.repository && context()?.title}>
            {(title) => (
              <a
                class="change-title"
                href={`${repoUrl(context()!.repository!)}/commit/${p.tip.subject.commit}`}
                target="_blank"
                rel="noreferrer"
              >
                <bdi>{title()}</bdi> <Icon name="external" />
              </a>
            )}
          </Show>
          <div class="trigger">
            <Show when={context()}>
              {(c) => <span>{c().tracked ? "Branch update" : "Branch check"}</span>}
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
              const state = () => j().outcome ?? j().state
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
                </a>
              )
            }}
          </For>
        </nav>
      </Show>
    </article>
  )
}
