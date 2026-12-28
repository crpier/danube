import { buildReceipt } from "./validation-values.ts"
import { readDeployments } from "./deployments.ts"
import { key, problem, session, type Target } from "./contracts.ts"
import type { Source, Receive, ReportTransport } from "./feed.ts"
import type { LogQuery } from "./logs.ts"
import type { DeliveryTarget } from "./delivery.ts"
import { envelope, deliveryEnvelope, lookup, deliveryLookup, previewQuery, type Command } from "./commands.ts"
import { decodeChanges, decodeEvent, media, parseJSON, readEvents, readText } from "./wire.ts"

const json = "application/json",
  sse = "text/event-stream"
const org = (id: string) => `/orgs/${key.parse(id)}`
const run = (o: string, id: string) => `${org(o)}/runs/${key.parse(id)}`
const path = (t: Target | DeliveryTarget) =>
  t.kind === "activity"
    ? "/activity"
    : t.kind === "run"
      ? run(t.org, t.run)
      : `${org(t.org)}/${t.kind}s/${key.parse(t.id)}`
function logPath(q: LogQuery) {
  const { org: o, attempt, service, job, run: runId, ...position } = q
  const params = new URLSearchParams({
    job,
    run: runId,
    ...(service ? { service } : {}),
    ...Object.fromEntries(Object.entries(position).map(([k, v]) => [k, String(v)])),
  })
  return `${org(o)}/attempts/${key.parse(attempt)}/logs?${params}`
}
function commandPath(c: Command) {
  const end = {
    retry: `jobs/${c.target}/retry`,
    finishFailed: `jobs/${c.target}/finish-failed`,
    cancel: `runs/${c.target}/cancel`,
    rerun: `runs/${c.target}/reruns`,
    vote: `approvals/${c.target}/votes`,
    withdraw: `approvals/${c.target}/withdraw`,
    observe: `operations/${c.target}/reconcile`,
  }
  return `${org(c.orgId)}/${end[c.operation]}`
}
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
  })
}
function subscribe<T extends () => void>(set: Set<T>, signal: AbortSignal, fn: T) {
  if (signal.aborted) return
  set.add(fn)
  signal.addEventListener("abort", () => set.delete(fn), { once: true })
}
const invalid = () => {
  throw Error("Controller protocol error")
}
const discard = (r: Response) => void r.body?.cancel().catch(() => {})
type RequestOptions = { body?: unknown; commandKey?: string; accept?: string }

// The scope tag is a public precondition, never a credential. The controller
// must check it against the authenticated session before every read or write.
export function httpSource(send: typeof fetch = fetch): Source {
  const resets = new Set<(reason?: "logout") => void>(),
    revocations = new Set<() => void>()
  let published = false
  let github = false
  let scope: string | undefined
  const reset = (reason?: "logout") => {
    scope = undefined
    for (const fn of [...resets]) fn(reason)
  }
  async function request(
    url: string,
    signal: AbortSignal,
    { body, commandKey, accept = json }: RequestOptions = {},
  ) {
    signal.throwIfAborted()
    const session = url === "/session" || url === "/session/challenge" || url === "/session/sign-in"
    const expected = scope
    if (!session && !expected) throw Error("Session required")
    const response = await send(`/api/v1${url}`, {
      method: body === undefined ? "GET" : "POST",
      credentials: "same-origin",
      mode: "same-origin",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: accept === sse ? signal : AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      headers: {
        Accept: accept,
        "Danube-Web": "web-1",
        ...(session ? {} : { "Danube-Scope": expected! }),
        ...(body === undefined ? {} : { "Content-Type": json, "Danube-Client": "browser" }),
        ...(commandKey ? { "Idempotency-Key": JSON.stringify(key.parse(commandKey)) } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (signal.aborted) {
      discard(response)
      signal.throwIfAborted()
    }
    const tag = response.headers.get("Danube-Scope")
    if (!session && !tag && (response.status >= 500 || response.status === 429)) {
      discard(response)
      throw Error("Controller unavailable")
    }
    if (
      !session &&
      (response.status === 401 || response.status === 412 || tag !== expected || scope !== expected)
    ) {
      discard(response)
      if (scope === expected) reset()
      throw Error("Session changed")
    }
    return response
  }
  async function payload(r: Response) {
    if (![json, "application/problem+json"].includes(media(r) ?? "")) {
      discard(r)
      return invalid()
    }
    const raw = parseJSON(await readText(r))
    if (!r.ok) {
      const error = problem.parse(raw)
      if (error.status !== r.status) return invalid()
      return error
    }
    if (media(r) !== json || problem.safeParse(raw).success) return invalid()
    return raw
  }
  async function read(url: string, signal: AbortSignal, body?: unknown) {
    const r = await request(url, signal, { body })
    if (r.ok && r.status !== 200) {
      discard(r)
      return invalid()
    }
    return payload(r)
  }
  async function receipt(url: string, signal: AbortSignal, body: unknown, commandKey?: string) {
    const r = await request(url, signal, { body, commandKey })
    const data = await payload(r)
    return r.ok ? { status: r.status, body: data } : data
  }
  async function follow(
    t: Target | DeliveryTarget,
    after: string,
    signal: AbortSignal,
    receive: Receive,
    report?: ReportTransport,
    fallback = false,
  ) {
    let cursor = after,
      failures = fallback ? 2 : 0,
      polls = 0,
      retry = 250
    while (!signal.aborted) {
      const polling = failures >= 2 && polls < 10
      const url = `${path(t)}/events?${new URLSearchParams({ after: cursor })}`
      try {
        const r = await request(url, signal, { accept: polling ? json : sse })
        if (r.status === 410) {
          const error = problem.parse(await payload(r))
          if (error.code !== "cursor_expired") return invalid()
          receive({ type: "view.reset", reason: "cursor_expired" })
          return
        }
        if (r.status === 403 || r.status === 404) {
          discard(r)
          report?.("Unavailable")
          return
        }
        if (r.status !== 200) {
          const delay = Number(r.headers.get("Retry-After"))
          if (delay > 0) retry = Math.min(30000, delay * 1000)
          discard(r)
          throw Error("Feed unavailable")
        }
        if (polling) {
          const page = decodeChanges(await payload(r), t.kind, cursor)
          if (signal.aborted) return
          report?.("Polling")
          for (const change of page.events) {
            const applied = receive(change)
            if (signal.aborted) return
            if (!applied) return invalid()
            cursor = applied
          }
          if (page.next !== cursor) throw Error("Page position mismatch")
          if (page.hasMore) continue
          if (page.current && receive(page.current)) {
            polls++
            failures = 2
          }
          await pause(950 + Math.random() * 100, signal)
          continue
        }
        polls = 0
        if (media(r) !== sse) {
          discard(r)
          throw Error("Streaming unavailable")
        }
        report?.("Streaming")
        await readEvents(
          r,
          signal,
          (event) => {
            let h
            try {
              h = decodeEvent(event, t.kind)
            } catch {
              receive({ type: "view.reset", reason: "resnapshot" })
              return
            }
            const applied = receive(event.data)
            if (applied) cursor = applied
            if (applied && h.type === "view.current") {
              failures = 0
              retry = 250
            }
          },
          (ms) => {
            retry = ms
          },
        )
      } catch {
        // A transport failure never authorizes a new read position.
      }
      if (signal.aborted) return
      report?.("Reconnecting")
      failures++
      await pause(
        Math.min(30000, retry * 2 ** Math.min(failures - 1, 5)) * (1 + Math.random() * 0.15),
        signal,
      )
    }
  }
  async function followLogs(q: LogQuery, signal: AbortSignal, receive: (packet: unknown) => void) {
    try {
      const r = await request(logPath(q), signal, { accept: sse })
      if (!r.ok) {
        const error = await payload(r)
        if (signal.aborted) return
        if (r.status === 403 || r.status === 404) for (const revoke of [...revocations]) revoke()
        receive(error)
        return
      }
      if (media(r) !== sse) {
        discard(r)
        return invalid()
      }
      await readEvents(
        r,
        signal,
        ({ event, data }) => {
          if (event === "logs.revoked") {
            for (const revoke of [...revocations]) revoke()
            return
          }
          if (event && event !== "logs.page") return invalid()
          receive(data)
        },
        () => {},
      )
    } catch {
      // The explicit Resume action reads after the last rendered log record.
    }
    if (!signal.aborted) receive(null)
  }
  return {
    now: () => performance.timeOrigin + performance.now(),
    clock(signal, fn) {
      if (signal.aborted) return
      const timer = setInterval(fn, 250)
      globalThis.document?.addEventListener("visibilitychange", fn, { signal })
      signal.addEventListener("abort", () => clearInterval(timer), { once: true })
    },
    onReset: (s, fn) => subscribe(resets, s, fn),
    onLogsRevoked: (s, fn) => subscribe(revocations, s, fn),
    onCommandReset() {
      /* Live commands end with the workspace lifetime. */
    },
    publicEnabled: () => published,
    deployments: (signal) => readDeployments(signal, send),
    async publicStatus(s, timing) {
      const r = await send("/api/v1/views/check", {
        credentials: "omit",
        mode: "same-origin",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        headers: { Accept: json, "Danube-Web": "web-1", ...(timing ? { "Danube-Timing": timing } : {}) },
        signal: AbortSignal.any([s, AbortSignal.timeout(10000)]),
      })
      if (r.status !== 200 || r.headers.get("Danube-Web") !== "web-1" || r.headers.has("Danube-Scope")) {
        discard(r)
        return invalid()
      }
      return payload(r)
    },
    githubLogin: () => github,
    async revokeGithubSessions(s) {
      if (!github) return invalid()
      const r = await request("/session/sign-out", s, { body: { all: true } })
      discard(r)
      if (r.status !== 204) return invalid()
      if (!s.aborted) reset("logout")
    },
    async session(s) {
      published = false
      github = false
      scope = undefined
      const r = await request("/session", s)
      const value = await payload(r)
      s.throwIfAborted()
      published = r.headers.get("Danube-Public") === "status"
      github = r.headers.get("Danube-Login") === "github"
      if (r.status === 200) {
        if (r.headers.get("Danube-Web") !== "web-1") return invalid()
        session.parse(value)
        scope = key.parse(r.headers.get("Danube-Scope"))
      } else if (r.ok) return invalid()
      return value
    },
    async signedLogin(step, body, s) {
      if (location.protocol !== "https:" || window.top !== window || scope) return invalid()
      const r = await request(`/session/${step}`, s, { body })
      if (r.status !== 200 || r.headers.get("Danube-Web") !== "web-1") {
        discard(r)
        return invalid()
      }
      return payload(r)
    },
    signedEvidence: (body, s) => read("/views/evidence", s, body),
    async signedBuild(body, s) {
      const r = await request("/check/build", s, { body })
      if (r.status !== 200) {
        discard(r)
        if (r.status === 403 || r.status === 409) return r.status
        return invalid()
      }
      const receipt = buildReceipt.parse(await payload(r))
      if (receipt.parent !== body.run) return invalid()
      return receipt.run
    },
    retryPacket(login, invitation) {
      if (!scope) return invalid()
      return { login, scope, invitation }
    },
    async signedRetry(body, s) {
      const r = await request("/check/retry", s, { body })
      if (![200, 201].includes(r.status)) {
        discard(r)
        return invalid()
      }
      return { receipt: await payload(r), digest: r.headers.get("Danube-Retry") }
    },
    signedCheck: (s) => read("/views/check", s, {}),
    async signOut(s) {
      const r = await request("/session/sign-out", s, { body: {} })
      discard(r)
      if (r.status !== 204) return invalid()
      if (!s.aborted) reset("logout")
    },
    context: (id, s) => read(`${org(id)}/context`, s),
    read: (t, s) => read(path(t), s),
    readDelivery: (t, s) => read(path(t), s),
    follow,
    followDelivery: follow,
    followLogs,
    history: (q, s) => read(`/views/${q.kind}`, s, q),
    diagnosis: (o, id, s) => read(`${run(o, id)}/diagnosis`, s),
    logs: (q, s) => read(logPath(q), s),
    queue: (cursor, s) => read("/views/queue", s, { cursor }),
    resources: (kind, cursor, s) => read(`/views/${key.parse(kind)}`, s, { cursor }),
    // The scenario plan lacks operation-specific authority and revision
    // fields. Never translate it into a generic privileged HTTP command.
    managementAvailable: false,
    async planResource() {
      return invalid()
    },
    async manage() {
      return invalid()
    },
    async lookupResource() {
      return invalid()
    },
    async download(o, id, cursor, s) {
      const r = await request(
        `${org(o)}/artifacts/${key.parse(id)}/content?${new URLSearchParams({ cursor })}`,
        s,
        { accept: "application/octet-stream" },
      )
      if (r.status !== 200 || media(r) !== "application/octet-stream") {
        discard(r)
        return invalid()
      }
      return readText(r, 65536, true)
    },
    preview: (q, s) =>
      read(`${run(q.orgId, q.runId)}/reruns/preview`, s, { selection: previewQuery.parse(q).selection }),
    submit(input, s) {
      const c = ("runId" in input ? envelope : deliveryEnvelope).parse(input)
      return receipt(commandPath(c), s, c.body, c.key)
    },
    lookup(input, s) {
      const { orgId, ...body } = ("runId" in input ? lookup : deliveryLookup).parse(input)
      return receipt(`${org(orgId)}/commands/lookup`, s, body)
    },
  }
}
