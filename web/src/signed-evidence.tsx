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
  const [results, setResults] = createSignal<string>()
  const [logs, setLogs] = createSignal<string>()
  const [earlier, setEarlier] = createSignal<string>()
  const [busy, setBusy] = createSignal<"tests" | "logs">()
  const lifetime = new AbortController()
  onSettled(() => () => lifetime.abort())
  const signal = AbortSignal.any([p.signal, lifetime.signal])
  async function load(kind: "tests" | "logs", before?: string) {
    if (busy() || signal.aborted) return
    setBusy(kind)
    const { run, job, attempt, org } = p
    const query = (read: unknown) =>
      p.source.signedEvidence?.(p.tip ? { subject: p.tip.subject, job, read } : read, signal)
    try {
      if (kind === "tests") {
        const tests = report.parse(await query({ kind, run, attempt }))
        if (signal.aborted) return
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
        setLogs(page.records.map((row) => `${row.stream}: ${row.text}`).join("\n") || "No saved output")
      }
    } catch {
      if (signal.aborted) return
      if (kind === "logs") {
        setEarlier(undefined)
        setLogs("Logs unavailable")
      } else setResults("Report unavailable")
    } finally {
      if (!signal.aborted) setBusy(undefined)
    }
  }
  return (
    <section>
      <p>
        <button class="button" disabled={!!busy()} onClick={() => void load("tests")}>
          Test report
        </button>{" "}
        <button class="button" disabled={!!busy()} onClick={() => void load("logs")}>
          Attempt logs
        </button>{" "}
        <Show when={earlier()}>
          <button class="button" disabled={!!busy()} onClick={() => void load("logs", earlier())}>
            Earlier logs
          </button>
        </Show>
      </p>
      <Show when={busy()}>
        <p role="status">{busy() === "tests" ? "Loading test report…" : "Loading logs…"}</p>
      </Show>
      <Show when={results()}>
        <pre>{results()}</pre>
      </Show>
      <Show when={logs()}>
        <pre>{logs()}</pre>
      </Show>
    </section>
  )
}
