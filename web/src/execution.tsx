import { createEffect, untrack, createSignal, For, onSettled, Show, useContext } from "solid-js"
import { Workspace, clock } from "./workspace"
import { label, Unavailable } from "./ui"
import { ServerTabs } from "./resource-page"
import type { Intent, Outcome, Plan, Queue } from "./commands"
import "./execution.css"

type ExecutionIntent = Extract<Intent, { runId: string }>
const names = {
  retry: "Retry attempt",
  finishFailed: "Finish as failed",
  cancel: "Cancel run",
  rerun: "Rerun failed work",
}
const refusal: Record<string, string> = {
  retry_closed: "The retry deadline passed. The failure is final.",
  stale_decision: "Someone already decided this job. Review the current result.",
  stale_control: "Run controls changed. Review the current run.",
  plan_changed: "The reuse plan changed or expired. Preview again before starting.",
  key_reused: "The command key was already used. Check execution history.",
}
function message(o: Outcome) {
  switch (o.state) {
    case "sending":
      return "Sending command…"
    case "checking":
      return "Checking the original receipt…"
    case "unconfirmed":
      return "Confirmation pending. The command may have been accepted."
    case "inspect_history":
      return "Receipt unavailable. Inspect execution history before taking another action."
    case "refused":
      return Object.hasOwn(refusal, o.code)
        ? refusal[o.code]
        : "Command refused. Check current permissions and state."
    case "committed": {
      const r = o.receipt
      switch (r.result) {
        case "retry_queued":
          return `Retry accepted · attempt ${r.reservedAttemptNumber} reserved at decision ${r.decisionRevision}.`
        case "failure_committed":
          return "Failure committed. The original run is final."
        case "stop_requested":
          return "Stop request accepted."
        case "rerun_queued":
          return `Linked run #${r.number} created.`
      }
    }
  }
}
export function ExecutionStatus() {
  const w = useContext(Workspace)
  const run = () => w.selected()?.run
  const href = (id: string) => `/orgs/${w.org()}/runs/${id}`
  const result = () => w.entry()?.outcome
  return (
    <>
      <Show when={result()}>
        {(o) => (
          <div class="feedback" role="status">
            <span>{message(o())}</span>
            <Show when={o().state === "unconfirmed"}>
              <button class="button" onClick={() => w.commands.recover(w.org(), run()!.id)}>
                Check receipt
              </button>
            </Show>
            <Show when={o().state === "inspect_history" && w.selected()?.row}>
              {(row) => <a href={`/orgs/${row().orgId}/pipelines/${row().id}`}>Inspect history</a>}
            </Show>
            <Show when={o().state === "committed"}>
              <code>{receiptId(o())}</code>
            </Show>
          </div>
        )}
      </Show>
      <Show when={run()?.closure === "window_expired" && result()?.state !== "refused"}>
        <p class="feedback">Retry window expired. The failure is final.</p>
      </Show>
      <Show when={run()?.cleanup}>
        {(cleanup) => (
          <p class="feedback">
            {cleanup() === "confirmed"
              ? "Cleanup confirmed · capacity released."
              : `Cleanup unconfirmed · no new assignments.${run()?.workerHeld ? " Worker capacity still held." : ""}`}
            <a href="/server/queue">View queue</a>
          </p>
        )}
      </Show>
      <Show when={run()?.linked}>
        {(id) => (
          <p class="feedback">
            <a href={href(id())}>Open linked run</a> · Original failure retained
          </p>
        )}
      </Show>
      <Show when={run()?.parent}>
        {(id) => (
          <p class="feedback">
            <a href={href(id())}>View original run</a> · No approvals inherited
          </p>
        )}
      </Show>
      <Show when={w.view()?.entities.some((e) => e.kind === "job" && e.state === "queued")}>
        <p class="feedback">
          <a href="/server/queue">View queue</a> · Awaiting assignment
        </p>
      </Show>
    </>
  )
}
function receiptId(o: Outcome) {
  return o.state === "committed" ? o.receipt.commandId : ""
}

export function Decisions(p: { attempt: string }) {
  const w = useContext(Workspace)
  const eligible = (action: string) =>
    w.evidence()?.attemptId === p.attempt && w.evidence()?.allowedActions.includes(action)
  return (
    <Show when={w.authority() && w.evidence()?.attemptId === p.attempt}>
      <div class="decision">
        <Show when={eligible("retry_attempt")}>
          <Action operation="retry" />
        </Show>
        <Show when={eligible("finish_as_failed")}>
          <Action operation="finishFailed" />
        </Show>
      </div>
    </Show>
  )
}
export function RunActions() {
  const w = useContext(Workspace)
  const allowed = (action: string) => w.authority() && w.selected()?.run.allowedActions?.includes(action)
  return (
    <>
      <Show when={allowed("cancel")}>
        <Action operation="cancel" />
      </Show>
      <Show when={allowed("preview_linked_rerun")}>
        <Action operation="rerun" />
      </Show>
    </>
  )
}

function Action(p: { operation: ExecutionIntent["operation"] }) {
  const w = useContext(Workspace)
  const [dialog, open] = createSignal(false)
  const eligible = () =>
    w.ready() &&
    (!["retry", "finishFailed"].includes(p.operation) ||
      w.time() < Date.parse(w.evidence()?.retryDeadline ?? ""))
  return (
    <>
      <button
        class={`button ${p.operation === "retry" || p.operation === "rerun" ? "primary" : ""}`}
        data-operation={p.operation}
        disabled={!eligible()}
        onClick={() => open(true)}
      >
        {names[p.operation]}
      </button>
      <Show when={dialog()}>
        <Confirmation operation={p.operation} close={() => open(false)} eligible={eligible()} />
      </Show>
    </>
  )
}

function Confirmation(p: {
  operation: ExecutionIntent["operation"]
  close: () => void
  eligible: boolean
}) {
  const w = useContext(Workspace)
  const [selection, choose] = createSignal<Plan["selection"]>("failed")
  const [plan, setPlan] = createSignal<Plan>()
  const [error, setError] = createSignal(false)
  const operation = p.operation
  const original = () => ({
    run: w.selected()!.run,
    orgId: w.authority()!.orgId,
    context: w.authority()!.context,
    diagnosis: w.evidence(),
    view: w.view()!,
  })
  const saved = untrack(original)
  let dialog!: HTMLDialogElement
  onSettled(() => {
    dialog.showModal()
    return () => dialog.close()
  })
  createEffect(selection, (choice) => {
    if (operation !== "rerun") return
    const s = saved
    const request = new AbortController()
    setPlan(undefined)
    setError(false)
    void w
      .preview({ orgId: s.orgId, runId: s.run.id, selection: choice }, s.view, request.signal)
      .then((result) => {
        if (request.signal.aborted) return
        setPlan(result)
      })
      .catch(() => {
        if (!request.signal.aborted) setError(true)
      })
    return () => request.abort()
  })
  const canConfirm = () => {
    const s = saved
    if (
      !p.eligible ||
      s.context !== w.authority()?.context ||
      s.run.id !== w.view()?.runId ||
      s.orgId !== w.org()
    )
      return false
    if (operation === "rerun")
      return (
        !!plan() &&
        s.view.revision === w.view()?.revision &&
        plan()?.selection === selection() &&
        !plan()!.jobs.some((j) => j.action === "blocked") &&
        Date.parse(plan()!.expiresAt) > w.time()
      )
    if (operation === "cancel") return s.run.controlRevision === w.selected()?.run.controlRevision
    return (
      !!s.diagnosis &&
      s.diagnosis.jobId === w.evidence()?.jobId &&
      s.diagnosis.decisionRevision === w.evidence()?.decisionRevision
    )
  }
  function confirm() {
    if (!canConfirm()) return
    const { orgId, context, run, diagnosis } = saved
    const base = { orgId, runId: run.id }
    const intent: Intent =
      operation === "rerun"
        ? {
            ...base,
            target: run.id,
            operation,
            body: { context, planId: plan()!.planId, selection: selection() },
          }
        : operation === "cancel"
          ? {
              ...base,
              target: run.id,
              operation,
              body: { context, expectedControlRevision: run.controlRevision! },
            }
          : {
              ...base,
              target: diagnosis!.jobId,
              operation,
              body: { context, expectedDecisionRevision: diagnosis!.decisionRevision },
            }
    dialog.close()
    void w.commands.submit(intent)
    requestAnimationFrame(() => document.querySelector<HTMLElement>(".run-head h1")?.focus())
  }
  return (
    <dialog
      class="confirm"
      aria-label={names[operation]}
      ref={(el) => {
        dialog = el
      }}
      onClose={p.close}
      onKeyDown={(e) => {
        if (e.key === "Escape") e.stopPropagation()
      }}
    >
      <h2>
        {names[operation]} · #{w.view()?.number}
      </h2>
      <Show when={operation === "cancel"}>
        <p>
          Stop new assignments and request shutdown of running work. Capacity stays reserved until cleanup
          is confirmed.
        </p>
      </Show>
      <Show when={operation === "retry" || operation === "finishFailed"}>
        <p>
          <code>{w.evidence()?.jobLabel}</code> · {w.evidence()?.attemptId} · decision{" "}
          {w.evidence()?.decisionRevision}
        </p>
        <p>
          {operation === "retry"
            ? "Reserve a new attempt in a fresh workspace. Keep the failed attempt and its test report."
            : "Commit this failure and block production. Further work requires a new linked run."}
        </p>
      </Show>
      <Show when={operation === "rerun"}>
        <p>
          Start a new run at {w.view()?.about?.sourceRevision} · {w.view()?.about?.definition}. No approvals
          carry over.
        </p>
        <label>
          Selection{" "}
          <select
            aria-label="Selection"
            value={selection()}
            onChange={(e) => choose(e.currentTarget.value === "all" ? "all" : "failed")}
          >
            <option value="failed">Failed work</option>
            <option value="all">Rebuild all checks</option>
          </select>
        </label>
        <Show
          when={plan()}
          fallback={<p role="status">{error() ? "Preview unavailable." : "Loading preview…"}</p>}
        >
          {(v) => (
            <div class="plan">
              <For each={v().jobs}>
                {(j) => (
                  <div>
                    <b>{label(j.action)}</b>
                    <code>{j.label}</code>
                    <small>{j.reason}</small>
                  </div>
                )}
              </For>
              <p>Preview valid until {clock(v().expiresAt)} UTC</p>
            </div>
          )}
        </Show>
      </Show>
      <Show when={!p.eligible}>
        <p>Live confirmation required. Check the current run before continuing.</p>
      </Show>
      <div class="controls">
        <button class="button" onClick={() => dialog.close()}>
          Go back
        </button>
        <button class="button primary" disabled={!canConfirm()} onClick={confirm}>
          {operation === "rerun" ? "Start linked run" : `Confirm ${names[operation].toLowerCase()}`}
        </button>
      </div>
    </dialog>
  )
}

export function QueuePage() {
  const w = useContext(Workspace)
  const [data, set] = createSignal<Queue>()
  const [error, fail] = createSignal(false)
  createEffect(
    () => w.server() && w.activity().view?.cursor,
    (cursor) => {
      set(undefined)
      fail(false)
      if (!cursor) return
      const local = new AbortController()
      void w
        .queue(cursor, local.signal)
        .then((q) => {
          if (!local.signal.aborted) set(q)
        })
        .catch(() => {
          if (!local.signal.aborted) fail(true)
        })
      return () => local.abort()
    },
  )
  return (
    <Show when={w.server()} fallback={<Unavailable />}>
      <section class="page">
        <div class="title">
          <h1>Queue</h1>
        </div>
        <ServerTabs />
        <p>
          {w.server()?.queuedJobs} queued · Cleanup holds shown separately · {w.activity().status}
        </p>
        <Show when={data()} fallback={<p>{error() ? "Queue unavailable." : "Loading queue…"}</p>}>
          {(q) => (
            <For each={q().items} fallback={<p>No visible waits.</p>}>
              {(i) => (
                <article class="wait-row">
                  <h2>
                    <a href={`/orgs/${i.orgId}/runs/${i.runId}`}>
                      #{i.number} · {i.label}
                    </a>
                  </h2>
                  <b>
                    {i.reason === "capacity"
                      ? "Waiting for capacity"
                      : i.reason === "isolation_unavailable"
                        ? "Placement impossible"
                        : i.reason === "stopping"
                          ? "Stopping · cleanup hold"
                          : "Waiting for cleanup"}
                  </b>
                  <p>{i.explanation}</p>
                  <Show when={i.ready}>
                    {(time) => (
                      <p>
                        Ready {new Date(time()).toISOString().slice(11, 19)} UTC ·{" "}
                        {Math.max(
                          0,
                          Math.floor(((w.activity().confirmed ?? w.time()) - Date.parse(time())) / 1000),
                        )}
                        s · {i.cpu} CPU · {i.gib} GiB
                      </p>
                    )}
                  </Show>
                  <small>{i.workerHeld ? "Worker held" : "No worker held"}</small>
                </article>
              )}
            </For>
          )}
        </Show>
      </section>
    </Show>
  )
}
