import { createSignal, For, Show } from "solid-js"
import type { Source } from "./feed"
import { runsHref } from "./live-overview"
import type { DashboardTip as Tip, DashboardPage } from "./validation-values"

type Grant = NonNullable<DashboardPage["build"]>
type Result = "pending" | "unknown" | 403 | 409 | { run: string }

// One submission per grant across navigation and job-list refreshes. Never
// replay a POST on timeout: the controller may already have admitted the run.
export function createBuilds(source: Source, signal: AbortSignal, refresh: () => void) {
  // Solid batches signal updates. Acquire the lock synchronously, including
  // for two clicks dispatched in the same JavaScript turn.
  const results = new Map<string, { key: string; result: Result }>()
  const [version, changed] = createSignal(0)
  const state = (run: string) => {
    version()
    return results.get(run)
  }
  const locked = (run: string, key: string) => {
    const prior = state(run)
    return prior && (prior.key === key || typeof prior.result !== "object")
  }
  async function submit({ run, subject, state }: Tip, grant: Grant, job: string) {
    const { key } = grant
    if (!source.signedBuild || signal.aborted || state === "pending" || locked(run, key)) return
    if (job && !grant.jobs.includes(job)) return
    function update(result: Result) {
      results.set(run, { key, result })
      changed((n) => n + 1)
    }
    update("pending")
    try {
      const result = await source.signedBuild({ subject, run, key, job }, signal)
      if (signal.aborted) return
      if (typeof result === "number") update(result)
      else {
        update({ run: result })
        refresh()
      }
    } catch {
      if (!signal.aborted) update("unknown")
    }
  }
  return { state, locked, submit }
}

export function BuildActions(p: { tip: Tip; grant?: Grant; history: boolean; builds: ReturnType<typeof createBuilds> }) {
  const result = () => p.builds.state(p.tip.run)?.result
  const receipt = () => {
    const value = result()
    return typeof value === "object" ? value.run : undefined
  }
  const error = () => {
    switch (result()) {
      case 403:
        return "Build access denied. Reload to check permissions."
      case 409:
        return "Build request is stale or conflicts with another run. Reload and verify the commit."
      case "unknown":
        return "Build not confirmed. Check All runs before submitting again."
    }
  }
  return (
    <Show when={p.grant || result()}>
      <div class="build-actions">
        <Show when={p.grant}>
          {(grant) => {
            let choice!: HTMLSelectElement
            const disabled = () => !!p.builds.locked(p.tip.run, grant().key)
            return (
              <>
                <button
                  class="button primary"
                  disabled={disabled()}
                  onClick={() => void p.builds.submit(p.tip, grant(), "")}
                >
                  Run build
                </button>
                <Show when={grant().jobs.length}>
                  <div class="build-job">
                    <select
                      aria-label="Job to rebuild"
                      disabled={disabled()}
                      ref={(el) => {
                        choice = el
                      }}
                    >
                      <For each={grant().jobs} keyed={(id) => id}>
                        {(id) => <option value={id()}>{id()}</option>}
                      </For>
                    </select>
                    <button
                      class="button"
                      disabled={disabled()}
                      onClick={() => {
                        if (choice.value) void p.builds.submit(p.tip, grant(), choice.value)
                      }}
                    >
                      Rebuild job
                    </button>
                  </div>
                </Show>
                <span>
                  New run · original unchanged<code>{p.tip.subject.commit}</code>
                </span>
              </>
            )
          }}
        </Show>
        <Show when={result() === "pending"}>
          <strong role="status">Starting build…</strong>
        </Show>
        <Show when={receipt()}>
          {(id) => (
            <strong role="status">
              Build accepted.{" "}
              <Show when={p.history} fallback={<code>{id()}</code>}>
                <a href={`${runsHref(p.tip)}/run/${id()}`}>View new run</a>
              </Show>
            </strong>
          )}
        </Show>
        <Show when={error()}>{(message) => <strong role="alert">{message()}</strong>}</Show>
      </div>
    </Show>
  )
}
