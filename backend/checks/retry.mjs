import assert from "node:assert/strict"
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { frame, runView } from "../../web/src/contracts.ts"
import { apply, validate } from "../../web/src/feed.ts"
import { watchInbox } from "./inbox-feed.mjs"
import { meter } from "./metrics.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const cwd = mkdtempSync(join(tmpdir(), "danube-retry-"))
const state = join(cwd, "state")
const path = join(cwd, "danube/pipelines/check.blood")
const env = {
  PATH: "/usr/bin",
  HOME: cwd,
  TMPDIR: cwd,
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const source = `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task {
        id: "check", label: "Test", input: "input", retry: ci.manual_retry(300),
        script: r#"test ! -e stale; touch stale; echo "$1"; echo failed >&2; exit 9"#,
    }
    let sibling = ci.Task { id: "sibling", label: "Other", script: "echo independent" }
    let consumer = ci.Task {
        id: "verify", label: "Verify", dependencies: ci.inputs([ci.stdout(task)]), script: "exit 17",
    }
    plan.stages.push(ci.Stage { label: "Run", tasks: [task, sibling] })
    plan.stages.push(ci.Stage { label: "Verify", tasks: [consumer] })
}`
function cli(args, code = 0) {
  const p = spawnSync(bin, args, { cwd, env, timeout: 60000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr)
  return p
}
const status = (id) => JSON.parse(cli(["status", id]).stdout)
const diagnose = (run) => JSON.parse(cli(["diagnose", run, "check"]).stdout)
const summary = (run) => JSON.parse(cli(["diagnose", run]).stdout)
const logs = (attempt) => cli(["logs", attempt]).stdout
const inbox = () => JSON.parse(cli(["inbox", "--all"]).stdout).items
const start = () => {
  const p = cli(["check", "--input", "input", "--retain"], 3)
  assert.match(p.stderr, /Awaiting retry until/)
  const run = /^Run: ([0-9a-f-]+)/m.exec(p.stderr)[1]
  const s = status(run)
  assert.equal(s.state, "active")
  assert.equal(s.jobs[0].state, "awaiting_retry")
  assert.equal(s.jobs[1].outcome, "succeeded")
  assert.equal(s.jobs[2].state, "waiting")
  const { attempt, decision, code } = s.jobs[0].failure
  const pending = diagnose(run)
  assert.deepEqual(pending.actions, ["retry", "finish"])
  assert.deepEqual(pending.window, {
    attempt,
    decision,
    deadline: s.jobs[0].failure.deadline,
    choice: null,
  })
  assert.equal(pending.revision, s.revision)
  const view = summary(run)
  assert.equal(view.conclusion, null)
  assert.deepEqual(view.failures, [])
  assert.deepEqual(view.decisions, [{ job: "check", attempt, decision, deadline: pending.window.deadline }])
  assert.deepEqual(view.blocked, [])
  assert.equal(pending.attempts[0].attempt, attempt)
  assert.equal(pending.attempts[0].reason, "nonzero_exit")
  assert.doesNotMatch(JSON.stringify(pending), /original|independent|touch stale/)
  assert.equal(code, 9)
  return { run, s, args: [run, "check", attempt, String(decision)] }
}
let server, base, headers
const monitor = meter(cwd)
async function serve() {
  server = spawn(join(root, "danube-controller"), ["serve"], {
    cwd: state,
    env: { ...env, DANUBE_METRICS_FILE: monitor.file },
    stdio: ["ignore", "pipe", "inherit"],
  })
  ;[base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = new URL(base).port
  headers = { authorization: `Bearer ${JSON.parse(readFileSync(join(state, ".connection.json"))).viewer}` }
}
async function stop() {
  delete env.DANUBE_PORT
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill("SIGKILL")
    await once(server, "exit")
  }
}
function checked(raw, id) {
  const view = runView.parse(raw)
  validate(view, { kind: "run", org: "local", run: id }, { organizations: [{ id: "local" }] })
  return view
}
const read = async (id) => checked(await (await fetch(`${base}/runs/${id}`, { headers })).json(), id)
const job = (view) => view.entities.find((e) => e.id === "check")
const key = randomBytes(32).toString("hex")
const mac = (text) => createHmac("sha256", key).update(text).digest("hex")
const deliveries = []
let pause = 1
const receiver = createServer(async (req, res) => {
  let text = ""
  for await (const chunk of req) text += chunk
  const event = JSON.parse(text)
  assert.equal(req.method, "POST")
  assert.equal(req.url, `/danube-lab/notifications/${event.id}`)
  const signature = mac(`danube-request-v1:POST:${event.id}:${req.headers["danube-nonce"]}:${text}`)
  assert.equal(req.headers["danube-signature"], signature)
  deliveries.push(event)
  const code = pause ? 429 : 204
  if (pause) res.setHeader("Retry-After", String(pause))
  res.setHeader("Danube-Receipt", mac(`danube-receipt-v1:${signature}:${code}:${pause}`))
  res.writeHead(code).end()
})
async function sendNotice(seconds) {
  pause = seconds
  const result = await promisify(execFile)(bin, ["notify", "send"], { env, cwd, timeout: 8000 }).catch(
    (e) => {
      if (e.code !== 1 || !pause) throw e
      return e
    },
  )
  return JSON.parse(result.stdout)
}
const waitUntil = (at) => delay(Math.max(0, Date.parse(at) - Date.now() + 30))
async function splitRecipients() {
  const second = randomBytes(32).toString("hex")
  const otherKey = join(cwd, "failure-key")
  writeFileSync(otherKey, second, { mode: 0o600 })
  const sign = (text) => createHmac("sha256", second).update(text).digest("hex")
  const received = []
  let hold
  const failure = createServer(async (req, res) => {
    let text = ""
    for await (const chunk of req) text += chunk
    const event = JSON.parse(text)
    assert.equal(event.purpose, "failure")
    assert.equal(req.method, "POST")
    assert.equal(req.url, `/danube-lab/notifications/${event.id}`)
    const signature = sign(`danube-request-v1:POST:${event.id}:${req.headers["danube-nonce"]}:${text}`)
    assert.equal(req.headers["danube-signature"], signature)
    received.push(event)
    if (hold) {
      failure.emit("claimed")
      await hold.promise
    }
    res.setHeader("Danube-Receipt", sign(`danube-receipt-v1:${signature}:204:0`))
    res.writeHead(204).end()
  })
  failure.listen(0, "127.0.0.1")
  await once(failure, "listening")
  const original = { DANUBE_NOTIFY_PORT: env.DANUBE_NOTIFY_PORT, DANUBE_NOTIFY_KEY: env.DANUBE_NOTIFY_KEY }
  const alternate = { DANUBE_NOTIFY_PORT: String(failure.address().port), DANUBE_NOTIFY_KEY: otherKey }
  const notify = (...args) => JSON.parse(cli(["notify", ...args]).stdout)
  try {
    const before = notify("status")
    const revision = before.route.revision
    const route = ["route", "failure", revision]
    Object.assign(env, alternate)
    const plan = notify(...route, "--plan")
    assert.equal(plan.purpose, "failure")
    cli(["notify", "route", "retry", revision, "--expect", plan.digest], 2)
    Object.assign(env, original)
    cli(["notify", ...route, "--expect", plan.digest], 2)
    Object.assign(env, alternate)
    const split = notify(...route, "--expect", plan.digest)
    assert.equal(split.route.split.failure.destination, plan.destination)
    assert.deepEqual(split.route.split.retry, before.route)
    assert.equal(split.retry_paused_until, before.paused_until)
    assert.equal(split.paused_until, undefined)
    assert.equal(notify("status").items[0].state, "suppressed")
    cli(["notify", ...route, "--expect", plan.digest], 2)
    await stop()
    await serve()
    assert.deepEqual(notify("status").route, split.route)
    writeFileSync(path, source)
    const open = start()
    const reminder = notify("status").items[0]
    assert.equal(reminder.event.purpose, "retry")
    assert.deepEqual(reminder.route, before.route)
    const snapshot = await monitor.get(base)
    assert.equal(snapshot['danube_notification_intents{purpose="retry",state="pending"}'], 1)
    assert.equal(snapshot['danube_notification_intents{purpose="failure",state="pending"}'], 0)
    assert.ok(snapshot['danube_notification_pause_seconds{purpose="retry"}'] > 0)
    assert.equal(snapshot['danube_notification_pause_seconds{purpose="failure"}'], 0)
    assert.deepEqual((await sendNotice(0)).items, [])
    cli(["finish", ...open.args])
    Object.assign(env, original)
    assert.deepEqual((await sendNotice(0)).items, [])
    const pending = notify("status").items[0]
    assert.equal(pending.event.purpose, "failure")
    const muted = notify("route", "retry", split.route.revision, "--off")
    assert.equal(muted.route.split.retry.destination, "")
    assert.deepEqual(muted.route.split.failure, pending.route)
    cli(["notify", "send"], 2)
    Object.assign(env, alternate)
    cli(["notify", "send", "--watch", split.route.revision], 2)
    const delivered = (await sendNotice(0)).items[0]
    assert.equal(delivered.state, "accepted")
    assert.deepEqual(received, [pending.event])
    cli(["notify", "suppress", pending.event.id], 2)
    const quiet = start()
    assert.equal(notify("status").items[0].event.id, pending.event.id)
    cli(["finish", ...quiet.args])
    const next = notify("status").items[0]
    const unread = inbox()
    for (let n = 0; n < 2; n++) {
      const skipped = notify("suppress", next.event.id).items[0]
      assert.equal(skipped.state, "suppressed")
      assert.equal(skipped.attempts, 0)
    }
    assert.deepEqual(inbox(), unread)
    assert.deepEqual((await sendNotice(0)).items, [])
    assert.deepEqual(received, [pending.event])
    Object.assign(env, original)
    const enable = ["route", "retry", muted.route.revision]
    const preview = notify(...enable, "--plan")
    const restored = notify(...enable, "--expect", preview.digest).route
    const first = start()
    cli(["finish", ...first.args])
    const waiting = start()
    const [retry, final] = notify("status").items
    assert.equal(retry.event.run, waiting.run)
    assert.equal(final.event.run, first.run)
    Object.assign(env, alternate)
    hold = Promise.withResolvers()
    const claimed = once(failure, "claimed", { signal: AbortSignal.timeout(5000) })
    const inFlight = sendNotice(0)
    await claimed
    try {
      cli(["notify", "suppress", final.event.id], 2)
      cli(["notify", "send"], 2)
      cli(["notify", "route", "retry", restored.revision, "--off"], 2)
      const active = await monitor.get(base)
      assert.equal(active['danube_notification_intents{purpose="failure",state="unknown"}'], 1)
      assert.equal(active.danube_notifications_unknown, 1)
      Object.assign(env, original)
      const sent = (await sendNotice(0)).items[0]
      assert.deepEqual(sent.event, retry.event)
      assert.equal(sent.state, "accepted")
      assert.deepEqual(deliveries.at(-1), retry.event)
    } finally {
      hold.resolve()
    }
    assert.equal((await inFlight).items[0].state, "accepted")
    assert.deepEqual(received, [pending.event, final.event])
    assert.equal((await monitor.get(base)).danube_notifications_unknown, 0)
    assert.equal(notify("disable", restored.revision).route.destination, "")
    cli(["finish", ...waiting.args])
    console.log(
      JSON.stringify({ exercise: "notice-routes", delivered: pending.event.id, suppressed: next.event.id }),
    )
  } finally {
    Object.assign(env, original)
    failure.closeAllConnections()
    failure.close()
  }
}
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  writeFileSync(path, source)
  writeFileSync(join(cwd, "input"), "original")
  const { run, s, args } = start()
  const first = s.jobs[0].failure
  const times = () => JSON.parse(cli(["timings", run]).stdout)
  const early = times()
  assert.equal(early.terminal, false)
  assert.equal(early.critical_path, undefined)
  assert.equal(early.jobs[0].steps.at(-1).phase, "awaiting_retry")
  assert.equal(early.jobs[0].steps.at(-1).attempt, first.attempt)
  assert.equal(early.jobs[2].steps.at(-1).phase, "waiting")
  assert.deepEqual(inbox(), [
    {
      run,
      purpose: "retry",
      revision: first.decision,
      unread: true,
      causes: [
        { job: "check", attempt: first.attempt, decision: first.decision, deadline: first.deadline },
      ],
    },
  ])
  assert.doesNotMatch(JSON.stringify(inbox()), /original|failed|stderr|stdout/)
  const notificationKey = join(cwd, "notification-key")
  writeFileSync(notificationKey, key, { mode: 0o600 })
  receiver.listen(0, "127.0.0.1")
  await once(receiver, "listening")
  env.DANUBE_NOTIFY_KEY = notificationKey
  env.DANUBE_NOTIFY_PORT = String(receiver.address().port)
  cli(["notify", "enable", "new"])
  const notices = () => JSON.parse(cli(["notify", "status"]).stdout).items
  const same = start()
  assert.deepEqual(
    notices().map((n) => [n.event.run, n.event.purpose, n.state]),
    [[same.run, "retry", "pending"]],
  )
  await serve()
  const scheduled = (await sendNotice(1)).items[0]
  assert.equal(scheduled.state, "scheduled")
  assert.equal(scheduled.attempts, 1)
  await stop()
  await serve()
  assert.deepEqual(notices(), [scheduled])
  await waitUntil(scheduled.next)
  const again = (await sendNotice(1)).items[0]
  assert.equal(again.state, "scheduled")
  assert.equal(again.attempts, 2)
  assert.deepEqual(deliveries, [scheduled.event, scheduled.event])
  assert.deepEqual(status(same.run), same.s)
  const finish = cli(["finish", ...same.args]).stdout
  assert.deepEqual(
    notices().map((n) => [n.event.purpose, n.state]),
    [
      ["failure", "pending"],
      ["retry", "suppressed"],
    ],
  )
  assert.equal(cli(["finish", ...same.args]).stdout, finish)
  assert.equal(status(same.run).conclusion, "failed")
  assert.deepEqual(diagnose(same.run).actions, [])
  assert.deepEqual(summary(same.run).failures, [{ job: "check", attempt: same.args[2] }])
  assert.equal(diagnose(same.run).window.choice, "finish")
  cli(["retry", ...same.args], 2)
  await stop()
  await serve()
  await waitUntil(again.next)
  const finalNotice = (await sendNotice(0)).items[0]
  assert.equal(finalNotice.state, "accepted")
  assert.equal(finalNotice.event.purpose, "failure")
  assert.equal(finalNotice.event.run, same.run)
  assert.deepEqual((await sendNotice(0)).items, [])
  assert.deepEqual(deliveries, [scheduled.event, scheduled.event, finalNotice.event])
  const pending = await read(run)
  assert.deepEqual(times(), early)
  assert.equal(job(pending).retryDeadline, first.deadline)
  assert.equal(job(pending).decisionRevision, first.decision)
  assert.equal(logs(first.attempt), "original\nfailed\n")
  cli(["retry", ...args.slice(0, 3), "1"], 2)
  const receipt = cli(["retry", ...args]).stdout
  assert.deepEqual(diagnose(run).actions, [])
  assert.equal(diagnose(run).window.choice, "retry")
  assert.deepEqual(
    inbox().map((x) => [x.run, x.purpose]),
    [[same.run, "failure"]],
  )
  cli(["inbox", "ack", run, "retry", String(first.decision)], 2)
  assert.equal(job(await read(run)).reservedAttemptNumber, 2)
  cli(["finish", ...args], 2)
  await stop()
  writeFileSync(join(cwd, "input"), "changed")
  assert.equal(cli(["retry", ...args]).stdout, receipt)
  assert.match(cli(["resume", run, "all", "--input", "input"], 2).stderr, /changed since admission/)
  cli(["resume", run], 1)
  const done = status(run)
  assert.equal(done.conclusion, "failed")
  assert.equal(done.jobs[0].failure.choice, "retry")
  assert.notEqual(done.jobs[0].attempt, first.attempt)
  assert.equal(logs(done.jobs[0].attempt), "original\nfailed\n")
  assert.equal(logs(first.attempt), "original\nfailed\n")
  assert.deepEqual(done.jobs[1], s.jobs[1])
  assert.equal(done.jobs[2].state, "blocked")
  const failure = diagnose(run)
  assert.deepEqual(summary(run).blocked, ["verify"])
  assert.deepEqual(summary(run).decisions, [])
  assert.deepEqual(summary(run).failures, [{ job: "check", attempt: done.jobs[0].attempt }])
  assert.deepEqual(failure.actions, [])
  assert.deepEqual(
    failure.attempts.map((a) => a.attempt),
    [first.attempt, done.jobs[0].attempt],
  )
  assert.deepEqual(
    failure.attempts.map((a) => a.reason),
    ["nonzero_exit", "nonzero_exit"],
  )
  const completed = times()
  const steps = completed.jobs[0].steps
  assert.equal(completed.terminal, true)
  assert.equal(completed.critical_path, undefined)
  assert.deepEqual(
    steps.map((step) => step.phase),
    ["queued", "assigned", "bound", "awaiting_retry", "queued", "assigned", "bound", "finished"],
  )
  assert.equal(steps[3].from, first.decision)
  assert.ok(steps[3].elapsed_ms > 0)
  assert.equal(completed.totals.awaiting_retry_ms, steps[3].elapsed_ms)
  assert.ok(completed.totals.attempt_ms > early.totals.attempt_ms)
  assert.equal(steps[5].attempt, done.jobs[0].attempt)
  assert.deepEqual(
    steps.filter((s) => s.native).map((s) => s.attempt),
    [first.attempt, done.jobs[0].attempt],
  )
  assert.deepEqual(steps[2].native, early.jobs[0].steps[2].native)
  assert.ok(steps[2].native.casket_us > 0 && steps[6].native.casket_us > 0)
  assert.deepEqual(completed.jobs[1], early.jobs[1])
  assert.equal(completed.jobs[2].steps.at(-1).phase, "blocked")
  assert.doesNotMatch(JSON.stringify(completed), /original|failed|stdout|stderr/)
  assert.equal(cli(["retry", ...args]).stdout, receipt)
  assert.deepEqual(status(run), done)
  const route = JSON.parse(cli(["notify", "status"]).stdout).route
  const off = JSON.parse(cli(["notify", "disable", route.revision]).stdout).route
  cli(["notify", "enable", off.revision])
  writeFileSync(path, source.replace("manual_retry(300)", "manual_retry(4)"))
  const expiring = start()
  await serve()
  assert.deepEqual(job(await read(run)).attempts, [first.attempt, done.jobs[0].attempt])
  const waiting = await read(expiring.run)
  assert.deepEqual(times(), completed)
  assert.equal(job(waiting).state, "awaiting_retry")
  const live = await watchInbox(base, JSON.parse(readFileSync(join(state, ".connection.json"))).worker)
  await live.expect(JSON.parse(cli(["inbox"]).stdout))
  const tooLate = await sendNotice(30)
  assert.equal(tooLate.items[0].event.run, expiring.run)
  assert.equal(tooLate.items[0].state, "suppressed")
  assert.ok(Date.parse(tooLate.paused_until) > Date.parse(job(waiting).retryDeadline))
  const response = await fetch(`${base}/runs/${expiring.run}/events`, {
    headers: { ...headers, "Last-Event-ID": waiting.cursor },
    signal: AbortSignal.timeout(9000),
  })
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let packet = ""
  while (!/\r?\n\r?\n/.test(packet)) {
    const { value, done } = await reader.read()
    assert.ok(!done)
    packet += value
  }
  await reader.cancel()
  const change = frame.parse(JSON.parse(/^data:\s*(.+)$/m.exec(packet)[1]))
  const expired = checked(apply(waiting, change), expiring.run)
  assert.equal(job(expired).conclusion, "failed")
  await live.expect(JSON.parse(cli(["inbox"]).stdout))
  await live.close()
  assert.deepEqual(
    inbox().map((x) => [x.run, x.purpose]),
    [
      [expiring.run, "failure"],
      [run, "failure"],
      [same.run, "failure"],
    ],
  )
  assert.equal(inbox()[1].causes[0].attempt, done.jobs[0].attempt)
  assert.deepEqual(expired, await read(expiring.run))
  assert.equal(status(expiring.run).jobs[0].failure.choice, "expire")
  assert.equal(diagnose(expiring.run).window.choice, "expire")
  assert.deepEqual(diagnose(expiring.run).actions, [])
  assert.deepEqual(
    notices()
      .filter((n) => n.event.run === expiring.run)
      .map((n) => [n.event.purpose, n.state]),
    [
      ["failure", "pending"],
      ["retry", "suppressed"],
    ],
  )
  cli(["retry", ...expiring.args], 2)
  assert.deepEqual((await sendNotice(0)).items, [])
  assert.equal(deliveries.length, 4)
  await splitRecipients()
  console.log(
    "Passed: manual retry, sibling progress, CLI and HTTP replay, original logs, two Casket attempts, delayed reminder restart, suppression and SSE expiry",
  )
} finally {
  await stop()
  receiver.closeAllConnections()
  receiver.close()
  rmSync(cwd, { recursive: true, force: true })
}
