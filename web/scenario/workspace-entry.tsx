import { createSignal, For, Show } from "solid-js"
import { render } from "@solidjs/web"
import { useNavigate, useInRouter, useLocation } from "@solidjs/router"
import { presets, results } from "./commerce"
import { artifactCases } from "./resources"
import { accessCases, qaCases, qaLabels } from "./admin"
import { App } from "../src/app"
import { HostLinks } from "../src/admin-page"
import { runPath } from "../src/run-path"
import { createDriver, modes, type Mode } from "./driver"
import "./tools.css"

const driver = createDriver()
const [mode, choose] = createSignal<Mode>("Operator")
const [step, setStep] = createSignal(driver.step)
const [stalled, stall] = createSignal(false)
const [playing, play] = createSignal(false)
let timer: number
const [lost, setLost] = createSignal(false)
const [race, setRace] = createSignal(false)
const [available, allow] = createSignal(true)
const [pool, setPool] = createSignal<boolean>()
driver.source.clock(new AbortController().signal, () => {
  if (driver.mode !== mode()) {
    choose(driver.mode)
    if (driver.mode === "Signed out") stop()
  }
  setStep(driver.step)
  setLost(driver.actions.lost)
  setRace(driver.actions.racing)
  allow(driver.actions.canAdvance)
  const linked = driver.actions.branch?.linked
  setPool(linked?.state === "queued" ? linked.blocked : undefined)
  if (driver.actions.branch || driver.step > 2) stop()
})
function stop() {
  clearInterval(timer)
  play(false)
}
function advance() {
  driver.advance()
  setStep(driver.step)
}
function replay(manual = false) {
  stop()
  driver.replay(true)
  setStep(driver.step)
  stall(false)
  if (manual) return
  play(true)
  let seconds = 0
  timer = window.setInterval(() => {
    seconds++
    driver.second()
    setStep(driver.step)
    if (seconds === 7) stop()
  }, 1000)
}
function watchProgress() {
  stop()
  play(true)
  timer = window.setInterval(() => {
    driver.progress()
    if (!driver.canWatchProgress) stop()
  }, 500)
}
function Tools() {
  let dialog!: HTMLDialogElement
  const [reads, measure] = createSignal("")
  const navigate = useInRouter() ? useNavigate() : undefined
  const route = useInRouter() ? useLocation() : undefined
  const deliveryRoute = () => /\/(approvals|releases)(\/|$)/.test(route?.pathname ?? "")
  const projectRoute = () =>
    /\/(repositories|pipelines)(\/|$)|\/server\/workers/.test(route?.pathname ?? "")
  const artifactRoute = () => /\/artifacts(\/|$)/.test(route?.pathname ?? "")
  const adminRoute = () =>
    /\/(administration|credentials|access|environments|account)(\/|$)/.test(route?.pathname ?? "")
  const [opened, show] = createSignal(0)
  function restart(manual = false) {
    const base = runPath(location.pathname)
    if (base !== location.pathname) navigate?.(base, { replace: true })
    replay(manual)
  }
  const canPlay = () => !deliveryRoute() && (mode() === "Operator" || mode() === "Observer")
  return (
    <div class="tools">
      <Show when={mode() === "Signed out"}>
        <Login />
      </Show>
      <Show when={canPlay() && !adminRoute()}>
        <button class="replay" onClick={() => (playing() ? stop() : restart())}>
          {playing() ? "Pause" : "Replay"}
        </button>
      </Show>
      <button
        class="button"
        onClick={() => {
          measure(`Log reads: ${driver.logReads} · Following: ${driver.output.active}`)
          show((n) => n + 1)
          dialog.showModal()
        }}
      >
        Scenario <span>· {mode()}</span>
      </button>
      <dialog
        aria-label="Scenario controls"
        ref={(d) => {
          dialog = d
        }}
      >
        <h2>Scenario controls</h2>
        <p>Simulation · commands affect this recording only</p>
        <label>
          Viewer
          <select
            value={mode()}
            onChange={(e) => {
              const next = e.currentTarget.value as Mode
              dialog.close()
              stop()
              choose(next)
              driver.change(next)
              stall(false)
              setStep(driver.step)
            }}
          >
            <For each={modes}>{(m) => <option>{m}</option>}</For>
          </select>
        </label>
        <Show when={mode() !== "Signed out" && route?.pathname.startsWith("/account/")}>
          <button
            class="button"
            onClick={() => {
              dialog.close()
              driver.change("Signed out")
              expired(true)
            }}
          >
            Expire browser session
          </button>
        </Show>
        <Show
          when={deliveryRoute() && ["Operator", "Cam", "Release operator"].includes(mode()) && opened()}
          keyed
        >
          {(_key) => <DeliveryTools close={() => dialog.close()} />}
        </Show>
        <Show when={canPlay()}>
          <Show keyed when={mode() === "Operator" && adminRoute() && opened()}>
            {(_key) => <AdminTools path={route!.pathname} close={() => dialog.close()} />}
          </Show>
          <Show keyed when={mode() === "Operator" && projectRoute() && opened()}>
            {(_key) => (
              <>
                <For each={driver.managed.options()}>
                  {(name) => (
                    <button
                      class="button"
                      onClick={() => {
                        dialog.close()
                        driver.managed.event(name)
                      }}
                    >
                      {name}
                    </button>
                  )}
                </For>
                <button
                  class="button"
                  onClick={() => {
                    dialog.close()
                    driver.managed.drop()
                  }}
                >
                  {driver.managed.lost ? "Restore management reply" : "Lose management reply"}
                </button>
                <button
                  class="button"
                  onClick={() => {
                    dialog.close()
                    driver.managed.race()
                  }}
                >
                  Invalidate management preview
                </button>
              </>
            )}
          </Show>
          <Show keyed when={mode() === "Operator" && artifactRoute() && opened()}>
            {(_key) => (
              <label>
                Docs file access
                <select
                  onChange={(e) => {
                    const v = e.currentTarget.value
                    if (Object.hasOwn(artifactCases, v)) {
                      dialog.close()
                      driver.managed.policy(v as keyof typeof artifactCases)
                    }
                  }}
                >
                  <option value="">Select a policy case…</option>
                  <For each={Object.entries(artifactCases)}>
                    {(entry) => <option value={entry[0]}>{entry[1].label}</option>}
                  </For>
                </select>
              </label>
            )}
          </Show>
          <Show when={mode() === "Operator" && !adminRoute()}>
            <p>{reads()}</p>
            <Show
              when={
                opened() &&
                !playing() &&
                step() === 2 &&
                driver.canWatchProgress &&
                route?.pathname === "/orgs/o1/pipelines/p1"
              }
            >
              <button
                class="button"
                onClick={() => {
                  dialog.close()
                  watchProgress()
                }}
              >
                Watch stage progress
              </button>
            </Show>
            <button
              class="button"
              aria-pressed={lost() ? "true" : "false"}
              onClick={() => {
                driver.actions.toggleLoss()
                setLost(driver.actions.lost)
                dialog.close()
              }}
            >
              {lost() ? "Restore next reply" : "Lose next command reply"}
            </button>
            <button
              class="button"
              aria-pressed={race() ? "true" : "false"}
              onClick={() => {
                driver.actions.toggleRace()
                setRace(driver.actions.racing)
                dialog.close()
              }}
            >
              {race() ? "Disable deadline race" : "Race retry deadline"}
            </button>
            <button
              class="button"
              onClick={() => {
                driver.actions.expire()
                dialog.close()
              }}
            >
              Expire command receipts
            </button>
            <button
              class="button"
              onClick={() => {
                driver.actions.invalidate()
                dialog.close()
              }}
            >
              Invalidate next rerun preview
            </button>
            <Show when={pool() !== undefined}>
              <button
                class="button"
                onClick={() => {
                  driver.actions.togglePool()
                  dialog.close()
                }}
              >
                {pool() ? "Restore isolated pool" : "Remove isolated pool"}
              </button>
            </Show>
            <button
              class="button"
              onClick={() => {
                dialog.close()
                restart(true)
              }}
            >
              Start at discovery
            </button>
            <button
              class="button"
              disabled={step() < 2}
              onClick={() => {
                driver.rejectExpansion()
                dialog.close()
              }}
            >
              Reject expansion on #190
            </button>
            <button
              class="button"
              onClick={() => {
                driver.output.expire()
                dialog.close()
              }}
            >
              Expire log cursors
            </button>
            <button
              class="button"
              onClick={() => {
                driver.output.revoke()
                dialog.close()
              }}
            >
              Revoke log access
            </button>
          </Show>
          <button
            class="button"
            disabled={playing() || stalled() || step() === 8 || !available()}
            onClick={() => {
              advance()
              dialog.close()
            }}
          >
            Next event
          </button>
          <button
            class="button"
            onClick={() => {
              driver.expire()
              dialog.close()
            }}
          >
            Expire history pages
          </button>
          <button
            class="button"
            onClick={() => {
              stop()
              driver.toggleStall()
              stall(driver.stalled)
              dialog.close()
            }}
          >
            {stalled() ? "Restore activity" : "Stall activity"}
          </button>
        </Show>
        <button class="button" onClick={() => dialog.close()}>
          Close
        </button>
      </dialog>
    </div>
  )
}
const [sessionExpired, expired] = createSignal(false)
function Login() {
  const [message, set] = createSignal("")
  const [state, select] = createSignal("Available")
  function login(oidc: boolean) {
    if (oidc && state() === "Provider unavailable")
      return set("Identity provider unavailable. No session created.")
    if (state() === "Suspended") return set("Sign-in unavailable. Contact an administrator.")
    if (
      state() === "Additional verification" &&
      (oidc || message() !== "Additional verification required.")
    )
      return set("Additional verification required.")
    driver.signIn(
      state() === "Additional verification" ? "Additional verification" : oidc ? "OIDC" : "Local passkey",
    )
    expired(false)
  }
  return (
    <section class="login-case">
      <Show when={sessionExpired()}>
        <p>Session expired. Sign in again to continue.</p>
      </Show>
      <p>Sign-in simulation · no credentials requested</p>
      <label>
        Sign-in scenario
        <select
          onChange={(e) => {
            select(e.currentTarget.value)
            set("")
          }}
        >
          <For each={["Available", "Provider unavailable", "Suspended", "Additional verification"]}>
            {(v) => <option>{v}</option>}
          </For>
        </select>
      </label>
      <button class="button" onClick={() => login(true)}>
        Simulate OIDC sign-in
      </button>
      <button class="button" onClick={() => login(false)}>
        {message() === "Additional verification required."
          ? "Simulate verification"
          : "Simulate passkey sign-in"}
      </button>
      <p role="status">{message()}</p>
    </section>
  )
}
function AdminTools(p: { path: string; close: () => void }) {
  const a = driver.managed.admin
  const run = (action: () => void) => {
    p.close()
    action()
  }
  return (
    <>
      <Show when={p.path.includes("/access")}>
        <label>
          Access recording
          <select
            onChange={(e) => {
              const next = accessCases.find((s) => s === e.currentTarget.value)
              if (next) run(() => a.selectAccess(next))
            }}
          >
            <option value="">Choose a starting point…</option>
            <For each={accessCases}>{(v) => <option>{v}</option>}</For>
          </select>
        </label>
        <button class="button" onClick={() => run(a.expire)}>
          Expire delegation on confirm
        </button>
        <button class="button" onClick={() => run(() => driver.delivery.reset("Before removal"))}>
          Before Ben leaves
        </button>
        <For
          each={driver.delivery
            .options()
            .filter((e) => ["Remove Ben", "Membership stale", "Refresh membership"].includes(e))}
        >
          {(e) => (
            <button class="button" onClick={() => run(() => driver.delivery.event(e))}>
              {e}
            </button>
          )}
        </For>
      </Show>
      <Show when={/\/(environments|credentials)/.test(p.path)}>
        <label>
          QA recording
          <select
            onChange={(e) => {
              const key = e.currentTarget.value
              if (Object.hasOwn(qaCases, key)) run(() => a.selectQA(key as keyof typeof qaCases))
            }}
          >
            <option value="">Choose a starting point…</option>
            <For each={Object.entries(qaCases)}>{([k, v]) => <option value={k}>{v.title}</option>}</For>
          </select>
        </label>
        <For each={a.options()}>
          {(e) => (
            <button class="button" onClick={() => run(() => a.advance(e))}>
              {qaLabels[e]}
            </button>
          )}
        </For>
      </Show>
      <Show when={p.path.includes("notifications") && a.delivery === "retry_scheduled"}>
        <For each={["accepted", "unknown", "failed", "suppressed"] as const}>
          {(result) => (
            <button class="button" onClick={() => run(() => a.deliver(result))}>
              {result === "suppressed" ? "Withdraw email authorization" : `Delivery ${result}`}
            </button>
          )}
        </For>
      </Show>
      <Show when={p.path.includes("/audit")}>
        <button class="button" onClick={() => run(a.toggleGap)}>
          {a.gap ? "Restore audit coverage" : "Missing audit interval"}
        </button>
      </Show>
      <button class="button" onClick={() => run(driver.managed.drop)}>
        {driver.managed.lost ? "Restore management reply" : "Lose management reply"}
      </button>
      <button class="button" onClick={() => run(driver.managed.race)}>
        Invalidate management preview
      </button>
    </>
  )
}
function DeliveryTools(p: { close: () => void }) {
  const d = driver.delivery
  const run = (action: () => void) => {
    p.close()
    action()
  }
  return (
    <>
      <p>
        Cam can vote for Billing. The Release operator can check uncertain results. Changing viewers keeps
        the rollout.
      </p>
      <label>
        Start a new recording
        <select
          aria-label="Delivery recording"
          onChange={(e) => {
            const preset = presets.find((s) => s === e.currentTarget.value)
            if (preset) run(() => d.reset(preset))
          }}
        >
          <option value="">Choose a starting point…</option>
          <For each={presets}>{(name) => <option>{name}</option>}</For>
        </select>
      </label>
      <For each={d.options()}>
        {(action) => (
          <button class="button" onClick={() => run(() => d.event(action))}>
            {action}
          </button>
        )}
      </For>
      <Show when={d.checking}>
        <p>Observation result</p>
        <For each={results.filter((r) => r !== "Provider rollback" || d.checking === "component")}>
          {(result) => (
            <button class="button" onClick={() => run(() => d.resolve(result))}>
              {result}
            </button>
          )}
        </For>
      </Show>
      <Show when={mode() === "Cam" && d.index()?.[0]?.canReview}>
        <button class="button" onClick={() => run(d.toggleRace)}>
          {d.racing ? "Keep original binding" : "Replace artifact during vote"}
        </button>
      </Show>
      <Show when={mode() !== "Operator"}>
        <button class="button" onClick={() => run(d.toggleLoss)}>
          {d.lost ? "Restore next reply" : "Lose next command reply"}
        </button>
        <button class="button" onClick={() => run(d.expire)}>
          Expire command receipts
        </button>
      </Show>
      <button class="button" onClick={() => run(d.toggleStall)}>
        {d.stalled ? "Restore detail" : "Stall detail"}
      </button>
    </>
  )
}
function explore(kind: "setup" | "recovery") {
  if (kind === "recovery")
    return (
      <a class="button" href="/recovery" target="_blank" rel="noopener">
        Explore isolated recovery ↗
      </a>
    )
  return (
    <div class="side-facts">
      <h2>First setup</h2>
      <p>Explore a separate installation. Your current workspace stays open.</p>
      <ol class="steps">
        <For each={["Sign in", "Organization", "Worker", "Recovery", "Repository", "First check"]}>
          {(s) => <li>{s}</li>}
        </For>
      </ol>
      <a class="button primary" href="/setup" target="_blank" rel="noopener">
        Explore first setup ↗
      </a>
    </div>
  )
}
render(
  () => (
    <HostLinks value={explore}>
      <App source={driver.source} tools={Tools} />
    </HostLinks>
  ),
  document.getElementById("root")!,
)
