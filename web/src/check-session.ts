import { z } from "zod"
import { digest, commit, token, subject, verdict, missing, status, report } from "./validation-values"
import { committedPage, type LogQuery } from "./logs"
import { media, parseJSON, readEvents, readText } from "./wire"

import {
  validator,
  directory,
  organization,
  activity,
  validateActivity,
  type Activity,
} from "./validation-values"
export type { Activity } from "./validation-values"
export type Directory = z.output<typeof directory>
export const activityEnabled = !!document.querySelector('meta[name="danube-activity"][content="enabled"]')
export const login = z
  .strictObject({
    person: token,
    organization,
    installation: z.strictObject({ id: digest }),
    browser: z.literal(location.origin),
    check: subject,
    diagnostic: z.strictObject({ job: token.max(32), access: z.enum(["inspection", "detailed_inspection"]) }),
    directory: z.literal("registrations").optional(),
    follow: z.array(validator).min(1).max(50).optional(),
  })
  .refine((q) => {
    if (!q.follow) return !q.directory
    const first = q.follow[0]
    return (
      activityEnabled &&
      !!q.directory &&
      !!first &&
      first.registration === q.check.registration &&
      first.activation === q.check.activation &&
      new Set(q.follow.map((v) => v.registration)).size === q.follow.length &&
      JSON.stringify(q).length <= (q.follow.length > 4 ? 7168 : 1536)
    )
  })
const expires = z.iso.datetime()
const challenge = z.strictObject({ login, expires, challenge: digest, port: z.int().min(1).max(65535) })
const receipt = z.strictObject({ login, expires, scope: digest })
const claim = z.strictObject({
  challenge: digest,
  signature: z
    .string()
    .max(1024)
    .regex(/^-----BEGIN SSH SIGNATURE-----\n[A-Za-z0-9+/=\n]+-----END SSH SIGNATURE-----\n$/),
})
export type Login = z.output<typeof login>
export type Challenge = z.output<typeof challenge>
export type Session = z.output<typeof receipt>
// Treat CLI output only as form input. No URL, login, permission or result
// from this file is used by the inspection transport.
export async function readSubject(file: File) {
  check(file.size <= 4096)
  return verdict.parse(parseJSON(await file.text())).subject
}
export async function readDirectory(file: File) {
  check(file.size <= 16384)
  return directory.parse(parseJSON(await file.text()))
}
const snapshot = z.strictObject({ verdict, status })
const confirmation = z.strictObject({
  type: z.literal("view.current"),
  cursor: z.string(),
  confirmedAt: z.iso.datetime(),
})
export type Snapshot = z.output<typeof snapshot>
export type Report = z.output<typeof report>
const processResult = z.strictObject({
  attempt: token,
  exit_code: z.int().min(0).max(255).optional(),
  reason: z
    .enum([
      "nonzero_exit",
      "required_tests",
      "lease_expired",
      "out_of_memory",
      "service_failed",
      "guest_lost",
    ])
    .optional(),
  service: z.enum(["ready", "not_ready", "exited", "setup_failed", "interrupted"]).optional(),
  memory: z.enum(["no_kill", "out_of_memory"]).optional(),
  failed_cases: z.array(z.never()).length(0),
})
const diagnosis = z.strictObject({ status, attempts: z.array(processResult).max(2) })
export type ProcessResult = z.output<typeof processResult>
type Route =
  | "challenge"
  | "sign-in"
  | "session"
  | "verdict"
  | "events"
  | "job"
  | "job-events"
  | "sign-out"
  | "activity-events"
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected inspection response")
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

async function post(route: Route, body: unknown, signal: AbortSignal, session?: Session) {
  check(location.protocol === "https:" && window.top === window)
  if (session) check(Date.parse(session.expires) > Date.now())
  const res = await fetch(`/dev/browser/${route}`, {
    method: "POST",
    credentials: "same-origin",
    mode: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      "Danube-Browser": "check-v1",
      ...(session && { "Danube-Scope": session.scope }),
    },
    body: JSON.stringify(body),
    signal: route.endsWith("events") ? signal : AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  })
  if (
    !res.ok ||
    res.headers.get("cache-control") !== "no-store" ||
    (session && res.headers.get("danube-scope") !== session.scope)
  ) {
    await res.body?.cancel()
    check(res.headers.get("cache-control") === "no-store" && !res.headers.has("danube-scope"))
    if (res.status === 401 && route === "session") return undefined
    if (res.status === 404 && route === "job") return undefined
    throw Error("Check session unavailable")
  }
  return res
}
async function json(res: Response | undefined) {
  check(res && res.status === 200 && media(res) === "application/json")
  return parseJSON(await readText(res))
}
export async function begin(request: Login, signal: AbortSignal) {
  const packet = challenge.parse(await json(await post("challenge", request, signal)))
  const remaining = Date.parse(packet.expires) - Date.now()
  check(same(packet.login, request) && remaining > 0 && remaining <= 31000)
  return packet
}
export async function session(signal: AbortSignal, response?: { packet: Challenge; file: File }) {
  let body = {}
  if (response) {
    check(response.file.size <= 2048)
    const proof = claim.parse(parseJSON(await response.file.text()))
    check(proof.challenge === response.packet.challenge && Date.parse(response.packet.expires) > Date.now())
    body = proof
  }
  const res = await post(response ? "sign-in" : "session", body, signal)
  if (!res && !response) return
  const current = receipt.parse(await json(res))
  const remaining = Date.parse(current.expires) - Date.now()
  check(current.scope === res?.headers.get("danube-scope") && remaining > 0 && remaining <= 301000)
  if (response) check(same(response.packet.login, current.login))
  return current
}
export async function signOut(s: Session) {
  check((await post("sign-out", {}, AbortSignal.timeout(10000), s))?.status === 204)
}

export async function reconfirm(s: Session, signal: AbortSignal) {
  const current = await session(signal)
  check(current && current.scope === s.scope && current.expires === s.expires && same(current.login, s.login))
  return current
}

// Keep the sidebar independent of the selected job. A heartbeat or a
// fresh job snapshot cannot confirm the activity stream. Hash the exact
// data field, preserving the controller's JSON order and escaping.
export async function followActivity(
  s: Session,
  signal: AbortSignal,
  publish: (v: Activity) => void,
  stale: (reconnect: boolean) => void,
) {
  const { follow, organization } = s.login
  check(activityEnabled && follow && s.login.directory)
  let timer: number
  const arm = () => {
    clearTimeout(timer)
    timer = window.setTimeout(
      () => stale(true),
      Math.min(12000, Math.max(0, Date.parse(s.expires) - Date.now())),
    )
  }
  arm()
  try {
    const res = await post("activity-events", { organization, follow }, signal, s)
    check(res?.status === 200)
    let bytes = ""
    let previous: Activity | undefined
    let confirmed = 0
    await readEvents(
      res,
      signal,
      async (event, raw) => {
        check(event.id === undefined && Date.now() < Date.parse(s.expires))
        if (event.event === "view.current") {
          check(bytes)
          const c = confirmation.parse(event.data)
          const input = new TextEncoder().encode("danube-browser-activity-snapshot-v1:" + bytes)
          const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input))
          if (signal.aborted) return
          const cursor =
            "activity." + Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
          const stamp = Date.parse(c.confirmedAt)
          check(c.cursor === cursor && stamp > confirmed && Math.abs(Date.now() - stamp) < 12000)
          confirmed = stamp
          arm()
          return
        }
        check(event.event === "activity.snapshot")
        const data = activity.parse(event.data)
        validateActivity(data, s.login, previous)
        previous = data
        bytes = raw
        publish(data)
      },
      () => {},
    )
  } catch (error) {
    if (!signal.aborted) stale(error instanceof TypeError)
    return
  } finally {
    clearTimeout(timer!)
  }
  if (!signal.aborted) stale(true)
}

// Each snapshot replaces the entire signed job. Never resume from a cursor
// on another connection, or use transport keepalives as evidence of freshness.
export async function follow(
  s: Session,
  signal: AbortSignal,
  publish: (v: Snapshot) => void,
  waiting: () => void,
  stale: (reconnect: boolean) => void,
) {
  const target = s.login.check
  let timer: number
  const arm = () => {
    clearTimeout(timer)
    timer = window.setTimeout(
      () => stale(true),
      Math.min(12000, Math.max(0, Date.parse(s.expires) - Date.now())),
    )
  }
  arm()
  try {
    const admission = z.union([missing, verdict])
    let initial = admission.parse(await json(await post("verdict", target, signal, s)))
    check(same(initial.subject, target))
    let confirmed = 0
    function confirm(data: unknown, cursor: string) {
      const c = confirmation.parse(data)
      const stamp = Date.parse(c.confirmedAt)
      check(c.cursor === cursor && stamp > confirmed && Math.abs(Date.now() - stamp) < 12000)
      confirmed = stamp
      arm()
    }
    if (!initial.run) {
      waiting()
      // Only a signed check can supply a run ID. Close this subscription
      // before switching to the first complete job snapshot.
      const pending = new AbortController()
      const watch = AbortSignal.any([pending.signal, signal])
      const res = await post("events", target, watch, s)
      check(res?.status === 200)
      let seen = false
      await readEvents(
        res,
        watch,
        (event) => {
          check(event.id === undefined && Date.now() < Date.parse(s.expires))
          if (event.event === "view.current" && seen) return confirm(event.data, "check.0")
          check(event.event === "check.snapshot")
          const next = admission.parse(event.data)
          check(same(next.subject, target) && next.definition === initial.definition && (!seen || !!next.run))
          seen = true
          initial = next
          if (next.run) pending.abort()
        },
        () => {},
      )
      if (signal.aborted) return
      if (!pending.signal.aborted) return stale(true)
      confirmed = 0
    }
    const pinned = verdict.parse(initial)
    const res = await post("job-events", { kind: "status", run: pinned.run }, signal, s)
    check(res?.status === 200)
    let revision = 0
    await readEvents(
      res,
      signal,
      (event) => {
        check(event.id === undefined && Date.now() < Date.parse(s.expires))
        if (event.event === "view.current") {
          check(revision)
          return confirm(event.data, `job.${revision}`)
        }
        check(event.event === "job.snapshot")
        const value = snapshot.parse(event.data)
        const { verdict: v, status: job } = value
        check(
          same(v.subject, target) &&
            v.source === pinned.source &&
            v.definition === pinned.definition &&
            v.run === pinned.run &&
            v.revision >= pinned.revision &&
            v.revision > revision &&
            job.run === v.run &&
            job.job === s.login.diagnostic.job,
        )
        revision = v.revision
        publish(value)
      },
      () => {},
    )
  } catch (error) {
    if (!signal.aborted) stale(error instanceof TypeError)
    return
  } finally {
    clearTimeout(timer!)
  }
  if (!signal.aborted) stale(true)
}

// A retry may advance while this request is in flight. Accept only the
// completed attempt selected by the stream, even if it is now previous.
export async function diagnose(s: Session, run: string, attempt: string, signal: AbortSignal) {
  check(s.login.diagnostic.access === "detailed_inspection")
  const res = await post("job", { kind: "diagnosis", run }, signal, s)
  const { status: job, attempts } = diagnosis.parse(await json(res))
  const expected = [job.previous, job.state === "finished" && job.attempt].filter(Boolean)
  check(job.run === run && job.job === s.login.diagnostic.job && expected.length === attempts.length)
  for (const [i, row] of attempts.entries()) {
    check(row.attempt === expected[i])
    const failed = row.attempt === job.previous || job.outcome === "failed"
    if (row.reason) check(failed)
    if (row.attempt === job.previous || (failed && row.exit_code !== undefined)) check(row.reason)
    if (row.reason === "out_of_memory") check(row.memory === "out_of_memory")
    if (row.reason === "nonzero_exit")
      check(row.exit_code !== undefined && (row.exit_code !== 0 || row.service === "ready"))
    if (row.reason === "required_tests") check(row.exit_code === 0)
    if (row.reason === "service_failed") check(row.service && row.service !== "ready")
    if (row.reason === "lease_expired")
      check(
        row.service ? row.service === "interrupted" && row.exit_code === undefined : row.exit_code === 124,
      )
  }
  const selected = attempts.find((row) => row.attempt === attempt)
  check(selected)
  return selected
}
export async function tests(s: Session, run: string, attempt: string, signal: AbortSignal) {
  const res = await post("job", { kind: "tests", run, attempt }, signal, s)
  return res ? report.parse(await json(res)) : null
}
export async function output(s: Session, q: LogQuery, text: string, signal: AbortSignal) {
  check(!q.service && q.job === s.login.diagnostic.job && q.org === s.login.organization.name)
  const position =
    "before" in q
      ? { kind: "before", record: q.before }
      : "after" in q
        ? { kind: "after", cursor: q.after }
        : { kind: "tail" }
  const window = { run: q.run, job: q.job, attempt: q.attempt, position, text }
  const res = await post("job", { kind: "logs", window }, signal, s)
  return res ? committedPage(await json(res), q, { text }) : null
}
