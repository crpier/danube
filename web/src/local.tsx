import { render } from "@solidjs/web"
import { z } from "zod"
import { committedPage, type LogFilter, type LogQuery } from "./logs"
import { App } from "./app"
import { header, key, session } from "./contracts"
import { validate, type Source } from "./feed"
import { activity, activityChange, localHistory, recent } from "./local-history"
import { decodeChanges, decodeEvent, media, parseJSON, readEvents, readText } from "./wire"

// This adapter is bundled separately from both the scenario and hosted clients.
// The private link contains only the read-only credential. Remove it before
// the router starts; a tab can then reload or follow clean deep links.
const storageKey = "danube.local.viewer"
function authorize(): Record<string, string> {
  const fragment = window.location.hash
  if (fragment.startsWith("#viewer=")) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search)
    window.sessionStorage.removeItem(storageKey)
    const token = fragment.slice("#viewer=".length)
    if (/^[0-9a-f]{64}$/.test(token)) window.sessionStorage.setItem(storageKey, token)
  }
  const token = window.sessionStorage.getItem(storageKey)
  return token ? { Authorization: `Bearer ${token}` } : {}
}
const authorization = authorize()
const resets = new Set<() => void>()
function revoke() {
  if (!authorization.Authorization) return
  delete authorization.Authorization
  history = localHistory()
  try {
    window.sessionStorage.removeItem(storageKey)
  } finally {
    for (const reset of resets) reset()
  }
}
async function localFetch(path: string, options: RequestInit) {
  const r = await fetch(path, options)
  if (r.status === 401) revoke()
  return r
}
const viewer = session.parse({
  installationId: "local",
  generation: "local",
  actorId: "local",
  clientId: "browser",
  organizations: [{ id: "local", name: "Local development" }],
  requirements: [],
  resources: [],
})
const unavailable = async (): Promise<never> => {
  throw Error("Unavailable on the development controller")
}
const noop = () => {}
let history = localHistory()

async function readOutput(q: LogQuery, signal: AbortSignal, filter?: LogFilter) {
  if (q.org !== "local") return unavailable()
  const position =
    "around" in q
      ? { kind: "around", record: q.around }
      : "before" in q
        ? { kind: "before", record: q.before }
        : "after" in q
          ? { kind: "after", cursor: q.after }
          : { kind: "tail" }
  const r = await localFetch("/dev/log-pages", {
    method: "POST",
    body: JSON.stringify({
      run: q.run,
      job: q.job,
      attempt: q.attempt,
      service: q.service ?? "",
      position,
      text: filter?.text,
      stream: filter?.stream,
    }),
    signal,
    headers: { ...authorization, "content-type": "application/json" },
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
  })
  if (!r.ok || media(r) !== "application/json") {
    await r.body?.cancel()
    if ([400, 401, 403, 404, 410].includes(r.status))
      return {
        status: r.status,
        type: "local",
        code: "logs",
        title: "Output unavailable",
        requestId: "local",
      }
    return unavailable()
  }
  return committedPage(parseJSON(await readText(r)), q, filter)
}

async function get(path: string, signal: AbortSignal, after?: string) {
  const r = await localFetch(`/dev/${path}`, {
    signal,
    headers: after ? { ...authorization, "Last-Event-ID": after } : authorization,
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
  })
  if (!r.ok || media(r) !== "application/json") {
    await r.body?.cancel()
    throw Error(`Local controller HTTP ${r.status}`)
  }
  return parseJSON(await readText(r))
}

async function load(signal: AbortSignal) {
  const data = recent.parse(await get("recent/0", signal))
  for (const v of data.runs) validate(v, { kind: "run", org: "local", run: v.runId }, viewer)
  return data
}

function repeat(
  signal: AbortSignal,
  interval: number,
  work: () => Promise<number | void>,
  error: () => void,
) {
  let timer: number
  async function step() {
    if (signal.aborted) return
    let wait = interval
    try {
      const retry = await work()
      if (typeof retry === "number") wait = Math.max(interval, Math.min(30000, retry))
    } catch {
      if (!signal.aborted) error()
    }
    if (!signal.aborted) timer = window.setTimeout(step, wait)
  }
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true })
  void step()
}

const source: Source = {
  managementAvailable: false,
  session: async () =>
    authorization.Authorization
      ? viewer
      : { status: 401, type: "local", code: "viewer", title: "Viewer link required", requestId: "local" },
  now: Date.now,
  clock(signal, tick) {
    const timer = setInterval(tick, 1000)
    signal.addEventListener("abort", () => clearInterval(timer), { once: true })
  },
  async read(t, signal) {
    if (t.kind === "activity") return activity(await get("activity", signal))
    if (t.org !== "local") return unavailable()
    return get(`runs/${key.parse(t.run)}`, signal)
  },
  async history(q, signal) {
    const data = await load(signal)
    signal.throwIfAborted()
    return history(q, data)
  },
  follow(t, after, signal, receive, report, _fallback, previousOrder = []) {
    let cursor = after
    let streaming = false
    let polling = false
    const disconnected = () => {
      streaming = false
      report?.(polling ? "Polling" : "Reconnecting")
    }
    const confirm = () => receive({ type: "view.current", cursor, confirmedAt: new Date().toISOString() })
    // Both the stream and confirmation reads carry complete sidebar
    // windows. An older response can arrive after a newer stream frame.
    const replaceActivity = (v: ReturnType<typeof activity>) => {
      if (signal.aborted || v.revision < Number(cursor)) return
      if (v.cursor !== cursor) {
        const next = receive(activityChange(Number(cursor), previousOrder, v))
        if (!next) return
        previousOrder = v.window.order
        cursor = next
      }
      confirm()
    }
    const path = t.kind === "activity" ? "activity" : `runs/${key.parse(t.run)}`
    repeat(
      signal,
      500,
      async () => {
        const res = await localFetch(`/dev/${path}/events`, {
          signal,
          headers: { ...authorization, "Last-Event-ID": cursor },
          redirect: "error",
          cache: "no-store",
          credentials: "omit",
        })
        if (!res.ok) {
          await res.body?.cancel()
          const seconds = Number(res.headers.get("Retry-After"))
          if (res.status === 503 && Number.isSafeInteger(seconds) && seconds > 0) {
            if (!signal.aborted) disconnected()
            return seconds * 1000
          }
          throw Error("Stream unavailable")
        }
        streaming = true
        polling = false
        report?.("Streaming")
        await readEvents(
          res,
          signal,
          (event) => {
            if (event.event === "view.reset") {
              const control = header.parse(event.data)
              if (
                control.type !== "view.reset" ||
                control.reason !== "reauthorize" ||
                event.id !== undefined
              )
                throw Error("Invalid viewer reset")
              revoke()
              return
            }
            if (t.kind === "activity") {
              const v = activity(event.data)
              if (event.event !== "activity.snapshot" || event.id !== v.cursor)
                throw Error("Invalid activity frame")
              replaceActivity(v)
              return
            }
            decodeEvent(event, "run")
            const next = receive(event.data)
            if (next) cursor = next
          },
          noop,
        )
        if (!signal.aborted) disconnected()
      },
      disconnected,
    )
    // Keep reading while SSE is full or stalled. Discard a page overtaken
    // by the stream. An older frame arriving after a poll is a duplicate
    // handled by the feed's bounded history of accepted revisions.
    repeat(
      signal,
      1000,
      async () => {
        if (t.kind === "activity") {
          replaceActivity(activity(await get(path, signal)))
        } else {
          for (;;) {
            const start = cursor
            const raw = await get(`${path}/changes`, signal, start)
            if (signal.aborted || start !== cursor) return
            const page = decodeChanges(raw, "run", start)
            if (page.events.length > 4 || (!page.hasMore && !page.current)) throw Error("Invalid page")
            for (const change of page.events) {
              const h = header.parse(change)
              if (
                !("baseRevision" in h) ||
                cursor !== `${t.run}.${h.baseRevision}` ||
                h.revision !== h.baseRevision + 1 ||
                h.revision > 64 ||
                h.cursor !== `${t.run}.${h.revision}`
              )
                throw Error("Invalid run position")
              const applied = receive(change)
              if (!applied || signal.aborted) return
              cursor = applied
            }
            if (cursor !== page.next) throw Error("Invalid continuation")
            if (!page.hasMore) {
              receive(page.current)
              break
            }
          }
        }
        if (!streaming && !signal.aborted) {
          polling = true
          report?.("Polling")
        }
        return streaming ? 3000 : 1000
      },
      () => {
        polling = false
        report?.("Reconnecting")
      },
    )
  },
  logs: readOutput,
  searchLogs: (q, filter, signal) => readOutput(q, signal, filter),
  signOut: unavailable,
  resources: unavailable,
  planResource: unavailable,
  manage: unavailable,
  lookupResource: unavailable,
  download: unavailable,
  readDelivery: unavailable,
  followDelivery: noop,
  submit: unavailable,
  lookup: unavailable,
  preview: unavailable,
  queue: unavailable,
  context: unavailable,
  diagnosis: unavailable,
  onCommandReset: noop,
  onReset(signal, reset) {
    resets.add(reset)
    signal.addEventListener("abort", () => resets.delete(reset), { once: true })
  },
  onLogsRevoked: noop,
  followLogs: noop,
}

render(() => <App source={source} />, document.getElementById("root")!)
