import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash, createHmac, randomBytes, X509Certificate } from "node:crypto"
import { once } from "node:events"
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { createServer as createTLS } from "node:https"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { upgradeEffects } from "./upgrade-effects.mjs"
import { pinHistory } from "./history-pin.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-notifications-"))
const state = join(home, "state")
const file = join(home, "key")
const key = randomBytes(32).toString("hex")
const env = {
  HOME: home,
  PATH: "/usr/bin",
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_NOTIFY_KEY: file,
}
const mac = (text) => createHmac("sha256", key).update(text).digest("hex")
const tls = process.env.DANUBE_TEST_HTTPS === "1"
let mode = 204,
  proc,
  base,
  credentials,
  child
const calls = [],
  accepted = new Set()
const receive = async (req, res) => {
  let text = ""
  for await (const chunk of req) text += chunk
  const { method, headers } = req
  assert.equal(headers.authorization, undefined)
  const prefix = tls ? "/danube/v1/notifications/" : "/danube-lab/notifications/"
  assert.ok(req.url.startsWith(prefix))
  const id = req.url.slice(prefix.length)
  assert.match(id, /^[a-f0-9]{64}$/)
  assert.ok(id)
  const domain = tls ? `danube-request-https-v1:${env.DANUBE_NOTIFY_ORIGIN}` : "danube-request-v1"
  if (tls) {
    assert.equal(req.socket.encrypted, true)
    assert.equal(headers.host, `alerts.example.test:${receiver.address().port}`)
    assert.equal(headers["cache-control"], "no-store")
    assert.equal(headers.cookie, undefined)
    if (method === "POST") assert.equal(headers["content-type"], "application/json")
  }
  const signature = mac(`${domain}:${method}:${id}:${headers["danube-nonce"]}:${text}`)
  assert.equal(headers["danube-signature"], signature)
  if (method === "POST") {
    const event = JSON.parse(text)
    assert.deepEqual(Object.keys(event).sort(), ["id", "purpose", "run"])
    assert.equal(event.id, id)
    assert.equal(event.purpose, "failure")
    assert.ok(!accepted.has(id), "repeated accepted POST")
  } else {
    assert.equal(method, "GET")
    assert.equal(text, "")
  }
  calls.push({ method, id, text })
  if (mode === "hang") {
    accepted.add(id)
    receiver.emit("stored")
    return
  }
  if (mode === "lost") {
    accepted.add(id)
    res.destroy()
    return
  }
  if (mode === "redirect") {
    const origin = tls ? env.DANUBE_NOTIFY_ORIGIN : `http://127.0.0.1:${env.DANUBE_NOTIFY_PORT}`
    res.writeHead(307, { location: `${origin}/wrong` }).end()
    return
  }
  if (mode === "duplicate") {
    const proof = mac(`danube-receipt-v1:${signature}:204:0`)
    res.writeHead(204, { "Danube-Receipt": [proof, proof] }).end()
    return
  }
  if (mode === "duplicate-delay") {
    const proof = mac(`danube-receipt-v1:${signature}:429:1`)
    res.writeHead(429, { "Danube-Receipt": proof, "Retry-After": ["1", "1"] }).end()
    return
  }
  const status = mode === "invalid" ? 204 : mode
  if (method === "GET" && status === 204) assert.ok(accepted.has(id))
  if (status === 204) accepted.add(id)
  const seconds = status === 429 ? 1 : 0
  if (seconds) res.setHeader("Retry-After", "1")
  res.setHeader(
    "Danube-Receipt",
    mode === "invalid" ? "0".repeat(64) : mac(`danube-receipt-v1:${signature}:${status}:${seconds}`),
  )
  res.writeHead(status).end()
}
const cert = tls ? readFileSync("/etc/ssl/certs/ca-certificates.crt") : null
const receiver = tls
  ? createTLS({ key: readFileSync("/receiver.key"), cert }, receive)
  : createServer(receive)
const fingerprint = (pem) => {
  const spki = new X509Certificate(pem).publicKey.export({ format: "der", type: "spki" })
  return createHash("sha256").update(spki).digest("base64")
}
const run = (exe, args, code = 0) => {
  const p = spawnSync(exe, args, { env, cwd: env.DANUBE_STATE, encoding: "utf8", timeout: 10000 })
  assert.equal(p.status, code, p.stderr)
  assert.ok(!`${p.stdout}${p.stderr}`.includes(key))
  return (code ? p.stderr : p.stdout).trim()
}
const notify = (...args) => {
  if (tls && args[0] === "enable") {
    const preview = JSON.parse(run(bin, ["notify", ...args, "--plan"]))
    assert.equal(preview.previous, args[1])
    assert.equal(preview.origin, env.DANUBE_NOTIFY_ORIGIN)
    assert.equal(preview.spki, env.DANUBE_NOTIFY_SPKI)
    assert.equal(preview.destination, mac(`danube-hook-https-v1:${preview.origin}:${preview.spki}`))
    args.push("--expect", preview.digest)
  }
  return JSON.parse(run(bin, ["notify", ...args]))
}
const status = () => notify("status")
const history = (name, prior) => pinHistory(home, name, (...args) => run(controller, args), prior?.args)
function rewritten(name, change, pin) {
  const fork = join(home, name)
  cpSync(state, fork, { recursive: true })
  const db = new DatabaseSync(join(fork, "danube.db"))
  assert.ok(db.prepare(change).run().changes > 0)
  db.close()
  env.DANUBE_STATE = fork
  run(controller, ["audit"])
  assert.match(run(controller, ["audit", "--history", ...pin.args], 1), /History divergence: notifications/)
  env.DANUBE_STATE = state
  rmSync(fork, { recursive: true })
}
const send = async (code = 0, ...args) => {
  child = spawn(bin, ["notify", ...(args.length ? args : ["send"])], {
    env,
    cwd: env.DANUBE_STATE,
    timeout: 10000,
  })
  let out = "",
    err = ""
  child.stdout.on("data", (chunk) => (out += chunk))
  child.stderr.on("data", (chunk) => (err += chunk))
  const [exit, signal] = await once(child, "close")
  if (code === null) {
    assert.equal(signal, "SIGKILL")
    return
  }
  assert.equal(exit, code, err + out)
  return JSON.parse(out).items[0]
}
async function serve() {
  proc = spawn(controller, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  ;[base] = await once(createInterface({ input: proc.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  credentials = JSON.parse(readFileSync(join(state, ".connection.json")))
}
async function stop() {
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    const exit = once(proc, "exit")
    proc.kill("SIGKILL")
    await exit
  }
  delete env.DANUBE_PORT
}
async function post(data, path = "commands", expected = 201, token = credentials.worker) {
  const response = await fetch(`${base}/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(response.status, expected, JSON.stringify(data))
  if (response.ok) return response.json()
  await response.body?.cancel()
}
let index = 0
async function failure() {
  const n = ++index
  const { run } = await post({ kind: "start", key: `start-${n}`, source: "private-source" })
  for (const [job, revision] of [
    ["api", 1],
    ["web", 3],
  ]) {
    const { attempt } = await post({ kind: "assign", job, revision, key: `assign-${job}-${n}`, run })
    const cmd = { kind: "complete", job, attempt, outcome: "failed", key: `done-${job}-${n}`, run }
    const receipt = await post(cmd)
    assert.deepEqual(await post(cmd, "commands", 200), receipt)
  }
  return run
}
try {
  mkdirSync(state, { mode: 0o700 })
  writeFileSync(file, `${key}\n`, { mode: 0o600 })
  receiver.listen(0, "127.0.0.1")
  await once(receiver, "listening")
  if (tls) {
    env.DANUBE_NOTIFY_ORIGIN = `https://alerts.example.test:${receiver.address().port}`
    env.DANUBE_NOTIFY_SPKI = fingerprint(cert)
    receiver.addContext("untrusted.example.test", {
      key: readFileSync("/untrusted.key"),
      cert: readFileSync("/untrusted.pem"),
    })
    env.HTTPS_PROXY = "http://127.0.0.1:1"
    env.CURL_CA_BUNDLE = "/absent"
  } else env.DANUBE_NOTIFY_PORT = String(receiver.address().port)
  run(controller, ["bootstrap"])
  await serve()
  await post({ kind: "status", before: 0 }, "notifications", 401, credentials.viewer)
  await post({ kind: "claim", destination: "bad", revision: "bad" }, "notifications", 400)
  await failure()
  assert.deepEqual(status().items, [])
  chmodSync(file, 0o644)
  run(bin, ["notify", "enable", "new"], 2)
  chmodSync(file, 0o600)
  linkSync(file, `${file}.alias`)
  run(bin, ["notify", "enable", "new", ...(tls ? ["--plan"] : [])], 2)
  rmSync(`${file}.alias`)
  env.DANUBE_NOTIFY_KEY = join(home, "link")
  symlinkSync(file, env.DANUBE_NOTIFY_KEY)
  run(bin, ["notify", "enable", "new", ...(tls ? ["--plan"] : [])], 2)
  env.DANUBE_NOTIFY_KEY = file
  if (tls) {
    const enable = ["notify", "enable", "new"]
    const preview = JSON.parse(run(bin, [...enable, "--plan"]))
    run(bin, enable, 2)
    const apply = [...enable, "--expect", preview.digest]
    for (const change of [
      { DANUBE_NOTIFY_PORT: "9091" },
      { DANUBE_NOTIFY_ORIGIN: "http://alerts.example.test" },
      { DANUBE_NOTIFY_ORIGIN: `${preview.origin}/wrong` },
      { DANUBE_NOTIFY_ORIGIN: preview.origin.replace("alerts", "other") },
      { DANUBE_NOTIFY_SPKI: randomBytes(32).toString("base64") },
      { DANUBE_NOTIFY_SPKI: "" },
    ]) {
      Object.assign(env, change)
      run(bin, apply, 2)
      delete env.DANUBE_NOTIFY_PORT
      env.DANUBE_NOTIFY_ORIGIN = preview.origin
      env.DANUBE_NOTIFY_SPKI = preview.spki
    }
    writeFileSync(file, randomBytes(32).toString("hex"))
    run(bin, apply, 2)
    writeFileSync(file, key)
    assert.equal(status().route.revision, "new")
    assert.equal(calls.length, 0)
  }
  const route = notify("enable", "new").route
  run(bin, ["notify", "disable", "new"], 2)
  assert.equal(await send(), undefined)
  const first = await failure()
  assert.equal(status().items.length, 1)
  assert.equal(status().items[0].revision, 3)
  assert.equal(status().items[0].event.run, first)
  writeFileSync(file, "0".repeat(64))
  run(bin, ["notify", "send"], 2)
  writeFileSync(file, key)
  assert.equal(calls.length, 0)
  mode = "lost"
  const lost = await send(1)
  assert.equal(lost.state, "unknown")
  await stop()
  const unknownPin = history("lost")
  assert.deepEqual(unknownPin.data.notices.steps, [{ state: "unknown", attempts: 1 }])
  rewritten("requeue", "UPDATE notices SET state='pending',attempts=0,due=1", unknownPin)
  rewritten("decline", "UPDATE notices SET state='failed'", unknownPin)
  upgradeEffects(
    controller,
    state,
    { notifications: { pending: 0, scheduled: 0, unknown: 1, first_unknown: lost.event } },
    (db) => db.exec("UPDATE notices SET attempts=0 WHERE state='unknown'"),
    (db) => db.exec("UPDATE notices SET attempts=1 WHERE state='unknown'"),
  )
  assert.equal(await send(), undefined)
  mode = 204
  const resolved = await send(0, "reconcile", lost.event.id)
  assert.equal(resolved.state, "accepted")
  assert.equal(resolved.attempts, 1)
  const resolvedPin = history("reconciled", unknownPin)
  assert.deepEqual(resolvedPin.data.notices.steps, [{ state: "accepted", attempts: 1 }])
  rewritten("lost-receipt", "UPDATE notices SET state='unknown'", resolvedPin)
  assert.deepEqual(
    calls.map((c) => c.method),
    ["POST", "GET"],
  )
  await serve()
  const read = await failure()
  run(bin, ["inbox", "ack", read, "failure", "5"])
  assert.equal(status().items[0].state, "suppressed")
  assert.equal(await send(), undefined)
  await failure()
  mode = "hang"
  const stored = once(receiver, "stored", { signal: AbortSignal.timeout(5000) })
  const killed = send(null)
  await stored
  const pending = status().items[0]
  assert.equal(pending.state, "unknown")
  run(bin, ["notify", "send"], 2)
  run(bin, ["notify", "disable", route.revision], 2)
  child.kill("SIGKILL")
  await killed
  mode = 204
  assert.equal((await send(0, "reconcile", pending.event.id)).state, "accepted")
  await failure()
  mode = 429
  const delayed = await send(1)
  assert.equal(delayed.state, "scheduled")
  assert.ok(delayed.next)
  await failure()
  assert.equal(await send(), undefined)
  await stop()
  const delayedPin = history("rate-limit", resolvedPin)
  rewritten("early", "UPDATE notices SET due=due-1 WHERE state='scheduled'", delayedPin)
  await delay(1050)
  assert.equal((await send(1)).attempts, 2)
  await delay(1050)
  const failed = await send(1)
  assert.equal(failed.state, "failed")
  assert.equal(failed.attempts, 3)
  assert.ok(calls.slice(-3).every((c) => c.id === delayed.event.id && c.text === calls.at(-1).text))
  await delay(1050)
  mode = 422
  assert.equal((await send(1)).state, "failed")
  await serve()
  for (const behavior of ["invalid", "redirect"]) {
    await failure()
    mode = behavior
    const unknown = await send(1)
    assert.equal(unknown.state, "unknown")
    mode = 429
    assert.equal((await send(1, "reconcile", unknown.event.id)).state, "unknown")
    assert.equal(await send(), undefined)
  }
  await failure()
  const off = notify("disable", route.revision)
  assert.equal(status().items[0].state, "suppressed")
  run(bin, ["notify", "send"], 2)
  const renewed = notify("enable", off.route.revision)
  assert.notEqual(renewed.route.revision, route.revision)
  assert.equal(await send(), undefined)
  const watched = await failure()
  run(bin, ["notify", "send", "--watch", route.revision], 2)
  assert.equal(status().items[0].state, "pending")
  mode = 204
  child = spawn(bin, ["notify", "send", "--watch", renewed.route.revision], {
    env,
    cwd: state,
    timeout: 6000,
  })
  const ended = once(child, "exit")
  const [line] = await once(createInterface({ input: child.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  const result = JSON.parse(line).items[0]
  assert.equal(result.event.run, watched)
  assert.equal(result.state, "accepted")
  const paused = notify("disable", renewed.route.revision)
  notify("enable", paused.route.revision)
  assert.equal((await ended)[0], 2)
  for (let n = 0; n < 26; n++) await failure()
  const before = status()
  assert.equal(before.items.length, 16)
  const second = notify("status", String(before.before))
  assert.equal(second.items.length, 16)
  const third = notify("status", String(second.before))
  assert.equal(third.items.length, index - 33)
  // Change only the reminder recipient. A pending failure must keep its
  // identity through a split, history checks, backup and recovery.
  env.DANUBE_NOTIFY_KEY = join(home, "reminders.key")
  writeFileSync(env.DANUBE_NOTIFY_KEY, randomBytes(32).toString("hex"), { mode: 0o600 })
  const edit = ["route", "retry", before.route.revision]
  const plan = notify(...edit, "--plan")
  const split = notify(...edit, "--expect", plan.digest).route
  assert.deepEqual(split.split.failure, before.route)
  assert.equal(split.split.retry.destination, plan.destination)
  assert.deepEqual(status().items, before.items)
  assert.equal(await send(), undefined)
  env.DANUBE_NOTIFY_KEY = file
  await stop()
  assert.deepEqual(status().route, split)
  const oldest = [...second.items, ...third.items].findLast((item) => item.state === "unknown")
  upgradeEffects(
    controller,
    state,
    { notifications: { pending: 26, scheduled: 0, unknown: 2, first_unknown: oldest.event } },
    (db) => db.exec("UPDATE notices SET due=0 WHERE seq=(SELECT max(seq) FROM notices)"),
    (db) => db.exec("UPDATE notices SET due=1 WHERE seq=(SELECT max(seq) FROM notices)"),
  )
  const prior = history("prior", delayedPin)
  assert.equal(prior.data.notices.steps.length, index - 1)
  assert.equal(prior.data.notices.acknowledged.length, index)
  assert.equal(prior.data.notices.acknowledged.filter(Boolean).length, 1)
  assert.ok(!JSON.stringify(prior.data).includes(route.destination))
  assert.ok(!JSON.stringify(prior.data).includes(plan.destination))
  rewritten("undo-ack", "UPDATE inbox SET unread=1 WHERE unread=0", prior)
  rewritten("missing-intent", "DELETE FROM notices WHERE seq=(SELECT max(seq) FROM notices)", prior)
  const archive = join(home, "backup")
  const digest = run(controller, ["backup", archive])
  run(bin, ["inbox", "ack", before.items[0].event.run, "failure", "5"])
  const newer = history("newer", prior)
  if (process.env.DANUBE_TEST_RESTORE_VM === "1") {
    const { restoreVM } = await import("./restore-vm.mjs")
    await restoreVM({ home, server: controller, archive, digest, archived: prior, latest: newer })
  }
  const skipped = before.items[1]
  assert.equal(notify("suppress", skipped.event.id).items[0].state, "suppressed")
  const muted = history("muted", newer)
  rewritten(
    "undo-suppression",
    `UPDATE notices SET state='pending',due=1 WHERE id='${skipped.event.id}'`,
    muted,
  )
  env.DANUBE_STATE = join(home, "rollback")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  assert.match(
    run(controller, ["restore", archive, digest, "--history", ...newer.args], 1),
    /History divergence: notifications/,
  )
  assert.ok(existsSync(join(env.DANUBE_STATE, ".restoring")))
  env.DANUBE_STATE = join(home, "restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  run(controller, ["restore", archive, digest, "--history", ...prior.args])
  const recovered = history("recovered", prior)
  assert.deepEqual(recovered.data.notices.acknowledged, prior.data.notices.acknowledged)
  assert.ok(recovered.data.notices.steps.slice(-26).every((s) => s.state === "suppressed"))
  const restored = status()
  assert.equal(restored.route.destination, "")
  assert.equal(restored.route.split, undefined)
  assert.equal(restored.retry_paused_until, undefined)
  assert.ok(restored.items.every((n) => n.state === "suppressed"))
  const previousCalls = calls.length
  notify("enable", restored.route.revision)
  assert.equal(await send(), undefined)
  assert.equal(calls.length, previousCalls)
  const db = new DatabaseSync(join(env.DANUBE_STATE, "danube.db"))
  assert.equal(db.prepare("SELECT count(*) n FROM transitions").get().n, index * 5)
  assert.equal(db.prepare("SELECT count(*) n FROM notices").get().n, index - 1)
  db.exec("UPDATE notices SET attempts=0 WHERE state='accepted'")
  db.close()
  run(controller, ["audit"], 1)
  if (tls) {
    env.DANUBE_STATE = state
    notify("disable", split.revision)
    const origin = env.DANUBE_NOTIFY_ORIGIN
    const spki = env.DANUBE_NOTIFY_SPKI
    await serve()
    const sent = calls.length
    // Each trust check must independently stop before HTTP.
    for (const [host, pin] of [
      [origin, randomBytes(32).toString("base64")],
      [origin.replace("alerts", "other"), spki],
      [origin.replace("alerts", "untrusted"), fingerprint(readFileSync("/untrusted.pem"))],
    ]) {
      env.DANUBE_NOTIFY_ORIGIN = host
      env.DANUBE_NOTIFY_SPKI = pin
      notify("enable", status().route.revision)
      await failure()
      assert.equal((await send(1)).state, "unknown")
      assert.equal(await send(), undefined)
      assert.equal(calls.length, sent)
    }
    env.DANUBE_NOTIFY_ORIGIN = origin
    env.DANUBE_NOTIFY_SPKI = spki
    notify("enable", status().route.revision)
    for (mode of ["duplicate", "duplicate-delay"]) {
      await failure()
      assert.equal((await send(1)).state, "unknown")
      assert.equal(await send(), undefined)
    }
    assert.equal(calls.length, sent + 2)
    const sealed = join(home, "alerts")
    env.DANUBE_NOTIFY_WRAP_KEY = join(home, "wrap")
    writeFileSync(env.DANUBE_NOTIFY_WRAP_KEY, randomBytes(32).toString("hex"), { mode: 0o600 })
    execFileSync(bin, ["notify", "seal", "failure", "alerts"], { cwd: home, env })
    delete env.DANUBE_NOTIFY_KEY
    env.DANUBE_NOTIFY_SEALED = sealed
    const scoped = ["route", "failure", status().route.revision]
    const preview = notify(...scoped, "--plan")
    notify(...scoped, "--expect", preview.digest)
    mode = 204
    await failure()
    env.DANUBE_NOTIFY_SPKI = randomBytes(32).toString("base64")
    run(bin, ["notify", "send"], 2)
    env.DANUBE_NOTIFY_SPKI = spki
    env.DANUBE_NOTIFY_ORIGIN = origin.replace("alerts", "other")
    run(bin, ["notify", "send"], 2)
    env.DANUBE_NOTIFY_ORIGIN = origin
    assert.equal(status().items[0].state, "pending")
    assert.equal((await send()).state, "accepted")
    assert.equal(calls.length, sent + 3)
    await stop()
    run(controller, ["audit"])
    const raw = readFileSync(join(state, "danube.db"))
    for (const text of [key, origin, spki]) assert.ok(!raw.includes(text))
  }
  console.log(
    `Passed: signed ${tls ? "pinned HTTPS" : "loopback"} notices, lost replies, sender crash, rate limits, reconciliation, independent delivery and acknowledgment history, fenced restore and audit`,
  )
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  await stop()
  receiver.closeAllConnections()
  receiver.close()
  rmSync(home, { recursive: true, force: true })
}
