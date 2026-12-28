import { createSignal, Show } from "solid-js"

// The adjacent wordmark or the Overview link supplies the accessible name.
export function DanubeMark(p: { width: number }) {
  return (
    <img
      class="danube-mark"
      src="/danube.svg"
      width={p.width}
      height={Math.round((p.width * 558) / 610)}
      alt=""
    />
  )
}

const icons = {
  user: "M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21v-2a6 6 0 0 1 6-5h4a6 6 0 0 1 6 5v2",
  settings:
    "M3 6h3m4 0h11M3 18h11m4 0h3M3 12h8m4 0h6M10 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0m5 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0m3 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  bell: "M4 17h16l-2-3V9a6 6 0 1 0-12 0v5zM10 20q2 3 4 0",
  approval: "M12 2l9 4v6q0 6-9 10-9-4-9-10V6zM8 12l3 3 5-6",
  package: "M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10",
  menu: "M3 6h18M3 12h18M3 18h18",
  close: "M6 6l12 12M6 18L18 6",
  external: "M14 4h6v6M20 4 10 14M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5",
  pull: "M6 8a2 2 0 1 1 0-4 2 2 0 1 1 0 4M6 8v8M6 20a2 2 0 1 1 0-4 2 2 0 1 1 0 4M18 20a2 2 0 1 1 0-4 2 2 0 1 1 0 4M18 16V9q0-3-3-3h-3m3-3-3 3 3 3",
  branch: "M6 3v12M6 15a3 3 0 1 0 .1 0M18 3a3 3 0 1 0 .1 0M18 9q0 9-9 9",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2",
  commit: "M1 12h6m10 0h6M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0",
  copy: "M8 8h13v13H8zM16 5V3H3v13h2",
  check: "M5 12l4 4 10-10",
  warn: "M12 6v7m0 4h.1",
  wait: "M8 5v14M16 5v14",
  active: "M12 3a9 9 0 1 0 9 9",
  overview: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  server: "M3 3h18v7H3zM3 14h18v7H3zM7 6.5h.5M7 17.5h.5",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6",
  folder: "M2 5h8l2 3h10v12H2z",
  right: "M9 6l6 6-6 6",
  pulse: "M1 12h5l4-9 4 18 4-9h5",
  drop: "M12 2C10 6 5 10 5 15a7 7 0 0 0 14 0c0-5-5-9-7-13ZM9 15a3 3 0 0 0 3 3",
  moon: "M21 14A9 9 0 0 1 10 3a9 9 0 1 0 11 11z",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l1 1m14 14 1 1M4 20l1-1M19 5l1-1",
  graph: "M2 9h6v6H2zM16 3h6v6h-6zM16 15h6v6h-6zM8 12h2q2 0 2-2V8q0-2 2-2h2M10 12q2 0 2 2v2q0 2 2 2h2",
  pin: "M9 3h10v2l-2 1v5l3 3v1H8v-1l3-3V6L9 5zM14 15v6",
}
export function Icon(p: { name: keyof typeof icons }) {
  return (
    <svg
      class="icon"
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d={icons[p.name]} />
    </svg>
  )
}
const labels: Record<string, string> = {
  succeeded: "Passed",
  awaiting_retry: "Awaiting retry",
  executing: "Running",
  cleanup_pending: "Queued",
  awaiting_approval: "Needs review",
  dispatched: "Deploying",
}
export const label = (s: string) =>
  Object.hasOwn(labels, s) ? labels[s] : s.charAt(0).toUpperCase() + s.slice(1).replaceAll("_", " ")
function symbol(s: string) {
  if (
    [
      "verified",
      "succeeded",
      "healthy",
      "approved",
      "reused",
      "connected",
      "allowed",
      "recorded",
      "accepted",
      "passed",
      "ready",
      "admitted",
      "available",
    ].includes(s)
  )
    return "check"
  if (
    [
      "failed",
      "denied",
      "revoked",
      "suspended",
      "rejected",
      "blocked",
      "unavailable",
      "conflict",
      "expired",
      "superseded",
      "rolled_back",
    ].includes(s)
  )
    return "close"
  if (
    [
      "degraded",
      "paused",
      "stale",
      "retry_scheduled",
      "incomplete",
      "awaiting_retry",
      "awaiting_approval",
      "partial",
      "unknown",
      "verification_required",
    ].includes(s)
  )
    return "warn"
  if (["active", "executing", "dispatched", "running"].includes(s)) return "active"
  if (["queued", "cleanup_pending"].includes(s)) return "clock"
  return "wait"
}
export function Dot(p: { state: string }) {
  return (
    <span class={`dot ${symbol(p.state)}`}>
      <Icon name={symbol(p.state)} />
    </span>
  )
}
export function Badge(p: { state: string }) {
  return (
    <span class={`badge ${symbol(p.state)}`}>
      <Dot state={p.state} />
      {label(p.state)}
    </span>
  )
}
export function Command(p: { attempt: string }) {
  const [result, set] = createSignal("")
  const command = () => `danube logs ${p.attempt} --tail 40`
  let code!: HTMLElement
  async function copy() {
    try {
      await navigator.clipboard.writeText(command())
      set("Copied")
    } catch {
      const range = document.createRange()
      range.selectNodeContents(code)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
      set("Selected · copy manually")
    }
  }
  return (
    <div class="command">
      <code
        ref={(n) => {
          code = n
        }}
      >
        {command()}
      </code>
      <button class="button" onClick={copy}>
        <Icon name="copy" /> Copy CLI command
      </button>
      <span role="status">{result()}</span>
    </div>
  )
}
export function Unavailable(p: { status?: string; retry?: () => void }) {
  return (
    <section class="page" data-still="">
      <h1>{p.status ?? "Unavailable"}</h1>
      <Show when={p.status === "Disconnected"}>
        <button class="button" onClick={p.retry}>
          Try again
        </button>
      </Show>
      <Show when={!p.status || p.status === "Unavailable"}>
        <p>This page is unavailable.</p>
        <a href="/">Back to Overview</a>
      </Show>
    </section>
  )
}
