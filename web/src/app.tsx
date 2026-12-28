import { DashboardPending, LiveDashboard } from "./live-dashboard"
import { PageInk, InkMotion } from "./blood-ink"
import { InkMasks } from "./blood-marks"
import { ThemeButton } from "./theme"
import { createRouter, defineRoute, useLocation } from "@solidjs/router"
import { createEffect, createMemo, createSignal, For, onSettled, Show, useContext } from "solid-js"
import type { JSX } from "@solidjs/web"
import { problem, session, type Pipeline, type Session, type Visible } from "./contracts"
import type { Source } from "./feed"
import { clock, createWorkspace, Workspace } from "./workspace"
import { Run } from "./run"
import { QueuePage } from "./execution"
import { DeliveryPage, deliveryPath } from "./delivery-page"
import { Repositories, ServerDetails, ServerTabs } from "./resource-page"
import { Artifacts } from "./artifact-page"
import { AdminPage } from "./admin-page"
import { runPath } from "./run-path"
import { SignedLogin } from "./signed-actions"
import { SignedWorkspace } from "./signed-workspace"
import { HistoryPage } from "./history-page"
import { Badge, DanubeMark, Dot, Icon, label, Unavailable } from "./ui"
import "./style.css"
import "./history.css"

const Router = createRouter({
  routes: [
    { path: "/", component: () => <HistoryPage /> },
    { path: "/repositories", component: Repositories },
    { path: "/artifacts", component: Artifacts },
    defineRoute({
      path: "/account/:section",
      component: (p) => <AdminPage kind="account" section={p.params.section} />,
    }),
    defineRoute({
      path: "/administration/:section?",
      component: (p) => <AdminPage kind="administration" section={p.params.section} />,
    }),
    defineRoute({
      path: "/orgs/:org/access/:section?/:id?",
      component: (p) => (
        <AdminPage kind="access" org={p.params.org} section={p.params.section} id={p.params.id} />
      ),
    }),
    defineRoute({
      path: "/orgs/:org/environments/:section?",
      component: (p) => <AdminPage kind="environments" org={p.params.org} section={p.params.section} />,
    }),
    defineRoute({
      path: "/orgs/:org/credentials/:binding?",
      component: (p) => <AdminPage kind="credentials" org={p.params.org} id={p.params.binding} />,
    }),
    defineRoute({
      path: "/orgs/:org/repositories/:repo",
      component: (p) => <Repositories org={p.params.org} id={p.params.repo} />,
    }),
    defineRoute({
      path: "/orgs/:org/artifacts/:receipt",
      component: (p) => <Artifacts org={p.params.org} id={p.params.receipt} />,
    }),
    { path: "/approvals", component: () => <DeliveryPage kind="approval" /> },
    { path: "/releases", component: () => <DeliveryPage kind="release" /> },
    defineRoute({
      path: "/orgs/:org/approvals/:approval",
      component: (p) => (
        <Show keyed when={`${p.params.org}/${p.params.approval}`}>
          {(_key) => <DeliveryPage kind="approval" org={p.params.org} id={p.params.approval} />}
        </Show>
      ),
    }),
    defineRoute({
      path: "/orgs/:org/releases/:release",
      component: (p) => (
        <Show keyed when={`${p.params.org}/${p.params.release}`}>
          {(_key) => <DeliveryPage kind="release" org={p.params.org} id={p.params.release} />}
        </Show>
      ),
    }),
    defineRoute({
      path: "/orgs/:org/pipelines/:pipeline",
      component: (p) => (
        <Show keyed when={JSON.stringify([p.params.org, p.params.pipeline])}>
          {(_key) => <HistoryPage org={p.params.org} pipeline={p.params.pipeline} />}
        </Show>
      ),
    }),
    defineRoute({
      path: "/orgs/:org/pipelines/:pipeline/:section",
      component: (p) => (
        <Show keyed when={JSON.stringify([p.params.org, p.params.pipeline, p.params.section])}>
          {(_key) => (
            <HistoryPage org={p.params.org} pipeline={p.params.pipeline} section={p.params.section} />
          )}
        </Show>
      ),
    }),
    defineRoute({
      path: "/orgs/:org/runs/:run",
      children: [
        { path: "/", component: () => null },
        { path: "/jobs/:job/attempts/:attempt", component: () => null },
        { path: "/jobs/:job/attempts/:attempt/:section", component: () => null },
        { path: "/jobs/:job/attempts/:attempt/:section/:record", component: () => null },
        { path: "/jobs/:job/attempts/:attempt/services/:service/logs/:record?", component: () => null },
      ],
      component: (p) => (
        <Show keyed when={JSON.stringify([p.params.org, p.params.run])}>
          {(_key) => <Run org={p.params.org} id={p.params.run} />}
        </Show>
      ),
    }),
    { path: "/server/workers", component: () => <Server tab="workers" /> },
    { path: "/server/reservations", component: () => <Server tab="reservations" /> },
    { path: "/server/health", component: () => <Server tab="health" /> },
    { path: "/server/queue", component: QueuePage },
    { path: "*404", component: Unavailable },
  ],
})
const runUrl = (pipeline: Pipeline, run: Visible) => Router.paths.orgs(pipeline.orgId).runs(run.id)
export function pipelineUrl(org: string, pipeline: string, section?: string): string {
  const path = Router.paths.orgs(org).pipelines(pipeline)
  return section ? `${path}/${section}` : String(path)
}
export function historyRunUrl(row: { orgId: string; id: string }): string {
  return String(Router.paths.orgs(row.orgId).runs(row.id))
}
function Server(p: { tab: "workers" | "reservations" | "health" }) {
  const w = useContext(Workspace)
  return (
    <Show
      when={w.server()}
      fallback={<Unavailable status={w.activity().view ? "Unavailable" : w.activity().status} />}
    >
      {(server) => (
        <section class="page">
          <div class="title">
            <h1>Server status</h1>
            <Badge state={server().health} />
          </div>
          <ServerTabs />
          <div class="metrics">
            <article>
              <Icon name="server" />
              <h2>Workers online</h2>
              <strong>
                {server().workersOnline} / {server().workersEnrolled}
              </strong>
            </article>
            <article>
              <Icon name="clock" />
              <h2>Queued jobs</h2>
              <strong>{server().queuedJobs}</strong>
            </article>
          </div>
          <ServerDetails tab={p.tab} />
        </section>
      )}
    </Show>
  )
}

function Sidebar(p: { close: () => void }) {
  const w = useContext(Workspace)
  const location = useLocation()
  const filtered = createMemo(() => {
    const q = w.filter().trim().toLowerCase()
    return w
      .rows()
      .filter((row) =>
        [row.name, row.project, ...row.visibleRuns.map((r) => `#${r.number}`)]
          .join(" ")
          .toLowerCase()
          .includes(q),
      )
  })
  const projects = createMemo(() => [...new Set(filtered().map((row) => `${row.orgId}/${row.projectId}`))])
  const projectRows = (project: string) =>
    filtered().filter((row) => `${row.orgId}/${row.projectId}` === project)
  function state(row: Pipeline, run: Visible) {
    const detail = w.selected()
    if (
      w.detail().status === "Live" &&
      detail?.row?.id === row.id &&
      detail.run.id === run.id &&
      w.view()?.stages
    )
      return detail.stage
    return run.reason ?? run.conclusion ?? run.state
  }
  return (
    <aside
      onClick={(e) => {
        if ((e.target as Element).closest("a")) p.close()
      }}
    >
      <div class="brand">
        <a href="/" aria-label="Danube home">
          <DanubeMark width={32} />
          Danube
        </a>
        <button class="plain mobile" aria-label="Close navigation" onClick={p.close}>
          <Icon name="close" />
        </button>
      </div>
      <a class="home" href="/">
        <Icon name="overview" />
        Overview
      </a>
      <Show when={w.deliveryIndex()}>
        {(items) => (
          <>
            <a
              class="home"
              href={items().length === 1 ? deliveryPath("approval", items()[0]!) : "/approvals"}
            >
              <Icon name="approval" />
              Approvals
              <Show when={items().filter((i) => i.canReview).length}>{(n) => <b>{n()}</b>}</Show>
            </a>
            <a class="home" href={items().length === 1 ? deliveryPath("release", items()[0]!) : "/releases"}>
              <Icon name="package" />
              Releases
              <Show when={items().filter((i) => i.needsRecovery).length}>{(n) => <b>{n()}</b>}</Show>
            </a>
          </>
        )}
      </Show>
      <Show when={w.viewer.resources?.includes("projects")}>
        <a class="home" href="/repositories">
          <Icon name="branch" />
          Repositories
        </a>
      </Show>
      <Show when={w.viewer.resources?.includes("artifacts")}>
        <a class="home" href="/artifacts">
          <Icon name="folder" />
          Artifacts
        </a>
      </Show>
      <div class="filter">
        <h2>
          Pipelines{" "}
          <span>
            {w.activity().view?.next ? `${w.rows().length} of ` : ""}
            {w.totals()?.pipelines}
          </span>
        </h2>
        <label>
          <Icon name="search" />
          <input
            type="search"
            aria-label="Filter pipelines"
            placeholder={w.activity().view?.next ? "Filter loaded pipelines" : "Filter pipelines"}
            value={w.filter()}
            onInput={(e) => w.setFilter(e.currentTarget.value)}
          />
        </label>
      </div>
      <nav aria-label="Pipelines">
        <For
          each={projects()}
          fallback={
            <p>
              {w.filter()
                ? "No matching pipelines"
                : w.totals()
                  ? "No accessible pipelines"
                  : w.activity().status}
            </p>
          }
        >
          {(project) => (
            <details open>
              <summary>
                <Icon name="right" />
                <Icon name="folder" />
                {projectRows(project)[0]?.project}
              </summary>
              <For each={projectRows(project)} keyed={(r) => r.id}>
                {(row) => {
                  const [expanded, toggle] = createSignal(true)
                  return (
                    <div class="tree">
                      <div class="tree-line">
                        <Show when={row().visibleRuns.length}>
                          <button
                            aria-expanded={expanded() ? "true" : "false"}
                            aria-label={`Toggle ${row().name} runs`}
                            onClick={() => toggle(!expanded())}
                          >
                            <Icon name="right" />
                          </button>
                        </Show>
                        <a
                          href={pipelineUrl(row().orgId, row().id)}
                          title={!row().latest && !row().activeRuns ? "Never run" : undefined}
                        >
                          {row().name}
                        </a>
                        <Show when={w.activity().view?.window.pinned.includes(row().id)}>
                          <span title="Pinned">
                            <Icon name="pin" />
                            <span class="sr">Pinned</span>
                          </span>
                        </Show>
                        <Show when={row().activeRuns}>{(count) => <b>{count()}</b>}</Show>
                      </div>
                      <Show when={expanded()}>
                        <For each={row().visibleRuns} keyed={(r) => r.id}>
                          {(run) => (
                            <a class="leaf" href={runUrl(row(), run())}>
                              <Dot state={state(row(), run())} />#{run().number}
                              <span>{label(state(row(), run()))}</span>
                            </a>
                          )}
                        </For>
                      </Show>
                    </div>
                  )
                }}
              </For>
            </details>
          )}
        </For>
      </nav>
      <Show when={w.viewer.resources?.includes("administration")}>
        <a
          class="home"
          href="/administration"
          data-area={
            /^\/(administration|orgs\/[^/]+\/(access|credentials|environments))(\/|$)/.test(location.pathname)
              ? "current"
              : undefined
          }
        >
          <Icon name="settings" />
          Administration
        </a>
      </Show>
      <Show when={w.server()}>
        {(s) => (
          <a href="/server/workers" class="server">
            <Icon name="server" />
            <div>
              Server status
              <small>
                {s().workersOnline} of {s().workersEnrolled} workers online
              </small>
            </div>
            <Dot state={s().health} />
          </a>
        )}
      </Show>
    </aside>
  )
}
function Shell(p: { children: JSX.Element; tools: JSX.Element }) {
  const w = useContext(Workspace)
  const location = useLocation()
  const ambient = () => !/^\/orgs\/[^/]+\/runs\//.test(location.pathname)
  const registration = createMemo(() =>
    w.rows().find((row) => {
      const url = pipelineUrl(row.orgId, row.id)
      return location.pathname === url || location.pathname.startsWith(`${url}/`)
    }),
  )
  const media = matchMedia("(max-width: 860px)")
  const [mobile, setMobile] = createSignal(media.matches)
  const [open, setOpen] = createSignal(false)
  const drawer = () => mobile() && open()
  let main!: HTMLElement, dialog!: HTMLDialogElement
  function close() {
    if (!open()) return
    setOpen(false)
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(".menu")?.focus())
  }
  onSettled(() => {
    const resize = () => {
      setOpen(false)
      setMobile(media.matches)
    }
    const key = (e: KeyboardEvent) => {
      if (!open()) return
      if (e.key === "Escape") close()
      if (e.key === "Tab") {
        const items = Array.from(
          document.querySelectorAll<HTMLElement>("aside :is(button,input,summary,a)"),
        ).filter((n) => n.getClientRects().length)
        const edge = e.shiftKey ? items[0] : items.at(-1)
        if (edge === document.activeElement) {
          e.preventDefault()
          ;(e.shiftKey ? items.at(-1) : items[0])?.focus()
        }
      }
    }
    media.addEventListener("change", resize)
    document.addEventListener("keydown", key)
    return () => {
      media.removeEventListener("change", resize)
      document.removeEventListener("keydown", key)
    }
  })
  createEffect(
    () => location.pathname,
    (path, prev) => {
      if (prev !== undefined) {
        setOpen(false)
        if (runPath(path) === runPath(prev)) return
        main.scrollTop = 0
        main.focus({ preventScroll: true })
      }
    },
  )
  const stale = () => w.activity().status === "Stale"
  const selected = () => w.selected()
  const runStatus = () => w.detail().status
  const polling = () => w.activity().transport === "Polling" || w.detail().transport === "Polling"
  return (
    <div class={`app ${drawer() ? "open" : ""}`}>
      <button class="skip" inert={drawer()} onClick={() => main.focus()}>
        Skip to main content
      </button>
      <Show when={drawer()}>
        <div class="shade" onClick={close} />
      </Show>
      <InkMasks />
      <Sidebar close={close} />
      <div class="body" inert={drawer()}>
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
            <a href="/" aria-label="Overview">
              <DanubeMark width={25} />
              Overview
            </a>
            <Show when={selected()?.row ?? registration()}>
              {(r) => (
                <>
                  <Icon name="right" />
                  {r().project}
                  <Icon name="right" />
                  <a href={pipelineUrl(r().orgId, r().id)}>{r().name}</a>
                </>
              )}
            </Show>
            <Show when={w.view()}>
              {(v) => (
                <>
                  <Icon name="right" />#{v().number}
                </>
              )}
            </Show>
            <Show when={location.pathname.startsWith("/server/")}>
              <Icon name="right" />
              Server status
            </Show>
            <Show when={location.pathname.includes("/approvals")}>
              <Icon name="right" />
              Approvals
            </Show>
            <Show when={location.pathname.includes("/releases")}>
              <Icon name="right" />
              Releases
            </Show>
            <Show when={location.pathname.includes("/repositories")}>
              <Icon name="right" />
              Repositories
            </Show>
            <Show when={location.pathname.includes("/artifacts")}>
              <Icon name="right" />
              Artifacts
            </Show>
          </div>
          {p.tools}
          <button
            class={`plain feed-status${stale() || polling() ? " stale" : ""}`}
            title="Live updates"
            aria-haspopup="dialog"
            onClick={() => dialog.showModal()}
          >
            <Icon name="pulse" />
            <span class="sr">
              <Show when={!polling()} fallback="Polling · Feed status">
                Activity {w.activity().status.toLowerCase()}
                <Show when={w.view()}> · Run {runStatus().toLowerCase()}</Show>
              </Show>
            </span>
          </button>
          <Show when={w.viewer.resources?.includes("account")}>
            <a class="plain" href="/account/notifications" aria-label="Notifications" title="Notifications">
              <Icon name="bell" />
            </a>
            <a class="plain" href="/account/sessions" aria-label="My account" title="My account">
              <Icon name="user" />
            </a>
          </Show>
          <Show when={ambient()}>
            <InkMotion />
          </Show>
          <ThemeButton />
        </header>
        <div role="status">
          <Show when={w.activity().gap || w.detail().gap}>
            <div class="notice">
              Live updates missed · Refreshing the snapshot. Check history for intervening changes.
            </div>
          </Show>
          <Show when={stale() || w.activity().status === "Disconnected"}>
            <div class="notice">
              Activity {w.activity().status.toLowerCase()} ·{" "}
              {w.activity().confirmed
                ? `Last verified ${clock(w.activity().confirmed!)} UTC`
                : "Waiting for a connection"}
              <button onClick={w.reload}>Refresh</button>
            </div>
          </Show>
          <Show when={runStatus() === "Stale" || runStatus() === "Disconnected" || selected()?.mismatch}>
            <div class="notice">
              {runStatus() === "Stale"
                ? "Run detail is stale"
                : runStatus() === "Disconnected"
                  ? "Run detail disconnected · decisions paused"
                  : "Updating run status…"}
            </div>
          </Show>
        </div>
        <main
          ref={(n) => {
            main = n
          }}
          tabindex="-1"
        >
          <Show when={ambient()}>
            <PageInk path={location.pathname} />
          </Show>
          {p.children}
        </main>
      </div>
      <dialog
        ref={(n) => {
          dialog = n
        }}
        aria-label="Live updates"
      >
        <div class="title">
          <h2>Live updates</h2>
          <button class="plain dismiss" aria-label="Close" onClick={() => dialog.close()}>
            <Icon name="close" />
          </button>
        </div>
        <p>Signed in as {w.viewer.actorId}</p>
        <Show when={w.totals()}>
          {(t) => (
            <p class="feed-totals">
              {t().activeRuns} active runs
              <Show when={t().queuedJobs !== undefined}> · {t().queuedJobs} queued</Show>
            </p>
          )}
        </Show>
        <p>
          Activity · {w.activity().status} {w.activity().transport}{" "}
          {w.activity().confirmed ? `· ${clock(w.activity().confirmed!)} UTC` : ""}
        </p>
        <Show when={w.view()}>
          <p>
            Run · {runStatus()} {w.detail().transport}{" "}
            {w.detail().confirmed ? `· ${clock(w.detail().confirmed!)} UTC` : ""}
          </p>
        </Show>
      </dialog>
    </div>
  )
}
type AppProps = { source: Source; tools?: () => JSX.Element }
export function App(p: AppProps) {
  const [access, set] = createSignal<Session | string>("Loading")
  const dashboardRoute = () => !["#signin", "#github-return", "#github-denied"].includes(location.hash)
  const [connecting, setConnecting] = createSignal(false)
  const [expired, setExpired] = createSignal(false)
  const [landing, setLanding] = createSignal(dashboardRoute())
  const opening = () =>
    !p.tools && access() === "Loading" && (dashboardRoute() || location.hash === "#github-return")
  const board = () => access() === "Sign in required" && landing() && p.source.publicEnabled?.()
  let lifetime = new AbortController()
  const root = new AbortController()
  async function reset() {
    lifetime.abort()
    lifetime = new AbortController()
    const { signal } = lifetime
    set("Loading")
    try {
      const raw = await p.source.session(signal)
      if (signal.aborted) return
      const error = problem.safeParse(raw)
      if (!error.success && ["#github-return", "#github-denied"].includes(location.hash))
        history.replaceState(null, "", "/")
      set(error.success && error.data.status === 401 ? "Sign in required" : session.parse(raw))
    } catch {
      if (!signal.aborted) set("Session unavailable")
    }
  }
  onSettled(() => {
    window.addEventListener(
      "hashchange",
      () => {
        setConnecting(false)
        setLanding(dashboardRoute())
      },
      {
        signal: root.signal,
      },
    )
    p.source.onReset(root.signal, (reason) => {
      const current = access()
      if (typeof current !== "string" && current.signedView === "branches" && p.source.githubLogin?.()) {
        setExpired(reason !== "logout")
        if (reason === "logout") {
          history.replaceState(null, "", "#signin")
          setLanding(false)
        }
      }
      void reset()
    })
    void reset()
    return () => {
      root.abort()
      lifetime.abort()
    }
  })
  const viewer = () => {
    const v = access()
    return typeof v === "string" ? undefined : v
  }
  return (
    <Show
      keyed
      when={viewer()}
      fallback={
        <Show
          when={!board() && !opening()}
          fallback={
            <Show when={!opening()} fallback={<DashboardPending />}>
              <LiveDashboard source={p.source} signal={lifetime.signal} expired={expired()} />
            </Show>
          }
        >
          <main
            class={
              (access() === "Sign in required" && p.source.githubLogin?.()) || access() === "Loading"
                ? "page provider-page"
                : "page"
            }
          >
            <PageInk />
            <InkMotion />
            <ThemeButton />
            <strong class="wordmark">
              <DanubeMark width={28} /> Danube
            </strong>
            <Show
              when={access() === "Sign in required" && p.source.githubLogin?.()}
              fallback={
                <Show when={access() === "Loading"} fallback={<h1>{String(access())}</h1>}>
                  <section class="github-login" role="status">
                    <DanubeMark width={60} />
                    <h1>Sign in to Danube</h1>
                    <p>Checking session…</p>
                  </section>
                </Show>
              }
            >
              <section class="github-login">
                <DanubeMark width={60} />
                <h1>Sign in to Danube</h1>
                <Show when={location.hash === "#github-denied"}>
                  <p role="alert" style={{ visibility: connecting() ? "hidden" : "visible" }}>
                    GitHub sign-in didn’t finish. Try again with the GitHub account linked to this workspace.
                  </p>
                </Show>
                <Show when={location.hash === "#github-return"}>
                  <p role="alert" style={{ visibility: connecting() ? "hidden" : "visible" }}>
                    Your workspace access couldn’t be confirmed. Ask your operator to check your membership.
                  </p>
                </Show>
                <a
                  class="github-continue"
                  href="/auth/github/start"
                  aria-disabled={connecting() ? "true" : "false"}
                  aria-live="polite"
                  onClick={(e) => {
                    if (connecting()) {
                      e.preventDefault()
                      return
                    }
                    if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) setConnecting(true)
                  }}
                >
                  {connecting() ? "Connecting to GitHub…" : "Continue with GitHub"}
                </a>
                <details>
                  <summary>Use a signing key instead</summary>
                  <SignedLogin source={p.source} signal={lifetime.signal} reset={reset} />
                </details>
              </section>
            </Show>
            <Show
              when={
                !p.tools &&
                access() !== "Loading" &&
                !(access() === "Sign in required" && p.source.githubLogin?.())
              }
            >
              <Show
                when={access() === "Sign in required" && p.source.signedLogin}
                fallback={<p>Verify your session with the installation, then retry.</p>}
              >
                <SignedLogin source={p.source} signal={lifetime.signal} reset={reset} />
              </Show>
              <button class="button" onClick={() => void reset()}>
                Retry session
              </button>
            </Show>
            <Show when={access() === "Sign in required" && p.source.publicEnabled?.()}>
              <a class="public-return" href="#overview">
                Back to Overview
              </a>
            </Show>
            {p.tools?.()}
          </main>
        </Show>
      }
    >
      {(v) => {
        if (v.signedView)
          return <SignedWorkspace source={p.source} viewer={v} signal={lifetime.signal} reset={reset} />
        const workspace = createWorkspace(p.source, v, lifetime.signal, reset)
        return (
          <Workspace value={workspace}>
            <Router>{(route) => <Shell tools={p.tools?.()}>{route.children}</Shell>}</Router>
          </Workspace>
        )
      }}
    </Show>
  )
}
