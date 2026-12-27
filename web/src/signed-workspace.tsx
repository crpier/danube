import { PageInk, InkMotion } from "./blood-ink"
import { ThemeButton } from "./theme"
import { createSignal, For, onSettled, Show } from "solid-js"
import { Retry, save } from "./signed-actions"
import { committedPage } from "./logs"
import {
  activity,
  linkedCheck,
  matchesLink,
  latestJobs,
  type LatestJobs,
  validateActivity,
  type Activity,
  report,
  signedCheck,
  type SignedCheck,
} from "./validation-values"
import type { Session } from "./contracts"
import type { Source } from "./feed"
import { reader, type Registration } from "./history"
import { DanubeMark, label } from "./ui"

// A listing does not grant run history. An exact verdict does not grant
// discovery. Mount only the signed view, without the global activity feed.
export function SignedWorkspace(p: {
  source: Source
  viewer: Session
  signal: AbortSignal
  reset: () => void
}) {
  const linked = linkedCheck(location.hash)
  const [rows, setRows] = createSignal<Registration[]>()
  const [branches, setBranches] = createSignal<Activity>()
  const [check, setCheck] = createSignal<SignedCheck>()
  const [message, setMessage] = createSignal("Loading…")
  const [receipt, setReceipt] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const directory = reader(p.source, p.viewer, p.signal, p.reset)
  onSettled(() => {
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      if (p.viewer.signedView === "directory") {
        await directory.load({ kind: "directory", scope: { mine: false } }, (value) => {
          if (typeof value !== "string" && value.kind === "directory") setRows(value.registrations)
          else {
            setRows(undefined)
            setMessage("Directory unavailable")
          }
        })
      } else if (p.viewer.signedView === "branches") {
        try {
          const view = activity.parse(await p.source.signedCheck?.(p.signal))
          validateActivity(
            view,
            { follow: p.viewer.follow, organization: { name: p.viewer.organizations[0]!.id } },
            branches(),
          )
          if (!p.signal.aborted) setBranches(view)
        } catch {
          setBranches(undefined)
          setMessage("Branch results unavailable")
        }
      } else {
        try {
          const view = signedCheck.parse(await p.source.signedCheck?.(p.signal))
          if (!p.signal.aborted) setCheck(view)
        } catch {
          setReceipt(false)
          setCheck(undefined)
          setMessage("Check unavailable")
        }
      }
      if (!p.signal.aborted) timer = setTimeout(refresh, 5000)
    }
    void refresh()
    return () => {
      clearTimeout(timer)
      directory.cancel()
    }
  })
  return (
    <main class="page signed-workspace">
      <PageInk />
      <InkMotion />
      <ThemeButton />
      <strong class="wordmark">
        <DanubeMark width={28} /> Danube
      </strong>
      <p>
        {p.viewer.actorId} ·{" "}
        {p.viewer.signedView === "directory"
          ? "Directory access only"
          : p.viewer.signedView === "branches"
            ? "Following branches"
            : "Selected check"}
      </p>
      <button class="button" onClick={() => void p.source.signOut(p.signal).catch(() => setFailed(true))}>
        Sign out
      </button>
      <Show when={p.source.githubLogin?.() && p.source.revokeGithubSessions}>
        <details class="github-account">
          <summary>Account &amp; sessions</summary>
          <p>Signed in with GitHub as {p.viewer.actorId}. Signing out here doesn’t sign you out of GitHub.</p>
          <button class="button" onClick={() => {
            if (confirm("Sign out of all Danube sessions started with GitHub, including this one?"))
              void p.source.revokeGithubSessions?.(p.signal).catch(() => setFailed(true))
          }}>Sign out on all devices</button>
        </details>
      </Show>
      <Show when={failed()}>
        <p role="alert">Sign-out failed. Try again.</p>
      </Show>
      <Show when={!rows() && !check() && !branches()}>
        <p>{message()}</p>
      </Show>
      <Show when={linked && (rows() || (check() && !matchesLink(linked, check()!.verdict.subject)))}>
        <p role="status">This session shows a different selection. Sign out to request the linked check.</p>
      </Show>
      <Show when={branches()}>
        {(view) => <BranchList view={view()} viewer={p.viewer} source={p.source} signal={p.signal} />}
      </Show>
      <Show when={rows()}>
        <h1>Pipelines</h1>
        <For
          each={rows()}
          keyed={(r) => `${r.orgId}/${r.pipelineId}`}
          fallback={<p>No accessible pipelines.</p>}
        >
          {(r) => (
            <p class="listed-pipeline">
              {r().orgId} / {r().name}
            </p>
          )}
        </For>
      </Show>
      <Show when={receipt()}>
        <p role="status">Retry reserved on the original inputs.</p>
      </Show>
      <Show when={check()}>
        {(c) => (
          <>
            <h1>
              {c().verdict.subject.registration} · {label(c().verdict.state)}
            </h1>
            <p>
              Commit <code>{c().verdict.subject.commit}</code>
            </p>
            <Show when={c().verdict.run}>
              {(run) => (
                <p>
                  Run <code>{run()}</code>
                </p>
              )}
            </Show>
            <Show when={c().status}>
              {(job) => (
                <section>
                  <p class="signed-job">
                    {job().job} · {label(job().outcome ?? job().state)}
                  </p>
                  <For
                    each={[job().previous, job().state === "finished" ? job().attempt : null].filter(
                      (v): v is string => !!v,
                    )}
                    keyed={(id) => id}
                  >
                    {(attempt, index) => (
                      <section>
                        <h2>Attempt {index() + 1}</h2>
                        <code>{attempt()}</code>
                        <Show when={c().access === "inspection" || c().access === "detailed_inspection"}>
                          <Evidence
                            source={p.source}
                            signal={p.signal}
                            run={job().run}
                            job={job().job}
                            attempt={attempt()}
                            org={p.viewer.organizations[0]!.id}
                          />
                        </Show>
                      </section>
                    )}
                  </For>
                  <Show
                    when={
                      job().state === "awaiting_retry" &&
                      (c().access === "status" || c().invited_retry) &&
                      !receipt()
                    }
                  >
                    <Retry
                      source={p.source}
                      signal={p.signal}
                      viewer={p.viewer}
                      view={c()}
                      done={() => setReceipt(true)}
                    />
                  </Show>
                </section>
              )}
            </Show>
          </>
        )}
      </Show>
    </main>
  )
}

function Evidence(p: {
  source: Source
  signal: AbortSignal
  run: string
  job: string
  attempt: string
  tip?: Tip
  org: string
}) {
  const [results, setResults] = createSignal<string>()
  const [logs, setLogs] = createSignal<string>()
  const [earlier, setEarlier] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  async function load(kind: "tests" | "logs", before?: string) {
    setBusy(true)
    const { run, job, attempt, org } = p
    const query = (read: unknown) =>
      p.source.signedEvidence?.(p.tip ? { subject: p.tip.subject, job, read } : read, p.signal)
    try {
      if (kind === "tests") {
        const tests = report.parse(await query({ kind, run, attempt }))
        setResults(
          [
            `Coverage: ${tests.coverage}`,
            ...tests.cases.map(
              (row) => `${row.name}: ${row.result}${row.message ? " — " + row.message : ""}`,
            ),
          ].join("\n"),
        )
      } else {
        const position = before ? { kind: "before", record: before } : { kind: "tail" }
        const value = await query({ kind, window: { run, job, attempt, position, text: "" } })
        const page = committedPage(value, {
          org,
          run,
          job,
          attempt,
          service: null,
          ...(before ? { before } : { tail: true }),
        })
        setEarlier(page.earlier ? page.records[0]?.id : undefined)
        setLogs(page.records.map((row) => `${row.stream}: ${row.text}`).join("\n") || "No saved output")
      }
    } catch {
      if (kind === "logs") {
        setEarlier(undefined)
        setLogs("Logs unavailable")
      } else setResults("Report unavailable")
    } finally {
      setBusy(false)
    }
  }
  return (
    <section>
      <p>
        <button class="button" disabled={busy()} onClick={() => void load("tests")}>
          Test report
        </button>{" "}
        <button class="button" disabled={busy()} onClick={() => void load("logs")}>
          Attempt logs
        </button>{" "}
        <Show when={earlier()}>
          <button class="button" disabled={busy()} onClick={() => void load("logs", earlier())}>
            Earlier logs
          </button>
        </Show>
      </p>
      <Show when={results()}>
        <pre>{results()}</pre>
      </Show>
      <Show when={logs()}>
        <pre>{logs()}</pre>
      </Show>
    </section>
  )
}

// Freeze the selected verdict when opening a result. Incoming commits update
// the listing, never the commit selected for a separate diagnostic request.
type Tip = NonNullable<Activity["branches"][number]["latest"]>
function BranchList(p: { view: Activity; viewer: Session; source: Source; signal: AbortSignal }) {
  const linked = linkedCheck(location.hash)
  const initial =
    linked && p.view.branches.find((b) => b.latest && matchesLink(linked, b.latest.subject))?.latest
  const [selected, select] = createSignal<Tip | undefined>(initial ?? undefined)
  const current = (run: Tip) =>
    p.view.branches.find(
      (b) =>
        b.latest?.run === run.run &&
        b.latest.subject.commit === run.subject.commit &&
        b.validator.registration === run.subject.registration &&
        b.validator.activation === run.subject.activation,
    )?.latest
  const org = () => p.view.directory.organization
  return (
    <section>
      <h1>{org().name} · Pipelines</h1>
      <Show when={linked && !initial}>
        <p role="status">The linked check is not among your current branch results.</p>
      </Show>
      <p>Latest admitted checks · refreshes every five seconds</p>
      <For each={p.view.directory.registrations} keyed={(v) => v.registration}>
        {(v) => {
          const branch = () =>
            p.view.branches.find(
              (b) =>
                b.validator.registration === v().registration && b.validator.activation === v().activation,
            )
          return (
            <p class="listed-pipeline">
              {v().registration}{" "}
              <Show when={branch()?.latest} fallback={branch() ? "No check yet" : "Directory only"}>
                {(latest) => (
                  <button class="button" onClick={() => select(latest())}>
                    {label(latest().state)} · {latest().subject.commit.slice(0, 12)}
                  </button>
                )}
              </Show>
            </p>
          )
        }}
      </For>
      <Show when={selected()}>
        {(run) => (
          <section>
            <h2>
              {run().subject.registration} · {label(run().state)} when opened
            </h2>
            <p>
              Commit <code>{run().subject.commit}</code>
              <br />
              Run <code>{run().run}</code>
            </p>
            <Show
              when={p.viewer.inspectLatest}
              fallback={<p>For diagnostics, save this commit and sign in with job access.</p>}
            >
              <For
                each={current(run()) ? [current(run())!] : []}
                keyed={(tip) => `${tip.run}/${tip.revision}`}
                fallback={
                  <p>
                    The branch has moved. This result is pinned, but its jobs are no longer available through
                    latest access.
                  </p>
                }
              >
                {(tip) => <LatestJobList source={p.source} signal={p.signal} org={org().name} tip={tip()} />}
              </For>
              <p>For historical evidence or an invited retry, use a separately signed check selection.</p>
            </Show>
            <button
              class="button"
              onClick={() =>
                save("check.json", {
                  person: p.viewer.actorId,
                  organization: org(),
                  installation: { id: p.viewer.installationId },
                  browser: location.origin,
                  check: run().subject,
                })
              }
            >
              Save check selection
            </button>{" "}
            <button class="button" onClick={() => select(undefined)}>
              Close result
            </button>
          </section>
        )}
      </Show>
    </section>
  )
}

function LatestJobList(p: { source: Source; signal: AbortSignal; org: string; tip: Tip }) {
  const [page, setPage] = createSignal<LatestJobs>()
  const [message, setMessage] = createSignal("Loading jobs…")
  onSettled(() => {
    const request = new AbortController()
    const signal = AbortSignal.any([request.signal, p.signal])
    const { run, subject } = p.tip
    void (async () => {
      try {
        const result = latestJobs.parse(
          await p.source.signedEvidence?.({ subject, job: "", read: { kind: "jobs", run } }, signal),
        )
        if (result.run !== run) throw Error("Unexpected run")
        if (!signal.aborted) setPage(result)
      } catch {
        if (!signal.aborted) setMessage("Jobs unavailable. Reopen the current branch result.")
      }
    })()
    return () => request.abort()
  })
  return (
    <section>
      <h2>Jobs</h2>
      <Show when={page()} fallback={<p>{message()}</p>}>
        {(value) => (
          <For
            each={value().jobs}
            keyed={(item) => item.status.job}
            fallback={<p>No jobs shared for this run.</p>}
          >
            {(item) => {
              const job = () => item().status
              return (
                <section>
                  <h3 class="signed-job">
                    {job().job} · {label(job().outcome ?? job().state)}
                  </h3>
                  <For
                    each={[job().previous, job().state === "finished" ? job().attempt : null].filter(
                      (id): id is string => !!id,
                    )}
                    keyed={(id) => id}
                  >
                    {(id, i) => (
                      <section>
                        <p>
                          Attempt {i() + 1} · <code>{id()}</code>
                        </p>
                        <Show when={item().access === "inspection"}>
                          <Evidence
                            source={p.source}
                            signal={p.signal}
                            run={p.tip.run}
                            tip={p.tip}
                            org={p.org}
                            job={job().job}
                            attempt={id()}
                          />
                        </Show>
                      </section>
                    )}
                  </For>
                </section>
              )
            }}
          </For>
        )}
      </Show>
    </section>
  )
}
