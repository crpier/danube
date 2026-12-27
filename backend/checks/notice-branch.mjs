import assert from "node:assert/strict"
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import { once } from "node:events"
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { meter } from "./metrics.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-branch-alert-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
const key = randomBytes(32).toString("hex")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_NOTIFY_KEY: join(home, "key"),
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"])
  env[name] = process.env[name]
const git = (...args) =>
  execFileSync("git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim()
function commit(text) {
  writeFileSync(join(cwd, "input"), text)
  git("add", ".")
  git("commit", "-qm", text)
  return git("rev-parse", "HEAD")
}
function cli(args, code = 0) {
  const p = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr + p.stdout)
  if (code === 2) assert.equal(p.stdout, "")
  return p.stdout
}
const json = (...args) => JSON.parse(cli(args))
const status = () => json("notify", "status")
const ledger = () => status().items
const secrets = join(home, "operator")
const privateFile = (name, value) => {
  const file = join(secrets, name)
  writeFileSync(file, value, { mode: 0o600 })
  return file
}
function manage(args, code = 0) {
  const p = spawnSync(bin, ["notify", ...args], { cwd: secrets, env, encoding: "utf8", timeout: 10000 })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr)
  assert.ok(!`${p.stdout}${p.stderr}`.includes(key))
  if (code) return assert.equal(p.stdout, "")
  return JSON.parse(p.stdout)
}
function bindCredential(branch, first) {
  mkdirSync(secrets, { mode: 0o700 })
  const args = ["seal", "failure", "primary", ...branch.slice(4)]
  const raw = env.DANUBE_NOTIFY_KEY
  const wrap = privateFile("wrap", randomBytes(32).toString("hex"))
  env.DANUBE_NOTIFY_WRAP_KEY = raw
  manage(args, 2)
  env.DANUBE_NOTIFY_WRAP_KEY = wrap
  for (const until of ["not-a-time", "2020-01-01T00:00:00Z", "2150-01-01T00:00:00Z"]) {
    manage([...args, "--until", until], 2)
  }
  const binding = manage(args)
  assert.equal(binding.purpose, "failure")
  assert.deepEqual(binding.scope, first.scope)
  assert.match(binding.credential.version, /^[a-f0-9]{64}$/)
  assert.equal(binding.credential.generation, "")
  assert.equal(binding.credential.previous, "new")
  assert.equal(Date.parse(binding.credential.until) - Date.parse(binding.credential.issued), 30 * 86400000)
  manage(args, 2)
  const second = manage(args.with(2, "alternate"))
  assert.notEqual(second.credential.version, binding.credential.version)
  const file = join(secrets, "primary")
  const original = readFileSync(file, "utf8")
  const envelope = JSON.parse(original)
  assert.deepEqual(envelope.binding, binding)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.ok(!original.includes(key) && !original.includes(readFileSync(wrap, "utf8")))
  env.DANUBE_NOTIFY_SEALED = file
  const plan = [...branch, "--plan"]
  cli(plan, 2)
  delete env.DANUBE_NOTIFY_KEY
  const sealed = json(...plan)
  assert.deepEqual(sealed.credential, binding.credential)
  assert.notEqual(sealed.destination, first.destination)
  cli([...branch, "--expect", first.digest], 2)
  cli(["notify", "enable", "new"], 2)
  cli(["notify", "route", "failure", "new", "--plan"], 2)
  cli(plan.with(2, "retry"), 2)
  const port = env.DANUBE_NOTIFY_PORT
  env.DANUBE_NOTIFY_PORT = port === "4012" ? "4013" : "4012"
  cli(plan, 2)
  env.DANUBE_NOTIFY_PORT = port
  for (const edit of [
    (v) => (v.binding.purpose = "retry"),
    (v) => v.binding.scope.resumes++,
    (v) => (v.binding.credential.version = second.credential.version),
    (v) => (v.binding.credential.issued = second.credential.issued),
    (v) => (v.binding.credential.until = second.credential.until),
    (v) => (v.binding.credential.generation = "a".repeat(64)),
    (v) => (v.binding.credential.previous = "earlier"),
    (v) => {
      v.binding.version = v.binding.credential.version
      delete v.binding.credential
    },
    (v) => (v.value.nonce = "1".repeat(48)),
    (v) => (v.wrapped.ciphertext = "a".repeat(96)),
    (v) => (v.value.ciphertext = "b".repeat(96)),
    (v) => (v.extra = true),
  ]) {
    const changed = structuredClone(envelope)
    edit(changed)
    writeFileSync(file, JSON.stringify(changed))
    cli(plan, 2)
    manage(["rewrap", "bad"], 2)
  }
  writeFileSync(file, original)
  const alias = join(secrets, "alias")
  for (const target of [file, wrap]) {
    chmodSync(target, 0o644)
    cli(plan, 2)
    chmodSync(target, 0o600)
    linkSync(target, alias)
    cli(plan, 2)
    rmSync(alias)
  }
  symlinkSync(file, alias)
  env.DANUBE_NOTIFY_SEALED = alias
  cli(plan, 2)
  env.DANUBE_NOTIFY_SEALED = file
  assert.deepEqual(json(...plan), sealed)
  return {
    sealed,
    rotate: async () => {
      const [item] = ledger()
      const next = privateFile("next", randomBytes(32).toString("hex"))
      env.DANUBE_NOTIFY_NEXT_WRAP_KEY = wrap
      manage(["rewrap", "rotated"], 2)
      env.DANUBE_NOTIFY_NEXT_WRAP_KEY = next
      assert.deepEqual(manage(["rewrap", "rotated"]), binding)
      delete env.DANUBE_NOTIFY_NEXT_WRAP_KEY
      const rotated = join(secrets, "rotated")
      const copy = JSON.parse(readFileSync(rotated))
      assert.deepEqual(copy.value, envelope.value)
      assert.notDeepEqual(copy.wrapped, envelope.wrapped)
      env.DANUBE_NOTIFY_SEALED = rotated
      await send(2)
      env.DANUBE_NOTIFY_WRAP_KEY = next
      env.DANUBE_NOTIFY_SEALED = file
      await send(2)
      env.DANUBE_NOTIFY_WRAP_KEY = wrap
      env.DANUBE_NOTIFY_SEALED = join(secrets, "alternate")
      await send(2)
      delete env.DANUBE_NOTIFY_SEALED
      delete env.DANUBE_NOTIFY_WRAP_KEY
      env.DANUBE_NOTIFY_KEY = raw
      await send(2)
      assert.deepEqual(ledger(), [item])
      assert.deepEqual(calls, [])
      delete env.DANUBE_NOTIFY_KEY
      rmSync(raw)
      rmSync(wrap)
      env.DANUBE_NOTIFY_SEALED = rotated
      env.DANUBE_NOTIFY_WRAP_KEY = next
    },
  }
}
const calls = []
let lose = false
let reminder = false
const mac = (text) => createHmac("sha256", key).update(text).digest("hex")
const receiver = createServer(async (req, res) => {
  let text = ""
  for await (const chunk of req) text += chunk
  const id = req.url.split("/").at(-1)
  const signature = mac(`danube-request-v1:${req.method}:${id}:${req.headers["danube-nonce"]}:${text}`)
  assert.equal(req.headers["danube-signature"], signature)
  if (req.method === "POST") {
    const event = JSON.parse(text)
    assert.deepEqual(event, { id, run: event.run, purpose: reminder ? "retry" : "failure" })
  } else {
    assert.equal(req.method, "GET")
    assert.equal(text, "")
  }
  calls.push([req.method, id])
  if (lose) return res.destroy()
  if (reminder) {
    res.setHeader("Danube-Receipt", mac(`danube-receipt-v1:${signature}:429:1`))
    res.setHeader("Retry-After", "1")
    return res.writeHead(429).end()
  }
  res.setHeader("Danube-Receipt", mac(`danube-receipt-v1:${signature}:204:0`))
  res.writeHead(204).end()
})
async function send(code = 0, ...args) {
  const p = await promisify(execFile)(bin, ["notify", ...(args.length ? args : ["send"])], {
    env,
    cwd,
    timeout: 10000,
  }).catch((e) => e)
  assert.equal(p.code ?? 0, code, p.stderr)
  if (code === 2) return assert.equal(p.stdout, "")
  return JSON.parse(p.stdout).items[0]
}
function run(name) {
  const id = json("poll", name).receipt.run
  cli(["supervise", "--once"])
  assert.equal(json("status", id).conclusion, "failed")
  return id
}
let server
const monitor = meter(home)
async function serve() {
  server = spawn(controller, ["serve"], {
    env: { ...env, DANUBE_METRICS_FILE: monitor.file },
    cwd: env.DANUBE_STATE,
    stdio: ["ignore", "pipe", "inherit"],
  })
  const [base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  return base
}
async function stop() {
  delete env.DANUBE_PORT
  if (!server || server.exitCode !== null || server.signalCode !== null) return
  const ended = once(server, "exit")
  server.kill("SIGKILL")
  await ended
}
function maintenance(seconds, refusal) {
  const args = ["upgrade", "--check-runtime"]
  if (seconds) args.push("--min-free", "1", "--window", String(seconds))
  const p = spawnSync(controller, args, {
    cwd: env.DANUBE_STATE,
    env: {
      PATH: env.PATH,
      HOME: home,
      TMPDIR: home,
      DANUBE_EVALUATOR: env.DANUBE_EVALUATOR,
      DANUBE_WASMTIME_LIB: env.DANUBE_WASMTIME_LIB,
    },
    encoding: "utf8",
    timeout: 30000,
  })
  if (p.error) throw p.error
  assert.equal(p.status, refusal ? 1 : 0, p.stderr)
  if (refusal) {
    assert.equal(p.stdout, "")
    assert.match(
      p.stderr,
      new RegExp(`Sealed ${refusal} sender credential cannot cover maintenance window`),
    )
    return
  }
  assert.doesNotMatch(p.stdout, /destination|credential|previous|DANUBE_NOTIFY/)
  return JSON.parse(p.stdout).sender_windows
}
const sender = (purpose, { issued, until }) => ({ purpose, issued, until, generation_matches: true })
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  mkdirSync(state, { mode: 0o700 })
  writeFileSync(env.DANUBE_NOTIFY_KEY, key, { mode: 0o600 })
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"verify",label:"Verify",input:"input",script:"echo private; exit 7" }
    plan.stages.push(ci.Stage { label:"Check",tasks:[task] })
}`,
  )
  receiver.listen(0, "127.0.0.1")
  await once(receiver, "listening")
  env.DANUBE_NOTIFY_PORT = String(receiver.address().port)
  git("init", "-q", "-b", "main")
  const definition = commit("reviewed")
  execFileSync(controller, ["bootstrap"], { env, cwd: state })
  const activate = (name) => json("activate", name, definition, "main", "--input", "input").activation
  const activation = activate("verify")
  const other = activate("other")
  const edit = ["notify", "route", "failure", "new"]
  const branch = [...edit, "--branch", "verify", activation]
  const first = json(...branch, "--plan")
  assert.deepEqual(first.scope, { validator: { registration: "verify", activation }, resumes: 0 })
  cli([...edit, "--expect", first.digest], 2)
  cli([...edit, "--branch", "other", other, "--expect", first.digest], 2)
  const pause = () => json("pause", "verify", activation)
  const resume = () => json("unpause", "verify", activation)
  pause()
  cli([...branch, "--plan"], 2)
  resume()
  cli([...branch, "--expect", first.digest], 2)
  const { sealed: plan, rotate } = bindCredential(branch, json(...branch, "--plan"))
  assert.equal(plan.scope.resumes, 1)
  const split = json(...branch, "--expect", plan.digest).route
  assert.deepEqual(split.split.failure.scope, plan.scope)
  assert.deepEqual(split.split.failure.credential, plan.credential)
  const excluded = run("other")
  assert.deepEqual(ledger(), [])
  const selected = run("verify")
  assert.notEqual(selected, excluded)
  const [pending] = ledger()
  assert.equal(pending.event.run, selected)
  assert.deepEqual(pending.route.credential, plan.credential)
  assert.deepEqual(maintenance(60), [sender("failure", plan.credential)])
  maintenance(30 * 86400, "failure")
  assert.deepEqual(ledger(), [pending])
  await rotate()
  const linked = json("rerun", selected, "--enqueue").run
  cli(["supervise", "--once"])
  assert.equal(json("status", linked).conclusion, "failed")
  assert.deepEqual(ledger(), [pending])
  const db = new DatabaseSync(join(state, "danube.db"))
  const row = db.prepare("SELECT rowid,command FROM transitions WHERE run=? AND revision=4").get(selected)
  const update = db.prepare("UPDATE transitions SET command=? WHERE rowid=?")
  update.run("{}", row.rowid)
  await send(2)
  update.run(row.command, row.rowid)
  db.close()
  assert.deepEqual(calls, [])
  assert.deepEqual(ledger(), [pending])
  lose = true
  const unknown = await send(1)
  assert.equal(unknown.state, "unknown")
  lose = false
  const base = await serve()
  const bound = 'danube_notification_credential_bound{purpose="failure"}'
  const remaining = 'danube_notification_credential_remaining_seconds{purpose="failure"}'
  const originalMetrics = await monitor.get(base)
  assert.equal(originalMetrics[bound], 1)
  assert.ok(originalMetrics[remaining] > 29 * 86400)
  assert.equal((await send(0, "reconcile", pending.event.id)).state, "accepted")
  commit("next")
  const next = run("verify")
  assert.equal((await send()).event.run, next)
  commit("paused")
  const blocked = run("verify")
  const before = ledger()
  assert.equal(before[0].event.run, blocked)
  pause()
  await send(2)
  resume()
  await send(2)
  assert.deepEqual(ledger(), before)
  assert.deepEqual(calls, [
    ["POST", pending.event.id],
    ["GET", pending.event.id],
    ["POST", before[1].event.id],
  ])
  const disabled = json("notify", "route", "failure", split.revision, "--off").route
  assert.equal((await monitor.get(base))[bound], 0)
  assert.equal(ledger()[0].state, "suppressed")
  const { worker } = JSON.parse(readFileSync(join(state, ".connection.json")))
  const stale = await fetch(`${base}/notifications`, {
    method: "POST",
    headers: { authorization: `Bearer ${worker}`, "content-type": "application/json" },
    body: JSON.stringify({
      kind: "subscribe",
      previous: disabled.revision,
      purpose: "failure",
      destination: plan.destination,
      scope: plan.scope,
    }),
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(stale.status, 409)
  await stale.body.cancel()
  assert.deepEqual(status().route, disabled)
  const file = join(cwd, "danube/pipelines/check.blood")
  writeFileSync(
    file,
    readFileSync(file, "utf8").replace('input:"input"', 'input:"input",retry:ci.manual_retry(300)'),
  )
  const newer = commit("review retries")
  const retry = json("activate", "tests", newer, "main", "--input", "input").activation
  const subscribe = ["notify", "route", "retry", disabled.revision, "--branch", "tests", retry]
  cli([...subscribe, "--plan"], 2)
  delete env.DANUBE_NOTIFY_SEALED
  env.DANUBE_NOTIFY_KEY = privateFile("reminder", key)
  manage(["seal", "retry", "reminders", ...subscribe.slice(4)])
  manage(["seal", "failure", "one-use"])
  delete env.DANUBE_NOTIFY_KEY
  env.DANUBE_NOTIFY_SEALED = join(secrets, "reminders")
  const preview = json(...subscribe, "--plan")
  const subscribed = json(...subscribe, "--expect", preview.digest).route
  const waiting = json("poll", "tests").receipt.run
  cli(["supervise", "--once"])
  const { attempt, decision } = json("status", waiting).jobs[0].failure
  reminder = true
  const scheduled = await send(1)
  assert.equal(scheduled.event.run, waiting)
  assert.equal(scheduled.state, "scheduled")
  json("pause", "tests", retry)
  json("unpause", "tests", retry)
  await delay(Math.max(0, Date.parse(scheduled.next) - Date.now() + 10))
  await send(2)
  assert.deepEqual(ledger()[0], scheduled)
  assert.equal(calls.length, 4)
  cli(["finish", waiting, "verify", attempt, String(decision)])
  assert.equal(ledger()[0].state, "suppressed")
  // The retry edit changed the overall revision but preserved the
  // failure predecessor. Its own withdrawal must invalidate both copies.
  env.DANUBE_NOTIFY_SEALED = join(secrets, "one-use")
  const onceOnly = ["notify", "route", "failure", subscribed.revision]
  const candidate = json(...onceOnly, "--plan")
  assert.equal(candidate.credential.previous, disabled.revision)
  const active = json(...onceOnly, "--expect", candidate.digest).route
  const withdrawn = json("notify", "route", "failure", active.revision, "--off").route
  assert.deepEqual(withdrawn.split.retry, subscribed.split.retry)
  cli(["notify", "route", "failure", withdrawn.revision, "--plan"], 2)
  const replay = await fetch(`${base}/notifications`, {
    method: "POST",
    headers: { authorization: `Bearer ${worker}`, "content-type": "application/json" },
    body: JSON.stringify({
      kind: "route",
      previous: withdrawn.revision,
      purpose: "failure",
      destination: candidate.destination,
      credential: candidate.credential,
    }),
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(replay.status, 409)
  await replay.body.cancel()
  assert.deepEqual(status().route, withdrawn)
  delete env.DANUBE_NOTIFY_SEALED
  env.DANUBE_NOTIFY_KEY = join(secrets, "reminder")
  manage(["seal", "failure", "before-restore"])
  delete env.DANUBE_NOTIFY_KEY
  env.DANUBE_NOTIFY_SEALED = join(secrets, "before-restore")
  json("notify", "route", "failure", withdrawn.revision, "--plan")
  await stop()
  assert.deepEqual(maintenance(60), [sender("retry", preview.credential)])
  maintenance(30 * 86400, "retry")
  const archive = join(home, "archive")
  const digest = execFileSync(controller, ["backup", archive], { env, cwd: state, encoding: "utf8" }).trim()
  const database = readFileSync(join(state, "danube.db"))
  for (const secret of [
    key,
    readFileSync(env.DANUBE_NOTIFY_WRAP_KEY),
    readFileSync(env.DANUBE_NOTIFY_SEALED),
    secrets,
  ])
    assert.ok(!database.includes(secret))
  env.DANUBE_STATE = join(home, "restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  execFileSync(controller, ["restore", archive, digest], { env, cwd: env.DANUBE_STATE })
  assert.deepEqual(
    ledger().map((n) => n.route.scope),
    [preview.scope, plan.scope, plan.scope, plan.scope],
  )
  assert.equal(status().route.split, undefined)
  assert.equal(status().route.destination, "")
  assert.deepEqual(
    ledger().map((n) => n.route.credential),
    [preview.credential, plan.credential, plan.credential, plan.credential],
  )
  // An installation-wide binding has no registration period to invalidate
  // it. The restored controller must refuse it even for rewrapping.
  const global = ["notify", "route", "failure", status().route.revision]
  env.DANUBE_NOTIFY_SEALED = join(secrets, "before-restore")
  cli([...global, "--plan"], 2)
  env.DANUBE_NOTIFY_NEXT_WRAP_KEY = privateFile("another", randomBytes(32).toString("hex"))
  manage(["rewrap", "old-generation"], 2)
  delete env.DANUBE_NOTIFY_NEXT_WRAP_KEY
  delete env.DANUBE_NOTIFY_SEALED
  env.DANUBE_NOTIFY_KEY = join(secrets, "reminder")
  const generation = json("doctor").controller.recovery.generation
  const restored = await serve()
  const until = new Date(Math.ceil(Date.now() / 1000) * 1000 + 3000).toISOString().replace(".000Z", "Z")
  const fresh = manage(["seal", "failure", "after-restore", "--until", until])
  assert.equal(fresh.credential.generation, generation)
  assert.equal(fresh.credential.until, until)
  env.DANUBE_NOTIFY_SEALED = join(secrets, "after-restore")
  delete env.DANUBE_NOTIFY_KEY
  const freshPlan = json(...global, "--plan")
  const current = json(...global, "--expect", freshPlan.digest).route
  assert.deepEqual(current.split.failure.credential, fresh.credential)
  assert.equal(await send(), undefined)
  const live = await monitor.get(restored)
  assert.equal(live[bound], 1)
  assert.ok(live[remaining] > 0 && live[remaining] <= 4)
  await delay(Math.max(0, Date.parse(until) - Date.now() + 10))
  await send(2)
  const expired = await monitor.get(restored)
  assert.equal(expired[bound], 1)
  assert.equal(expired[remaining], 0)
  const restoredAccess = JSON.parse(readFileSync(join(env.DANUBE_STATE, ".connection.json")))
  const refused = await fetch(`${restored}/notifications`, {
    method: "POST",
    headers: { authorization: `Bearer ${restoredAccess.worker}`, "content-type": "application/json" },
    body: JSON.stringify({ kind: "claim", destination: freshPlan.destination, revision: current.revision }),
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(refused.status, 409)
  await refused.body.cancel()
  assert.equal(calls.length, 4)
  assert.deepEqual(status().route, current)
  await stop()
  assert.deepEqual(maintenance(), [sender("failure", fresh.credential)])
  maintenance(1, "failure")
  json("notify", "route", "failure", current.revision, "--off")
  cli(["notify", "route", "failure", status().route.revision, "--plan"], 2)
  assert.equal(maintenance(60), undefined)
  execFileSync(controller, ["audit"], { env, cwd: env.DANUBE_STATE })
  console.log(
    JSON.stringify({
      exercise: "notice-branch",
      selected,
      excluded,
      linked,
      next,
      blocked,
      waiting,
      generation,
      until,
    }),
  )
} finally {
  await stop()
  receiver.closeAllConnections()
  receiver.close()
  rmSync(home, { recursive: true, force: true })
}
