import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { InkMasks } from "./blood-marks"
import { InkMotion, PageInk } from "./blood-ink"
import { ThemeButton, theme } from "./theme"
import { Badge, DanubeMark, Dot, Icon, label } from "./ui"
import { DependencyGraph, layout } from "./run"
import { edgeState } from "./edge-state"
import {
  jobResult,
  runDurations,
  linkedCheck,
  matchesLink,
  type Activity,
  type CacheDecision,
  publishedChecks,
  type DashboardTip as Tip,
  type DashboardPage as LatestJobs,
} from "./validation-values"
import type { Session } from "./contracts"
import type { Source } from "./feed"
import {
  elapsed,
  fetchJobs,
  requestTiming,
  OverviewCard,
  pipelineTitle,
  runsHref,
  RunList,
  pastHref,
  runHref as href,
  SourceLinks,
  tipKey,
  type TimingViews,
  type RunSource,
  sourcePath,
} from "./live-overview"
import { BuildActions, createBuilds } from "./live-build"
import type { JSX } from "@solidjs/web"
import { Evidence } from "./signed-evidence"

type Viewer = { source: Source; signal: AbortSignal; viewer?: Session }
const name = (id: string) => id.replace(/^pr-(\d+)-[a-f0-9]{64}$/, "Pull request #$1")

const sourceSuffix = /\/source\/(main|pulls|branches)$/
const jobSuffix = /\/job\/([a-z0-9][a-z0-9-]{0,95})$/

// The same neutral frame spans session, directory and first job-list reads.
// Never carry contents from the last viewer through an authorization change.
export function DashboardPending() {
  return (
    <div class="app live-dashboard dashboard-pending" role="status">
      <span class="sr">Loading dashboard…</span>
      <aside aria-hidden="true">
        <div class="brand">
          <DanubeMark width={32} />
          Danube
        </div>
      </aside>
      <div class="body" aria-hidden="true">
        <header>
          <span class="crumb">
            <DanubeMark width={25} />
          </span>
        </header>
        <div class="page pending-page">
          <div />
          <div />
          <div />
        </div>
      </div>
    </div>
  )
}

// Only the granted branch snapshot is polled. Hash navigation doesn't require
// exposing any additional HTTP routes or a global activity subscription.
export function LiveDashboard(p: Viewer & { view?: Activity; message?: string; expired?: boolean }) {
  const [published, setPublished] = createSignal<ReturnType<typeof publishedChecks.parse>>()
  const [failed, setFailed] = createSignal(false)
  const available = () => (p.viewer ? p.view : published())
  const message = () =>
    p.message ?? (failed() ? "Checks unavailable. Retrying in a minute." : "Loading checks…")
  onSettled(() => {
    if (p.viewer) return
    const request = new AbortController()
    const signal = AbortSignal.any([request.signal, p.signal])
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const value = publishedChecks.parse(await p.source.publicStatus?.(signal))
        if (signal.aborted) return
        setPublished((old) => (JSON.stringify(old) === JSON.stringify(value) ? old : value))
        setFailed(false)
      } catch {
        if (!signal.aborted) {
          setPublished(undefined)
          setFailed(true)
        }
      }
      if (!signal.aborted) timer = setTimeout(refresh, 60000)
    }
    void refresh()
    return () => {
      clearTimeout(timer)
      request.abort()
    }
  })
  const [hash, setHash] = createSignal(location.hash)
  const [filter, setFilter] = createSignal("")
  const [open, setOpen] = createSignal(false)
  const [error, setError] = createSignal(false)
  const [leaving, setLeaving] = createSignal(false)
  async function logout(all: boolean) {
    if (leaving() || p.signal.aborted) return
    if (all && !confirm("Sign out of all Danube sessions started with GitHub?")) return
    setLeaving(true)
    setError(false)
    try {
      if (all) {
        if (!p.source.revokeGithubSessions) throw Error("Unsupported")
        await p.source.revokeGithubSessions(p.signal)
      } else await p.source.signOut(p.signal)
    } catch {
      if (!p.signal.aborted) setError(true)
    } finally {
      if (!p.signal.aborted) setLeaving(false)
    }
  }
  let main!: HTMLElement, account!: HTMLDialogElement, updates!: HTMLDialogElement
  const org = () => p.viewer?.organizations[0]!.name ?? published()?.org ?? ""
  const destination = () => hash().replace(jobSuffix, "")
  const source = () => (destination().match(sourceSuffix)?.[1] ?? "all") as RunSource
  const baseRoute = () => destination().replace(sourceSuffix, "")
  const link = () => linkedCheck(baseRoute())
  const rows = createMemo(() =>
    !p.viewer
      ? published()?.tip
        ? [
            {
              ...published()!.tip!.subject,
              tip: published()!.tip,
              title: published()!.page?.graph?.context?.pipeline ?? "",
              listedOnly: false,
            },
          ]
        : []
      : (p.view?.directory.registrations.map((v) => {
          const branch = p.view!.branches.find(
            (b) => b.validator.activation === v.activation && b.validator.registration === v.registration,
          )
          return { ...v, tip: branch?.latest, title: name(v.registration), listedOnly: !branch }
        }) ?? []),
  )
  const latest = () => rows().find((r) => link() && r.tip && matchesLink(link()!, r.tip.subject))?.tip
  const [retry, reload] = createSignal(0)
  const builds = createBuilds(p.source, p.signal, () => reload((n) => n + 1))
  const actions = (tip: Tip) => (
    <Show when={p.viewer?.inspectLatest && p.source.signedBuild && tip.state !== "pending"}>
      <BuildActions tip={tip} grant={pageFor(tip)?.build} history={!!pageFor(tip)?.history} builds={builds} />
    </Show>
  )
  const views: TimingViews = new WeakMap()
  // Preserve presentation across Older/Newest, not the right to read a page.
  // Always re-fetch the scoped page. Match the entire checked response on the
  // same live branch object; forget both pages on denial, failure or change.
  const recent = new WeakMap<Tip, Map<number, LatestJobs>>()
  function checkedPage(tip: Tip, cursor: number, value: LatestJobs | null) {
    if (!value?.history) {
      recent.delete(tip)
      const prior = details().get(tipKey(tip))
      return prior && JSON.stringify(prior) === JSON.stringify(value) ? prior : value
    }
    const pages = recent.get(tip) ?? new Map<number, LatestJobs>()
    const previous = pages.get(cursor)
    if (previous && JSON.stringify(previous) !== JSON.stringify(value)) pages.clear()
    const checked = pages.get(cursor) ?? value
    pages.delete(cursor)
    if (pages.size >= 2) pages.delete(pages.keys().next().value!)
    pages.set(cursor, checked)
    recent.set(tip, pages)
    return checked
  }
  const [pagingTitles, setPagingTitles] = createSignal(new Map<string, string>())
  const [details, setDetails] = createSignal(new Map<string, LatestJobs | null>())
  const active = createMemo(() => rows().flatMap((r) => (r.tip ? [{ title: r.title, tip: r.tip }] : [])))
  const route = () =>
    /^#runs\/([a-z0-9-]+)(?:\/before\/([1-9]\d{0,14}))?(?:\/run\/([a-z0-9-]+))?$/.exec(baseRoute())
  const before = () => Number(route()?.[2] ?? 0)
  const pageCursor = createMemo(before)
  const pageFor = (tip: Tip) => (!p.viewer ? published()?.page : (details().get(tipKey(tip)) ?? undefined))
  const title = (tip: Tip) =>
    pipelineTitle(
      pageFor(tip),
      details().has(tipKey(tip))
        ? name(tip.subject.registration)
        : (pagingTitles().get(tipKey(tip)) ?? "Pipeline"),
    )
  const pipeline = () => {
    const registration = route()?.[1]
    const exact = active().find((r) => r.tip.subject.registration === registration)
    if (exact || registration !== "self") return exact?.tip
    // Preserve the published history bookmark after the validator migration.
    // Never alias #check links: they require the exact activation and commit.
    return active().find(({ tip }) => {
      if (tip.subject.registration !== "self-v2") return false
      const context = pageFor(tip)?.graph?.context
      return context?.repository === "crpier/danube" && context.pipeline === "danube"
    })?.tip
  }
  const anchor = () =>
    pipeline() ??
    active().find((r) =>
      pageFor(r.tip)?.history?.items.some(
        (row) => !row.retry && link() && matchesLink(link()!, row.tip.subject),
      ),
    )?.tip
  const past = () => {
    const tip = anchor()
    if (!tip || latest()) return
    return pageFor(tip)?.history?.items.find((row) =>
      route()?.[3]
        ? row.tip.run === route()![3]
        : !row.retry && link() && matchesLink(link()!, row.tip.subject),
    )
  }
  const current = () => latest() ?? past()?.tip
  const selectedPipeline = () => latest() ?? anchor()
  const selectedNumber = () => {
    const tip = selectedPipeline()
    return tip && pageFor(tip)?.history?.items.find((row) => row.tip.run === current()?.run)?.number
  }
  const selection = () =>
    past() && anchor()
      ? pastHref(anchor()!, past()!, before(), source())
      : href(current()!) + sourcePath(source())
  const selectedPage = createMemo(() => {
    const row = past()
    if (row) return { run: row.tip.run, graph: row.graph, jobs: row.jobs }
    const tip = latest()
    return tip ? (p.viewer ? details().get(tipKey(tip)) : pageFor(tip)) : undefined
  })
  const sidebar = createMemo(() =>
    rows()
      .filter((r) => !r.listedOnly)
      .map((r) => ({ ...r, title: r.tip ? title(r.tip) : r.title })),
  )
  // Fetch only the latest scoped job lists, never reports or logs. Keep the
  // number of concurrent requests bounded even in a large directory.
  createEffect(
    createMemo(() => [active(), retry(), pageCursor()] as const),
    ([items, , cursor]) => {
      if (!p.viewer?.inspectLatest) return
      const request = new AbortController()
      const signal = AbortSignal.any([p.signal, request.signal])
      const pending = items
        .slice()
        .sort((a, b) => Number(b.tip.run === current()?.run) - Number(a.tip.run === current()?.run))
      setPagingTitles(
        new Map(items.filter(({ tip }) => pageFor(tip)?.history).map(({ tip }) => [tipKey(tip), title(tip)])),
      )
      setDetails(new Map<string, LatestJobs | null>())
      async function load() {
        while (!signal.aborted && pending.length) {
          const { tip } = pending.shift()!
          const value = await fetchJobs(p.source, tip, signal, cursor).catch(() => null)
          if (!signal.aborted) {
            const checked = checkedPage(tip, cursor, value)
            setDetails((previous) =>
              previous.get(tipKey(tip)) === checked ? previous : new Map(previous).set(tipKey(tip), checked),
            )
          }
        }
      }
      let timer: ReturnType<typeof setTimeout>
      async function cycle() {
        await Promise.all([load(), load()])
        if (!signal.aborted && items.length)
          timer = setTimeout(() => {
            pending.push(...items)
            void cycle()
          }, 30000)
      }
      void cycle()
      return () => {
        clearTimeout(timer)
        request.abort()
      }
    },
  )
  // Only gate first paint. A new branch, a retry or paging must never
  // unmount navigation, focus or an open account dialog.
  const [presented, setPresented] = createSignal(false)
  const pending = () => {
    if (presented()) return false
    if (!available()) return !failed() && (!p.viewer || p.message === "Loading…")
    if (!p.viewer?.inspectLatest) return false
    const target = latest() ?? pipeline()
    if (target) return !details().has(tipKey(target))
    const items = active()
    return items.length > 0 && items.every((r) => !details().has(tipKey(r.tip)))
  }
  createEffect(pending, (waiting) => {
    if (!waiting) setPresented(true)
  })
  // Don't strand a usable directory behind an unusually slow job list.
  createEffect(
    () => !presented() && !!available(),
    (waiting) => {
      if (!waiting) return
      const timer = setTimeout(() => setPresented(true), 1500)
      return () => clearTimeout(timer)
    },
  )
  const [expandedPage, setExpandedPage] = createSignal<string>()
  let saved: { route: string; top: number } | undefined
  function close() {
    setOpen(false)
    requestAnimationFrame(() => main?.focus({ preventScroll: true }))
  }
  onSettled(() => {
    const changed = () => {
      const from = hash(),
        to = location.hash
      const sameRun = from.replace(jobSuffix, "") === to.replace(jobSuffix, "")
      if (main?.isConnected && route() && !route()?.[3]) saved = { route: from, top: main.scrollTop }
      setHash(to)
      if (!sameRun && main?.isConnected) {
        if (saved?.route !== to) main.scrollTop = 0
      }
      const switchingSource = from.replace(sourceSuffix, "") === to.replace(sourceSuffix, "")
      if (!sameRun && !switchingSource) close()
    }
    const escape = (e: KeyboardEvent) => {
      if (open() && e.key === "Escape") close()
    }
    const media = matchMedia("(max-width: 860px)")
    const resize = () => setOpen(false)
    media.addEventListener("change", resize)
    window.addEventListener("hashchange", changed)
    window.addEventListener("keydown", escape)
    return () => {
      media.removeEventListener("change", resize)
      window.removeEventListener("hashchange", changed)
      window.removeEventListener("keydown", escape)
    }
  })
  // Restore in the render pass, before a frame of the top of the list paints.
  createEffect(
    () => [hash(), pipeline() && pageFor(pipeline()!)?.history] as const,
    ([route, rows]) => {
      if (rows && saved?.route === route && main?.isConnected) {
        main.scrollTop = saved.top
        saved = undefined
      }
    },
  )
  const dashboard = () => (
    <div class={`app live-dashboard ${open() ? "open" : ""}`}>
      <button class="skip" onClick={() => main.focus()}>
        Skip to main content
      </button>
      <InkMasks />
      <Show when={open()}>
        <div class="shade" onClick={close} />
      </Show>
      <aside
        onClick={(e) => {
          if ((e.target as Element).closest("a")) close()
        }}
      >
        <div class="brand">
          <a href="#overview" aria-label="Danube home">
            <DanubeMark width={32} />
            Danube
          </a>
          <button class="plain mobile" aria-label="Close navigation" onClick={close}>
            <Icon name="close" />
          </button>
        </div>
        <a class="home" href="#overview" data-area={!link() && !route() ? "current" : undefined}>
          <Icon name="overview" />
          Overview
        </a>
        <div class="filter">
          <h2>
            Pipelines <span>{sidebar().length}</span>
          </h2>
          <Show when={sidebar().length > 4}>
            <label>
              <Icon name="search" />
              <input
                type="search"
                placeholder="Filter pipelines"
                aria-label="Filter pipelines"
                value={filter()}
                onInput={(e) => setFilter(e.currentTarget.value)}
              />
            </label>
          </Show>
        </div>
        <nav aria-label="Pipelines">
          <details open>
            <summary>
              <Icon name="right" />
              <Icon name="folder" />
              {org()}
            </summary>
            <For
              each={sidebar().filter((r) => r.title.toLowerCase().includes(filter().trim().toLowerCase()))}
              keyed={(r) => r.activation}
              fallback={<p>{available() ? "No matching pipelines" : message()}</p>}
            >
              {(r) => (
                <div class="tree">
                  <Show when={r().tip} fallback={<div class="leaf">{r().title}</div>}>
                    {(tip) => (
                      <a
                        class="leaf"
                        href={pageFor(tip())?.history ? runsHref(tip()) : href(tip())}
                        data-active={selectedPipeline()?.run === tip().run ? "" : undefined}
                      >
                        <Icon name="graph" />
                        {r().title}
                        <Show when={pageFor(tip())?.history}>
                          <span>Runs</span>
                        </Show>
                      </a>
                    )}
                  </Show>
                </div>
              )}
            </For>
          </details>
        </nav>
      </aside>
      <div class="body" inert={open()}>
        <header>
          <button
            class="plain mobile menu"
            aria-label="Open navigation"
            onClick={() => {
              setOpen(true)
              requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(".brand button")?.focus())
            }}
          >
            <Icon name="menu" />
          </button>
          <div class="crumb">
            <a href="#overview">
              <DanubeMark width={25} />
              Overview
            </a>
            <Show when={selectedPipeline()}>
              {(tip) => (
                <>
                  <Icon name="right" />
                  <a href={pageFor(tip())?.history ? runsHref(tip()) : href(tip())}>{title(tip())}</a>
                  <Show when={current()}>
                    <Icon name="right" />
                    <a href={selection()}>
                      Run {selectedNumber() ? `#${selectedNumber()}` : current()!.run.slice(0, 8)}
                    </a>
                  </Show>
                </>
              )}
            </Show>
          </div>
          <button
            class="plain"
            aria-label="Dashboard updates"
            title="Dashboard updates"
            onClick={() => updates.showModal()}
          >
            <Icon name="pulse" />
          </button>
          <Show
            when={p.viewer}
            fallback={
              <a href="#signin" class="button">
                Sign in
              </a>
            }
          >
            <button
              class="plain"
              aria-label="My account"
              title={p.viewer?.actorId}
              onClick={() => account.showModal()}
            >
              <Icon name="user" />
            </button>
          </Show>
          <Show when={!current()}>
            <InkMotion />
          </Show>
          <ThemeButton />
        </header>
        <main
          tabindex="-1"
          ref={(el) => {
            main = el
          }}
        >
          <Show when={!p.viewer && p.expired}>
            <div class="session-ended" role="status">
              Your session ended. <a href="#signin">Sign in again</a> to see private results.
            </div>
          </Show>
          <Show when={!current()}>
            <PageInk path="/" />
          </Show>
          <Show
            when={available()}
            fallback={
              <p class="page" role="status">
                {message()}
              </p>
            }
          >
            <Show
              when={current()}
              fallback={
                <section class="page browse">
                  <Show
                    when={pipeline()}
                    fallback={
                      <>
                        <div class="scope">
                          <h1>Overview</h1>
                        </div>
                        <Show when={link() || route()}>
                          <p role="status">
                            {p.viewer?.inspectLatest && active().some((r) => !details().has(tipKey(r.tip)))
                              ? "Looking up check…"
                              : "This check is not among your current branch results."}
                          </p>
                        </Show>
                        <For each={active()} keyed={(r) => r.tip.subject.activation}>
                          {(row) => (
                            <OverviewCard
                              source={p.source}
                              signal={p.signal}
                              title={title(row().tip)}
                              tip={row().tip}
                              page={pageFor(row().tip)}
                              actions={actions(row().tip)}
                              retry={() => reload((n) => n + 1)}
                              inspect={!p.viewer || !!p.viewer.inspectLatest}
                              unavailable={details().get(tipKey(row().tip)) === null}
                            />
                          )}
                        </For>
                        <For each={sidebar().filter((r) => !r.tip)} keyed={(r) => r.activation}>
                          {(r) => <p>{r().title} · No check yet</p>}
                        </For>
                        <Show when={!sidebar().length}>
                          <p>No pipelines to follow.</p>
                        </Show>
                      </>
                    }
                  >
                    {(tip) => (
                      <>
                        <div class="scope">
                          <h1 class="pipeline-name">{title(tip())}</h1>
                        </div>

                        <Show
                          when={pageFor(tip())?.history}
                          fallback={
                            <Show
                              when={!details().has(tipKey(tip()))}
                              fallback={<p role="status">Run history unavailable</p>}
                            >
                              <div class="history-title">
                                <h2>All runs</h2>
                                <span role="status">Loading runs…</span>
                              </div>
                              <div aria-hidden="true" class="paging-placeholder" />
                            </Show>
                          }
                        >
                          <Show when={route()?.[3]}>
                            <p role="status">This run is not on the current page.</p>
                          </Show>
                          <RunList
                            tip={tip()}
                            data={pageFor(tip())!}
                            before={before()}
                            source={source()}
                            expanded={expandedPage() === tip().subject.activation}
                            toggle={() =>
                              setExpandedPage((old) =>
                                old === tip().subject.activation ? undefined : tip().subject.activation,
                              )
                            }
                            timing={{ source: p.source, signal: p.signal, guest: !p.viewer, views }}
                          />
                        </Show>
                      </>
                    )}
                  </Show>
                </section>
              }
            >
              {(tip) => (
                <For each={[tip()]} keyed={(t) => `${t.run}/${t.revision}`}>
                  {(t) => (
                    <LiveRun
                      viewer={p.viewer}
                      signal={p.signal}
                      source={p.source}
                      tip={t()}
                      actions={<Show when={latest()}>{(tip) => actions(tip())}</Show>}
                      job={hash().match(jobSuffix)?.[1]}
                      invalidateTiming={() => {
                        const page = pageFor(selectedPipeline()!)
                        if (page) views.get(page)?.delete(tipKey(t()))
                      }}
                      data={!p.viewer || p.viewer.inspectLatest ? selectedPage() : null}
                      title={title(selectedPipeline()!)}
                      base={selection()}
                      number={selectedNumber()}
                      anchor={selectedPipeline()!}
                      before={before()}
                      timing={past() ?? pageFor(t())?.graph?.context}
                      pull={past()?.pull}
                      retry={past()?.retry}
                      runs={
                        pageFor(selectedPipeline()!)?.history
                          ? runsHref(selectedPipeline()!, before(), source())
                          : undefined
                      }
                      closeJob={() => {
                        history.replaceState(null, "", selection())
                        setHash(location.hash)
                      }}
                    />
                  )}
                </For>
              )}
            </Show>
          </Show>
        </main>
      </div>
      <dialog
        aria-label="Dashboard updates"
        ref={(el) => {
          updates = el
        }}
      >
        <div class="title">
          <h2>Dashboard updates</h2>
          <button class="plain dismiss" aria-label="Close" onClick={() => updates.close()}>
            <Icon name="close" />
          </button>
        </div>
        <p>
          {available()
            ? p.viewer
              ? "Checking for branch changes every five seconds."
              : "Checking for published results every minute."
            : message()}
        </p>
        <p>Each branch shows the original check. Later retries don’t replace its result.</p>
        <button class="button" onClick={() => location.reload()}>
          Reload dashboard
        </button>
      </dialog>
      <Show when={p.viewer}>
        <dialog
          ref={(el) => {
            account = el
          }}
          aria-label="Account and sessions"
        >
          <div class="title">
            <h2>{p.viewer?.actorId}</h2>
            <button class="plain dismiss" aria-label="Close" onClick={() => account.close()}>
              <Icon name="close" />
            </button>
          </div>
          <p>Signed in with GitHub · {org()}</p>
          <button class="button" disabled={leaving()} onClick={() => void logout(false)}>
            Sign out
          </button>{" "}
          <button class="button" disabled={leaving()} onClick={() => void logout(true)}>
            Sign out on all devices
          </button>
          <Show when={leaving()}>
            <p role="status">Signing out…</p>
          </Show>
          <Show when={error()}>
            <p role="alert">Sign-out failed. Try again.</p>
          </Show>
        </dialog>
      </Show>
    </div>
  )
  return (
    <Show when={!pending()} fallback={<DashboardPending />}>
      {dashboard()}
    </Show>
  )
}

const cacheReason: Record<CacheDecision, string> = {
  reused: "Cache hit · Job inputs matched an earlier success.",
  reused_output: "Cache hit · An upstream job ran again but its output matched.",
  reused_parent: "Reused a successful result from the parent run.",
  disabled: "Caching isn’t configured for this job.",
  inputs_changed: "Cache miss · Job inputs changed.",
  dependency: "Cache miss · An upstream job wasn’t reused.",
  retry: "This rerun calls for a fresh result.",
  no_match: "No earlier run was selected for reuse.",
  pending: "Waiting for upstream jobs before checking the cache.",
  skipped: "Cache check skipped.",
}

function LiveRun(
  p: Viewer & {
    tip: Tip
    title: string
    actions?: JSX.Element
    base: string
    runs?: string
    number?: number
    anchor: Tip
    before: number
    timing?: { started: string; finished?: string }
    pull?: number
    retry?: boolean
    job?: string
    invalidateTiming: () => void
    closeJob: () => void
    data: LatestJobs | null | undefined
  },
) {
  const page = () => p.data
  const message = () =>
    p.viewer && !p.viewer.inspectLatest
      ? "Job details not shared"
      : p.data === null
        ? "Jobs unavailable. Reload to check the latest result."
        : "Loading jobs…"
  const [duration, setDuration] = createSignal<ReturnType<typeof runDurations.parse>>()
  const [tick, setTick] = createSignal(0)
  const [waiting, setWaiting] = createSignal(false)
  const live = () => p.tip.state === "pending"
  const total = () => {
    const source = p.timing
    if (duration()) return duration()!.milliseconds + tick()
    if (!source?.finished) return
    const ms = Date.parse(source.finished) - Date.parse(source.started)
    if (ms >= 0) return ms
  }
  createEffect(
    createMemo(() => p.number),
    (number) => {
      setDuration(undefined)
      setTick(0)
      setWaiting(!!number)
      if (!number) return
      const request = new AbortController()
      const signal = AbortSignal.any([p.signal, request.signal])
      const anchor = p.anchor
      const tip = p.tip
      let timer: ReturnType<typeof setInterval>
      void (async () => {
        const result = await requestTiming(p.source, !p.viewer, anchor, p.before, tip, signal)
        if (
          signal.aborted ||
          result.run !== tip.run ||
          result.revision !== tip.revision ||
          result.jobs?.some((span) => {
            const job = jobs().get(span.job)
            return !job || ["reused", "blocked", "waiting"].includes(job.state) || (span.active && !live())
          }) ||
          result.stages.some(
            (s) => !page()?.graph?.stages.some((g) => g.nodes[0]?.id === s.first) || (s.active && !live()),
          )
        )
          return
        setDuration(result)
        const start = performance.now()
        if (live()) timer = setInterval(() => setTick(performance.now() - start), 1000)
      })()
        .catch(() => {
          /* Keep the run usable without optional timing access. */
        })
        .finally(() => {
          if (!signal.aborted) {
            if (!duration()) p.invalidateTiming()
            setWaiting(false)
          }
        })
      return () => {
        request.abort()
        clearInterval(timer)
      }
    },
  )
  function spanText(span: { milliseconds: number; active: boolean } | undefined) {
    if (!span) return
    const ms = span.milliseconds + (span.active ? tick() : 0)
    return ms < 1000 ? `${Math.floor(ms)}ms` : elapsed(ms)
  }
  const selected = () => p.job
  const buttons = new Map<string, HTMLButtonElement>()
  const jobs = createMemo(
    () =>
      new Map(
        page()?.jobs.map((item) => [
          item.status.job,
          {
            ...item,
            id: item.status.job,
            label: item.status.job,
            state: jobResult(item.status),
          },
        ]),
      ),
  )
  const reused = () => page()?.jobs.filter((j) => j.status.state === "reused").length ?? 0
  const picked = () => jobs().get(selected() ?? "")
  const reason = () => {
    const cache = page()?.graph?.stages.flatMap((s) => s.nodes).find((n) => n.id === selected())?.cache
    if (cache) return cacheReason[cache]
    if (picked()?.state === "reused") return "Reused a successful result from an earlier run."
  }
  const graph = createMemo(() => page()?.graph && layout(page()!.graph!.stages))
  function pick(id: string) {
    location.hash = `${p.base}/job/${id}`
  }
  function close() {
    const previous = selected()
    p.closeJob()
    requestAnimationFrame(() => buttons.get(previous ?? "")?.focus())
  }
  createEffect(
    () => picked()?.id,
    (id) => {
      if (!id) return
      const frame = requestAnimationFrame(() => {
        const panel = document.querySelector<HTMLElement>(".live-dashboard .inspector")
        panel?.focus({ preventScroll: true })
        panel?.scrollIntoView({ block: "nearest" })
      })
      return () => cancelAnimationFrame(frame)
    },
  )
  return (
    <div
      onKeyDown={(e) => {
        if (e.key === "Escape" && selected()) close()
      }}
    >
      <section class="run-head">
        <div class="title">
          <h1 class="pipeline-name">{p.title}</h1>
          <Badge state={p.tip.state} />
          <Show when={p.runs}>
            {(url) => (
              <a class="button history-back" href={url()}>
                All runs
              </a>
            )}
          </Show>
        </div>
        <div class="meta">
          <Show when={total() !== undefined}>
            <span class="total-time">
              <Icon name="clock" />
              {live() ? "Elapsed" : "Duration"} <strong>{elapsed(total()!)}</strong>
            </span>
          </Show>
          <Show when={waiting()}>
            <span role="status" class="sr">
              Loading timings…
            </span>
          </Show>
          <Show when={p.retry}>
            <span>Rerun</span>
          </Show>
          <Show when={p.pull} fallback={<SourceLinks tip={p.tip} graph={page()?.graph} />}>
            <span>PR #{p.pull}</span>
            <code>{p.tip.subject.commit.slice(0, 8)}</code>
          </Show>
          <span title={p.tip.run}>Run {p.number ? `#${p.number}` : p.tip.run.slice(0, 8)}</span>
          <Show when={page()}>
            {(data) => (
              <span>
                {data().jobs.filter((j) => j.status.outcome === "succeeded").length} of {data().jobs.length}{" "}
                jobs passed{reused() ? ` (${reused()} reused)` : ""}
              </span>
            )}
          </Show>
        </div>
        {p.actions}
      </section>
      <Show
        when={page()}
        fallback={
          <p class="page" role="status">
            {message()}
          </p>
        }
      >
        <Show
          when={graph()}
          fallback={
            <section class="page">
              <h2>Jobs</h2>
              <For each={[...jobs().values()]} keyed={(j) => j.id} fallback={<p>No jobs shared.</p>}>
                {(j) => (
                  <button class="button" onClick={() => pick(j().id)}>
                    {j().label} <Badge state={j().state} />
                  </button>
                )}
              </For>
            </section>
          }
        >
          {(g) => (
            <DependencyGraph
              timingPending={waiting()}
              graph={g()}
              nodes={jobs()}
              state={(j) => j.state}
              running={(j) => j.state === "running"}
              connection={(j) =>
                theme() === "Blood"
                  ? j.state === "waiting"
                    ? "dashed"
                    : ""
                  : edgeState(j.state === "running" ? "executing" : j.state)
              }
              stageDuration={(first) => spanText(duration()?.stages.find((s) => s.first === first))}
              jobDuration={(id) => spanText(duration()?.jobs?.find((j) => j.job === id))}
              nodeLabel={(j) => label(j.state)}
              needs={(entry) => entry.needs}
              current={selected()}
              buttons={buttons}
              close={close}
              pick={pick}
            />
          )}
        </Show>
        <Show when={selected() && !picked()}>
          <p role="status">This job is not available in the current check.</p>
        </Show>
        <Show keyed when={picked()}>
          {(job) => (
            <section class="inspector" tabindex="-1">
              <div class="bar">
                <h2>{job.label}</h2>
                <Badge state={job.state} />
                <button class="plain dismiss" aria-label="Close job" onClick={close}>
                  <Icon name="close" />
                </button>
              </div>
              <div class="page live-output">
                <Show when={reason()}>
                  {(text) => <p>{text()}{job.state === "reused" ? " This job did not run here." : ""}</p>}
                </Show>
                <For
                  each={[
                    job.status.previous,
                    job.status.state === "finished" ? job.status.attempt : null,
                  ].filter((id): id is string => !!id)}
                  keyed={(id) => id}
                  fallback={
                    <Show when={job.state !== "reused"}>
                      <p>
                        {job.state === "blocked"
                          ? "Blocked by an earlier job."
                          : !p.viewer
                            ? "Status only"
                            : "No completed attempts."}
                      </p>
                    </Show>
                  }
                >
                  {(id, i) => (
                    <section>
                      <strong title={id()}>Attempt {i() + 1}</strong>
                      <Show when={p.viewer && job.access === "inspection"} fallback={<p>Status only</p>}>
                        <Evidence
                          source={p.source}
                          signal={p.signal}
                          run={p.tip.run}
                          tip={p.tip}
                          org={p.viewer!.organizations[0]!.id}
                          job={job.id}
                          attempt={id()}
                        />
                      </Show>
                    </section>
                  )}
                </For>
              </div>
            </section>
          )}
        </Show>
      </Show>
    </div>
  )
}

// Disposable unchanged-output test.
