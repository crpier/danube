import { jobResult } from "./validation-values"
import { render } from "@solidjs/web"
import { createSignal, For, onSettled, Show } from "solid-js"
import { DanubeMark, label } from "./ui"
import {
  begin,
  activityEnabled,
  diagnose,
  follow,
  followActivity,
  login,
  output,
  readDirectory,
  readSubject,
  reconfirm,
  session,
  signOut,
  tests,
  type Activity,
  type Challenge,
  type Directory,
  type Login,
  type ProcessResult,
  type Report,
  type Session,
  type Snapshot,
} from "./check-session"
import type { LogPage, LogQuery } from "./logs"
import "./check.css"

function Coordinates(p: { request: Login }) {
  const q = () => p.request
  return (
    <dl>
      <dt>Origin</dt>
      <dd>{q().browser}</dd>
      <dt>Installation</dt>
      <dd>
        <code>{q().installation.id}</code>
      </dd>
      <dt>Account</dt>
      <dd>
        {q().organization.name} / {q().person}
      </dd>
      <dt>Job</dt>
      <dd>
        {q().check.registration} / {q().diagnostic.job}
      </dd>
      <dt>Activation</dt>
      <dd>
        <code>{q().check.activation}</code>
      </dd>
      <dt>Commit</dt>
      <dd>
        <code>{q().check.commit}</code>
      </dd>
      <dt>Access</dt>
      <dd>
        {q().diagnostic.access === "detailed_inspection"
          ? "Status, diagnosis, tests and saved logs"
          : "Status, tests and saved logs"}
      </dd>
      <Show when={q().follow}>
        {(rows) => (
          <>
            <dt>Directory</dt>
            <dd>Accessible registrations in {q().organization.name}</dd>
            <dt>Latest checks</dt>
            <dd>
              <For each={rows()}>
                {(v) => (
                  <div>
                    {v.registration} · <code>{v.activation}</code>
                  </div>
                )}
              </For>
            </dd>
          </>
        )}
      </Show>
    </dl>
  )
}

function SignIn(p: { open: (s: Session) => void }) {
  const [request, review] = createSignal<Login>()
  const [packet, set] = createSignal<Challenge>()
  const [error, message] = createSignal("")
  const [busy, wait] = createSignal(false)
  const [sidebar, watch] = createSignal(false)
  const [directory, list] = createSignal<Directory>()
  const [name, selected] = createSignal("")
  const local = new AbortController()
  onSettled(() => () => local.abort())
  async function importDirectory(input: HTMLInputElement) {
    const file = input.files?.[0]
    input.value = ""
    if (busy() || !file) return
    list(undefined)
    wait(true)
    message("")
    try {
      list(await readDirectory(file))
    } catch {
      message("Choose a registration directory from danube checks --directory.")
    } finally {
      wait(false)
    }
  }
  async function importVerdict(input: HTMLInputElement) {
    const file = input.files?.[0]
    const form = input.form
    input.value = ""
    if (busy() || !file || !form) return
    wait(true)
    message("")
    try {
      const subject = await readSubject(file)
      selected(subject.registration)
      for (const [field, value] of Object.entries(subject)) {
        const element = form.elements.namedItem(field)
        if (element instanceof HTMLInputElement) element.value = value
      }
    } catch {
      message("Choose a current branch verdict from danube checks or danube verdict.")
    } finally {
      wait(false)
    }
  }
  function prepare(form: HTMLFormElement) {
    if (busy()) return
    const fields = new FormData(form)
    const data = Object.fromEntries(fields)
    const choices = directory()
    if (sidebar() && choices && choices.organization.name !== data.organization)
      return message("The imported directory belongs to another organization.")
    const additional = fields.getAll("watch")
    const rows = choices?.registrations.filter((v) => additional.includes(v.registration)) ?? []
    const result = login.safeParse({
      person: data.person,
      organization: { name: data.organization },
      browser: location.origin,
      installation: { id: data.installation },
      check: { registration: data.registration, activation: data.activation, commit: data.commit },
      diagnostic: { job: data.job, access: data.diagnosis === "on" ? "detailed_inspection" : "inspection" },
      ...(sidebar() && {
        directory: "registrations",
        follow: [{ registration: data.registration, activation: data.activation }, ...rows],
      }),
    })
    if (!result.success)
      return message(
        "Check the account, job, installation, activation and full commit ID. A watch list must fit the signed request and include at most 50 registrations.",
      )
    message("")
    review(result.data)
  }
  async function download() {
    if (busy() || !request()) return
    wait(true)
    message("")
    set(undefined)
    try {
      const current = await begin(request()!, local.signal)
      if (local.signal.aborted) return
      const link = document.createElement("a")
      link.href = URL.createObjectURL(
        new Blob([JSON.stringify(current) + "\n"], { type: "application/json" }),
      )
      link.download = "challenge.json"
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 5000)
      set(current)
    } catch {
      message("Challenge unavailable. Check your account and reload to check for an existing session.")
    } finally {
      wait(false)
    }
  }
  async function enter(file?: File) {
    if (busy() || !file || !packet()) return
    wait(true)
    try {
      const result = await session(local.signal, { file, packet: packet()! })
      if (result && !local.signal.aborted) p.open(result)
    } catch {
      message("Invalid, expired or refused response. Download a fresh challenge and review it again.")
    } finally {
      wait(false)
    }
  }
  return (
    <>
      <h1>Inspect a job</h1>
      <p>Use your enrolled Danube login key with the CLI. Keep the private key on your computer.</p>
      <form
        hidden={!!request()}
        onSubmit={(e) => {
          e.preventDefault()
          prepare(e.currentTarget)
        }}
        autocomplete="off"
      >
        <label>
          Installation ID
          <input name="installation" required pattern="[a-f0-9]{64}" />
        </label>
        <label>
          Organization
          <input name="organization" required />
        </label>
        <label>
          Person
          <input name="person" required />
        </label>
        <label>
          Fill the next three fields from a CLI verdict (optional)
          <input
            type="file"
            accept=".json"
            disabled={busy()}
            onChange={(e) => void importVerdict(e.currentTarget)}
          />
        </label>
        <label>
          Registration
          <input name="registration" required onInput={(e) => selected(e.currentTarget.value)} />
        </label>
        <label>
          Activation
          <input name="activation" required pattern="[a-f0-9]{64}" />
        </label>
        <label>
          Commit
          <input name="commit" required pattern="[a-f0-9]{40}|[a-f0-9]{64}" />
        </label>
        <label>
          Job
          <input name="job" required maxlength={32} />
        </label>
        <label class="row">
          <input type="checkbox" name="diagnosis" />
          Include exit codes and failure reasons (requires diagnosis permission)
        </label>
        <Show when={activityEnabled}>
          <label class="row">
            <input
              type="checkbox"
              checked={sidebar()}
              disabled={busy()}
              onChange={(e) => watch(e.currentTarget.checked)}
            />
            Show accessible registrations and follow the latest check for this branch
          </label>
          <Show when={sidebar()}>
            <label>
              Add branches from a CLI directory (optional)
              <input
                type="file"
                accept=".json"
                disabled={busy()}
                onChange={(e) => void importDirectory(e.currentTarget)}
              />
            </label>
            <Show when={directory()}>
              {(dir) => (
                <fieldset>
                  <legend>Also follow in {dir().organization.name}</legend>
                  <For
                    each={dir().registrations.filter((v) => v.registration !== name())}
                    fallback="No other registrations."
                  >
                    {(v) => (
                      <label class="row">
                        <input type="checkbox" name="watch" value={v.registration} />
                        {v.registration} <code>{v.activation.slice(0, 12)}</code>
                      </label>
                    )}
                  </For>
                  <button type="button" onClick={() => list(undefined)}>
                    Remove directory
                  </button>
                </fieldset>
              )}
            </Show>
          </Show>
        </Show>
        <button class="primary" disabled={busy()}>
          Review request
        </button>
      </form>
      <Show when={request()}>
        {(q) => (
          <>
            <Coordinates request={q()} />
            <p>
              Download into a private directory. Review and sign the challenge there within 30 seconds. Verify
              the origin and installation independently.
            </p>
            <pre>{`danube checks sign-browser ${location.origin} ${q().installation.id} ${q().person} "$PWD/challenge.json" --plan`}</pre>
            <p>
              After review, replace <code>--plan</code> with{" "}
              <code>--expect DIGEST --key /private/login &gt; response.json</code>.
            </p>
            <div class="row">
              <button
                disabled={busy()}
                onClick={() => {
                  review(undefined)
                  set(undefined)
                  message("")
                }}
              >
                Edit
              </button>
              <button class="primary" disabled={busy()} onClick={download}>
                Download challenge
              </button>
            </div>
            <Show when={packet()}>
              {(c) => (
                <label>
                  Choose signed response · expires {new Date(c().expires).toLocaleTimeString()}
                  <input
                    type="file"
                    accept=".json"
                    disabled={busy()}
                    onChange={(e) => {
                      void enter(e.currentTarget.files?.[0])
                      e.currentTarget.value = ""
                    }}
                  />
                </label>
              )}
            </Show>
          </>
        )}
      </Show>
      <p role="alert">{error()}</p>
    </>
  )
}

function explanation(row: ProcessResult) {
  const details: string[] = []
  if (row.reason)
    details.push(
      {
        nonzero_exit: "Command failed",
        required_tests: "Required tests did not pass",
        lease_expired: "Execution lease expired",
        out_of_memory: "A process ran out of memory",
        service_failed: "Service failed",
        guest_lost: "Lost contact with the guest",
      }[row.reason],
    )
  if (row.exit_code !== undefined) details.push(`Exit code ${row.exit_code}`)
  if (row.service) details.push(`Service: ${label(row.service)}`)
  return details.join(" · ") || "No process result recorded."
}

function Evidence(p: { session: Session; run: string; attempt: string; clear: () => void }) {
  const [tab, select] = createSignal("Tests")
  const [result, setResult] = createSignal<ProcessResult>()
  const [report, showTests] = createSignal<Report | null>()
  const [page, showLogs] = createSignal<LogPage | null>()
  const [term, filter] = createSignal("")
  const [active, applied] = createSignal("")
  let current = new AbortController()
  const q = () => ({
    org: p.session.login.organization.name,
    run: p.run,
    job: p.session.login.diagnostic.job,
    attempt: p.attempt,
    service: null,
  })
  async function read(kind: string, query: LogQuery = { ...q(), tail: true }, text = active()) {
    current.abort()
    current = new AbortController()
    const signal = current.signal
    select(kind)
    showTests(undefined)
    showLogs(undefined)
    try {
      if (kind === "Tests") {
        const result = await tests(p.session, p.run, p.attempt, signal)
        if (!signal.aborted) showTests(result)
      } else {
        applied(text)
        const result = await output(p.session, query, text, signal)
        if (!signal.aborted) showLogs(result)
      }
    } catch {
      if (!signal.aborted) p.clear()
    }
  }
  onSettled(() => {
    const detail = new AbortController()
    if (p.session.login.diagnostic.access === "detailed_inspection") {
      void diagnose(p.session, p.run, p.attempt, detail.signal)
        .then((r) => {
          if (!detail.signal.aborted) setResult(r)
        })
        .catch(() => {
          if (!detail.signal.aborted) p.clear()
        })
    }
    void read("Tests")
    return () => {
      detail.abort()
      current.abort()
    }
  })
  return (
    <>
      <Show when={result()}>{(row) => <p>{explanation(row())}</p>}</Show>
      <div class="row">
        <For each={["Tests", "Logs"]}>
          {(kind) => (
            <button aria-pressed={kind === tab() ? "true" : "false"} onClick={() => void read(kind)}>
              {kind}
            </button>
          )}
        </For>
      </div>
      <Show
        when={tab() === "Tests"}
        fallback={
          <>
            <form
              class="row"
              onSubmit={(e) => {
                e.preventDefault()
                void read("Logs", undefined, term())
              }}
            >
              <input
                type="search"
                aria-label="Search all lines"
                placeholder="Search all lines"
                value={term()}
                onInput={(e) => filter(e.currentTarget.value)}
              />
              <button
                disabled={new TextEncoder().encode(term()).length > 256 || /[\x00-\x1f\x7f]/.test(term())}
              >
                Search
              </button>
            </form>
            <Show when={page()} fallback={<p>{page() === null ? "No saved output." : "Loading logs…"}</p>}>
              {(data) => (
                <>
                  <pre aria-label="Saved logs">
                    <For each={data().records} fallback="No matching lines.">
                      {(r) => (
                        <div>
                          <span>{r.id}</span> {r.text}
                        </div>
                      )}
                    </For>
                  </pre>
                  <div class="row">
                    <Show when={data().earlier && data().records.length}>
                      <button onClick={() => void read("Logs", { ...q(), before: data().records[0]!.id })}>
                        Earlier
                      </button>
                    </Show>
                    <Show when={data().more}>
                      <button onClick={() => void read("Logs", { ...q(), after: data().next })}>Later</button>
                    </Show>
                  </div>
                </>
              )}
            </Show>
          </>
        }
      >
        <Show when={report()} fallback={<p>{report() === null ? "No test report." : "Loading tests…"}</p>}>
          {(r) => (
            <>
              <h3>
                {label(r().policy.role)} · {label(r().coverage)} report
              </h3>
              <For each={r().cases}>
                {(test) => (
                  <article>
                    <div class="row">
                      <code>{test.name}</code>
                      <strong data-result={test.result}>{label(test.result)}</strong>
                    </div>
                    <Show when={test.file}>
                      <code>
                        {test.file}
                        {test.line ? `:${test.line}` : ""}
                      </code>
                    </Show>
                    <Show when={test.message}>
                      <p>{test.message}</p>
                    </Show>
                  </article>
                )}
              </For>
            </>
          )}
        </Show>
      </Show>
    </>
  )
}

function Sidebar(p: { reader: Session; clear: () => void }) {
  const [snapshot, replace] = createSignal<Activity>()
  const [offline, unavailable] = createSignal(false)
  onSettled(() => {
    let life = new AbortController()
    const reader = p.reader
    function connect(retried: boolean) {
      const signal = life.signal
      void followActivity(reader, signal, replace, (reconnect) => {
        if (signal.aborted) return
        life.abort()
        replace(undefined)
        if (!reconnect || retried) return unavailable(true)
        life = new AbortController()
        const next = life.signal
        void reconfirm(reader, next)
          .then(() => {
            if (!next.aborted) connect(true)
          })
          .catch(() => {
            if (!next.aborted) p.clear()
          })
      })
    }
    connect(false)
    return () => life.abort()
  })
  const other = () =>
    snapshot()?.directory.registrations.filter(
      (v) =>
        !p.reader.login.follow?.some(
          (f) => f.registration === v.registration && f.activation === v.activation,
        ),
    )
  return (
    <section class="activity" aria-label="Branch activity">
      <small>Latest checks</small>
      <Show
        when={snapshot()}
        fallback={offline() ? "Activity unavailable. Reload to reconnect." : "Connecting…"}
      >
        {(data) => (
          <>
            <For each={data().branches} keyed={false}>
              {(row, i) => (
                <details open={i === 0}>
                  <summary>
                    {row().validator.registration} · {row().latest ? label(row().latest!.state) : "No runs"}
                  </summary>
                  <Show when={row().latest}>
                    {(v) => (
                      <>
                        <code>{v().subject.commit}</code>
                        <Show when={i === 0 && v().subject.commit !== p.reader.login.check.commit}>
                          <span>Different commit</span>
                        </Show>
                      </>
                    )}
                  </Show>
                </details>
              )}
            </For>
            <Show when={other()?.length}>
              <small>Also accessible</small>
              <For each={other()} keyed={(v) => v.registration}>
                {(v) => (
                  <details>
                    <summary>{v().registration}</summary>Activation <code>{v().activation}</code>
                  </details>
                )}
              </For>
            </Show>
          </>
        )}
      </Show>
    </section>
  )
}

function Inspection() {
  const [reader, setReader] = createSignal<Session>()
  const [view, replace] = createSignal<Snapshot>()
  const [notice, explain] = createSignal("Checking session…")
  const [resume, confirm] = createSignal(false)
  const [first, chooseFirst] = createSignal(false)
  let life = new AbortController()
  function clear(reason: string) {
    life.abort()
    life = new AbortController()
    replace(undefined)
    setReader(undefined)
    confirm(false)
    chooseFirst(false)
    explain(reason)
  }
  const stale = () => clear("Inspection ended. Reload to check your session.")
  function open(s: Session, retried = false) {
    if (Date.parse(s.expires) <= Date.now()) return stale()
    clear("Connecting…")
    setReader(s)
    const signal = life.signal
    let updated = false
    function lost(reconnect: boolean) {
      if (signal.aborted) return
      if (!reconnect || (retried && !updated)) return stale()
      clear("Checking session…")
      const next = life.signal
      void reconfirm(s, next)
        .then((current) => {
          if (next.aborted) return
          open(current, true)
        })
        .catch(() => {
          if (!next.aborted) stale()
        })
    }
    void follow(
      s,
      signal,
      (v) => {
        updated = true
        replace(v)
        explain("")
      },
      () => explain("Waiting for this commit to enter validation…"),
      lost,
    )
  }
  async function leave() {
    const s = reader()
    if (!s) return
    clear("Signing out…")
    try {
      await signOut(s)
      explain("")
    } catch {
      explain("Sign-out unconfirmed. Reload to check your session.")
    }
  }
  onSettled(() => {
    const signal = life.signal
    const hide = () => clear("Reload to check your session.")
    window.addEventListener("pagehide", hide)
    void session(signal)
      .then((s) => {
        if (signal.aborted) return
        if (s) {
          setReader(s)
          confirm(true)
          const timeout = setTimeout(stale, Math.max(0, Date.parse(s.expires) - Date.now()))
          signal.addEventListener("abort", () => clearTimeout(timeout), { once: true })
        }
        explain("")
      })
      .catch(() => {
        if (!signal.aborted) stale()
      })
    return () => {
      life.abort()
      window.removeEventListener("pagehide", hide)
    }
  })
  const status = () => view()?.status
  const attempt = () =>
    first()
      ? status()?.previous
      : status()?.state === "finished"
        ? (status()?.attempt ?? status()?.previous)
        : status()?.previous
  return (
    <div class="inspection">
      <aside>
        <b>
          <DanubeMark width={35} />
          Danube
        </b>
        <small>Signed inspection</small>
        <Show when={reader()}>
          {(s) => (
            <div class="selection">
              {s().login.check.registration} / {s().login.diagnostic.job}
              <br />
              <code>{s().login.check.commit.slice(0, 12)}</code>
            </div>
          )}
        </Show>
        <Show keyed when={!resume() && reader()?.login.follow && reader()}>
          {(s) => <Sidebar reader={s} clear={stale} />}
        </Show>
      </aside>
      <main>
        <header>
          <span>
            {reader() ? `${reader()!.login.organization.name} / ${reader()!.login.person}` : location.origin}
          </span>
          <Show when={reader()}>
            <button onClick={leave}>Sign out</button>
          </Show>
        </header>
        <section>
          <Show when={notice()}>
            <p role="status">{notice()}</p>
            <Show when={notice().includes("Reload")}>
              <button onClick={() => location.reload()}>Reload</button>
            </Show>
          </Show>
          <Show when={!reader() && !notice()}>
            <SignIn open={open} />
          </Show>
          <Show when={reader()}>
            {(s) => (
              <>
                <Show when={resume()}>
                  <h1>Resume inspection</h1>
                  <Coordinates request={s().login} />
                  <button class="primary" onClick={() => open(s())}>
                    Resume
                  </button>
                </Show>
                <Show when={view()}>
                  {(v) => (
                    <>
                      <p>
                        {s().login.check.registration} / <code>{s().login.check.commit}</code>
                      </p>
                      <h1>{v().status.job}</h1>
                      <strong data-result={v().status.outcome}>
                        {label(jobResult(v().status))}
                      </strong>
                      <Show when={v().status.previous && !v().status.outcome}>
                        {" "}
                        · Showing failed attempt 1
                      </Show>
                      <p>
                        Run <code>{v().status.run}</code> · Revision {v().verdict.revision}
                      </p>
                      <p>Read-only · Session expires at {new Date(s().expires).toLocaleTimeString()}</p>
                      <Show
                        when={v().status.previous && v().status.attempt && v().status.state === "finished"}
                      >
                        <label>
                          Attempt
                          <select
                            value={first() ? "first" : "latest"}
                            onChange={(e) => chooseFirst(e.currentTarget.value === "first")}
                          >
                            <option value="latest">2 · {label(status()?.outcome ?? "")}</option>
                            <option value="first">1 · Failed</option>
                          </select>
                        </label>
                      </Show>
                      <Show
                        keyed
                        when={attempt()}
                        fallback={
                          <p>
                            {["blocked", "reused", "cancelled"].includes(v().status.state)
                              ? "No saved attempt for this job."
                              : "Waiting for a saved result."}
                          </p>
                        }
                      >
                        {(id) => <Evidence session={s()} run={v().status.run} attempt={id} clear={stale} />}
                      </Show>
                    </>
                  )}
                </Show>
              </>
            )}
          </Show>
        </section>
      </main>
    </div>
  )
}

render(() => <Inspection />, document.getElementById("root")!)
