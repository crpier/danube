import * as native from "./native.mjs"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"

const root = resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-workers-"))
const worker = join(home, "worker")
const state = join(home, "state")
const restored = join(home, "restored")
const archive = join(home, "archive")
const controller = join(root, "danube-controller")
const runtime = process.env.DANUBE_NATIVE_DIR
const env = {
  HOME: home,
  PATH: "/usr/bin",
  TMPDIR: home,
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_NATIVE_DIR: runtime,
  DANUBE_ENROLLMENT: worker,
  DANUBE_PIPELINE: join(root, "check.wasm"),
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  DANUBE_WASMTIME_LIB: process.env.DANUBE_WASMTIME_LIB,
}
const call = (args, status = 0, config = env) => {
  const result = spawnSync(join(root, "danube"), args, {
    cwd: home,
    env: config,
    encoding: "utf8",
    timeout: 60000,
  })
  assert.equal(result.status, status, `${args.join(" ")}: ${result.stderr}`)
  return status ? result.stderr : result.stdout
}
const json = (...args) => JSON.parse(call(args))
const offline = (...args) =>
  execFileSync(controller, args, { cwd: env.DANUBE_STATE, env, encoding: "utf8" }).trim()
const show = () => json("workers", "show")
const probe = () => json("doctor", "--worker").worker
const check = ["run", "api", "--input", "api", "--enqueue"]
let child, base, occupied
async function serve() {
  child = spawn(controller, ["serve"], { env, cwd: env.DANUBE_STATE, stdio: ["ignore", "pipe", "inherit"] })
  ;[base] = await once(createInterface({ input: child.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  return JSON.parse(readFileSync(join(env.DANUBE_STATE, ".connection.json")))
}
async function stop() {
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, "exit")
    child.kill("SIGKILL")
    await closed
  }
  delete env.DANUBE_PORT
}
const request = async (key, path, body, status, extra = {}) => {
  const reply = await fetch(base + path, {
    method: "POST",
    headers: {
      connection: "close",
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...extra,
    },
    body: JSON.stringify(body),
  })
  const text = await reply.text()
  assert.equal(reply.status, status, text)
  if (reply.ok) return JSON.parse(text)
}
try {
  assert.ok(runtime?.startsWith("/"))
  for (const path of [state, worker, restored]) mkdirSync(path, { mode: 0o700 })
  writeFileSync(join(home, "api"), "1.2.3\n")
  const init = json("worker-admin", worker, "init", runtime, "--slots", "1")
  offline("bootstrap")
  assert.equal(show().generation, "")
  const old = json(...check).run
  assert.match(call(["workers", "restrict"], 2), /active runs/)
  call(["cancel", old])
  const { generation } = json("workers", "restrict")
  assert.match(generation, /^[0-9a-f]{64}$/)
  assert.match(call(["workers", "restrict"], 2), /conflict/)
  const {
    pin,
    image,
    authorized,
    available,
    capacity: { daemon },
  } = probe()
  assert.match(daemon, /^[a-f0-9]{64}$/)
  // Two independently initialized identities and two runtime paths can
  // still reach one engine. They must never get independent slot budgets.
  const second = join(home, "second")
  const link = join(home, "alias")
  mkdirSync(second, { mode: 0o700 })
  symlinkSync(runtime, link)
  const other = json("worker-admin", second, "init", link)
  assert.notEqual(other.id, init.id)
  assert.notEqual(other.engine, init.engine)
  const alt = () => ({ ...env, DANUBE_NATIVE_DIR: link, DANUBE_ENROLLMENT: second })
  const alternate = JSON.parse(call(["doctor", "--worker"], 0, alt())).worker
  assert.notEqual(pin, alternate.pin)
  assert.equal(daemon, alternate.capacity.daemon)
  const rotate = (rev) => ["workers", "allow", generation, String(rev), alternate.pin, image]
  assert.equal(authorized, false)
  assert.equal(available, false)
  const grant = (rev, g = generation) => ["workers", "allow", g, String(rev), pin, image]
  assert.match(call(check, 2), /409/)
  assert.match(call([...grant(0).slice(0, -1), "a".repeat(64)], 2), /pin and image/)
  occupied = native.orphan(init.id, image)
  assert.match(call(grant(0), 2), /occupied/)
  native.erase(occupied)
  occupied = undefined
  const accepted = json(...grant(0))
  assert.deepEqual(accepted.allowed, [{ pin, image, slots: 1, enrollment: init.id, daemon }])
  assert.equal(probe().budget.daemon, daemon)
  assert.match(call(rotate(1), 2, alt()), /conflict/)
  assert.equal(accepted.revision, 1)
  assert.equal(probe().available, true)
  assert.match(call(grant(0), 2), /Stale/)
  const direct = { ...env }
  delete direct.DANUBE_ENROLLMENT
  assert.match(call(check, 2, direct), /409/)
  const queued = json(...check, "--key", "lease")
  const prepared = json(...check)
  const { worker: operator, viewer } = await serve()
  const assign = { kind: "assign", key: "before", run: prepared.run, job: "api", revision: 1 }
  const receipt = await request(operator, "/commands", assign, 201)
  const early = { generation, pin, run: prepared.run, attempt: receipt.attempt, container: "" }
  await request(operator, "/workers/cleanup", early, 409)
  await request(viewer, "/workers/cleanup", early, 401)
  await request(operator, "/commands", { ...assign, key: "competitor", run: queued.run }, 409)
  const full = probe()
  assert.equal(full.capacity.free, 1)
  assert.equal(full.budget.free, 0)
  assert.equal(full.available, false)
  assert.deepEqual(full.budget.held, [{ run: prepared.run, attempt: receipt.attempt }])
  assert.deepEqual(
    json("queue").ready.map(({ run, state }) => [run, state]),
    [
      [queued.run, "capacity"],
      [prepared.run, "assigned"],
    ],
  )
  assert.match(call(["resume", queued.run], 2), /capacity exhausted/)
  assert.equal(json("status", queued.run).revision, 1)
  assert.deepEqual(show(), accepted)
  await request(viewer, "/workers", { kind: "show" }, 401)
  await request(operator, "/workers", { kind: "show" }, 403, { origin: new URL(base).origin })
  const withdraw = { kind: "withdraw", generation, revision: 1, pin }
  const removed = await request(operator, "/workers", withdraw, 200)
  assert.deepEqual(removed.allowed, [])
  const alias = {
    kind: "allow",
    generation,
    revision: 2,
    target: { pin: "e".repeat(64), image, slots: 1, enrollment: init.id, daemon },
  }
  await request(operator, "/workers", alias, 409)
  assert.match(call(rotate(2), 2, alt()), /conflict/)
  assert.deepEqual(await request(operator, "/commands", assign, 200), receipt)
  await request(
    operator,
    "/commands",
    { kind: "bind", key: "late", run: prepared.run, attempt: receipt.attempt, container: "a".repeat(64) },
    409,
  )
  assert.match(call(["resume", prepared.run], 2), /withdrawn/)
  assert.equal(json("status", prepared.run).revision, 2)
  call(["cancel", prepared.run])
  assert.deepEqual(probe().budget.held, full.budget.held)
  assert.match(call(grant(2), 2), /conflict/)
  assert.match(call(rotate(2), 2, alt()), /conflict/)
  await request(operator, "/workers/cleanup", { ...early, container: "a".repeat(64) }, 409)
  await request(operator, "/workers/cleanup", { ...early, run: queued.run }, 409)
  assert.deepEqual(
    json("queue").ready.map(({ run, state }) => [run, state]),
    [
      [queued.run, "worker_blocked"],
      [prepared.run, "cleanup"],
    ],
  )
  call(["supervise", "--once"])
  const closed = json("worker-admin", worker, "attempt", receipt.attempt)
  assert.equal(closed.phase, "closed")
  assert.equal(closed.bound.container, "")
  assert.equal(probe().budget.held.length, 0)
  call(["drain", prepared.run])
  assert.deepEqual(json("worker-admin", worker, "attempt", receipt.attempt), closed)
  assert.deepEqual(await request(operator, "/workers/cleanup", early, 200), early)
  assert.deepEqual(probe().budget.held, [])
  await request(operator, "/workers", withdraw, 409)
  await request(
    operator,
    "/workers",
    { kind: "allow", generation, revision: 2, target: { pin: "", image } },
    400,
  )
  await request(
    operator,
    "/commands",
    { kind: "assign", key: "stale", run: queued.run, job: "api", revision: 1 },
    409,
  )
  assert.deepEqual(json(...check, "--key", "lease"), queued)
  assert.match(call(["supervise", "--once"], 2), /409|withdrawn/)
  assert.equal(json("status", queued.run).revision, 1)
  assert.deepEqual(native.byWorker(init.id), [])
  await stop()
  assert.deepEqual(show(), removed)
  const trusted = json(...grant(2))
  assert.deepEqual(
    trusted.history.map((event) => event.after_transition),
    [2, 5, 6],
  )
  call(["supervise", "--once"])
  assert.equal(json("status", queued.run).conclusion, "succeeded")
  assert.equal(probe().budget.free, 1)
  assert.deepEqual(json("workers", "reconcile", queued.run), probe().budget)
  const digest = offline("backup", archive)
  // The trusted snapshot predates withdrawal on the original controller.
  json("workers", "withdraw", generation, "3", pin)
  const switched = JSON.parse(call(rotate(4), 0, alt()))
  assert.equal(switched.allowed[0].daemon, daemon)
  assert.equal(switched.allowed[0].enrollment, other.id)
  assert.match(call(grant(5), 2), /conflict/)
  offline("audit")
  const former = new DatabaseSync(join(state, "danube.db"))
  former.exec("PRAGMA foreign_keys=OFF")
  former.prepare("DELETE FROM fleet WHERE generation=?").run(generation)
  former.close()
  assert.match(call(["workers", "show"], 2), /Database error/)
  env.DANUBE_STATE = restored
  const recovery = JSON.parse(offline("restore", archive, digest))
  assert.notEqual(recovery.generation, generation)
  assert.equal(recovery.through_run, 3)
  const seal = createHash("sha256")
    .update(`danube-recovery-v1:${JSON.stringify(recovery)}`)
    .digest("hex")
  assert.deepEqual(show(), {
    generation: recovery.generation,
    revision: 0,
    allowed: [],
    history: [],
    recovery: seal,
  })
  assert.equal(probe().authorized, false)
  assert.match(call(grant(0), 2), /Stale/)
  assert.match(call(check, 2), /409/)
  assert.match(call(["resume", queued.run], 2), /before restore/)
  assert.match(call(["drain", old], 2), /before restore/)
  const next = await serve()
  await request(next.worker, "/workers/cleanup", early, 409)
  json(...grant(0, recovery.generation))
  assert.equal(show().recovery, seal)
  assert.equal(probe().authorized, true)
  const replay = json("rerun", queued.run, "--enqueue")
  call(["supervise", "--once"])
  assert.equal(json("status", replay.run).conclusion, "succeeded")
  // Two clients have observed the free engine at the same time. Neither
  // has prepared a container, so only the controller can arbitrate.
  const contenders = [json(...check), json(...check)]
  const replies = await Promise.all(
    contenders.map(({ run }, i) =>
      fetch(base + "/commands", {
        method: "POST",
        headers: { authorization: `Bearer ${next.worker}`, "content-type": "application/json" },
        body: JSON.stringify({ ...assign, key: `race-${i}`, run }),
      }),
    ),
  )
  assert.deepEqual(replies.map((r) => r.status).sort(), [201, 409])
  const winner = await replies.find((r) => r.status === 201).json()
  const loser = contenders.find((item) => item.run !== winner.run)
  await stop()
  const reserved = json("workers", "budget", pin)
  assert.deepEqual(reserved.held, [{ run: winner.run, attempt: winner.attempt }])
  assert.equal(json("status", loser.run).revision, 1)
  call(["cancel", winner.run])
  call(["cancel", loser.run])
  const blocked = spawnSync(controller, ["audit"], { cwd: restored, env, encoding: "utf8" })
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /pending worker reservations/)
  assert.equal(json("workers", "reconcile", winner.run).free, 1)
  offline("audit")
  const db = new DatabaseSync(join(restored, "danube.db"))
  db.prepare("UPDATE fleet SET through_run=0 WHERE generation=?").run(recovery.generation)
  assert.match(call(["resume", queued.run], 2), /Database error/)
  db.prepare("UPDATE fleet SET through_run=? WHERE generation=?").run(
    recovery.through_run,
    recovery.generation,
  )
  assert.deepEqual(
    JSON.parse(db.prepare("SELECT body FROM fleet WHERE generation=?").get(generation).body),
    trusted,
  )
  // An internally consistent policy that withdrew before the recorded
  // assignment must fail even though it ends with the original approval.
  const altered = structuredClone(trusted)
  altered.history[1].after_transition = 4
  const change = db.prepare("UPDATE fleet SET body=? WHERE generation=?")
  change.run(JSON.stringify(altered), generation)
  assert.equal(spawnSync(controller, ["audit"], { cwd: restored, env }).status, 1)
  change.run(JSON.stringify(trusted), generation)
  offline("audit")
  const { released } = db.prepare("SELECT released FROM reservations WHERE run=?").get(queued.run)
  const release = db.prepare("UPDATE reservations SET released=? WHERE run=?")
  release.run(released - 1, queued.run)
  assert.equal(spawnSync(controller, ["audit"], { cwd: restored, env }).status, 1)
  release.run(released, queued.run)
  offline("audit")
  db.prepare("UPDATE fleet SET body=json_set(body,'$.allowed[0].image',?) WHERE generation=?").run(
    "f".repeat(64),
    generation,
  )
  db.close()
  assert.equal(spawnSync(controller, ["audit"], { cwd: restored, env }).status, 1)
  console.log(
    "Passed: enrolled worker approval, CLI and HTTP parity, busy and direct refusal, queued withdrawal, receipt replay, isolated restore, fresh approval and historical corruption refusal",
  )
} finally {
  await stop()
  if (occupied) native.erase(occupied)
  rmSync(home, { recursive: true, force: true })
}
