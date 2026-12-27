import { PageInk, InkMotion } from "./blood-ink"
import { ThemeButton } from "./theme"
import { createSignal, For, Show, onSettled, createEffect } from "solid-js"
import type { JSX } from "@solidjs/web"
import { Badge, DanubeMark, label } from "./ui"
import {
  commands,
  decodeSetup,
  decodeRecovery,
  steps,
  stages,
  setupReceipt,
  type SetupCommand,
  type SetupSource,
  type SetupView,
} from "./setup"
import "./setup.css"

function Shell(p: { title: string; subtitle: string; tools?: JSX.Element; children: JSX.Element }) {
  return (
    <div class="app isolated">
      <header>
        <strong class="wordmark">
          <DanubeMark width={26} /> Danube
        </strong>
        {p.tools}
        <InkMotion />
        <ThemeButton />
      </header>
      <main class="page resources admin">
        <PageInk />
        <div class="guide">
          <h1 tabindex="-1">{p.title}</h1>
          <p>{p.subtitle}</p>
          {p.children}
        </div>
      </main>
    </div>
  )
}
type Offer = SetupView["offers"][number]
function Confirm(p: { offer: Offer; close: () => void; submit: () => void }) {
  let modal!: HTMLDialogElement
  onSettled(() => {
    modal.showModal()
    return () => modal.close()
  })
  return (
    <dialog
      class="confirm"
      ref={(el) => {
        modal = el
      }}
      aria-label="Review setup change"
      onClose={p.close}
    >
      <h2>{commands[p.offer.operation]}</h2>
      <ul>
        <For each={p.offer.effects}>{(e) => <li>{e}</li>}</For>
      </ul>
      <div class="controls">
        <button class="button" onClick={() => modal.close()}>
          Go back
        </button>
        <button class="button primary" onClick={p.submit}>
          Confirm
        </button>
      </div>
    </dialog>
  )
}
const titles: Record<SetupView["phase"], string> = {
  missing: "Startup stopped",
  enroll: "Initial operator",
  expired: "Invitation expired",
  used: "Invitation already used",
  second: "Passkey registered",
  recovery: "Second passkey registered",
  login: "Recovery verified",
  owner: "Confirm the first owner",
  project: "Authorize the project",
  worker: "Choose an isolated worker",
  invited: "Waiting for a worker",
  inventory: "Check the worker inventory",
  ready: "Worker ready",
  smoke: "Smoke test passed",
  disconnected: "Worker disconnected",
  backup: "Configure recovery",
  copying: "Verify the backup",
  incomplete: "Backup incomplete",
  restore: "Test an isolated restore",
  source: "Authorize one repository",
  connect: "Verify source access",
  discovered: "Check discovered",
  queued: "First check queued",
  running: "First check running",
  cleanup: "Cleanup pending",
  passed: "First check passed",
}
function Guidance(p: { view: SetupView }) {
  const v = () => p.view,
    s = () => v().status
  const description = () => {
    switch (v().phase) {
      case "missing":
        return "Host console · Expected state volume missing. No replacement database was created. Verify the mount and installation identity locally. Sign-in and dispatch are disabled."
      case "expired":
        return "Deadline reached. Ask the host operator to reissue locally. The previous invitation stays invalid."
      case "used":
        return "No new identity or grant. Sign in with the existing passkey or contact the host operator."
      case "enroll":
        return `${v().replacement ? "Replacement invitation. The original is invalid." : "Setup started locally."} Single use · expires ${v().deadline} UTC. Register a user-verified passkey on the expected HTTPS origin. Public registration is closed.`
      case "second":
        return "The invitation was consumed once. Add a second passkey if available. Verify an independent recovery method before continuing."
      case "recovery":
        return "Both passkeys are registered. Verify an independent recovery method."
      case "login":
        return "Sign in again with your registered passkey. The installation has no organization or project grants yet."
      case "owner":
        return `Signed in as ${s()!.operator} at ${s()!.host}. Installation authority is active. Confirm ownership of ${s()!.orgName} separately.`
      case "project":
        return `${s()!.orgName} ownership confirmed. Catalog maintenance requires its own grant.`
      case "worker":
        return s()!.localAvailable
          ? "A local supervisor shares the host trust boundary. A remote supervisor needs a separate trusted machine. Each check runs in a disposable VM."
          : "Local KVM unavailable. Use an eligible remote supervisor or repair isolation on the host. Cooperative placement is disabled."
      case "invited":
        return "One invitation sent through the worker channel. This worker cannot receive jobs yet."
      case "inventory":
        return "Verify worker identity, protocol, isolation and outstanding leases. Dispatch remains disabled until inventory matches."
      case "disconnected":
        return "No new offers. Reconnect the original worker and reconcile its inventory before dispatch."
      case "ready":
        return "Protocol and VM isolation verified. Test this worker with a trusted probe before onboarding source."
      case "smoke":
        return "smoke.json accepted · VM cleanup confirmed. Configure an off-host backup before connecting a repository."
      case "backup":
      case "copying":
        return "Daily at 02:00 UTC · Off-host storage. A snapshot is usable only after database and required object verification."
      case "incomplete":
        return "B1 failed object inventory. No recovery point was created. Retain the failed record and make a fresh copy."
      case "restore":
        return `${s()!.backup} inventory verified. Restore into empty paths on an isolated host, with dispatch and ordinary sign-in disabled.`
      case "source":
        return `Recovery drill passed. Ask a provider administrator to select ${s()!.repo} for the GitHub App. Read source and pull requests, receive events and report check status. No role grants.`
      case "connect":
        return s()!.sourceAccess
          ? `GitHub App access verified · ${s()!.repo}. Checks only. Connection starts zero jobs.`
          : "App access missing. Grant access to this repository before discovery."
      case "discovered":
        return `${s()!.repo} connected · 0 jobs started. Found danube/pipelines/check.blood · ${s()!.definition} at ${s()!.commit}. Enable explicitly.`
      case "queued":
        return "Two jobs queued. No attempts or worker assignments yet."
      case "running":
        return "Two fresh disposable VMs. The supervisor holds both slots."
      case "cleanup":
        return "Both attempts passed. Keep capacity reserved until cleanup is verified."
      case "passed":
        return "Cleanup verified. Future pushes to main and pull requests trigger checks. Protected delivery, required merge checks and builder assurance require separate configuration."
    }
  }
  return (
    <>
      <h2>{titles[v().phase]}</h2>
      <p>{description()}</p>
      <Show when={s()?.worker}>
        {(w) => (
          <div class="panel">
            <div class="title">
              <strong>
                {w().id} · {w().remote ? "Remote" : "Local"}
              </strong>
              <Badge state={w().state} />
            </div>
            <p>
              Linux x86-64 · Disposable VM · {w().cpu} CPU · {w().gib} GiB · {w().slots} slots after host
              reserves
            </p>
          </div>
        )}
      </Show>
      <Show when={s()?.run}>
        {(r) => (
          <div>
            <h3>Catalog / check · #{r().number}</h3>
            <For each={r().jobs} keyed={(j) => j.name}>
              {(j) => (
                <div class="admin-row">
                  <strong>{j().name}</strong>
                  <div>
                    {j().worker
                      ? `${j().worker} · ${j().attempt} · ${j().seconds ? `Passed in ${j().seconds}s` : "Running"}`
                      : "Waiting for assignment"}
                  </div>
                </div>
              )}
            </For>
            <p>
              1 run · {r().jobs.filter((j) => j.attempt).length} attempts · {r().deployments} deployments
            </p>
          </div>
        )}
      </Show>
    </>
  )
}
export function Setup(p: {
  source: SetupSource
  tools: JSX.Element
  events: (v: SetupView) => JSX.Element
}) {
  const [view, set] = createSignal(decodeSetup(p.source.read()))
  const [offer, show] = createSignal<Offer>()
  const [message, report] = createSignal("")
  const [pending, hold] = createSignal<SetupCommand>()
  let busy = false,
    disposed = false,
    unconfirmed: SetupCommand | undefined
  onSettled(() => {
    const unsubscribe = p.source.subscribe(() => {
      const next = decodeSetup(p.source.read())
      if (next.context !== view().context) {
        hold(undefined)
        unconfirmed = undefined
      }
      report("")
      show(undefined)
      set(next)
    })
    return () => {
      disposed = true
      unsubscribe()
    }
  })
  createEffect(
    () => view().revision,
    () => {
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>(".guide h1")?.focus({ preventScroll: true })
        window.scrollTo(0, 0)
      })
    },
  )
  async function send(c: SetupCommand, lookup = false) {
    if (busy || disposed || (unconfirmed && !lookup)) return
    busy = true
    show(undefined)
    try {
      const { operation, ...ref } = c
      const raw = await (lookup ? p.source.lookup(ref) : p.source.submit(c))
      if (disposed || c.context !== view().context) return
      if ((raw as { error?: unknown })?.error === "refused" && !lookup) {
        report("Setup changed. Check the current step.")
        return
      }
      const result = setupReceipt.parse(raw)
      if (
        result.operation !== operation ||
        result.key !== c.key ||
        result.context !== c.context ||
        result.revision !== c.revision
      )
        throw Error()
      unconfirmed = undefined
      hold(undefined)
      report(`${commands[operation]} · confirmed`)
    } catch {
      if (!disposed && c.context === view().context) {
        unconfirmed = c
        hold(c)
        report("Confirmation pending. Check the original receipt before continuing.")
      }
    } finally {
      busy = false
    }
  }
  const step = () => stages[view().phase]
  return (
    <Shell title="First setup" subtitle="Separate installation · Guided setup" tools={p.tools}>
      <ol class="guide-steps">
        <For each={steps}>
          {(s, i) => (
            <li
              data-done={i() < step() || view().phase === "passed" ? "yes" : "no"}
              aria-current={i() === step() ? "step" : undefined}
            >
              <span>{i() + 1}</span>
              {s}
            </li>
          )}
        </For>
      </ol>
      <div role="status" class="change-result">
        {message()}
        <Show when={pending()}>
          {(c) => (
            <button class="button" onClick={() => void send(c(), true)}>
              Check receipt
            </button>
          )}
        </Show>
      </div>
      <div class="resource-grid">
        <div>
          <Guidance view={view()} />
          <Show when={!pending()}>
            <div class="fields">
              <For each={view().offers}>
                {(o) => (
                  <button class="button primary" onClick={() => show(o)}>
                    {commands[o.operation]}
                  </button>
                )}
              </For>
            </div>
            <Show keyed when={view()}>
              {(v) => p.events(v)}
            </Show>
          </Show>
        </div>
        <div class="side-facts">
          <Show
            when={view().status}
            fallback={
              <>
                <h2>Before sign-in</h2>
                <p>
                  Use the installation’s host console for enrollment or recovery. Never paste bootstrap
                  material into a link.
                </p>
              </>
            }
          >
            {(s) => (
              <>
                <h2>{s().operator} · Granted roles</h2>
                <ul>
                  <For each={s().grants}>{(g) => <li>{g}</li>}</For>
                </ul>
                <h3>Readiness</h3>
                <p>
                  Worker: {s().worker?.state ?? "None"}
                  <br />
                  Smoke output: {s().smoke ? "Accepted" : "Pending"}
                  <br />
                  Recovery point: {s().backup ?? "None"}
                  <br />
                  Restore drill: {s().drilled ? "Passed" : "Pending"}
                  <br />
                  Repository: {s().connected ? "Connected" : "None"}
                </p>
                <strong>Protected delivery disabled</strong>
              </>
            )}
          </Show>
        </div>
      </div>
      <Show when={offer()}>
        {(o) => (
          <Confirm
            offer={o()}
            close={() => show(undefined)}
            submit={() =>
              void send({
                operation: o().operation,
                key: crypto.randomUUID(),
                context: view().context,
                revision: view().revision,
              })
            }
          />
        )}
      </Show>
    </Shell>
  )
}
export function IsolatedRecovery(p: { snapshot: unknown; tools: JSX.Element; events: JSX.Element }) {
  const v = () => decodeRecovery(p.snapshot)
  return (
    <Shell title="Isolated recovery" subtitle="Host console · Recovery operator only" tools={p.tools}>
      <div class="callout bad">
        <strong>Dispatch and ordinary sign-in disabled</strong>
        <p>
          Fresh generation {v().generation} · Previous sessions, contexts and worker leases are invalid.
        </p>
      </div>
      <div class="resource-grid">
        <div>
          <h2>Recovery evidence</h2>
          <p>
            Restored snapshot {v().backupAt} UTC · Last known activity {v().lastKnownActivity} UTC ·
            Interval {v().audit}
          </p>
          <For each={v().checks} keyed={(c) => c.id}>
            {(c) => (
              <div class="admin-row">
                <strong>{label(c().id)}</strong>
                <div>
                  <Badge state={c().verified ? "verified" : "pending"} />
                </div>
              </div>
            )}
          </For>
          {p.events}
        </div>
        <div class="side-facts">
          <h2>Publication held</h2>
          <p>
            Provider result: {v().publication} · {v().writes} new writes
          </p>
          <p>
            Inspect provider history before resolving the queued publication. Never replay a write from the
            restored database.
          </p>
          <Show when={v().audit === "reconciled"}>
            <strong>
              Evidence complete. Reopening requires a separate host decision and fresh protected approvals.
            </strong>
          </Show>
        </div>
      </div>
    </Shell>
  )
}
