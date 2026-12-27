import { createSignal, createEffect, For, onSettled, Show, useContext } from "solid-js"
import { Workspace, clock } from "./workspace"
import type { Action, Inputs, Kind, Projects, Registration, Resource, ResourcePlan } from "./resources"
import { Badge, Dot, label, Unavailable } from "./ui"
import "./resources.css"

export function useResource<K extends Kind>(kind: K) {
  const w = useContext(Workspace)
  const [data, set] = createSignal<Extract<Resource, { kind: K }>>()
  const [failed, fail] = createSignal(false)
  const cursor = () => (w.viewer.resources?.includes(kind) ? w.activity().view?.cursor : undefined)
  createEffect(cursor, (c) => {
    fail(false)
    if (!c) {
      set(undefined)
      return
    }
    const request = new AbortController()
    void w
      .resources(kind, c, request.signal)
      .then((result) => {
        if (!request.signal.aborted) set(() => result)
      })
      .catch(() => {
        if (!request.signal.aborted) {
          set(undefined)
          fail(true)
        }
      })
    return () => request.abort()
  })
  return {
    data,
    empty: () =>
      failed() || !w.viewer.resources?.includes(kind)
        ? "Unavailable"
        : w.activity().view
          ? "Loading"
          : w.activity().status,
    live: () => !!data() && data()?.cursor === cursor() && w.activity().status === "Live",
  }
}
export function useReview(current: () => boolean) {
  const w = useContext(Workspace)
  const [plan, show] = createSignal<ResourcePlan>()
  const [working, busy] = createSignal(false)
  const [message, set] = createSignal("")
  const [submitted, track] = createSignal<string>()
  const local = new AbortController()
  onSettled(() => () => local.abort())
  const ready = () =>
    w.managementAvailable &&
    current() &&
    !working() &&
    !["sending", "checking", "unknown", "expired"].includes(w.change()?.state ?? "")
  async function review(a: Action) {
    if (!ready()) return
    set("")
    busy(true)
    try {
      const p = await w.planResource(a, w.activity().view!.cursor, local.signal)
      if (!local.signal.aborted) show(p)
    } catch {
      if (!local.signal.aborted) set("Preview unavailable. Check current inputs and permissions.")
    } finally {
      if (!local.signal.aborted) busy(false)
    }
  }
  return { review, ready, message, plan, submitted, track, close: () => show(undefined) }
}
export type Review = ReturnType<typeof useReview>
function Confirmation(p: { plan: ResourcePlan; controls: Review }) {
  const w = useContext(Workspace)
  const valid = () =>
    p.controls.ready() &&
    w.activity().view?.cursor === p.plan.cursor &&
    w.time() < Date.parse(p.plan.expiresAt)
  let modal!: HTMLDialogElement
  onSettled(() => {
    modal.showModal()
    return () => modal.close()
  })
  return (
    <dialog
      class="confirm"
      aria-label="Review changes"
      ref={(el) => {
        modal = el
      }}
      onClose={p.controls.close}
    >
      <h2>{p.plan.title}</h2>
      <p>
        {w.viewer.actorId} · {p.plan.action.target} · {p.plan.starts}{" "}
        {p.plan.starts === 1 ? "start" : "starts"}
      </p>
      <Show when={p.plan.source}>
        {(s) => (
          <strong>
            {s().ref} @ {s().commit} · {s().definition}
          </strong>
        )}
      </Show>
      <ul>
        <For each={p.plan.effects}>{(line) => <li>{line}</li>}</For>
      </ul>
      <p>Preview expires at {clock(p.plan.expiresAt)} UTC</p>
      <Show when={!valid()}>
        <p role="status">Preview changed or expired. Close and review again.</p>
      </Show>
      <div class="controls">
        <button class="button" onClick={() => modal.close()}>
          Go back
        </button>
        <button
          class="button primary"
          disabled={!valid()}
          onClick={() => {
            if (!valid()) return
            p.controls.track(p.plan.planId)
            void w.manage.submit(p.plan)
            p.controls.close()
            requestAnimationFrame(() => document.querySelector<HTMLElement>(".change-result")?.focus())
          }}
        >
          Confirm
        </button>
      </div>
    </dialog>
  )
}
export function ChangeResult(p: { controls: Review }) {
  const w = useContext(Workspace)
  const receipt = () => {
    const v = w.change()
    return v?.state === "done" ? v.receipt : undefined
  }
  const visible = () => {
    const v = w.change()
    if (v?.state === "done" && v.receipt.planId !== p.controls.submitted()) return
    if (v?.state === "refused" && !p.controls.submitted()) return
    return v
  }
  return (
    <>
      <div role="status" tabindex="-1" class="change-result">
        <Show when={!w.managementAvailable}>
          Read only · Management commands are unavailable in this client.
        </Show>
        <Show
          when={p.controls.message()}
          fallback={
            <Show when={visible()}>
              {(v) => (
                <Show
                  when={receipt()}
                  fallback={
                    <Show
                      when={v().state === "unknown"}
                      fallback={
                        v().state === "expired"
                          ? "Receipt unavailable. Inspect history before continuing."
                          : v().state === "refused"
                            ? "Change refused. Preview again against the current revision."
                            : "Checking command…"
                      }
                    >
                      Confirmation pending.{" "}
                      <button
                        class="button"
                        onClick={(e) => {
                          const pending = w.change()
                          if (pending?.state !== "unknown") return
                          p.controls.track(pending.planId)
                          e.currentTarget.closest<HTMLElement>(".change-result")?.focus()
                          void w.manage.recover()
                        }}
                      >
                        Check receipt
                      </button>
                    </Show>
                  }
                >
                  {(r) => (
                    <>
                      <Dot state="verified" />
                      {r().summary} · {r().commandId}
                      <Show when={r().run}>
                        {(row) => (
                          <a href={`/orgs/${row().orgId}/runs/${row().id}`}>View run #{row().number}</a>
                        )}
                      </Show>
                    </>
                  )}
                </Show>
              )}
            </Show>
          }
        >
          {p.controls.message()}
        </Show>
      </div>
      <Show when={p.controls.plan()}>{(plan) => <Confirmation plan={plan()} controls={p.controls} />}</Show>
    </>
  )
}
function Start(p: { controls: Review; pipeline: Registration; trial?: boolean }) {
  const item = () => p.pipeline
  const [source, select] = createSignal("")
  const [backend, choose] = createSignal<"SQLite" | "MariaDB" | "All">("All")
  const [seconds, duration] = createSignal(1800)
  const [minutes, minutesSet] = createSignal<15 | 60>(15)
  const [suite, suiteSet] = createSignal<"standard" | "extended">("standard")
  const inputs = (): Inputs => {
    switch (item().input) {
      case "database":
        return { kind: "database", backend: backend(), seconds: seconds() }
      case "duration":
        return { kind: "duration", minutes: minutes() }
      case "suite":
        return { kind: "suite", suite: suite() }
      case "none":
        return { kind: "none" }
    }
  }
  const valid = () =>
    item().input !== "database" || (Number.isInteger(seconds()) && seconds() >= 30 && seconds() <= 1800)
  function preview() {
    const { orgId, id: target } = item()
    const values = inputs()
    if (p.trial && values.kind === "database")
      void p.controls.review({ orgId, target, operation: "trial", inputs: values })
    else
      void p.controls.review({
        orgId,
        target,
        operation: "start",
        ref: source() || item().sources[0]!.ref,
        inputs: values,
      })
  }
  return (
    <div class="start-form">
      <div class="fields">
        <Show when={!p.trial}>
          <label>
            Source branch
            <select
              value={source() || item().sources[0]!.ref}
              onChange={(e) => select(e.currentTarget.value)}
            >
              <For each={item().sources} keyed={(s) => s.ref}>
                {(s) => (
                  <option value={s().ref}>
                    {s().ref} · {s().commit}
                  </option>
                )}
              </For>
            </select>
          </label>
        </Show>
        <Show when={item().input === "database"}>
          <label>
            Database backend
            <select
              value={backend()}
              onChange={(e) => choose(e.currentTarget.value as ReturnType<typeof backend>)}
            >
              <option>All</option>
              <option>SQLite</option>
              <option>MariaDB</option>
            </select>
          </label>
          <label>
            Duration (seconds)
            <input
              type="number"
              min="30"
              max="1800"
              value={seconds()}
              aria-invalid={valid() ? "false" : "true"}
              aria-describedby="range-help"
              onInput={(e) => duration(e.currentTarget.valueAsNumber)}
            />
          </label>
        </Show>
        <Show when={item().input === "duration"}>
          <label>
            Duration
            <select onChange={(e) => minutesSet(e.currentTarget.value === "60" ? 60 : 15)}>
              <option value="15">15 minutes</option>
              <option value="60">60 minutes</option>
            </select>
          </label>
        </Show>
        <Show when={item().input === "suite"}>
          <label>
            Test suite
            <select
              onChange={(e) => suiteSet(e.currentTarget.value === "extended" ? "extended" : "standard")}
            >
              <option>standard</option>
              <option>extended</option>
            </select>
          </label>
        </Show>
        <button class="button primary" disabled={!valid() || !p.controls.ready()} onClick={preview}>
          {p.trial ? "Preview trial" : "Preview run"}
        </button>
      </div>
      <Show when={item().input === "database"}>
        <p id="range-help">
          {valid()
            ? "Defaults: all backends · 1,800 seconds · 4 variants"
            : "Enter a whole number from 30 to 1,800."}
        </p>
      </Show>
    </div>
  )
}
function Settings(p: { item: Registration; controls: Review; data: Projects }) {
  const item = () => p.item
  const [id, choose] = createSignal("")
  const base = () => ({ orgId: item().orgId, target: item().id })
  const action = (operation: "pause" | "retire" | "restore" | "resume" | "removeSchedule") =>
    p.controls.review({ ...base(), operation })
  const schedule = () =>
    p.data.schedules.find((s) => s.id === (item().schedule || id())) ?? p.data.schedules[0]
  return (
    <div class="settings">
      <h2>{item().manageable ? "Pipeline management" : "Manual start"}</h2>
      <p>
        {item().id} · {item().definition} · {item().owner} · <strong>{label(item().state)}</strong>
      </p>
      <Show when={item().state === "active"}>
        <Start pipeline={item()} controls={p.controls} />
      </Show>
      <Show when={item().manageable}>
        <Show when={item().state === "active" && schedule()}>
          {(s) => (
            <div class="schedule">
              <h3>Schedule</h3>
              <div class="fields">
                <Show when={!item().schedule} fallback={<strong>{s().label}</strong>}>
                  <label>
                    Frequency
                    <select value={s().id} onChange={(e) => choose(e.currentTarget.value)}>
                      <For each={p.data.schedules} keyed={(s) => s.id}>
                        {(option) => <option value={option().id}>{option().label}</option>}
                      </For>
                    </select>
                  </label>
                </Show>
                <button
                  class="button"
                  disabled={!p.controls.ready()}
                  onClick={() =>
                    item().schedule
                      ? action("removeSchedule")
                      : p.controls.review({ ...base(), operation: "schedule", scheduleId: s().id })
                  }
                >
                  {item().schedule ? "Remove schedule" : "Add schedule"}
                </button>
              </div>
              <p>Next three · {s().next.join(" · ")} · UTC</p>
            </div>
          )}
        </Show>
        <div class="fields">
          <For
            each={
              item().state === "active"
                ? (["pause"] as const)
                : item().state === "paused"
                  ? (["resume", "retire"] as const)
                  : (["restore"] as const)
            }
          >
            {(op) => (
              <button class="button" disabled={!p.controls.ready()} onClick={() => action(op)}>
                {label(op)} pipeline
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}
export function PipelineControls(p: { org: string; id: string; configuration: boolean }) {
  const view = useResource("projects")
  const controls = useReview(view.live)
  const item = () => view.data()?.pipelines.find((i) => i.orgId === p.org && i.id === p.id)
  const [open, toggle] = createSignal(false)
  return (
    <Show when={item()}>
      {(row) => (
        <div class="resources">
          <Show when={!p.configuration && row().state === "active"}>
            <button
              class="button start-pipeline"
              aria-expanded={open() ? "true" : "false"}
              onClick={() => toggle(!open())}
            >
              Run pipeline
            </button>
          </Show>
          <Show when={p.configuration || open() || row().state !== "active"}>
            <Settings item={row()} controls={controls} data={view.data()!} />
          </Show>
          <ChangeResult controls={controls} />
        </div>
      )}
    </Show>
  )
}
export function Repositories(p: { org?: string; id?: string }) {
  const view = useResource("projects")
  const controls = useReview(view.live)
  const [tab, go] = createSignal("Definitions")
  const repo = () => view.data()?.repository
  return (
    <Show
      when={repo() && (!p.id || (p.id === repo()?.id && p.org === repo()?.orgId))}
      fallback={<Unavailable status={repo() ? "Unavailable" : view.empty()} />}
    >
      <section class="page resources">
        <h1>Repositories</h1>
        <Show when={repo()}>
          {(r) => {
            const base = () => ({ orgId: r().orgId, target: r().id })
            const change = (operation: "enable" | "connect" | "repair" | "tryProposal") =>
              controls.review({ ...base(), operation })
            const pipelines = () =>
              view.data()!.pipelines.filter((i) => i.project === r().project && i.orgId === r().orgId)
            return (
              <>
                <div class="title resource-heading">
                  <h2>
                    <a href={`/orgs/${r().orgId}/repositories/${r().id}`}>{r().name}</a>
                  </h2>
                  <Badge state={r().access} />
                </div>
                <p>
                  {r().provider} · {r().id} · {r().project} · {r().branch} @ {r().commit}
                </p>
                <ChangeResult controls={controls} />
                <Show
                  when={r().access !== "missing"}
                  fallback={
                    <div class="callout">
                      App access missing. Grant the installation access to this repository before scanning.
                    </div>
                  }
                >
                  <div class="resource-grid">
                    <div>
                      <Show
                        when={r().access === "connected"}
                        fallback={
                          <article class="panel">
                            <h2>Connect with checks only</h2>
                            <p>
                              Scan <code>danube/pipelines/*.blood</code> on {r().branch}. Enable checks
                              separately. Connection starts zero jobs.
                            </p>
                            <p>
                              Push and pull request events are recorded after connection. No publication or
                              deployment grants.
                            </p>
                            <button
                              class="button primary"
                              disabled={!controls.ready()}
                              onClick={() => change("connect")}
                            >
                              Preview connection
                            </button>
                          </article>
                        }
                      >
                        <Show when={r().gap}>
                          {(commit) => (
                            <div class="callout">
                              Missing push · current tip {commit()}{" "}
                              <button
                                class="button"
                                disabled={!controls.ready()}
                                onClick={() => change("repair")}
                              >
                                Repair missed push
                              </button>
                            </div>
                          )}
                        </Show>
                        <Show when={r().invalid}>
                          {(v) => <div class="callout bad">{v()} · active check retained</div>}
                        </Show>
                        <Show when={r().required}>
                          {(q) => (
                            <article class="panel">
                              <div class="title">
                                <Badge state="failed" />
                                <h2>Required check failed</h2>
                              </div>
                              <p>
                                {q().branch} @ {q().source} · {q().owner} · merge blocked
                              </p>
                              <strong>
                                Required {q().definition} · {q().jobs.join(" + ")}
                              </strong>
                              <p>
                                <a href={`/orgs/${r().orgId}/runs/${q().run.id}`}>
                                  #{q().run.number} · {q().diagnostic}
                                </a>
                              </p>
                              <strong>
                                Trial {q().proposal} · {q().proposedJobs.join(" + ")} ·{" "}
                                {q().trialPassed ? "passed" : "untried"}
                              </strong>
                              <p>
                                Omits{" "}
                                {q()
                                  .jobs.filter((j) => !q().proposedJobs.includes(j))
                                  .join(", ")}
                                . Fix the required failure and run validation again.
                              </p>
                              <Show when={!q().trialPassed}>
                                <button
                                  class="button"
                                  disabled={!controls.ready()}
                                  onClick={() => change("tryProposal")}
                                >
                                  Try {q().proposal}
                                </button>
                              </Show>
                            </article>
                          )}
                        </Show>
                        <div class="sections">
                          <For each={["Definitions", "Trials", "Events", "History"]}>
                            {(name) => (
                              <button
                                aria-pressed={tab() === name ? "true" : "false"}
                                onClick={() => go(name)}
                              >
                                {name}
                              </button>
                            )}
                          </For>
                        </div>
                        <Show when={tab() === "Definitions"}>
                          <For
                            each={r().discovery}
                            keyed={(d) => d.key}
                            fallback={<p>Add a Blood entry under danube/pipelines/.</p>}
                          >
                            {(d) => {
                              const active = () => pipelines().find((i) => i.name === d().key)
                              const branch = () => d().ref !== r().branch
                              return (
                                <article class="panel">
                                  <div class="title">
                                    <h2>{d().key}</h2>
                                    <Badge
                                      state={active()?.state ?? (branch() ? "branch only" : "available")}
                                    />
                                  </div>
                                  <p>
                                    <code>{d().path}</code> · {d().definition}
                                  </p>
                                  <Show
                                    when={active()}
                                    fallback={
                                      <Show
                                        when={branch()}
                                        fallback={
                                          <button
                                            class="button primary"
                                            disabled={!controls.ready()}
                                            onClick={() => change("enable")}
                                          >
                                            Enable and run
                                          </button>
                                        }
                                      >
                                        <p>
                                          {d().ref} @ {d().commit} · Branch trial only. No required check or
                                          release authority.
                                        </p>
                                        <Start
                                          controls={controls}
                                          trial
                                          pipeline={{
                                            orgId: r().orgId,
                                            id: r().id,
                                            name: d().key,
                                            definition: d().definition,
                                            path: d().path,
                                            project: r().project,
                                            owner: r().contributors,
                                            input: "database",
                                            manageable: false,
                                            state: "active",
                                            sources: [d()],
                                          }}
                                        />
                                      </Show>
                                    }
                                  >
                                    {(item) => (
                                      <>
                                        <p>
                                          {item().id} · {item().owner} ·{" "}
                                          {branch()
                                            ? "Manual starts"
                                            : "Push, pull request and manual starts"}
                                        </p>
                                        <div class="fields">
                                          <a
                                            class="button"
                                            href={`/orgs/${item().orgId}/pipelines/${item().id}`}
                                          >
                                            View runs
                                          </a>
                                          <a
                                            class="button"
                                            href={`/orgs/${item().orgId}/pipelines/${item().id}/configuration`}
                                          >
                                            Manage {item().name}
                                          </a>
                                        </div>
                                      </>
                                    )}
                                  </Show>
                                </article>
                              )
                            }}
                          </For>
                        </Show>
                        <Show when={tab() === "Events"}>
                          <For each={r().events} keyed={(e) => e.id} fallback={<p>No deliveries yet.</p>}>
                            {(e) => (
                              <article class="panel">
                                <strong>
                                  {e().commit} · {e().pipeline}
                                </strong>
                                <p>
                                  {e().reason} ·{" "}
                                  <Show when={e().run} fallback="0 starts">
                                    {(run) => (
                                      <a href={`/orgs/${r().orgId}/runs/${run().id}`}>
                                        Run #{run().number}
                                      </a>
                                    )}
                                  </Show>
                                </p>
                              </article>
                            )}
                          </For>
                        </Show>
                        <Show when={tab() === "Trials"}>
                          <For
                            each={r().trials}
                            keyed={(t) => t.id}
                            fallback={<p>No branch trials yet.</p>}
                          >
                            {(t) => (
                              <article class="panel">
                                <strong>
                                  {t().definition} @ {t().commit} · Passed
                                </strong>
                                <p>{t().summary}</p>Trial only · ineligible for release
                              </article>
                            )}
                          </For>
                        </Show>
                        <Show when={tab() === "History"}>
                          <For each={r().history}>{(entry) => <p>{entry}</p>}</For>
                        </Show>
                      </Show>
                    </div>
                    <div class="side-facts">
                      <h2>Checks only</h2>
                      <p>
                        {r().isolation} · {r().maxAttempts} concurrent attempts
                      </p>
                      <p>
                        {r().cpu} CPU · {r().gib} GiB per attempt
                      </p>
                      <h3>Branch trials</h3>
                      <p>{r().contributors}</p>
                      <h3>Discovery</h3>
                      <p>
                        <code>danube/pipelines/*.blood</code>
                      </p>
                      <Show when={r().access === "connected"}>
                        <p>
                          Shared helper · <code>{r().helper}</code>
                        </p>
                      </Show>
                    </div>
                  </div>
                </Show>
              </>
            )
          }}
        </Show>
      </section>
    </Show>
  )
}
export function ServerTabs() {
  return (
    <nav class="sections" aria-label="Server status">
      <For each={["workers", "queue", "reservations", "health"]}>
        {(name) => <a href={`/server/${name}`}>{label(name)}</a>}
      </For>
    </nav>
  )
}
export function ServerDetails(p: { tab: "workers" | "reservations" | "health" }) {
  const w = useContext(Workspace)
  const view = useResource("server")
  const controls = useReview(view.live)
  return (
    <div class="resources">
      <Show when={view.data()} fallback={<p>{view.empty()}</p>}>
        {(v) => (
          <>
            <Show when={p.tab === "workers"}>
              <h2>Worker capacity</h2>
              <p>Linux x86-64 · Reserved / allocatable after host headroom · {v().dispatch}</p>
              <ChangeResult controls={controls} />
              <For each={v().workers} keyed={(worker) => worker.id}>
                {(worker) => {
                  const used = (kind: "cpu" | "gib") =>
                    worker().assignments.reduce((n, a) => n + a[kind], 0)
                  return (
                    <article class="panel">
                      <div class="title">
                        <Dot state={worker().online ? "healthy" : "failed"} />
                        <h3>{worker().id}</h3>
                        <strong>
                          {worker().online ? "Online" : "Offline"} ·{" "}
                          {worker().draining ? "Draining" : worker().online ? "Admitting" : "No offers"}
                        </strong>
                        <Show when={worker().canManage}>
                          <button
                            class="button"
                            disabled={!controls.ready()}
                            onClick={() =>
                              controls.review({
                                target: worker().id,
                                operation: worker().draining ? "admit" : "drain",
                              })
                            }
                          >
                            {worker().draining ? "Resume" : "Drain"} {worker().id}
                          </button>
                        </Show>
                      </div>
                      <p>
                        {worker().location} · {worker().pool} · {worker().isolation} ·{" "}
                        {worker().draining || !worker().online
                          ? 0
                          : worker().slots - worker().assignments.length}{" "}
                        open slots
                      </p>
                      <div class="meters">
                        <For each={["cpu", "gib", "slots"] as const}>
                          {(kind) => {
                            const value = () =>
                              kind === "slots" ? worker().assignments.length : used(kind)
                            return (
                              <div>
                                {value()} / {worker()[kind]}{" "}
                                {kind === "cpu" ? "CPU" : kind === "gib" ? "GiB" : "slots"}
                                <div>
                                  <span style={{ width: `${(value() / worker()[kind]) * 100}%` }} />
                                </div>
                              </div>
                            )
                          }}
                        </For>
                      </div>
                      <For each={worker().assignments} keyed={(a) => `${a.run}/${a.job}`}>
                        {(a) => (
                          <p>
                            #{a().run} · {a().job} · {a().cleanup ? "Cleanup pending" : "Running"}
                          </p>
                        )}
                      </For>
                    </article>
                  )
                }}
              </For>
            </Show>
            <Show when={p.tab === "reservations"}>
              <h2>Shared resources</h2>
              <p>Approval alone holds neither compute nor the production target.</p>
              <For each={v().reservations} keyed={(r) => r.id}>
                {(r) => (
                  <article class="panel">
                    <h3>{r().id}</h3>
                    <p>
                      {r().owner} · {r().state.replaceAll("_", " ")} since {r().since} UTC
                    </p>
                    <strong>Waiting: {r().waiting}</strong>
                    <p>
                      Capacity {r().capacity} · {r().workersHeld} workers held
                    </p>
                    Release condition: {r().release}
                  </article>
                )}
              </For>
            </Show>
            <Show when={p.tab === "health"}>
              <h2>Health</h2>
              <div class="panel">
                <strong>
                  Controller {v().health.controller} · API {v().health.api}
                </strong>
                <p>Dispatch · {v().dispatch}</p>
                <p>
                  Browser · {w.activity().status} · oldest wait{" "}
                  {v().oldest ? `${clock(v().oldest!)} UTC` : "none"}
                </p>
                <p>
                  Storage {v().health.usedGiB} / {v().health.storageGiB} GiB · generation{" "}
                  {v().health.generation}
                </p>
                <p>
                  Backup {v().health.backupAt} · restore tested {v().health.restoreTest}
                </p>
              </div>
              <h3>Recent events · UTC</h3>
              <For each={[...v().events].reverse()} keyed={(e) => e.at + e.message}>
                {(e) => (
                  <p>
                    <code>{e().at}</code> · {e().message}
                  </p>
                )}
              </For>
            </Show>
          </>
        )}
      </Show>
    </div>
  )
}
