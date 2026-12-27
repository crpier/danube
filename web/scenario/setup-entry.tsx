import { createSignal, For, Show } from "solid-js"
import { render } from "@solidjs/web"
import "../src/style.css"
import "../src/resources.css"
import "../src/admin.css"
import "../src/execution.css"
import "./tools.css"
import { Setup, IsolatedRecovery } from "../src/setup-page"
import { scenes, setupDriver, recoveryDriver } from "./setup"

export function FirstSetup() {
  const source = setupDriver()
  let dialog!: HTMLDialogElement
  const [lost, set] = createSignal(false)
  const tools = (
    <div class="tools">
      <button
        class="button"
        onClick={() => {
          set(source.lost)
          dialog.showModal()
        }}
      >
        Scenario
      </button>
      <dialog
        aria-label="Setup scenarios"
        ref={(e) => {
          dialog = e
        }}
      >
        <h2>Setup scenarios</h2>
        <p>Isolated simulation · No real identities, host actions or jobs.</p>
        <label>
          Setup recording
          <select
            aria-label="Setup recording"
            onChange={(e) => {
              const scene = e.currentTarget.value
              if (Object.hasOwn(scenes, scene)) {
                source.reset(scene as keyof typeof scenes)
                dialog.close()
                set(false)
                e.currentTarget.value = ""
              }
            }}
          >
            <option value="">Choose a starting point…</option>
            <For each={Object.entries(scenes)}>{([id, v]) => <option value={id}>{v.title}</option>}</For>
          </select>
        </label>
        <button
          class="button"
          onClick={() => {
            source.drop()
            set(source.lost)
            dialog.close()
          }}
        >
          {lost() ? "Restore setup reply" : "Lose setup reply"}
        </button>
        <button class="button" onClick={() => dialog.close()}>
          Close
        </button>
      </dialog>
    </div>
  )
  return (
    <Setup
      source={source}
      tools={"scenarioControls" in document.documentElement.dataset ? tools : null}
      events={() => {
        const items = source.options()
        return (
          <Show when={items.length}>
            <div class="callout">
              <strong>Simulate an external event</strong>
              <div class="fields">
                <For each={items}>
                  {(i) => (
                    <button class="button" onClick={() => source.event(i.id)}>
                      {i.label}
                    </button>
                  )}
                </For>
              </div>
            </div>
          </Show>
        )
      }}
    />
  )
}
export function Recovery() {
  const source = recoveryDriver()
  const [data, set] = createSignal(source.read())
  return (
    <IsolatedRecovery
      snapshot={data()}
      tools={<span>Simulation</span>}
      events={
        <Show when={data().checks.find((c) => !c.verified)}>
          {(c) => (
            <div class="fields">
              <button
                class="button"
                onClick={() => {
                  source.next()
                  set(source.read())
                }}
              >
                Simulate verification · {c().id.replaceAll("_", " ")}
              </button>
            </div>
          )}
        </Show>
      }
    />
  )
}
render(
  () => (location.pathname === "/setup" ? <FirstSetup /> : <Recovery />),
  document.getElementById("root")!,
)
