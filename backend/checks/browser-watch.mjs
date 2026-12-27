import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { renameSync } from "node:fs"
import { join } from "node:path"

export async function browserWatch({
  subject,
  state,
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
  withoutEvidence,
  exerciseTLS,
}) {
  const [docs, lint, pkg] = additional.map((v) => ({ ...v, commit: future.commit }))
  const login = { ...subject, check: docs, watch: [subject.check, lint, pkg] }
  const targets = [docs, ...login.watch]
  const signInDenied = async (target) => {
    const entry = await begin(target)
    await send("sign-in", claim(entry.p), 401, entry.token)
  }
  const pause = (q) => {
    cli("pause", q.registration, q.activation)
    cli("unpause", q.registration, q.activation)
  }
  await send("challenge", { ...login, watch: [docs] }, 400)
  await send("challenge", { ...login, watch: [...login.watch, { ...lint, registration: "other" }] }, 400)
  await send("challenge", { ...login, diagnostic: { job: "version", access: "status" } }, 400)
  await signInDenied({ ...login, watch: [{ ...lint, registration: "other" }] })
  await signInDenied({ ...login, watch: [{ ...lint, activation: "d".repeat(64) }] })
  await signInDenied({ ...login, watch: [{ ...lint, merge_group: "pr-one" }] })
  const pending = await begin(login)
  const preview = sign(pending.p)
  assert.deepEqual(preview.request.login, login)
  assert.equal(
    preview.digest,
    createHash("sha256")
      .update(`danube-browser-watch-v1\n${JSON.stringify(pending.p)}\n`)
      .digest("hex"),
  )
  const changed = structuredClone(pending.p)
  changed.login.watch[1].commit = "d".repeat(40)
  assert.throws(() => sign(changed, preview.digest), /differs/)
  pause(pkg)
  await send("sign-in", claim(pending.p), 401, pending.token)
  const wrong = await begin(login)
  const signature = execFileSync(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-browser-check-v1", "-f", key],
    {
      input: JSON.stringify(wrong.p) + "\n",
      encoding: "utf8",
      stdio: "pipe",
    },
  )
  await send("sign-in", { challenge: wrong.p.challenge, signature }, 401, wrong.token)
  const single = await enter(await begin(subject))
  await send("events", docs, 403, single.token, single.scope)
  await send("directory", { organization: subject.organization }, 403, single.token, single.scope)
  const viewer = await enter(await begin(login))
  const { token, scope } = viewer
  assert.deepEqual(await (await send("session", {}, 200, token)).json(), viewer.body)
  const direct = async (q) => (await send("verdict", q, 200, token, scope)).json()
  await send("verdict", future, 403, token, scope)
  await send("events", { ...lint, commit: subject.check.commit }, 403, token, scope)
  await send("job", { kind: "status", run }, 403, token, scope)
  await send("job-events", { kind: "status", run }, 403, token, scope)
  const feeds = await Promise.all(targets.map((target) => watch(viewer, target)))
  await send("events", docs, 429, token, scope)
  const query = { subjects: targets }
  await send("watch-events", query, 429, token, scope)
  for (const action of ["watch", "watch-events"]) {
    await send(action, query, 403, single.token, single.scope)
    await send(action, query, 412, token)
    await send(action, query, 412, token, single.scope)
    await send(action, query, 403, token, scope, { origin: "https://other.example.test" })
    await send(action, { ...query, job: "version" }, 400, token, scope)
    for (const subjects of [
      targets.toReversed(),
      targets.slice(1),
      [...targets, docs],
      [docs, subject.check, lint, lint],
      [docs, subject.check, lint, { ...pkg, commit: subject.check.commit }],
    ]) {
      await send(action, { subjects }, 403, token, scope)
    }
  }
  await send("watch-events", query, 400, token, scope, { "last-event-id": "1" })
  const group = await enter(await begin(login))
  const all = async () => {
    const response = await send("watch", query, 200, group.token, group.scope)
    assert.equal(response.headers.get("danube-scope"), group.scope)
    return response.json()
  }
  const interrupted = await watch(group, targets)
  await send("events", pkg, 429, group.token, group.scope)
  const initial = await Promise.all(targets.map(direct))
  assert.deepEqual(
    initial.map((v) => v.state),
    ["missing", "failed", "missing", "missing"],
  )
  assert.deepEqual(initial[1], failed)
  assert.deepEqual(await Promise.all(feeds.map((feed) => feed.next())), initial)
  await Promise.all(feeds.map((feed) => feed.next("view.current")))
  assert.deepEqual(await all(), { verdicts: initial })
  assert.deepEqual(await interrupted.next(), await all())
  const original = await interrupted.next("view.current")
  // The lint revision changes while the failed check's revision stays
  // fixed. Reusing the earlier failed verdict would leak an invalid view.
  let admitted
  await withoutEvidence(async () => {
    admitted = json("poll", lint.registration).receipt
    await interrupted.reset()
    await send("watch", query, 409, group.token, group.scope)
    await send("watch-events", query, 409, group.token, group.scope)
  })
  const queued = await direct(lint)
  assert.equal(queued.run, admitted.run)
  assert.equal(queued.state, "pending")
  assert.deepEqual(await feeds[2].next(), queued)
  const together = await watch(group, targets)
  assert.deepEqual(await together.next(), { verdicts: initial.with(2, queued) })
  assert.notEqual((await together.next("view.current")).cursor, original.cursor)
  cli("supervise", "--once")
  const final = await direct(lint)
  assert.equal(final.state, "succeeded")
  let latest = queued
  while (latest.revision < final.revision) {
    const frame = await feeds[2].next()
    assert.ok(frame.revision > latest.revision)
    assert.deepEqual(await together.next(), { verdicts: initial.with(2, frame) })
    latest = frame
  }
  assert.deepEqual(latest, final)
  assert.deepEqual(await all(), { verdicts: initial.with(2, final) })
  await together.next("view.current")
  await feeds[2].close()
  assert.deepEqual(await direct(lint), final)
  feeds[2] = await watch(viewer, lint)
  assert.deepEqual(await feeds[2].next(), final)
  for (const i of [0, 1, 3]) {
    const confirmed = await feeds[i].next("view.current")
    assert.equal(confirmed.cursor, `check.${initial[i].revision}`)
  }
  const listed = json("sessions", "list").sessions
  assert.equal(listed.length, 3)
  assert.deepEqual(listed.find((r) => r.login.watch).login, login)
  // Four single streams and three combined feeds use all sixteen
  // subscriptions for this person, even with separate sessions.
  const extra = []
  for (let i = 0; i < 2; i++) {
    const stream = await watch(await enter(await begin(login)), targets)
    assert.deepEqual(await stream.next(), await all())
    await stream.next("view.current")
    extra.push(stream)
  }
  await send("events", subject.check, 429, single.token, single.scope)
  assert.deepEqual(await all(), { verdicts: initial.with(2, final) })
  pause(pkg)
  await Promise.all([...feeds, together, ...extra].map((feed) => feed.reset()))
  await send("watch", query, 401, group.token, group.scope)
  await send("session", {}, 401, token)
  await send("verdict", docs, 401, token, scope)
  assert.deepEqual(
    await (await send("verdict", subject.check, 200, single.token, single.scope)).json(),
    failed,
  )
  await send("sign-out", {}, 204, single.token, single.scope)
  await directoryChecks({
    subject,
    additional,
    state,
    run,
    key,
    send,
    watch,
    cli,
    json,
    sign,
    begin,
    enter,
    claim,
  })
  await exerciseTLS(login)
  const fresh = await enter(await begin(login))
  const feed = await watch(fresh, lint)
  assert.deepEqual(await feed.next(), final)
  await send("sign-out", {}, 204, fresh.token, fresh.scope)
  await feed.reset()
  const record = json("sessions", "history").sign_ins[0]
  assert.deepEqual(record.login, login)
  assert.equal(record.ended.reason, "sign_out")
  console.log(
    "Passed: four exact browser checks, separate and combined streams, sibling evidence loss, reconnect, pause fencing and session history",
  )
  return { login, scope: fresh.scope, secret: fresh.token.split("=")[1] }
}

async function directoryChecks({
  subject,
  additional,
  state,
  run,
  key,
  send,
  watch,
  cli,
  json,
  sign,
  begin,
  enter,
  claim,
}) {
  const { check, ...context } = subject
  const login = { ...context, directory: "registrations" }
  const query = { organization: context.organization }
  const verify = { registration: check.registration, activation: check.activation }
  const [docs, lint] = additional
  const full = { ...query, registrations: [docs, verify] }
  await send("challenge", { ...login, check }, 400)
  await send("challenge", { ...login, watch: [check] }, 400)
  await send("challenge", { ...login, diagnostic: { job: "version", access: "status" } }, 400)
  const wrongOrg = await begin({ ...login, organization: { name: "south" } })
  await send("sign-in", claim(wrongOrg.p), 401, wrongOrg.token)
  const wrong = await begin(login)
  const signature = execFileSync(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-browser-check-v1", "-f", key],
    {
      input: JSON.stringify(wrong.p) + "\n",
      encoding: "utf8",
      stdio: "pipe",
    },
  )
  await send("sign-in", { challenge: wrong.p.challenge, signature }, 401, wrong.token)
  const entry = await begin(login)
  assert.equal(
    sign(entry.p).digest,
    createHash("sha256")
      .update(`danube-browser-directory-v1\n${JSON.stringify(entry.p)}\n`)
      .digest("hex"),
  )
  const reader = await enter(entry)
  const { token, scope } = reader
  const direct = async () => {
    const reply = await send("directory", query, 200, token, scope)
    assert.equal(reply.headers.get("danube-scope"), scope)
    return reply.json()
  }
  for (const action of ["directory", "directory-events"]) {
    await send(action, query, 412, token)
    await send(action, { organization: { name: "south" } }, 403, token, scope)
    await send(action, { ...query, registration: "lint" }, 400, token, scope)
  }
  await send("directory-events", query, 400, token, scope, { "last-event-id": "1" })
  for (const action of ["verdict", "events"]) await send(action, check, 403, token, scope)
  for (const action of ["job", "job-events"]) await send(action, { kind: "status", run }, 403, token, scope)
  await send("watch", { subjects: [check] }, 403, token, scope)
  assert.deepEqual(await direct(), full)
  const feed = await watch(reader, query)
  assert.deepEqual(await feed.next(), full)
  const first = await feed.next("view.current")
  cli("pause", lint.registration, lint.activation)
  cli("pause", docs.registration, docs.activation)
  assert.deepEqual(await feed.next(), { ...query, registrations: [verify] })
  assert.deepEqual(await direct(), { ...query, registrations: [verify] })
  cli("pause", verify.registration, verify.activation)
  assert.deepEqual(await feed.next(), { ...query, registrations: [] })
  assert.notEqual((await feed.next("view.current")).cursor, first.cursor)
  cli("unpause", lint.registration, lint.activation)
  cli("unpause", docs.registration, docs.activation)
  assert.deepEqual(await feed.next(), { ...query, registrations: [docs] })
  cli("unpause", verify.registration, verify.activation)
  assert.deepEqual(await feed.next(), full)
  const path = join(state, "objects", verify.activation)
  const saved = join(state, "saved-activation")
  renameSync(path, saved)
  try {
    await send("directory", query, 409, token, scope)
    await feed.reset()
  } finally {
    renameSync(saved, path)
  }
  const renewed = await watch(reader, query)
  assert.deepEqual(await renewed.next(), full)
  const row = json("sessions", "list").sessions.find((r) => r.login.directory)
  assert.deepEqual(row.login, login)
  cli("sessions", "revoke", row.id)
  await renewed.reset()
  await send("directory", query, 401, token, scope)
  const last = json("sessions", "history").sign_ins[0]
  assert.deepEqual(last.login, login)
  assert.equal(last.ended.reason, "revoke")
  console.log(
    "Passed: signed organization directory, explicit listing grants, independent pause/resume, lost activation and revocation",
  )
}
