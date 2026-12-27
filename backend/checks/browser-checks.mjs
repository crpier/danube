import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { cpSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { browserWatch } from "./browser-watch.mjs"
import { auditLogins } from "./login-history.mjs"

const start = "__Host-danube-start"
const session = "__Host-danube-check"
const cookie = (response, name, seconds) => {
  const [value] = response.headers.getSetCookie()
  assert.equal(response.headers.getSetCookie().length, 1)
  const [token, ...attributes] = value.split("; ")
  assert.equal(token.split("=")[0], name)
  assert.match(token.split("=")[1], seconds ? /^[a-f0-9]{64}$/ : /^$/)
  assert.deepEqual(attributes, ["Path=/", `Max-Age=${seconds}`, "Secure", "HttpOnly", "SameSite=Strict"])
  return token
}

// Use the very same signed roster and validator on both sides of restore.
// The optional TLS exercise checks browser cookie handling independently.
export async function browserChecks({
  home,
  bin,
  cli,
  json,
  serve,
  stop,
  request,
  site,
  login,
  run,
  state,
  key,
  archived,
  advance,
  proof,
  additional,
  alteredWatch,
  browserLab,
  offline,
  changeDirectory,
  exerciseViewers,
  streamTimeout = 30000,
}) {
  const origin = "https://ci.example.test"
  const subject = { ...login, installation: { id: site }, browser: origin }
  const { check, person } = subject
  const directory = {
    person,
    organization: subject.organization,
    browser: origin,
    installation: subject.installation,
    directory: "registrations",
  }
  const file = join(home, "browser-challenge.json")
  const sign = (p, pin, host = p.login.browser, installation = site) => {
    writeFileSync(file, JSON.stringify(p))
    const tail = pin ? ["--expect", pin, "--key", key] : ["--plan"]
    return JSON.parse(
      execFileSync(bin, ["checks", "sign-browser", host, installation, person, file, ...tail], {
        cwd: home,
        env: { PATH: "/usr/bin", HOME: "/nonexistent", DANUBE_PORT: "auto", DANUBE_STATE: "/nonexistent" },
        stdio: "pipe",
        encoding: "utf8",
        timeout: 5000,
      }),
    )
  }
  const claim = (p) => sign(p, sign(p).digest)
  let base = await serve(state)
  const send = async (action, body, expected, token, scope, extra = {}) => {
    const headers = {
      "content-type": "application/json",
      "sec-fetch-site": "same-origin",
      "danube-browser": "check-v1",
      origin,
      ...(token ? { cookie: token } : {}),
      ...(scope ? { "danube-scope": scope } : {}),
      ...extra,
    }
    const stream = action === "events" || action.endsWith("-events")
    const response = await fetch(`${base}/browser/${action}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(stream ? streamTimeout : 5000),
    })
    assert.equal(response.status, expected, `${action}: expected ${expected}, got ${response.status}`)
    // Blood HTTP normalizes successful SSE heads on the private hop.
    assert.equal(
      response.headers.get("cache-control"),
      stream && expected === 200 ? "no-cache" : "no-store",
    )
    if (stream && expected === 200) {
      assert.equal(response.headers.get("x-accel-buffering"), "no")
      assert.equal(response.headers.get("x-content-type-options"), "nosniff")
    }
    if (expected >= 400) {
      assert.equal(response.headers.has("danube-scope"), false)
      assert.equal(response.headers.has("set-cookie"), false)
      await response.body?.cancel()
    }
    return response
  }
  await send("challenge", subject, 403)
  await stop()
  base = await serve(state, origin)
  const begin = async (target = subject) => {
    const r = await send("challenge", target, 200)
    const p = await r.json()
    assert.deepEqual(p.login, target)
    return { p, token: cookie(r, start, 30) }
  }
  const enter = async (entry, proof = claim(entry.p)) => {
    const r = await send("sign-in", proof, 200, entry.token)
    const body = await r.json()
    assert.deepEqual(Object.keys(body).sort(), ["expires", "login", "scope"])
    assert.deepEqual(body.login, entry.p.login)
    assert.equal(r.headers.get("danube-scope"), body.scope)
    const token = cookie(r, session, 300)
    assert.notEqual(token.split("=")[1], entry.token.split("=")[1])
    return { body, token, scope: body.scope }
  }
  if (exerciseViewers) {
    const restart = async () => {
      await stop()
      base = await serve(state, origin)
    }
    return exerciseViewers({ send, begin, enter, watch, origin, sign, claim, restart })
  }
  if (alteredWatch) {
    const bad = await begin(alteredWatch)
    await send("sign-in", claim(bad.p), 401, bad.token)
    const listing = await begin(directory)
    await send("sign-in", claim(listing.p), 401, listing.token)
    const { check, ...context } = subject
    const follower = await begin({
      ...context,
      follow: [alteredWatch.check, check].map(({ registration, activation }) => ({
        registration,
        activation,
      })),
    })
    await send("sign-in", claim(follower.p), 401, follower.token)
    // The broken owner signature belongs only to a directory entry.
    const activity = await begin({ ...directory, follow: [follower.p.login.follow[0]] })
    await send("sign-in", claim(activity.p), 401, activity.token)
    await stop()
    return
  }
  if (archived) {
    // The recovered grant allows following new admissions but cannot
    // silently promote the latest archived verdict to a current check.
    const listing = await begin(directory)
    await send("sign-in", claim(listing.p), 401, listing.token)
    const { check: target, ...context } = subject
    const query = { follow: [{ registration: target.registration, activation: target.activation }] }
    const combined = await begin({ ...directory, ...query })
    await send("sign-in", claim(combined.p), 401, combined.token)
    const follower = await enter(await begin({ ...context, ...query }))
    await send("branches", query, 409, follower.token, follower.scope)
    await send("branches-events", query, 409, follower.token, follower.scope)
    await send("sign-out", {}, 204, follower.token, follower.scope)
    const { token, scope } = await enter(await begin())
    assert.equal((await (await send("verdict", check, 200, token, scope)).json()).archived, archived)
    await send("events", check, 409, token, scope)
    await send("sign-out", {}, 204, token, scope)
    await stop()
    return { login: subject, scope, secret: token.split("=")[1] }
  }
  if (changeDirectory) {
    const active = await enter(await begin(directory))
    const pending = await begin(directory)
    const query = { organization: directory.organization }
    const monitor = async (validator) => {
      const body = { ...query, follow: [validator] }
      const target = { ...directory, ...body, capacity: "slots_only" }
      delete target.directory
      const session = await enter(await begin(target))
      const stream = await watch(session, body, undefined, true)
      assert.deepEqual(await stream.next(), { resources: [{ validator, dedicated: null }] })
      await stream.next("view.current")
      return async () => {
        await stream.reset()
        await send("slots", body, 401, session.token, session.scope)
        await send("session", {}, 401, session.token)
      }
    }
    const replaced = await monitor(additional[0])
    const revoked = await monitor(additional[2])
    const feed = await watch(active, query)
    const { registration, activation } = check
    const current = { registration, activation }
    assert.deepEqual(await feed.next(), { ...query, registrations: [additional[0], current] })
    const onlyCurrent = { ...query, registrations: [current] }
    const direct = (status) => send("directory", query, status, active.token, active.scope)
    await changeDirectory(async () => {
      await replaced()
      assert.deepEqual(await feed.next(), onlyCurrent)
      assert.deepEqual(await (await direct(200)).json(), onlyCurrent)
    })
    await revoked()
    await feed.reset()
    await direct(401)
    await send("sign-in", claim(pending.p), 401, pending.token)
    return
  }
  for (const headers of [
    { origin: "https://other.example.test" },
    { origin: "null" },
    { "sec-fetch-site": "same-site" },
    { "danube-browser": "other" },
    { authorization: `Bearer ${"f".repeat(64)}` },
  ]) {
    await send("challenge", subject, 403, null, null, headers)
  }
  await send("challenge", login, 400)
  await send("challenge", { ...subject, installation: undefined }, 400)
  await request("challenge", subject, 400)
  const first = await begin()
  const plan = sign(first.p)
  assert.deepEqual(plan.request, first.p)
  // Interactive review must never sign on a mismatch, EOF or a second
  // unsolicited frame. Only the response belongs on stdout.
  const refuse = (path, input, reason) => {
    const reply = spawnSync(bin, ["checks", "sign-browser", origin, site, person, path, "--review", "--key", key], {
      cwd: home, env: { PATH: "/usr/bin", HOME: "/nonexistent" }, input, encoding: "utf8", timeout: 5000,
    })
    assert.equal(reply.status, 2, reply.stderr)
    assert.equal(reply.stdout, "")
    assert.match(reply.stderr, reason)
    return reply.stderr
  }
  const wrongDigest = (plan.digest[0] === "0" ? "1" : "0") + plan.digest.slice(1)
  const shown = refuse(file, `${wrongDigest}\n`, /differs from preview/)
  assert.deepEqual(JSON.parse(shown.split("\n")[0]), plan)
  refuse("-", `${JSON.stringify(first.p)}\n`, /Review cancelled/)
  refuse("-", `${JSON.stringify(first.p)}\n${wrongDigest}\n`, /Expected one challenge line|differs from preview/)

  assert.throws(() => sign(first.p, null, "https://other.example.test"), /Unexpected browser/)
  assert.throws(() => sign(first.p, null, origin, "e".repeat(64)), /Unexpected browser/)
  assert.throws(() => sign({ ...first.p, expires: "2000-01-01T00:00:00Z" }), /expired browser challenge/)
  const changed = structuredClone(first.p)
  changed.login.check.commit = "d".repeat(40)
  assert.throws(() => sign(changed, plan.digest), /differs/)
  const order = sign(first.p, plan.digest)
  await send("sign-in", order, 401)
  await send("sign-in", order, 401, (await begin()).token)
  await request("sign-in", order, 401)
  const wrongPurpose = await begin()
  const signature = execFileSync(
    "/usr/bin/ssh-keygen",
    ["-Y", "sign", "-n", "danube-check-login-v1", "-f", key],
    {
      input: JSON.stringify(wrongPurpose.p) + "\n",
      encoding: "utf8",
      stdio: "pipe",
    },
  )
  await send("sign-in", { challenge: wrongPurpose.p.challenge, signature }, 401, wrongPurpose.token)
  await send("sign-in", claim(wrongPurpose.p), 401, wrongPurpose.token)
  const { token, scope, body } = await enter(first)
  await send("sign-in", order, 401, first.token)
  await send("challenge", subject, 409, token)
  await send("session", {}, 400, `${token}; ${token}`)
  assert.deepEqual(await (await send("session", {}, 200, token)).json(), body)
  await send("session", {}, 412, token, "f".repeat(64))
  await send("verdict", check, 412, token)
  await send("sign-out", {}, 412, token, "f".repeat(64))
  await send("verdict", changed.login.check, 403, token, scope)
  await send("job", { kind: "status", run }, 403, token, scope)
  await send("job-events", { kind: "status", run }, 403, token, scope)
  await request("verdict", check, 401, { secret: token.split("=")[1], scope })
  const v = await send("verdict", check, 200, token, scope)
  assert.equal(v.headers.get("danube-scope"), scope)
  const failed = await v.json()
  assert.equal(failed.state, "failed")
  await send("events", check, 412, token)
  await send("events", changed.login.check, 403, token, scope)
  await send("events", check, 400, token, scope, { "last-event-id": "1" })
  async function watch(viewer, subject = check, jobRun, slots = false) {
    const combined = Array.isArray(subject)
    const listing = !!subject.organization
    const kind =
      subject.job && subject.run
        ? "output"
        : slots
          ? "slots"
          : subject.follow
            ? listing
              ? "activity"
              : "branches"
            : listing
              ? "directory"
              : combined
                ? "watch"
                : jobRun
                  ? "job"
                  : "check"
    const snapshot = `${kind}.snapshot`
    const frameLimit = kind === "activity" ? 65536 : 32768
    const r = await send(
      kind === "check" ? "events" : `${kind}-events`,
      combined ? { subjects: subject } : jobRun ? { kind: "status", run: jobRun } : subject,
      200,
      viewer.token,
      viewer.scope,
    )
    assert.equal(r.headers.get("danube-scope"), viewer.scope)
    assert.match(r.headers.get("content-type"), /^text\/event-stream/)
    // Cancel the HTTP body itself on reconnect. Cancelling a downstream
    // decoder can resolve before the source sees the cancellation.
    const reader = r.body.getReader()
    const decoder = new TextDecoder("utf-8", { fatal: true })
    let tail = "",
      cursor,
      previousOutput,
      catchup,
      confirmed = 0
    const next = async (event = snapshot) => {
      catchup = undefined
      for (;;) {
        while (!/\r?\n\r?\n/.test(tail)) {
          const { value, done } = await reader.read()
          assert.ok(!done)
          tail += decoder.decode(value, { stream: true })
          assert.ok(tail.length < frameLimit || /\r?\n\r?\n/.test(tail))
        }
        const [packet, ...rest] = tail.split(/\r?\n\r?\n/)
        assert.ok(Buffer.byteLength(packet) < frameLimit)
        tail = rest.join("\n\n")
        if (packet.startsWith(":")) continue
        const type = packet.match(/^event: *(.+)$/m)?.[1]
        assert.doesNotMatch(packet, /^id:/m)
        const data = packet.match(/^data: *(.+)$/m)[1]
        const value = JSON.parse(data)
        if (type === "output.catchup") {
          assert.equal(kind, "output")
          assert.equal(subject.catch_up, true)
          assert.equal(event, snapshot)
          assert.equal(previousOutput?.state, "provisional")
          assert.equal(catchup, undefined)
          assert.equal(value.job, subject.job)
          assert.equal(value.run, subject.run)
          assert.equal(value.attempt, previousOutput.attempt)
          catchup = value
          continue
        }
        if (catchup) assert.equal(type, snapshot)
        if (type === "view.current") {
          assert.ok(cursor)
          assert.deepEqual(value, {
            type,
            cursor,
            confirmedAt: value.confirmedAt,
          })
          const at = Date.parse(value.confirmedAt)
          assert.ok(at > confirmed)
          confirmed = at
          if (event !== type) continue
        }
        assert.equal(type, event)
        if (type === snapshot) {
          if (kind === "output") {
            assert.equal(value.job, subject.job)
            assert.equal(value.run, subject.run)
            cursor = `output.${createHash("sha256").update(`danube-browser-output-snapshot-v1:${data}`).digest("hex")}`
            let missing = 0
            if (
              subject.catch_up &&
              value.state === "provisional" &&
              previousOutput?.state === "provisional" &&
              previousOutput.attempt === value.attempt
            ) {
              for (const stream of ["stdout", "stderr"]) {
                const after = previousOutput[stream].total
                const gap = Math.max(0, value[stream].total - value[stream].records.length - after)
                missing += gap
                if (!catchup) continue
                const extra = catchup[stream]
                assert.equal(extra.after, after)
                assert.ok(Number.isInteger(extra.omitted) && extra.omitted >= 0)
                assert.equal(extra.omitted + extra.records.length, gap)
                assert.ok(extra.records.length <= 100)
                for (const [i, row] of extra.records.entries()) {
                  assert.equal(row.id, `${stream}-${after + extra.omitted + i + 1}`)
                  assert.equal(row.stream, stream)
                }
              }
            }
            assert.equal(!!catchup, missing > 0)
            if (catchup) assert.equal(catchup.next, cursor)
            previousOutput = value
            return value
          }
          if (subject.follow) {
            assert.deepEqual(
              (slots ? value.resources : value.branches).map((row) => row.validator),
              subject.follow,
            )
            if (listing && !slots) assert.deepEqual(value.directory.organization, subject.organization)
            cursor = `${kind}.${createHash("sha256").update(`danube-browser-${kind}-snapshot-v1:${data}`).digest("hex")}`
            return value
          }
          if (listing) {
            assert.deepEqual(value.organization, subject.organization)
            cursor = `directory.${createHash("sha256").update(`danube-browser-directory-snapshot-v1:${data}`).digest("hex")}`
            return value
          }
          if (combined) {
            assert.deepEqual(Object.keys(value), ["verdicts"])
            assert.deepEqual(
              value.verdicts.map((v) => v.subject),
              subject,
            )
            cursor = `watch.${createHash("sha256").update(`danube-browser-watch-snapshot-v1:${data}`).digest("hex")}`
            return value
          }
          const verdict = jobRun ? value.verdict : value
          assert.deepEqual(verdict.subject, subject)
          if (jobRun) {
            assert.deepEqual(Object.keys(value).sort(), ["status", "verdict"])
            assert.equal(value.status.job, viewer.body?.login.diagnostic?.job ?? "version")
            assert.equal(verdict.run, jobRun)
            assert.equal(value.status.run, jobRun)
            assert.deepEqual(Object.keys(value.status).sort(), [
              "attempt",
              "job",
              "outcome",
              "previous",
              "run",
              "state",
            ])
          }
          assert.ok(Number.isInteger(verdict.revision))
          cursor = `${jobRun ? "job" : "check"}.${verdict.revision}`
        }
        return value
      }
    }
    return {
      next,
      catchup: () => catchup,
      close: () => reader.cancel(),
      reset: async () => {
        assert.deepEqual(await next("check.reset"), {})
        await reader.cancel()
      },
    }
  }
  const original = await watch({ token, scope })
  assert.deepEqual(await original.next(), failed)
  // A different SHA starts missing. Watch its first admission, all worker
  // transitions and the final pass. Nothing goes to the first reader.
  const future = { ...check, commit: advance() }
  const branches = await followBranches({
    key,
    subject,
    additional,
    send,
    watch,
    cli,
    begin,
    enter,
    claim,
    sign,
    failed,
    token,
    scope,
  })
  const diagnostic = { job: "version", access: "status" }
  const reader = await enter(await begin({ ...subject, check: future, diagnostic }))
  const direct = async () => (await send("verdict", future, 200, reader.token, reader.scope)).json()
  const a = await watch(reader, future)
  const b = await watch(reader, future)
  await send("events", future, 429, reader.token, reader.scope)
  const missing = await direct()
  assert.equal(missing.state, "missing")
  await send("job-events", { kind: "status", run }, 409, reader.token, reader.scope)
  assert.deepEqual(await a.next(), missing)
  assert.deepEqual(await b.next(), missing)
  await Promise.all([a.next("view.current"), b.next("view.current")])
  const fresh = json("poll", check.registration).receipt.run
  const queued = await direct()
  assert.equal(queued.run, fresh)
  assert.equal(queued.state, "pending")
  assert.deepEqual(await a.next(), queued)
  await branches.observe(queued)
  assert.deepEqual(await b.next(), queued)
  await b.close()
  const query = { kind: "status", run: fresh }
  const directJob = async () => (await send("job", query, 200, reader.token, reader.scope)).json()
  await send("job-events", query, 412, reader.token)
  await send("job-events", query, 400, reader.token, reader.scope, { "last-event-id": "1" })
  await send("job-events", { kind: "status", run }, 403, reader.token, reader.scope)
  await send("job-events", { ...query, job: "other" }, 400, reader.token, reader.scope)
  await send("job-events", { ...query, kind: "tests", attempt: "any" }, 403, reader.token, reader.scope)
  const jobs = await watch(reader, future, fresh)
  assert.deepEqual(await jobs.next(), { verdict: queued, status: await directJob() })
  await jobs.next("view.current")
  await send("events", future, 429, reader.token, reader.scope)
  cli("supervise", "--once")
  const final = await direct()
  assert.equal(final.state, "succeeded")
  assert.ok(final.revision > queued.revision)
  let observed
  const phases = []
  let lastStatus
  for (let i = queued.revision + 1; i <= final.revision; i++) {
    observed = await a.next()
    await branches.observe(observed)
    const frame = await jobs.next()
    assert.deepEqual(frame.verdict, observed)
    lastStatus = frame.status
    phases.push(lastStatus.state)
    assert.equal(observed.run, fresh)
    assert.deepEqual(observed.subject, future)
    assert.equal(observed.revision, i)
    assert.deepEqual(Object.keys(observed).sort(), Object.keys(final).sort())
  }
  assert.deepEqual(observed, final)
  assert.deepEqual(lastStatus, await directJob())
  assert.ok(phases.includes("preparing") && phases.includes("running"))
  assert.equal(lastStatus.state, "finished")
  assert.equal((await jobs.next("view.current")).cursor, `job.${final.revision}`)
  await jobs.close()
  const confirmed = await a.next("view.current")
  assert.equal(confirmed.cursor, `check.${final.revision}`)
  // The confirmation may already have been buffered. Read the current
  // state over HTTP after closing the old stream, then compare the reconnect.
  assert.deepEqual(await directJob(), lastStatus)
  const resumed = await watch(reader, future, fresh)
  assert.deepEqual(await resumed.next(), { verdict: final, status: lastStatus })
  await send("sign-out", {}, 204, reader.token, reader.scope)
  await a.reset()
  await resumed.reset()
  await branches.finish(final, state)
  const ended = await send("sign-out", {}, 204, token, scope)
  await original.reset()
  cookie(ended, session, 0)
  await send("session", {}, 401, token)
  const history = json("sessions", "history").sign_ins
  const [latest, originalLogin] = history.filter((row) => !row.login.follow)
  assert.ok(history.some((row) => row.login.follow))
  assert.deepEqual(latest.login, reader.body.login)
  assert.deepEqual(originalLogin.login, subject)
  for (const entry of [latest, originalLogin]) assert.equal(entry.ended.reason, "sign_out")
  const next = await enter(await begin({ ...subject, diagnostic: { job: "version", access: "status" } }))
  const status = await send("job", { kind: "status", run }, 200, next.token, next.scope)
  assert.equal((await status.json()).job, "version")
  await send("verdict", check, 412, next.token, scope)
  const handle = json("sessions", "list").sessions[0].id
  const removed = await watch(next, check, run)
  assert.equal((await removed.next()).status.outcome, "failed")
  cli("sessions", "revoke", handle)
  await removed.reset()
  await send("session", {}, 401, next.token)
  // An unchanged run can lose its retained evidence. Reset both tabs
  // watching it while leaving another subject and the login intact.
  const idle = await enter(await begin())
  const other = await enter(await begin({ ...subject, check: future }))
  const unaffected = await watch(other, future)
  assert.deepEqual(await unaffected.next(), final)
  const tabs = await Promise.all([watch(idle), watch(idle)])
  for (const tab of tabs) assert.deepEqual(await tab.next(), failed)
  await Promise.all([unaffected, ...tabs].map((tab) => tab.next("view.current")))
  assert.ok(json("sessions", "list").sessions.every((s) => s.last_read))
  const path = join(state, "objects", failed.source)
  const saved = join(home, "saved-check")
  renameSync(path, saved)
  try {
    await Promise.all(tabs.map((tab) => tab.reset()))
    assert.equal((await unaffected.next("view.current")).cursor, `check.${final.revision}`)
    await send("events", check, 409, idle.token, idle.scope)
  } finally {
    renameSync(saved, path)
  }
  const reopened = await watch(idle)
  assert.deepEqual(await reopened.next(), failed)
  const ending = await proof(login, key, "danube-check-sign-out-all-v1")
  await request("sign-out-all", ending, 204)
  await Promise.all([reopened.reset(), unaffected.reset()])
  for (const entry of [idle, other]) await send("session", {}, 401, entry.token)
  const active = await enter(await begin())
  const paused = await watch(active)
  assert.deepEqual(await paused.next(), failed)
  cli("pause", check.registration, check.activation)
  cli("unpause", check.registration, check.activation)
  await paused.reset()
  await send("verdict", check, 401, active.token, active.scope)
  const before = await enter(
    await begin({
      ...branches.selection,
      directory: "registrations",
      work: "concurrent",
      capacity: "dedicated",
    }),
  )
  await stop()
  auditLogins(state, offline, { ...before.body, secret: before.token.split("=")[1] })
  if (process.env.DANUBE_TEST_ACTIVITY_HISTORY === "1") {
    // Isolate benchmark runs from the later recovery and backup cases.
    const copy = join(home, "activity-history")
    cpSync(state, copy, { recursive: true })
    base = await serve(copy, origin)
    const validator = branches.selection.follow[0]
    const query = {
      organization: directory.organization,
      follow: [validator, additional[0], additional[2]],
    }
    const reader = await enter(await begin({ ...directory, ...query }))
    const snapshot = {
      branches: query.follow.map((v) => ({ validator: v, latest: v === validator ? final : null })),
      directory: { organization: directory.organization, registrations: [additional[0], validator] },
    }
    await activityHistory({ base, copy, reader, query, snapshot, send, watch })
    await stop()
  }
  base = await serve(state, origin)
  await send("session", {}, 401, before.token)
  await branches.afterRestart(final)
  // Fill one person's allocation with eight independent subjects. Keep
  // both a direct read and a signed control available at saturation.
  const feeds = []
  const targets = [
    check,
    future,
    ...Array.from({ length: 6 }, (_, i) => ({ ...check, commit: String(i + 1).repeat(40) })),
  ]
  for (const target of targets) {
    const viewer = await enter(await begin({ ...subject, check: target }))
    const direct = await (await send("verdict", target, 200, viewer.token, viewer.scope)).json()
    for (let i = 0; i < 2; i++) {
      const feed = await watch(viewer, target)
      assert.deepEqual(await feed.next(), direct)
      await feed.next("view.current")
      feeds.push(feed)
    }
  }
  const extra = await enter(await begin())
  await send("events", check, 429, extra.token, extra.scope)
  assert.deepEqual(await (await send("verdict", check, 200, extra.token, extra.scope)).json(), failed)
  const lastReads = () => json("sessions", "list").sessions.map((row) => row.last_read)
  const readAt = lastReads()
  await Promise.all(feeds.map((feed) => feed.next("view.current")))
  assert.deepEqual(lastReads(), readAt)
  await request("sign-out-all", await proof(login, key, "danube-check-sign-out-all-v1"), 204)
  await Promise.all(feeds.map((feed) => feed.reset()))
  assert.deepEqual(lastReads(), [])
  const watched = await browserWatch({
    subject,
    additional,
    future,
    failed,
    run,
    cli,
    json,
    key,
    send,
    begin,
    enter,
    sign,
    claim,
    watch,
    state,
    withoutEvidence: async (fn) => {
      renameSync(path, saved)
      try {
        await fn()
      } finally {
        renameSync(saved, path)
      }
    },
    async exerciseTLS(login) {
      if (process.env.DANUBE_TEST_BROWSER !== "1" && process.env.DANUBE_TEST_WORKSPACE !== "1") return
      assert.ok(process.env.DANUBE_TEST_BROWSER !== "1" || process.env.DANUBE_TEST_WORKSPACE !== "1",
        "Run the workspace and browser pressure exercises separately")
      await stop()
      const { browserTLS } = await import("../../web/checks/browser-login.mjs")
      await browserTLS({
        home,
        state,
        serve,
        stop,
        subject,
        claim,
        login,
        latestCheck: final,
        ...browserLab,
      })
      base = await serve(state, origin)
    },
  })
  await stop()
  const copy = join(home, "concurrent")
  cpSync(state, copy, { recursive: true })
  const restart = async () => {
    await stop()
    base = await serve(copy, origin)
  }
  await restart()
  await concurrentChecks({
    key,
    directory,
    check,
    additional,
    final,
    failed,
    begin,
    enter,
    send,
    watch,
    claim,
    sign,
    restart,
    copy,
    cli,
    json,
    commit: browserLab.commit,
  })
  await stop()
  offline(copy, "audit")
  console.log(
    "Passed: browser login, diagnosis, per-commit snapshots, reconnect, 16 streams, quiet confirmations, lost evidence, scoped resets, revocation and restart",
  )
  return watched
}

async function whileLocked(state, name, exercise) {
  const lock = spawn("/usr/bin/flock", ["-x", join(state, "locks", name), "/usr/bin/cat"])
  const done = once(lock, "exit")
  try {
    const ready = once(lock.stdout, "data", { signal: AbortSignal.timeout(5000) })
    lock.stdin.write("locked\n")
    assert.equal(String((await ready)[0]), "locked\n")
    await exercise()
  } finally {
    lock.stdin.end()
    assert.equal((await done)[0], 0)
  }
}

async function concurrentChecks({
  key,
  directory,
  check,
  additional,
  final,
  failed,
  begin,
  enter,
  send,
  watch,
  claim,
  sign,
  restart,
  copy,
  cli,
  json,
  commit,
}) {
  const [docs, , pkg] = additional
  const validator = { registration: check.registration, activation: check.activation }
  const query = { organization: directory.organization, follow: [validator], work: "concurrent" }
  const login = { ...directory, ...query, check }
  const resources = { organization: directory.organization, follow: [pkg, docs] }
  const slots = { ...directory, ...resources, capacity: "slots_only" }
  delete slots.directory
  await send("challenge", { ...slots, check }, 400)
  await send("challenge", { ...slots, directory: "registrations" }, 400)
  await send("challenge", { ...slots, work: "concurrent" }, 400)
  const missing = await begin({ ...slots, follow: [validator, docs] })
  await send("sign-in", claim(missing.p), 401, missing.token)
  const wrongSlots = await begin(slots)
  const otherPurpose = execFileSync(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-browser-capacity-v1", "-f", key],
    { input: JSON.stringify(wrongSlots.p) + "\n", encoding: "utf8", stdio: "pipe" },
  )
  await send(
    "sign-in",
    { challenge: wrongSlots.p.challenge, signature: otherPurpose },
    401,
    wrongSlots.token,
  )
  const signed = await begin(slots)
  assert.equal(
    sign(signed.p).digest,
    createHash("sha256")
      .update(`danube-browser-slots-v1\n${JSON.stringify(signed.p)}\n`)
      .digest("hex"),
  )
  const monitor = await enter(signed)
  const observe = (route, body, status = 200, extra) =>
    send(route, body, status, monitor.token, monitor.scope, extra)
  for (const [route, body] of [
    ["branches", { follow: resources.follow }],
    ["activity", query],
    ["directory", { organization: resources.organization }],
    ["verdict", check],
    ["job", { kind: "status", run: failed.run }],
    ["slots", { ...resources, follow: [docs, pkg] }],
    ["slots-events", { ...resources, follow: [pkg] }],
  ])
    await observe(route, body, 403)
  await observe("slots-events", resources, 400, { "last-event-id": "1" })
  const expectedSlots = { resources: resources.follow.map((validator) => ({ validator, dedicated: null })) }
  assert.deepEqual(await (await observe("slots", resources)).json(), expectedSlots)
  const occupancy = await watch(monitor, resources, undefined, true)
  assert.deepEqual(await occupancy.next(), expectedSlots)
  await occupancy.next("view.current")
  await observe("slots-events", resources, 429)
  // Two monitors consume twelve subject slots, even with no approved
  // worker and identical subjects. A third would exceed the personal cap.
  const secondMonitor = await enter(await begin(slots))
  const another = await watch(secondMonitor, resources, undefined, true)
  assert.deepEqual(await another.next(), expectedSlots)
  const overflow = await enter(await begin(slots))
  await send("slots-events", resources, 429, overflow.token, overflow.scope)
  const directSlots = await send("slots", resources, 200, overflow.token, overflow.scope)
  assert.deepEqual(await directSlots.json(), expectedSlots)
  await observe("sign-out", {}, 204)
  await occupancy.reset()
  await observe("slots", resources, 401)
  const recovered = await watch(overflow, resources, undefined, true)
  assert.deepEqual(await recovered.next(), expectedSlots)
  await Promise.all([another.close(), recovered.close()])
  await restart()
  await send("slots", resources, 401, overflow.token, overflow.scope)
  await send("session", {}, 401, secondMonitor.token)
  await send("challenge", { ...login, directory: undefined }, 400)
  const partial = await begin({ ...login, follow: [validator, docs], capacity: "dedicated" })
  await send("sign-in", claim(partial.p), 401, partial.token)
  await send("challenge", { ...login, capacity: "dedicated", work: undefined }, 400)
  await send("challenge", { ...login, capacity: "dedicated", follow: [validator, pkg, docs] }, 400)
  const entry = await begin(login)
  assert.equal(
    sign(entry.p).digest,
    createHash("sha256")
      .update(`danube-browser-work-v1\n${JSON.stringify(entry.p)}\n`)
      .digest("hex"),
  )
  let reader = await enter(entry)
  const get = (route, body, status = 200) => send(route, body, status, reader.token, reader.scope)
  const direct = async () => (await get("activity", query)).json()
  const wider = { ...query, capacity: "dedicated", follow: [validator, pkg] }
  const wrong = await begin({ ...login, ...wider })
  const signature = execFileSync(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-browser-work-v1", "-f", key],
    { input: JSON.stringify(wrong.p) + "\n", encoding: "utf8", stdio: "pipe" },
  )
  await send("sign-in", { challenge: wrong.p.challenge, signature }, 401, wrong.token)
  const approval = await begin({ ...login, ...wider })
  assert.equal(
    sign(approval.p).digest,
    createHash("sha256")
      .update(`danube-browser-capacity-v1\n${JSON.stringify(approval.p)}\n`)
      .digest("hex"),
  )
  const counts = await enter(approval)
  for (const name of ["slots", "slots-events"]) await send(name, resources, 403, counts.token, counts.scope)
  for (const name of ["activity", "activity-events"]) {
    await get(name, { ...query, capacity: "dedicated" }, 403)
    await send(name, { ...wider, capacity: undefined }, 403, counts.token, counts.scope)
    await get(name, { ...query, work: undefined }, 403)
    await get(name, { ...query, follow: [pkg] }, 403)
  }
  const wideFeed = await watch(counts, wider)
  const listing = await wideFeed.next()
  assert.deepEqual(listing, await (await send("activity", wider, 200, counts.token, counts.scope)).json())
  for (const row of listing.branches) assert.deepEqual(row.capacity, { dedicated: null })
  // Two validators reserve twelve slots, plus one for the directory.
  await get("activity-events", query, 429)
  await wideFeed.next("view.current")
  // A proposal can hold the per-registration lock while compiling for
  // several seconds. It has not yet changed the published source policy.
  await whileLocked(copy, "registration-verify", async () => {
    assert.deepEqual(await (await get("verdict", check)).json(), failed)
    assert.deepEqual(await (await send("activity", wider, 200, counts.token, counts.scope)).json(), listing)
    const selected = await watch(reader, check)
    assert.deepEqual(await selected.next(), failed)
    await selected.next("view.current")
    await Promise.all([wideFeed.next("view.current"), selected.next("view.current")])
    await selected.close()
  })
  await whileLocked(copy, "roster", async () => {
    const start = performance.now()
    await get("activity", query, 409)
    await wideFeed.reset()
    assert.ok(performance.now() - start >= 1490)
  })
  // A brief outage must recheck even a quiet view before its next
  // scheduled confirmation. Losing only the activation template affects
  // the capacity view, while the ordinary check evidence remains usable.
  const resumed = await watch(counts, wider)
  assert.deepEqual(await resumed.next(), listing)
  await resumed.next("view.current")
  const objects = join(copy, "objects")
  const { snapshot } = JSON.parse(readFileSync(join(objects, pkg.activation), "utf8"))
  assert.notEqual(snapshot, JSON.parse(readFileSync(join(objects, validator.activation), "utf8")).snapshot)
  const template = join(objects, snapshot)
  const held = join(copy, "held-template")
  try {
    await whileLocked(copy, "source-policy", async () => {
      renameSync(template, held)
      await delay(650)
    })
    await send("activity", wider, 409, counts.token, counts.scope)
    assert.deepEqual((await direct()).branches[0].latest, final)
    const timeout = AbortSignal.timeout(2000)
    await Promise.race([
      resumed.reset(),
      once(timeout, "abort").then(() => assert.fail("resume missed the lost template")),
    ])
  } finally {
    renameSync(held, template)
  }
  await send("sign-out", {}, 204, counts.token, counts.scope)
  const observed = await enter(await begin(slots))
  const stream = await watch(observed, resources, undefined, true)
  assert.deepEqual(await stream.next(), expectedSlots)
  await stream.next("view.current")
  try {
    renameSync(template, held)
    await send("slots", resources, 409, observed.token, observed.scope)
    await stream.reset()
  } finally {
    renameSync(held, template)
  }
  await send("sign-out", {}, 204, observed.token, observed.scope)
  console.log(
    "Passed: separate slot grants, exact activation order, signature purpose, evidence loss and sign-out",
  )
  const narrowQuery = { organization: query.organization, follow: query.follow }
  const narrow = await enter(await begin({ ...directory, ...narrowQuery, check }))
  await send("activity", query, 403, narrow.token, narrow.scope)
  const latestOnly = async () =>
    (await (await send("activity", narrowQuery, 200, narrow.token, narrow.scope)).json()).branches[0]
  const narrowFeed = await watch(narrow, narrowQuery)
  assert.deepEqual((await narrowFeed.next()).branches[0], { validator, latest: final })
  let feed = await watch(reader, query)
  const read = async (active, latest, completed) => {
    const snapshot = await feed.next()
    assert.deepEqual(snapshot, await direct())
    assert.deepEqual(snapshot.directory, {
      organization: query.organization,
      registrations: [docs, validator],
    })
    assert.equal(snapshot.branches.length, 1)
    const row = snapshot.branches[0]
    assert.equal(row.latest.run, latest)
    assert.equal(row.work.completed.run, completed)
    assert.deepEqual(
      row.work.active.map((a) => a.verdict.run),
      active,
    )
    for (const { admitted, verdict, ...counts } of row.work.active) {
      assert.ok(Number.isFinite(Date.parse(admitted)))
      assert.equal(verdict.state, "pending")
      assert.deepEqual(counts, {
        queued: 1,
        preparing: 0,
        running: 0,
        awaiting_retry: 0,
        cancelling: false,
      })
    }
    return row
  }
  assert.deepEqual((await read([], final.run, final.run)).work.completed, final)
  await feed.next("view.current")
  await whileLocked(copy, "source-policy", async () => {
    await get("activity", query, 409)
    // Cover a periodic refresh while the pointer cannot be read.
    await delay(650)
  })
  assert.deepEqual((await direct()).branches[0].work.completed, final)
  const queue = (i) => {
    commit(`3.0.${i}`)
    return json("poll", check.registration).receipt.run
  }
  const first = queue(1)
  const queued = await read([first], first, final.run)
  assert.deepEqual((await narrowFeed.next()).branches[0], { validator, latest: queued.latest })
  const second = queue(2)
  const both = await read([second, first], second, final.run)
  assert.deepEqual((await narrowFeed.next()).branches[0], { validator, latest: both.latest })
  await get("verdict", both.latest.subject, 403)
  assert.deepEqual(await (await get("verdict", check)).json(), failed)
  // The earlier active run is outside both the latest-only view and
  // the selected commit. Reverify it before confirming the broader view.
  const path = join(copy, "objects", queued.latest.source)
  const saved = join(copy, "held-active")
  renameSync(path, saved)
  try {
    await get("activity", query, 409)
    assert.deepEqual(await latestOnly(), { validator, latest: both.latest })
    await feed.reset()
    await narrowFeed.next("view.current")
  } finally {
    renameSync(saved, path)
  }
  await narrowFeed.close()
  await restart()
  await send("session", {}, 401, reader.token)
  reader = await enter(await begin(login))
  feed = await watch(reader, query)
  assert.deepEqual(await read([second, first], second, final.run), both)
  cli("cancel", second)
  const cancelled = await read([first], second, second)
  assert.equal(cancelled.work.completed.state, "cancelled")
  cli("cancel", first)
  assert.deepEqual((await read([], second, second)).work.completed, cancelled.work.completed)
  const a = queue(3),
    b = queue(4),
    c = queue(5)
  for (const ids of [[a], [b, a], [c, b, a]]) {
    const row = (await feed.next()).branches[0]
    assert.deepEqual(
      row.work.active.map((item) => item.verdict.run),
      ids,
    )
    assert.equal(row.work.completed.run, second)
  }
  const d = queue(6)
  await feed.reset()
  await get("activity", query, 409)
  await get("activity-events", query, 409)
  cli("cancel", a)
  feed = await watch(reader, query)
  await read([d, c, b], d, a)
  cli("cancel", b)
  await read([d, c], d, b)
  cli("cancel", c)
  await read([d], d, c)
  cli("supervise", "--once")
  const phases = new Set()
  for (let i = 2; i <= 8; i++) {
    const row = (await feed.next()).branches[0]
    assert.equal(row.latest.revision, i)
    assert.equal(row.latest.run, d)
    if (i === 8) {
      assert.equal(row.latest.state, "succeeded")
      assert.deepEqual(row.work, { completed: row.latest, active: [] })
      assert.deepEqual((await direct()).branches[0], row)
      break
    }
    assert.equal(row.work.completed.run, c)
    const [active] = row.work.active
    assert.deepEqual(active.verdict, row.latest)
    for (const phase of ["preparing", "running", "queued"]) if (active[phase] === 1) phases.add(phase)
  }
  assert.equal(phases.size, 3)
  await get("sign-out", {}, 204)
  await feed.reset()
  console.log(
    "Passed: concurrent branch jobs, older completion, missing active evidence, separate scopes, overflow, reconnect, restart and late cancellation",
  )
}

// Exercise the real writer. No generated database rows or cache priming
// outside the browser protocol. The private command credential stays here.
async function activityHistory({ base, copy, reader, query, snapshot, send, watch }) {
  const { worker } = JSON.parse(readFileSync(join(copy, ".connection.json")))
  const command = async (body) => {
    const response = await fetch(`${base}/commands`, {
      method: "POST",
      headers: { authorization: `Bearer ${worker}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(response.status, 201)
    return response.json()
  }
  const unrelated = async (i) => {
    const { run } = await command({ kind: "start", key: `history-${i}`, source: "other" })
    await command({ kind: "cancel", run, key: `stop-history-${i}` })
  }
  const read = async () => {
    const start = performance.now()
    const response = await send("activity", query, 200, reader.token, reader.scope)
    assert.deepEqual(await response.json(), snapshot)
    return performance.now() - start
  }
  const sample = async (count) => {
    const times = []
    for (let i = 0; i < count; i++) times.push(await read())
    return percentiles(times)
  }
  const percentiles = (values) => {
    values.sort((a, b) => a - b)
    const at = (p) => Number(values[Math.ceil(values.length * p) - 1].toFixed(2))
    return { count: values.length, median: at(0.5), p95: at(0.95) }
  }
  const cold = await read()
  const before = await sample(30)
  for (let i = 0; i < 512; i++) await unrelated(i)
  const catchUp = await read()
  const after = await sample(30)
  const feed = await watch(reader, query)
  assert.deepEqual(await feed.next(), snapshot)
  const initial = await feed.next("view.current")
  const writes = []
  for (let i = 512; i < 544; i++) {
    const start = performance.now()
    await unrelated(i)
    writes.push(performance.now() - start)
  }
  // The next message must confirm the same snapshot with no visible
  // event or cursor movement from any unrelated run.
  const confirmed = await feed.next("view.current")
  assert.equal(confirmed.cursor, initial.cursor)
  await feed.close()
  const gap = Date.parse(confirmed.confirmedAt) - Date.parse(initial.confirmedAt)
  assert.ok(gap >= 3990 && gap < 5000, `confirmation gap: ${gap}`)
  console.log(
    JSON.stringify({
      exercise: "activity-history",
      coldMs: Math.round(cold),
      before,
      catchUpMs: Math.round(catchUp),
      after,
      startAndCancel: percentiles(writes),
      confirmMs: gap,
    }),
  )
}

async function followBranches({
  key,
  subject,
  additional,
  send,
  watch,
  cli,
  begin,
  enter,
  claim,
  sign,
  failed,
  token,
  scope,
}) {
  const { check, ...context } = subject
  const [docs, lint, pkg] = additional
  const primary = { registration: check.registration, activation: check.activation }
  const query = { follow: [primary, pkg] }
  const login = { ...context, ...query }
  const expected = (latest) => ({
    branches: [
      { validator: primary, latest },
      { validator: pkg, latest: null },
    ],
  })
  const pause = () => {
    cli("pause", pkg.registration, pkg.activation)
    cli("unpause", pkg.registration, pkg.activation)
  }
  const selection = { ...login, check, diagnostic: { job: "version", access: "status" } }
  await send("challenge", { ...login, check: { ...lint, commit: check.commit } }, 400)
  await send("challenge", { ...login, check: { ...check, merge_group: "one" } }, 400)
  await send("challenge", { ...login, diagnostic: selection.diagnostic }, 400)
  const unauthorized = await begin({ ...selection, diagnostic: { job: "version", access: "tests" } })
  await send("sign-in", claim(unauthorized.p), 401, unauthorized.token)
  await send("challenge", { ...login, directory: "registrations", watch: [check] }, 400)
  await send("challenge", { ...login, follow: [docs, docs] }, 400)
  await send("challenge", { ...login, follow: [check] }, 400)
  const denied = await begin({ ...login, follow: [primary, lint] })
  await send("sign-in", claim(denied.p), 401, denied.token)
  const pending = await begin(login)
  const pendingSelection = await begin(selection)
  const wrongPurpose = await begin(login)
  const signature = execFileSync(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-browser-watch-v1", "-f", key],
    {
      input: JSON.stringify(wrongPurpose.p) + "\n",
      encoding: "utf8",
      stdio: "pipe",
    },
  )
  await send("sign-in", { challenge: wrongPurpose.p.challenge, signature }, 401, wrongPurpose.token)
  assert.equal(
    sign(pending.p).digest,
    createHash("sha256")
      .update(`danube-browser-branches-v1\n${JSON.stringify(pending.p)}\n`)
      .digest("hex"),
  )
  pause()
  await send("sign-in", claim(pendingSelection.p), 401, pendingSelection.token)
  await send("sign-in", claim(pending.p), 401, pending.token)
  const viewer = await enter(await begin(login))
  const call = (action, body, status) => send(action, body, status, viewer.token, viewer.scope)
  for (const route of ["branches", "branches-events"]) {
    await send(route, query, 403, token, scope)
    await send(route, query, 412, viewer.token)
    await call(route, { follow: [primary] }, 403)
    await call(route, { follow: [pkg, primary] }, 403)
    await call(route, { ...query, commit: check.commit }, 400)
  }
  await call("verdict", check, 403)
  await call("directory", { organization: login.organization }, 403)
  await call("job", { kind: "status", run: failed.run }, 403)
  await send("branches-events", query, 400, viewer.token, viewer.scope, { "last-event-id": "1" })
  const direct = async () => (await call("branches", query, 200)).json()
  assert.deepEqual(await direct(), expected(failed))
  const feed = await watch(viewer, query)
  assert.deepEqual(await feed.next(), expected(failed))
  await feed.next("view.current")
  await call("branches-events", query, 429)
  const start = await begin(selection)
  const preview = sign(start.p)
  assert.equal(
    preview.digest,
    createHash("sha256")
      .update(`danube-browser-selection-v1\n${JSON.stringify(start.p)}\n`)
      .digest("hex"),
  )
  assert.throws(() => sign({ ...start.p, login }, preview.digest), /differs/)
  const selected = await enter(start)
  const detail = (action, body, status = 200) => send(action, body, status, selected.token, selected.scope)
  const pinned = await watch(selected, check, failed.run)
  const original = await pinned.next()
  assert.deepEqual(original.verdict, failed)
  assert.equal(original.status.outcome, "failed")
  await detail("events", check, 429)
  const alongside = await watch(selected, query)
  assert.deepEqual(await alongside.next(), expected(failed))
  await detail("branches-events", query, 429)
  const logs = await enter(await begin({ ...selection, diagnostic: { job: "version", access: "logs" } }))
  const window = {
    run: failed.run,
    job: "version",
    attempt: original.status.attempt,
    position: { kind: "head" },
  }
  const readLogs = (window, status = 200) =>
    send("job", { kind: "logs", window }, status, logs.token, logs.scope)
  const page = await (await readLogs(window)).json()
  assert.equal(page.records.length, 50)
  assert.equal(page.records[0].text, "Invalid version 1")
  const more = { ...window, position: { kind: "after", cursor: page.next } }
  const reordered = await enter(await begin({ ...logs.body.login, follow: [pkg, primary] }))
  await send("job", { kind: "logs", window: more }, 410, reordered.token, reordered.scope)
  await send("sign-out", {}, 204, reordered.token, reordered.scope)
  await detail("job", { kind: "logs", window }, 403)
  const activity = await followActivity({
    login,
    selection,
    primary,
    docs,
    failed,
    key,
    send,
    watch,
    cli,
    begin,
    enter,
    sign,
    call,
    detail,
  })
  return {
    selection,
    async observe(value) {
      assert.deepEqual(await feed.next(), expected(value))
      assert.deepEqual(await alongside.next(), expected(value))
      await activity.observe(value)
      if (value.revision === 1) assert.deepEqual(await direct(), expected(value))
    },
    async finish(value, state) {
      assert.deepEqual(await direct(), expected(value))
      assert.deepEqual(await (await detail("verdict", check)).json(), failed)
      assert.deepEqual(
        await (await detail("job", { kind: "status", run: failed.run })).json(),
        original.status,
      )
      assert.deepEqual(await (await readLogs(window)).json(), page)
      const last = await (await readLogs(more)).json()
      assert.equal(last.records.length, 10)
      assert.equal(last.records.at(-1).text, "Invalid version 60")
      await readLogs({ ...window, run: value.run }, 403)
      await detail("verdict", value.subject, 403)
      await detail("job", { kind: "status", run: value.run }, 403)
      assert.equal((await pinned.next("view.current")).cursor, `job.${failed.revision}`)
      const path = join(state, "objects", value.source)
      const saved = join(state, "missing-latest")
      renameSync(path, saved)
      try {
        await call("branches", query, 409)
        await activity.lost()
        await Promise.all([feed.reset(), alongside.reset()])
        assert.deepEqual(await (await detail("verdict", check)).json(), failed)
      } finally {
        renameSync(saved, path)
      }
      const resumed = await watch(viewer, query)
      assert.deepEqual(await resumed.next(), expected(value))
      await activity.resume(value)
      pause()
      await Promise.all([resumed.reset(), pinned.reset()])
      await readLogs(more, 401)
      await detail("verdict", check, 401)
      await call("branches", query, 401)
      await activity.end()
    },
    async afterRestart(value) {
      const fresh = await enter(await begin(login))
      const rows = await send("branches", query, 200, fresh.token, fresh.scope)
      assert.deepEqual(await rows.json(), expected(value))
      await send("sign-out", {}, 204, fresh.token, fresh.scope)
      console.log(
        "Passed: latest admissions, pinned failure and log continuation, missing evidence, pause, signed history and restart",
      )
    },
  }
}

async function followActivity({
  login,
  selection,
  primary,
  docs,
  failed,
  key,
  send,
  watch,
  cli,
  begin,
  enter,
  sign,
  call,
  detail,
}) {
  const organization = login.organization
  const query = { organization, follow: [primary] }
  const subject = { ...selection, ...query, directory: "registrations" }
  const expected = (latest, registrations = [docs, primary]) => ({
    directory: { organization, registrations },
    branches: [{ validator: primary, latest }],
  })
  const wrong = await begin(subject)
  const signature = execFileSync(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-browser-selection-v1", "-f", key],
    {
      input: JSON.stringify(wrong.p) + "\n",
      encoding: "utf8",
      stdio: "pipe",
    },
  )
  await send("sign-in", { challenge: wrong.p.challenge, signature }, 401, wrong.token)
  const start = await begin(subject)
  assert.equal(
    sign(start.p).digest,
    createHash("sha256")
      .update(`danube-browser-activity-v1\n${JSON.stringify(start.p)}\n`)
      .digest("hex"),
  )
  const reader = await enter(start)
  const get = (route, body, status = 200) => send(route, body, status, reader.token, reader.scope)
  const direct = async () => (await get("activity", query)).json()
  for (const route of ["activity", "activity-events"]) {
    await call(route, query, 403)
    await detail(route, query, 403)
    await send(route, query, 412, reader.token)
    await get(route, { ...query, organization: { name: "south" } }, 403)
    await get(route, { ...query, follow: [docs] }, 403)
    await get(route, { ...query, check: selection.check }, 400)
  }
  await send("activity-events", query, 400, reader.token, reader.scope, { "last-event-id": "1" })
  await get("directory", { organization }, 403)
  await get("branches", { follow: [primary] }, 403)
  assert.deepEqual(await direct(), expected(failed))
  const job = await watch(reader, selection.check, failed.run)
  const status = await job.next()
  assert.deepEqual(status.verdict, failed)
  let feed = await watch(reader, query)
  assert.deepEqual(await feed.next(), expected(failed))
  await feed.next("view.current")
  await get("activity-events", query, 429)
  cli("pause", docs.registration, docs.activation)
  assert.deepEqual(await feed.next(), expected(failed, [primary]))
  assert.deepEqual(await direct(), expected(failed, [primary]))
  cli("unpause", docs.registration, docs.activation)
  assert.deepEqual(await feed.next(), expected(failed))
  return {
    async observe(value) {
      assert.deepEqual(await feed.next(), expected(value))
    },
    async lost() {
      // Changing only the listing cannot re-emit an unverified verdict.
      cli("pause", docs.registration, docs.activation)
      await get("activity", query, 409)
      await feed.reset()
      cli("unpause", docs.registration, docs.activation)
    },
    async resume(value) {
      feed = await watch(reader, query)
      assert.deepEqual(await feed.next(), expected(value))
      assert.deepEqual(await direct(), expected(value))
    },
    async end() {
      // Other sessions can be invalidated without revoking this one.
      assert.deepEqual(await (await get("job", { kind: "status", run: failed.run })).json(), status.status)
      await get("sign-out", {}, 204)
      await Promise.all([feed.reset(), job.reset()])
      await get("activity", query, 401)
      console.log(
        "Passed: signed activity, independent discovery, branch and selected job grants, full replacement and evidence loss",
      )
    },
  }
}
