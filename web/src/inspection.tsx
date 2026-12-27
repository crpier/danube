import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack, useContext } from "solid-js"
import type { Node, Attempt, Detail } from "./contracts"
import type { Selection } from "./run-path"
import { clock, status, Workspace } from "./workspace"
import { Command, Dot, label } from "./ui"
import type { LogState } from "./logs"
import "./inspection.css"
import { Decisions } from "./execution"

export function Members(p: { node: Extract<Node, { kind: "group" }>; base: string }) {
  const w = useContext(Workspace)
  const [term, filter] = createSignal("")
  const [state, choose] = createSignal("")
  const [offset, move] = createSignal(0)
  const members = createMemo(() => {
    const jobs = new Map(
      w
        .view()
        ?.entities.filter((e) => e.kind === "job")
        .map((e) => [e.id, e]),
    )
    return (p.node.members ?? []).map((id) => jobs.get(id)!)
  })
  const filtered = createMemo(() =>
    members().filter(
      (j) =>
        (!state() || status(j) === state()) && j.label.toLowerCase().includes(term().trim().toLowerCase()),
    ),
  )
  const start = () => Math.min(offset(), Math.max(0, Math.floor((filtered().length - 1) / 10) * 10))
  const page = createMemo(() => filtered().slice(start(), start() + 10))
  return (
    <div class="facts">
      <Show
        when={p.node.membership === "complete"}
        fallback={<p>Waiting for discovery to determine membership.</p>}
      >
        <Show when={members().length} fallback={<p>Discovery complete · no members.</p>}>
          <div class="controls">
            <input
              type="search"
              aria-label="Filter members"
              placeholder="Filter members"
              value={term()}
              onInput={(e) => {
                filter(e.currentTarget.value)
                move(0)
              }}
            />
            <select
              aria-label="Member state"
              value={state()}
              onChange={(e) => {
                choose(e.currentTarget.value)
                move(0)
              }}
            >
              <option value="">All states</option>
              <For each={[...new Set([...members().map(status), state()].filter(Boolean))]}>
                {(s) => <option value={s}>{label(s)}</option>}
              </For>
            </select>
            <span role="status">
              {page().length
                ? `${start() + 1}–${start() + page().length} of ${filtered().length}`
                : "No matching members"}
            </span>
            <button class="button" disabled={!start()} onClick={() => move(start() - 10)}>
              Previous
            </button>
            <button
              class="button"
              disabled={start() + 10 >= filtered().length}
              onClick={() => move(start() + 10)}
            >
              Next
            </button>
          </div>
          <For each={page()} keyed={(j) => j.id}>
            {(j) => (
              <div class="member">
                <Dot state={status(j())} />
                <code>{j().label}</code>
                {label(status(j()))}
                <Show when={j().attempts?.at(-1)}>
                  {(id) => <a href={`${p.base}/jobs/${j().id}/attempts/${id()}`}>Inspect {j().label}</a>}
                </Show>
              </div>
            )}
          </For>
        </Show>
      </Show>
    </div>
  )
}

type Job = Extract<Node, { kind: "job" }>
export function attempts(job: Job, entities: Detail["entities"]) {
  const byId = new Map<string, Attempt>(entities.filter((e) => e.kind === "attempt").map((a) => [a.id, a]))
  return (job.attempts ?? []).map((id) => byId.get(id)!)
}
export function Inspection(p: {
  job: Job
  attempt: Attempt
  history: Attempt[]
  selection?: Selection
  org: string
  run: string
  base: string
}) {
  const w = useContext(Workspace)
  const a = () => p.attempt
  const info = () => a().inspection
  const root = () => `${p.base}/jobs/${p.job.id}/attempts`
  const path = () => `${root()}/${a().id}`
  const tab = () => p.selection?.section ?? "details"
  const selected = () => p.selection?.record
  const diagnosis = () => (w.evidence()?.attemptId === a().id ? w.evidence() : undefined)
  const allowed = () =>
    !w.revoked() && (info()?.readLogs ?? diagnosis()?.allowedActions.includes("read_logs") ?? false)
  const tests = createMemo(() => info()?.tests.filter((t) => !selected() || t.id === selected()) ?? [])
  const elapsed = () =>
    Math.max(
      0,
      Math.floor(
        ((info()?.finishedAt ? Date.parse(info()!.finishedAt!) : w.time()) - Date.parse(info()!.startedAt)) /
          1000,
      ),
    )
  const failure = () => info()?.tests.find((t) => t.result === "failed")
  const log = (service?: string) => `${path()}${service ? `/services/${service}` : ""}/logs`
  return (
    <>
      <nav class="tabs" aria-label="Attempt inspection">
        <a aria-current={tab() === "details" ? "page" : undefined} href={path()}>
          Details
        </a>
        <Show when={info()}>
          <a aria-current={tab() === "tests" ? "page" : undefined} href={`${path()}/tests`}>
            Tests
          </a>
        </Show>
        <Show when={allowed()}>
          <a aria-current={tab() === "logs" ? "page" : undefined} href={log()}>
            View logs
          </a>
        </Show>
        <Decisions attempt={a().id} />
        <Show when={p.history.length > 1}>
          <div class="attempts">
            <For each={p.history} keyed={(h) => h.id}>
              {(h) => (
                <a
                  class="button"
                  aria-current={h().id === a().id ? "true" : undefined}
                  href={`${root()}/${h().id}`}
                >
                  <Dot state={h().outcome ?? h().state} />
                  Attempt {h().number} · {label(h().outcome ?? h().state)}
                </a>
              )}
            </For>
          </div>
        </Show>
      </nav>
      <Show when={tab() === "details"}>
        <Show when={p.job.reservedAttemptNumber}>
          {(n) => <p class="facts">Attempt {n()} reserved · awaiting worker assignment</p>}
        </Show>
        <Show when={!diagnosis() && !failure() && a().outcome === "failed" && a().reason?.message}>
          {(message) => (
            <article class="error">
              <h3>{message()}</h3>
            </article>
          )}
        </Show>
        <For each={diagnosis()?.evidence ?? (failure() ? [failure()!] : [])} keyed={(t) => t.id}>
          {(test) => (
            <article class="error">
              <h3>{test().message ?? "Test failed"}</h3>
              <Show when={info()?.tests.some((t) => t.id === test().id)} fallback="Test failure">
                <a href={`${path()}/tests/${test().id}`}>Test failure</a>
              </Show>
              <code>
                {test().file}
                {test().line ? `:${test().line}` : ""}
              </code>
            </article>
          )}
        </For>
        <Show when={diagnosis()?.truncated}>
          <p class="facts">Additional failures omitted.</p>
        </Show>
        <Show when={allowed()}>
          <Show keyed when={a().id}>
            {(id) => <Command attempt={id} />}
          </Show>
        </Show>
        <Show when={info()}>
          {(i) => (
            <dl class="specs">
              <div>
                <dt>Attempt</dt>
                <dd>
                  <code>{a().id}</code> · {elapsed()}s
                </dd>
              </div>
              <div>
                <dt>Started · UTC</dt>
                <dd>{clock(i().startedAt)}</dd>
              </div>
              <div>
                <dt>Worker</dt>
                <dd>{i().worker}</dd>
              </div>
              <div>
                <dt>Image</dt>
                <dd>
                  <code>{i().image}</code>
                </dd>
              </div>
              <div>
                <dt>Input</dt>
                <dd>
                  <code>{i().input}</code>
                </dd>
              </div>
              <Show when={i().outputReceipts.length}>
                <div>
                  <dt>Output receipts</dt>
                  <dd>
                    <For each={i().outputReceipts}>
                      {(id) => (
                        <Show when={w.viewer.resources?.includes("artifacts")} fallback={<code>{id}</code>}>
                          <a href={`/orgs/${p.org}/artifacts/${id}`}>{id}</a>
                        </Show>
                      )}
                    </For>
                  </dd>
                </div>
              </Show>
            </dl>
          )}
        </Show>
      </Show>
      <Show when={tab() === "tests"}>
        <div class="facts">
          <Show when={info() && (!selected() || tests().length)} fallback={<p>Test unavailable.</p>}>
            <div class="controls">
              <strong>
                {info()!.reportRole ? `${label(info()!.reportRole!)} report` : "Report"} ·{" "}
                {label(info()!.reportStatus ?? info()!.coverage)}
              </strong>
              <Show when={selected()}>
                <a href={`${path()}/tests`}>All tests</a>
              </Show>
            </div>
            <For each={tests()} keyed={(t) => t.id}>
              {(t) => (
                <article class="case">
                  <div class="controls">
                    <Dot state={t().result === "passed" ? "succeeded" : t().result} />
                    <a href={`${path()}/tests/${t().id}`}>{t().name}</a>
                    <b>{label(t().result)}</b>
                  </div>
                  <p>
                    <code>
                      {t().file}
                      {t().line ? `:${t().line}` : ""}
                    </code>
                  </p>
                  <p>{t().message}</p>
                  <Show when={allowed() && t().logRecord}>
                    <a class="button" href={`${log()}/${t().logRecord}`}>
                      Open log record
                    </a>
                  </Show>
                </article>
              )}
            </For>
          </Show>
        </div>
      </Show>
      <Show when={tab() === "logs"}>
        <Show
          when={allowed() && (!p.selection?.service || info()?.services.includes(p.selection.service))}
          fallback={
            <p class="facts" role="status">
              Logs unavailable.
            </p>
          }
        >
          <div class="controls sources">
            <a class="button" aria-current={!p.selection?.service ? "true" : undefined} href={log()}>
              Job output
            </a>
            <For each={info()?.services}>
              {(s) => (
                <a
                  class="button"
                  aria-current={p.selection?.service === s ? "true" : undefined}
                  href={log(s)}
                >
                  Service · {s}
                </a>
              )}
            </For>
          </div>
          <Show keyed when={`${log(p.selection?.service)}/${selected() ?? ""}`}>
            {(_key) => (
              <Output
                org={p.org}
                run={p.run}
                path={log(p.selection?.service)}
                selection={p.selection!}
                failure={failure()?.logRecord ?? a().reason?.logRecord}
              />
            )}
          </Show>
        </Show>
      </Show>
    </>
  )
}

function Output(p: { org: string; run: string; path: string; selection: Selection; failure?: string }) {
  const w = useContext(Workspace)
  const [data, set] = createSignal<LogState>({ status: "Loading", paused: false, pending: false })
  const [term, filter] = createSignal("")
  const [stream, choose] = createSignal("")
  const [level, setLevel] = createSignal("")
  const [searching, setSearching] = createSignal(false)
  const { job, attempt, service, record, org, run } = untrack(() => ({
    ...p.selection,
    org: p.org,
    run: p.run,
  }))
  let reader: ReturnType<typeof w.logs>
  onSettled(() => {
    const local = new AbortController()
    reader = w.logs({ org, run, job, attempt, service: service ?? null }, local.signal, set, record)
    return () => local.abort()
  })
  const page = () => data().page
  const invalid = () => new TextEncoder().encode(term()).length > 256 || /[\x00-\x1f\x7f]/.test(term())
  function search() {
    if (invalid() || (!term() && !stream())) return
    const s = stream()
    setSearching(true)
    reader.search({ text: term(), stream: s === "stderr" || s === "stdout" ? s : undefined })
  }
  function clearSearch() {
    filter("")
    choose("")
    setSearching(false)
    reader.search()
  }
  const records = createMemo(() =>
    w.searchableLogs
      ? page()?.records
      : page()?.records.filter(
          (r) =>
            (!level() || level() === r.level) &&
            (!stream() || stream() === r.stream) &&
            r.text.toLowerCase().includes(term().toLowerCase()),
        ),
  )
  let terminal: HTMLDivElement | undefined
  createEffect(
    () => records()?.at(-1)?.id,
    () => {
      if (record && w.searchableLogs && !searching()) {
        const frame = requestAnimationFrame(() => {
          terminal?.querySelector(".line[data-selected]")?.scrollIntoView({ block: "nearest" })
        })
        return () => cancelAnimationFrame(frame)
      }
      if (record || data().paused || page()?.more || page()?.state !== "streaming") return
      const frame = requestAnimationFrame(() => {
        if (terminal && !data().paused) terminal.scrollTop = terminal.scrollHeight
      })
      return () => cancelAnimationFrame(frame)
    },
  )
  return (
    <section class="output" aria-label="Application output">
      <div class="controls">
        <span role="status">
          {data().status === "Gap"
            ? "Log gap · cursor expired"
            : data().status !== "Ready"
              ? data().status
              : data().pending
                ? "Paused · new output available"
                : data().paused
                  ? "Paused"
                  : page()?.more
                    ? "Earlier output"
                    : label(page()!.state)}
        </span>
        <Show when={data().status === "Gap"}>
          <button class="button" onClick={() => reader.load({ tail: true })}>
            Load retained output
          </button>
        </Show>
        <Show when={data().status === "Disconnected"}>
          <button class="button" onClick={() => reader.resume()}>
            Reconnect
          </button>
        </Show>
        <Show when={data().status === "Ready"}>
          <Show when={!service && p.failure}>
            <a
              href={`${p.path}/${p.failure}`}
              onClick={(e) => {
                if (p.failure === record && record && !e.metaKey && !e.ctrlKey) {
                  e.preventDefault()
                  filter("")
                  choose("")
                  setLevel("")
                  if (searching()) {
                    setSearching(false)
                    reader.search(undefined, { around: record })
                  } else void reader.load({ around: record })
                }
              }}
            >
              Jump to failure
            </a>
          </Show>
          <Show when={page()?.state === "streaming" && !page()?.more}>
            <button class="button" onClick={() => reader.toggle()}>
              {data().paused ? "Resume" : "Pause following"}
            </button>
          </Show>
          <Show when={page()?.earlier && page()?.records.length}>
            <button class="button" onClick={() => reader.load({ before: page()!.records[0]!.id })}>
              Earlier
            </button>
          </Show>
          <Show when={page()?.more}>
            <button class="button" onClick={() => reader.load({ after: page()!.next })}>
              Later
            </button>
            <button class="button" onClick={() => reader.load({ tail: true })}>
              Latest
            </button>
          </Show>
        </Show>
      </div>
      <Show when={page()}>
        <div class="controls">
          <Show
            when={w.searchableLogs}
            fallback={
              <>
                <input
                  type="search"
                  aria-label="Filter loaded output"
                  placeholder="Filter loaded output"
                  value={term()}
                  onInput={(e) => filter(e.currentTarget.value)}
                />
                <select
                  aria-label="Output stream"
                  value={stream()}
                  onChange={(e) => choose(e.currentTarget.value)}
                >
                  <option value="">Both streams</option>
                  <option>stdout</option>
                  <option>stderr</option>
                </select>
                <select
                  aria-label="Severity"
                  value={level()}
                  onChange={(e) => setLevel(e.currentTarget.value)}
                >
                  <option value="">All levels</option>
                  <option value="info">Info</option>
                  <option value="warn">Warning</option>
                  <option value="error">Error</option>
                </select>
              </>
            }
          >
            <input
              type="search"
              aria-label="Search all lines"
              placeholder="Search all lines"
              value={term()}
              disabled={searching()}
              aria-invalid={invalid() ? "true" : "false"}
              onInput={(e) => filter(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.isComposing) search()
              }}
            />
            <Show when={!service}>
              <select
                aria-label="Output stream"
                value={stream()}
                disabled={searching()}
                onChange={(e) => choose(e.currentTarget.value)}
              >
                <option value="">Both streams</option>
                <option>stdout</option>
                <option>stderr</option>
              </select>
            </Show>
            <Show
              when={searching()}
              fallback={
                <button class="button" disabled={invalid() || (!term() && !stream())} onClick={search}>
                  Search
                </button>
              }
            >
              <button class="button" onClick={clearSearch}>
                Clear search
              </button>
            </Show>
            <span role="status">
              {invalid() ? "Use up to 256 bytes without control characters." : "Case-sensitive"}
            </span>
          </Show>
        </div>
        <div
          class="terminal"
          ref={(el) => {
            terminal = el
          }}
          tabindex="0"
          role="region"
          aria-label="Log records"
        >
          <For each={records()} keyed={(r) => r.id} fallback="No matching output.">
            {(r) => (
              <div class="line" data-level={r().level} data-selected={record === r().id}>
                <a href={`${p.path}/${r().id}`} aria-label={`Log record ${r().id}`}>
                  {r().id}
                </a>
                <time>{r().at ? clock(r().at!) : ""}</time>
                <span>{r().stream}</span>
                <code>
                  {r().level ? `${r().level!.toUpperCase()} ` : ""}
                  {r().text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "�")}
                </code>
              </div>
            )}
          </For>
        </div>
      </Show>
    </section>
  )
}
