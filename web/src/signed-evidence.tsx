import { createSignal, onSettled, Show } from "solid-js"
import { committedPage } from "./logs"
import { report, type Activity } from "./validation-values"
import type { Source } from "./feed"

type Tip = NonNullable<Activity["branches"][number]["latest"]>
export function Evidence(p: {
  source: Source
  signal: AbortSignal
  run: string
  job: string
  attempt: string
  tip?: Pick<Tip, "subject">
  org: string
}) {
  type Kind = "tests" | "logs"
  const [output, setOutput] = createSignal<string>()
  const [failed, setFailed] = createSignal<{ kind: Kind; before?: string }>()
  const [selected, setSelected] = createSignal<Kind>()
  let request: AbortController | undefined
  let actions!: HTMLParagraphElement
  const [earlier, setEarlier] = createSignal<string>()
  const [busy, setBusy] = createSignal<"tests" | "logs">()
  const lifetime = new AbortController()
  onSettled(() => () => lifetime.abort())
  async function load(kind: "tests" | "logs", before?: string) {
    if (busy() === kind || p.signal.aborted || lifetime.signal.aborted) return
    request?.abort()
    request = new AbortController()
    const signal = AbortSignal.any([p.signal, lifetime.signal, request.signal])
    setSelected(kind)
    setBusy(kind)
    setOutput(undefined)
    setFailed(undefined)
    setEarlier(undefined)
    const { run, job, attempt, org } = p
    const query = (read: unknown) =>
      p.source.signedEvidence?.(p.tip ? { subject: p.tip.subject, job, read } : read, signal)
    try {
      if (kind === "tests") {
        const tests = report.parse(await query({ kind, run, attempt }))
        if (signal.aborted) return
        setOutput(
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
        if (signal.aborted) return
        const page = committedPage(value, {
          org,
          run,
          job,
          attempt,
          service: null,
          ...(before ? { before } : { tail: true }),
        })
        setEarlier(page.earlier ? page.records[0]?.id : undefined)
        setOutput(page.records.map((row) => `${row.stream}: ${row.text}`).join("\n") || "No saved output")
      }
    } catch {
      if (signal.aborted) return
      setFailed({ kind, ...(before ? { before } : {}) })
    } finally {
      if (!signal.aborted) {
        setBusy(undefined)
        requestAnimationFrame(() => {
          if (signal.aborted || !actions.contains(document.activeElement)) return
          const box = actions.getBoundingClientRect()
          if (box.bottom > innerHeight - 100) actions.scrollIntoView({ block: "center" })
        })
      }
    }
  }
  function retry() {
    const target = failed()
    if (!target) return
    actions.querySelectorAll("button")[target.kind === "tests" ? 0 : 1]?.focus({ preventScroll: true })
    void load(target.kind, target.before)
  }
  return (
    <section class="evidence-view">
      <p
        ref={(el) => {
          actions = el
        }}
      >
        <button
          class="button"
          aria-pressed={selected() === "tests" ? "true" : "false"}
          aria-disabled={busy() === "tests" ? "true" : "false"}
          onClick={() => void load("tests")}
        >
          Test report
        </button>{" "}
        <button
          class="button"
          aria-pressed={selected() === "logs" ? "true" : "false"}
          aria-disabled={busy() === "logs" ? "true" : "false"}
          onClick={() => void load("logs")}
        >
          Attempt logs
        </button>{" "}
        <Show when={earlier()}>
          <button
            class="button"
            onClick={() => {
              actions.querySelectorAll("button")[1]?.focus({ preventScroll: true })
              void load("logs", earlier())
            }}
          >
            Earlier logs
          </button>
        </Show>
      </p>
      <div role="status">
        <Show when={busy()}>
          <p>{busy() === "tests" ? "Loading test report…" : "Loading logs…"}</p>
        </Show>
        <Show when={failed()}>
          <span>{failed()?.kind === "logs" ? "Logs unavailable" : "Report unavailable"}</span>{" "}
          <button class="button" onClick={retry}>
            Retry
          </button>
        </Show>
        <Show when={output()}>
          <span class="sr">{selected() === "tests" ? "Test report loaded" : "Logs loaded"}</span>
        </Show>
      </div>
      <Show when={output()}>
        <pre tabindex="0">{output()}</pre>
      </Show>
    </section>
  )
}
