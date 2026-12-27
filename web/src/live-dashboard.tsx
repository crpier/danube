import { createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { InkMasks } from "./blood-marks"
import { InkMotion, PageInk } from "./blood-ink"
import { ThemeButton, theme } from "./theme"
import { Badge, DanubeMark, Dot, Icon, label } from "./ui"
import { DependencyGraph, layout } from "./run"
import { edgeState } from "./edge-state"
import { linkedCheck, matchesLink, latestJobs, type Activity, type LatestJobs } from "./validation-values"
import type { Session } from "./contracts"
import type { Source } from "./feed"
import { Evidence } from "./signed-evidence"

type Tip = NonNullable<Activity["branches"][number]["latest"]>
type Viewer = { source: Source; signal: AbortSignal; viewer: Session }
const name = (id: string) => id.replace(/^pr-(\d+)-[a-f0-9]{64}$/, "Pull request #$1")
const href = (tip: Tip) =>
  `#check/${tip.subject.registration}/${tip.subject.activation}/${tip.subject.commit}`

// Only the granted branch snapshot is polled. Hash navigation doesn't require
// exposing any additional HTTP routes or a global activity subscription.
export function LiveDashboard(p: Viewer & { view: Activity | undefined; message: string }) {
  const [hash, setHash] = createSignal(location.hash)
  const [filter, setFilter] = createSignal("")
  const [open, setOpen] = createSignal(false)
  const [error, setError] = createSignal(false)
  let main!: HTMLElement, account!: HTMLDialogElement
  const org = () => p.viewer.organizations[0]!.name
  const link = () => linkedCheck(hash())
  const rows = createMemo(
    () =>
      p.view?.directory.registrations.map((v) => {
        const branch = p.view!.branches.find(
          (b) => b.validator.activation === v.activation && b.validator.registration === v.registration,
        )
        return { ...v, tip: branch?.latest, title: name(v.registration), listedOnly: !branch }
      }) ?? [],
  )
  const current = () => rows().find((r) => link() && r.tip && matchesLink(link()!, r.tip.subject))?.tip
  function close() {
    setOpen(false)
    requestAnimationFrame(() => main.focus({ preventScroll: true }))
  }
  onSettled(() => {
    const changed = () => {
      setHash(location.hash)
      main.scrollTop = 0
      close()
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
  return (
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
        <a class="home" href="#overview" data-area={!link() ? "current" : undefined}>
          <Icon name="overview" />
          Overview
        </a>
        <div class="filter">
          <h2>
            Pipelines <span>{rows().length}</span>
          </h2>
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
        </div>
        <nav aria-label="Pipelines">
          <details open>
            <summary>
              <Icon name="right" />
              <Icon name="folder" />
              {org()}
            </summary>
            <For
              each={rows().filter((r) => r.title.toLowerCase().includes(filter().trim().toLowerCase()))}
              keyed={(r) => r.activation}
              fallback={<p>{p.view ? "No matching pipelines" : p.message}</p>}
            >
              {(r) => (
                <div class="tree">
                  <Show
                    when={r().tip}
                    fallback={
                      <div class="leaf" title={r().listedOnly ? "Listed only" : "No check yet"}>
                        {r().title}
                      </div>
                    }
                  >
                    {(tip) => (
                      <a
                        class="leaf"
                        href={href(tip())}
                        data-active={current()?.run === tip().run ? "" : undefined}
                      >
                        <Dot state={tip().state} />
                        {r().title}
                        <span>{tip().subject.commit.slice(0, 7)}</span>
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
            <Icon name="right" />
            {org()}
            <Show when={current()}>
              {(tip) => (
                <>
                  <Icon name="right" />
                  {name(tip().subject.registration)}
                </>
              )}
            </Show>
          </div>
          <span class="plain" title={p.view ? "Checking for updates every five seconds" : p.message}>
            <Icon name="pulse" />
          </span>
          <button
            class="plain"
            aria-label="My account"
            title={p.viewer.actorId}
            onClick={() => account.showModal()}
          >
            <Icon name="user" />
          </button>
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
          <Show when={!current()}>
            <PageInk path="/" />
          </Show>
          <Show
            when={p.view}
            fallback={
              <p class="page" role="status">
                {p.message}
              </p>
            }
          >
            <Show
              when={current()}
              fallback={
                <section class="page browse">
                  <div class="scope">
                    <h1>Overview</h1>
                  </div>
                  <Show when={link()}>
                    <p role="status">This check is not among your current branch results.</p>
                  </Show>
                  <For each={rows().filter((r) => r.tip?.state === "failed")} keyed={(r) => r.activation}>
                    {(r) => (
                      <a class="attention" href={href(r().tip!)}>
                        <Dot state="failed" />
                        <div>
                          <small>
                            {org()} / {r().title}
                          </small>
                          <strong>Latest check failed</strong>
                        </div>
                        <code>{r().tip!.subject.commit.slice(0, 12)}</code>
                        <Icon name="right" />
                      </a>
                    )}
                  </For>
                  <h2>Pipelines</h2>
                  <div class="table directory">
                    <div class="columns">
                      <span>Pipeline</span>
                      <span>Latest check</span>
                      <span>Commit</span>
                      <span>Run</span>
                    </div>
                    <For each={rows()} keyed={(r) => r.activation}>
                      {(r) => (
                        <div class="columns">
                          <Show
                            when={r().tip}
                            fallback={
                              <>
                                <div class="identity">
                                  <Icon name="graph" />
                                  <div>
                                    <small>{org()}</small>
                                    <strong>{r().title}</strong>
                                  </div>
                                </div>
                                <span>{r().listedOnly ? "Directory only" : "No check yet"}</span>
                                <span>—</span>
                                <span>—</span>
                              </>
                            }
                          >
                            {(tip) => (
                              <>
                                <a class="identity" href={href(tip())}>
                                  <Icon name="graph" />
                                  <div>
                                    <small>{org()}</small>
                                    <strong>{r().title}</strong>
                                  </div>
                                </a>
                                <div>
                                  <Badge state={tip().state} />
                                </div>
                                <code title={tip().subject.commit}>{tip().subject.commit.slice(0, 12)}</code>
                                <a class="button" href={href(tip())}>
                                  View run <Icon name="right" />
                                </a>
                              </>
                            )}
                          </Show>
                        </div>
                      )}
                    </For>
                  </div>
                </section>
              }
            >
              {(tip) => (
                <For each={[tip()]} keyed={(t) => `${t.run}/${t.revision}`}>
                  {(t) => <LiveRun viewer={p.viewer} signal={p.signal} source={p.source} tip={t()} />}
                </For>
              )}
            </Show>
          </Show>
        </main>
      </div>
      <dialog
        ref={(el) => {
          account = el
        }}
        aria-label="Account and sessions"
      >
        <div class="title">
          <h2>{p.viewer.actorId}</h2>
          <button class="plain dismiss" aria-label="Close" onClick={() => account.close()}>
            <Icon name="close" />
          </button>
        </div>
        <p>Signed in with GitHub · {org()}</p>
        <button class="button" onClick={() => void p.source.signOut(p.signal).catch(() => setError(true))}>
          Sign out
        </button>{" "}
        <button
          class="button"
          onClick={() => {
            if (confirm("Sign out of all Danube sessions started with GitHub?"))
              void p.source.revokeGithubSessions?.(p.signal).catch(() => setError(true))
          }}
        >
          Sign out on all devices
        </button>
        <Show when={error()}>
          <p role="alert">Sign-out failed. Try again.</p>
        </Show>
      </dialog>
    </div>
  )
}

function LiveRun(p: Viewer & { tip: Tip }) {
  const [page, setPage] = createSignal<LatestJobs>()
  const [message, setMessage] = createSignal("Loading jobs…")
  const [selected, select] = createSignal<string>()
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
            state: item.status.outcome ?? item.status.state,
          },
        ]),
      ),
  )
  const picked = () => jobs().get(selected() ?? "")
  const graph = createMemo(() => page()?.graph && layout(page()!.graph!.stages))
  function pick(id: string) {
    select(id)
    requestAnimationFrame(() => {
      const panel = document.querySelector<HTMLElement>(".live-dashboard .inspector")
      panel?.focus({ preventScroll: true })
      panel?.scrollIntoView({ block: "nearest" })
    })
  }
  function close() {
    buttons.get(selected() ?? "")?.focus()
    select(undefined)
  }
  onSettled(() => {
    const request = new AbortController()
    const signal = AbortSignal.any([p.signal, request.signal])
    const { subject, run } = p.tip
    void (async () => {
      try {
        const value = latestJobs.parse(
          await p.source.signedEvidence?.({ subject, job: "", read: { kind: "jobs", run } }, signal),
        )
        if (value.run !== run) throw Error("Unexpected run")
        if (!signal.aborted) setPage(value)
      } catch {
        if (!signal.aborted) setMessage("Jobs unavailable. Return to Overview to check the latest result.")
      }
    })()
    return () => request.abort()
  })
  return (
    <div
      onKeyDown={(e) => {
        if (e.key === "Escape" && selected()) close()
      }}
    >
      <section class="run-head">
        <div class="title">
          <h1>{name(p.tip.subject.registration)}</h1>
          <Badge state={p.tip.state} />
        </div>
        <div class="meta">
          <Show when={page()?.graph}>
            {(g) => (
              <span>
                <Icon name="branch" />
                {g().branch}
              </span>
            )}
          </Show>
          <code title={p.tip.subject.commit}>{p.tip.subject.commit.slice(0, 12)}</code>
          <span title={p.tip.run}>Run {p.tip.run.slice(0, 8)}</span>
          <Show when={page()}>
            {(data) => (
              <span>
                {data().jobs.filter((j) => j.status.outcome === "succeeded").length} of {data().jobs.length}{" "}
                jobs passed
              </span>
            )}
          </Show>
        </div>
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
              nodeLabel={(j) => label(j.state)}
              needs={(entry) => entry.needs}
              current={selected()}
              buttons={buttons}
              close={close}
              pick={pick}
            />
          )}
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
                <For
                  each={[
                    job.status.previous,
                    job.status.state === "finished" ? job.status.attempt : null,
                  ].filter((id): id is string => !!id)}
                  keyed={(id) => id}
                  fallback={
                    <p>{job.state === "blocked" ? "Blocked by an earlier job." : "No completed attempts."}</p>
                  }
                >
                  {(id, i) => (
                    <section>
                      <strong title={id()}>Attempt {i() + 1}</strong>
                      <Show when={job.access === "inspection"} fallback={<p>Status only</p>}>
                        <Evidence
                          source={p.source}
                          signal={p.signal}
                          run={p.tip.run}
                          tip={p.tip}
                          org={p.viewer.organizations[0]!.id}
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
