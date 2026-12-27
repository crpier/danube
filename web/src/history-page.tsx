import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack, useContext } from "solid-js"
import { historyRunUrl, pipelineUrl } from "./app"
import {
  clearFilters,
  type Directory,
  type Entry,
  type Filters,
  type Registration,
  type Results,
  type Scope,
} from "./history"
import { Badge, Dot, Icon, label, Unavailable } from "./ui"
import { clock, Workspace } from "./workspace"
import { PipelineControls } from "./resource-page"
import { RunGraphs } from "./history-graphs"
import { alignStages, type Column } from "./timing"

const rowKey = (r: Entry) => `${r.orgId}/${r.id}`
const pipeKey = (p: Registration) => `${p.orgId}/${p.pipelineId}`
const title = (p: Registration) => `${p.project} / ${p.name}`
const owner = (d: Directory, r: Entry) =>
  d.registrations.find(
    (p) => p.orgId === r.orgId && p.pipelineId === r.pipelineId && p.projectId === r.projectId,
  )
const summary = (r: Entry) => `#${r.number} · ${label(r.state)}${r.ref ? ` · ${r.ref}` : ""}`
const countLabel = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`

function RunLink(p: { row: Entry; context: string }) {
  return (
    <a class="compact" href={historyRunUrl(p.row)} data-return={`${p.context}/${rowKey(p.row)}`}>
      <Dot state={p.row.state} />
      <b>#{p.row.number}</b>
      {label(p.row.state)}
    </a>
  )
}
function Attention(p: { data: Directory }) {
  return (
    <Show when={p.data.attention.length}>
      <h2>
        Needs attention <span class="count">{p.data.attention.length}</span>
      </h2>
      <For each={p.data.attention} keyed={(a) => rowKey(a.run)}>
        {(item) => {
          const run = () => item().run
          const deadline = () => {
            const a = item()
            return a.kind === "retry" ? a.deadline : undefined
          }
          return (
            <a
              class={`attention ${item().kind}`}
              href={historyRunUrl(run())}
              data-return={`attention/${rowKey(run())}`}
            >
              <Dot state={run().state} />
              <div>
                <small>
                  {title(owner(p.data, run())!)} · #{run().number} · {run().ref}
                </small>
                <strong>
                  {item().kind === "retry"
                    ? "Awaiting retry"
                    : item().kind === "review"
                      ? "Production review pending"
                      : "Failed run"}
                </strong>
                <Show when={item().kind !== "review"}>
                  <span>{run().diagnostic}</span>
                </Show>
                <Show when={deadline()}>{(v) => <span>Retry by {clock(v()).slice(0, 5)} UTC</span>}</Show>
              </div>
              <b>
                <span class="sr">Inspect run</span>
                <Icon name="right" />
              </b>
            </a>
          )
        }}
      </For>
    </Show>
  )
}
function DirectoryRows(p: { data: Directory }) {
  return (
    <>
      <h2>Pipelines</h2>
      <div class="table directory">
        <div class="columns">
          <span>Pipeline</span>
          <span>Active runs</span>
          <span>Default branch</span>
          <span>Recent · all branches</span>
        </div>
        <For each={p.data.registrations} keyed={pipeKey}>
          {(pipeline) => (
            <div class="columns">
              <a
                class="identity"
                href={pipelineUrl(pipeline().orgId, pipeline().pipelineId)}
                data-return={`pipeline/${pipeKey(pipeline())}`}
              >
                <Icon name="graph" />
                <div>
                  <small>{pipeline().project}</small>
                  <strong>{pipeline().name}</strong>
                </div>
              </a>
              <div>
                <span class="caption">Active</span>
                <For
                  each={pipeline().active}
                  keyed={rowKey}
                  fallback={<span>{pipeline().recent.length ? "None" : "Never run"}</span>}
                >
                  {(r) => <RunLink row={r()} context="active" />}
                </For>
              </div>
              <div>
                <span class="caption">Last on default branch</span>
                <Show when={pipeline().last} fallback="—">
                  {(r) => <RunLink row={r()} context="last" />}
                </Show>
              </div>
              <div class="outcomes">
                <span class="caption">Recent · all branches</span>
                <For each={pipeline().recent} keyed={rowKey} fallback="—">
                  {(r) => (
                    <a
                      href={historyRunUrl(r())}
                      data-return={`recent/${rowKey(r())}`}
                      aria-label={summary(r())}
                      title={summary(r())}
                    >
                      <Dot state={r().state} />
                    </a>
                  )}
                </For>
              </div>
            </div>
          )}
        </For>
      </div>
    </>
  )
}
function Branches(p: { pipeline: Registration }) {
  return (
    <Show when={p.pipeline.branches} fallback={<p>Branch details unavailable.</p>}>
      <div class="table branches">
        <For
          each={p.pipeline.branches}
          keyed={(b) => b.ref}
          fallback={<p data-still="">No branches have run.</p>}
        >
          {(b) => (
            <div class="compare">
              <strong>
                <Icon name="branch" /> {b().ref}
                {p.pipeline.defaultRef === b().ref ? " · Default" : ""}
              </strong>
              <div>
                Latest <RunLink row={b().latest} context="latest" />
              </div>
              <div>
                Last completed{" "}
                <Show when={b().last} fallback="—">
                  {(r) => <RunLink row={r()} context="completed" />}
                </Show>
              </div>
            </div>
          )}
        </For>
      </div>
    </Show>
  )
}
function Configuration(p: { pipeline: Registration }) {
  return (
    <Show when={p.pipeline.configuration} fallback={<p>Configuration unavailable.</p>}>
      {(c) => (
        <div class="table configuration">
          <h2>
            {c().triggers.includes("retired") ? "Retained" : "Active"} definition · {c().definition}
          </h2>
          <code>{c().path}</code>
          <p>{c().purpose}</p>
          <h2>Effective triggers</h2>
          <p>{c().triggers.join(" · ")}</p>
          <h2>Manual inputs</h2>
          <p>{c().inputs.join(" · ") || "None"}</p>
          <Show when={c().unmatched}>
            <h2>Last unmatched event</h2>
            <p>{c().unmatched}</p>
          </Show>
        </div>
      )}
    </Show>
  )
}
type Search = { filters: Filters; after?: string; snapshot?: string }
function Runs(p: {
  data: Directory
  pipeline?: Registration
  search: Search
  update: (v: Search) => void
  page?: Results
  error?: string
  busy: boolean
  columns: Column[]
}) {
  const filters = () => p.search.filters
  const [showFilters, setShowFilters] = createSignal(false)
  const activeFilters = () => {
    const { status, ref, actor, day } = filters()
    return [status !== "all", ref, actor, day].filter(Boolean).length
  }
  let search!: HTMLInputElement
  const change = (patch: Partial<Filters>) => p.update({ filters: { ...filters(), ...patch } })
  const refresh = () => change({})
  const move = (after: string | null) => {
    if (!after) return
    p.update({ filters: filters(), after, snapshot: p.page!.snapshot })
    heading.focus({ preventScroll: true })
    heading.scrollIntoView({ block: "start" })
  }
  const expanded = () => p.data.registrations.some((r) => r.defaultRef || r.branches?.length)
  let heading!: HTMLHeadingElement
  return (
    <section class="history" aria-label="Run history">
      <div class="title">
        <h2
          tabindex="-1"
          ref={(n) => {
            heading = n
          }}
        >
          {p.pipeline ? "Run history" : "Recent runs"}
        </h2>
        <span role="status">{p.busy ? "Searching…" : p.page ? countLabel(p.page.total, "run") : ""}</span>
      </div>
      <div class="criteria">
        <label class="query">
          <Icon name="search" />
          <input
            type="search"
            autocomplete="off"
            maxlength={160}
            ref={(el) => {
              search = el
            }}
            aria-label="Search runs"
            placeholder={expanded() ? "Search runs…" : "Run number"}
            value={filters().term}
            onInput={(e) => change({ term: e.currentTarget.value })}
          />
        </label>
        <button
          class="button filter-toggle"
          aria-expanded={showFilters() ? "true" : "false"}
          aria-controls="run-filters"
          onClick={() => setShowFilters(!showFilters())}
        >
          <Icon name="settings" /> Filters
          <Show when={activeFilters()}>{(n) => <span class="count">{n()}</span>}</Show>
        </button>
        <Show when={filters().term || activeFilters()}>
          <button
            class="button"
            onClick={() => {
              p.update({ filters: clearFilters })
              search.focus()
            }}
          >
            Clear
          </button>
        </Show>
        <div id="run-filters" hidden={!showFilters()}>
          <select
            aria-label="Run state"
            value={filters().status}
            onChange={(e) => change({ status: e.currentTarget.value as Filters["status"] })}
          >
            <option value="all">All states</option>
            <option value="active">Active</option>
            <Show when={expanded()}>
              <option value="awaiting_retry">Awaiting retry</option>
              <option value="stopping">Stopping</option>
            </Show>
            <option value="failed">Failed runs</option>
            <option value="succeeded">Passed runs</option>
            <option value="cancelled">Cancelled runs</option>
          </select>
          <Show when={p.pipeline?.branches?.length}>
            <select
              aria-label="Branch"
              value={filters().ref}
              onChange={(e) => change({ ref: e.currentTarget.value })}
            >
              <option value="">All branches</option>
              <For each={p.pipeline?.branches?.map((b) => b.ref)}>
                {(ref) => <option value={ref}>{ref}</option>}
              </For>
            </select>
          </Show>
          <Show when={expanded()}>
            <input
              aria-label="Actor"
              placeholder="Actor"
              autocomplete="off"
              maxlength={100}
              value={filters().actor}
              onInput={(e) => change({ actor: e.currentTarget.value })}
            />
            <input
              type="date"
              aria-label="Started on (UTC)"
              title="Started on (UTC)"
              value={filters().day}
              onChange={(e) => change({ day: e.currentTarget.value })}
            />
          </Show>
        </div>
      </div>
      <Show when={p.error}>
        <div class="notice" role="status">
          {p.error === "Expired" ? "History page expired." : "History unavailable."}
          <button onClick={refresh}>Refresh results</button>
        </div>
      </Show>
      <Show when={p.page}>
        {(page) => (
          <>
            <Show when={p.search.after}>
              <p>
                Snapshot · {clock(page().asOf)} UTC{" "}
                <button class="button" onClick={refresh}>
                  Show latest
                </button>
              </p>
            </Show>
            <Show when={/^#\d+$/.test(filters().term.trim()) && page().total > 1}>
              <p>Multiple matches. Check the project and pipeline.</p>
            </Show>
            <Show
              when={page().items.length}
              fallback={<p data-still="">{p.pipeline?.configuration?.unmatched ?? "No matching runs."}</p>}
            >
              <Show
                when={!p.pipeline}
                fallback={<RunGraphs page={page()} columns={p.columns} snapshot={!!p.search.after} />}
              >
                <div class="table results">
                  <For each={page().items} keyed={rowKey}>
                    {(r) => (
                      <a class="result" data-return={`result/${rowKey(r())}`} href={historyRunUrl(r())}>
                        <div>
                          <b>#{r().number}</b>
                          <Badge state={r().state} />
                        </div>
                        <div>
                          <small>{title(owner(p.data, r())!)}</small>
                          <strong>{r().subject}</strong>
                          <Show when={r().ref}>
                            <span>
                              <Icon name="branch" /> {r().ref} · <code>{r().commit}</code>
                            </span>
                          </Show>
                          <Show when={r().diagnostic}>
                            <span class="diagnostic">
                              {r().state === "failed" || r().state === "awaiting_retry"
                                ? ""
                                : "Earlier attempt · "}
                              {r().diagnostic}
                            </span>
                          </Show>
                        </div>
                        <div>
                          <Show when={r().startedAt}>
                            {(t) => (
                              <time datetime={t()}>
                                {t().slice(5, 10)} · {clock(t()).slice(0, 5)} UTC
                              </time>
                            )}
                          </Show>
                          <Show when={r().responsibility !== "initiator"}>
                            <span>{r().actor}</span>
                          </Show>
                          <Show when={r().responsibility}>
                            {(role) => (
                              <span class="role">
                                {role() === "initiator"
                                  ? "Started by you"
                                  : role() === "investigator"
                                    ? "Assigned to you"
                                    : "Your review"}
                              </span>
                            )}
                          </Show>
                        </div>
                        <Icon name="right" />
                      </a>
                    )}
                  </For>
                </div>
              </Show>
              <div class="paging">
                <span>
                  {page().offset + 1}–{page().offset + page().items.length} of {page().total}
                </span>
                <button class="button" disabled={!page().previous} onClick={() => move(page().previous)}>
                  Previous
                </button>
                <button class="button" disabled={!page().next} onClick={() => move(page().next)}>
                  Next
                </button>
              </div>
            </Show>
          </>
        )}
      </Show>
    </section>
  )
}

export function HistoryPage(props: { org?: string; pipeline?: string; section?: string }) {
  const w = useContext(Workspace)
  const { org, pipeline, section } = untrack(() => ({ ...props }))
  if (section && section !== "branches" && section !== "configuration") return <Unavailable />
  const path = pipeline ? pipelineUrl(org!, pipeline, section) : "/"
  const key = `${path}:${window.navigation?.currentEntry?.key ?? "current"}`
  const saved = w.locations.get(key) ?? w.locations.get(path)
  const [scope, setScope] = createSignal<Scope>(saved?.scope ?? { org, pipeline, mine: false })
  const [search, update] = createSignal<Search>({
    filters: saved?.filters ?? clearFilters,
    after: saved?.after,
    snapshot: saved?.snapshot,
  })
  const [data, setData] = createSignal<Directory>()
  const [page, setPage] = createSignal<Results>()
  const [columns, setColumns] = createSignal<Column[]>([])
  const [error, setError] = createSignal<string>()
  const [failure, setFailure] = createSignal<string>()
  const [busy, setBusy] = createSignal(true)
  const [reload, retry] = createSignal(0)
  const directory = w.historyReader(),
    results = w.historyReader()
  const activity = createMemo(() => w.activity().view?.cursor)
  const projects = createMemo(() => [
    ...new Map(w.rows().map((p) => [`${p.orgId}/${p.projectId}`, p.project])),
  ])
  // Keep the latest filters per route and the exact position for browser Back.
  // No query text or page tokens are written to the browser history entry.
  let root!: HTMLElement
  let restore = !!saved
  let top = saved?.top ?? 0,
    focus = saved?.focus
  function remember() {
    const position = {
      ...untrack(search),
      scope: untrack(scope),
      top,
      focus,
    }
    for (const k of [key, path]) {
      w.locations.delete(k)
      w.locations.set(k, position)
    }
    while (w.locations.size > 40) w.locations.delete(w.locations.keys().next().value!)
  }
  onSettled(() => {
    const main = root.closest("main")!
    const scroll = () => {
      if (!restore) top = main.scrollTop
    }
    main.addEventListener("scroll", scroll)
    return () => {
      main.removeEventListener("scroll", scroll)
      directory.cancel()
      results.cancel()
      remember()
    }
  })
  createEffect(
    () => [scope(), activity(), reload()] as const,
    ([s], old) => {
      if (s !== old?.[0]) setData(undefined)
      setFailure(undefined)
      void directory.load({ kind: "directory", scope: s }, (v) => {
        if (typeof v === "string") {
          setData(undefined)
          setFailure(v)
        } else if (v.kind === "directory") setData(v)
      })
      return directory.cancel
    },
  )
  createEffect(
    () => [scope(), search(), search().after ? undefined : activity(), reload()] as const,
    ([s, q], old) => {
      if (section) return
      if (s !== old?.[0] || q !== old?.[1]) setPage(undefined)
      setBusy(true)
      setError(undefined)
      void results.load({ kind: "runs", scope: s, ...q, limit: 5 }, (v) => {
        setBusy(false)
        if (typeof v === "string") {
          setPage(undefined)
          setColumns([])
          setError(v)
        } else if (v.kind === "runs") {
          if (pipeline) setColumns((prev) => alignStages(v, q === old?.[1] ? prev : []))
          setPage(v)
        }
      })
      return results.cancel
    },
  )
  createEffect(
    () => !!data() && (!!section || !!page() || !!error()),
    (ready) => {
      if (!ready || !restore) return
      const frame = requestAnimationFrame(() => {
        if (!root.isConnected) return
        root.closest("main")!.scrollTop = top
        const link = [...root.querySelectorAll<HTMLElement>("[data-return]")].find(
          (n) => n.dataset.return === focus,
        )
        if (focus) {
          const target = link ?? root.querySelector("h1")
          target?.focus({ preventScroll: true })
          target?.scrollIntoView({ block: "nearest" })
        }
        restore = false
      })
      return () => cancelAnimationFrame(frame)
    },
  )
  function change(s: Scope) {
    setScope(s)
    update({ filters: search().filters })
    focus = undefined
  }
  const current = () => (pipeline ? data()?.registrations[0] : undefined)
  const valid = createMemo(() => {
    const d = data(),
      v = page()
    return d && v?.items.every((r) => owner(d, r)) ? v : undefined
  })
  return (
    <div
      ref={(n) => {
        root = n
      }}
      onFocusIn={(e) => {
        focus = (e.target as HTMLElement).closest<HTMLElement>("[data-return]")?.dataset.return
        top = root.closest("main")!.scrollTop
      }}
    >
      <Show when={!failure()} fallback={<Unavailable status={failure()} retry={() => retry((n) => n + 1)} />}>
        <section class="page browse">
          <Show when={!pipeline}>
            <div class="scope">
              <h1 tabindex="-1">Overview</h1>
              <button
                class="button"
                aria-pressed={scope().mine ? "true" : "false"}
                onClick={() => change({ ...scope(), mine: !scope().mine })}
              >
                My work
              </button>
              <select
                aria-label="Project"
                value={scope().project ? `${scope().org}/${scope().project}` : ""}
                onChange={(e) => {
                  const [org, project] = e.currentTarget.value.split("/")
                  change({ org: org || undefined, project, mine: scope().mine })
                }}
              >
                <option value="">All projects</option>
                <For each={projects()} keyed={(p) => p[0]}>
                  {(p) => <option value={p()[0]}>{p()[1]}</option>}
                </For>
              </select>
            </div>
          </Show>
          <Show when={data()} fallback={<p>Loading…</p>}>
            {(d) => (
              <>
                <Show
                  when={current()}
                  fallback={
                    <>
                      <Show when={scope().mine || scope().project}>
                        <p>
                          {countLabel(d().registrations.length, "pipeline")} ·{" "}
                          {countLabel(
                            d().registrations.reduce((n, r) => n + r.active.length, 0),
                            "active run",
                          )}
                        </p>
                      </Show>
                      <Attention data={d()} />
                      <Show when={!scope().project}>
                        <For
                          each={w.deliveryIndex()?.filter((i) => i.canReview || i.needsRecovery)}
                          keyed={(i) => `${i.orgId}/${i.releaseId}`}
                        >
                          {(i) => (
                            <a
                              class="attention"
                              href={`/orgs/${i().orgId}/${i().canReview ? `approvals/${i().approvalId}` : `releases/${i().releaseId}`}`}
                            >
                              <Dot state="awaiting_approval" />
                              <div>
                                <small>
                                  {i().name} · {i().releaseId}
                                </small>
                                <strong>
                                  {i().canReview ? "Your review is requested" : "Observation needed"}
                                </strong>
                              </div>
                            </a>
                          )}
                        </For>
                      </Show>
                      <Show
                        when={d().registrations.length}
                        fallback={
                          <p data-still="">
                            {scope().mine
                              ? "No assigned or initiated runs in this scope."
                              : "No accessible pipelines."}
                          </p>
                        }
                      >
                        <DirectoryRows data={d()} />
                      </Show>
                    </>
                  }
                >
                  {(p) => (
                    <>
                      <small class="mobile">{p().project}</small>
                      <div class="pipeline-heading">
                        <h1 class="pipeline-name" tabindex="-1">
                          {p().name}
                        </h1>
                        <Show when={w.viewer.resources?.includes("projects") && section !== "branches"}>
                          <PipelineControls
                            org={org!}
                            id={pipeline!}
                            configuration={section === "configuration"}
                          />
                        </Show>
                      </div>
                      <div class="sections">
                        <a href={pipelineUrl(org!, pipeline!)}>Runs</a>
                        <Show when={p().branches}>
                          <a href={pipelineUrl(org!, pipeline!, "branches")}>Branches</a>
                        </Show>
                        <Show when={p().configuration}>
                          <a href={pipelineUrl(org!, pipeline!, "configuration")}>Configuration</a>
                        </Show>
                      </div>
                      <Show when={section === "branches"}>
                        <Branches pipeline={p()} />
                      </Show>
                      <Show when={section === "configuration"}>
                        <Configuration pipeline={p()} />
                      </Show>
                    </>
                  )}
                </Show>
                <Show when={!section && d().registrations.length}>
                  <Runs
                    data={d()}
                    pipeline={current()}
                    search={search()}
                    update={update}
                    page={valid()}
                    error={error() ?? (page() && !valid() ? "Unavailable" : undefined)}
                    busy={busy()}
                    columns={columns()}
                  />
                </Show>
              </>
            )}
          </Show>
        </section>
      </Show>
    </div>
  )
}
