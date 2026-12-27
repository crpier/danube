import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { pinHistory } from "./history-pin.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const server = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-expiry-"))
const state = join(home, "state")
const cwd = join(home, "repo")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"))
  env[name] = process.env[name]
}
const call = (args, code = 0, exe = bin, dir = cwd) => {
  const p = spawnSync(exe, args, { cwd: dir, env, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, code, `${args.join(" ")}: ${p.stderr}`)
  if (code) assert.equal(p.stdout, "")
  return code ? p.stderr : p.stdout
}
const cli = (...args) => JSON.parse(call(args))
const offline = (...args) => call(args, 0, server, env.DANUBE_STATE).trim()
const blocked = (...args) => assert.match(call(args, 2), /Cannot expire/)
const get = (run) => execFileSync(bin, ["artifact", run, "pack"], { env, cwd })
let controller
let supervisor
async function stopSupervisor() {
  if (supervisor && supervisor.exitCode === null && supervisor.signalCode === null) {
    const closed = once(supervisor, "exit")
    supervisor.kill("SIGKILL")
    await closed
  }
}
async function stop() {
  delete env.DANUBE_PORT
  if (controller && controller.signalCode === null && controller.exitCode === null) {
    const closed = once(controller, "exit")
    controller.kill("SIGKILL")
    await closed
  }
}
try {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  const { run } = cli(
    "check",
    "--pipeline",
    "package",
    "--input",
    "tools/pack.sh",
    "--input",
    "src/message.txt",
    "--input",
    "tests/expected.txt",
    "--enqueue",
  )
  call(["supervise", "--once"])
  const original = cli("holds", run, "pack")
  const { digest } = original.artifact
  const bytes = get(run)
  const path = join(state, "objects/artifacts", digest)
  const expire = ["expire-artifact", run, "pack", digest, "0", "cleanup"]
  const share = ["--import", "upstream", run, "pack", digest]
  controller = spawn(server, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  const [base] = await once(createInterface({ input: controller.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  const { worker, viewer } = JSON.parse(readFileSync(join(state, ".connection.json")))
  const post = async (token, body, expected, route = "expire-artifact") => {
    const response = await fetch(`${base}/${route}`, {
      method: "POST",
      // Synchronous compilation between requests can outlast the
      // development server's idle timeout while Node cannot process FIN.
      headers: {
        connection: "close",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify(body),
    })
    await response.body?.cancel()
    assert.equal(response.status, expected)
  }
  const request = { run, job: "pack", digest, revision: 0, reason: "cleanup" }
  await post(viewer, request, 401)
  await post(worker, { ...request, action: "add" }, 400)
  await post(worker, { ...request, digest: "0".repeat(64) }, 409)
  await post(worker, { ...request, generation: "1".repeat(64) }, 409)
  await post(worker, { ...request, revision: 2 }, 409)
  const reused = cli("rerun", run, "--job", "verify", "--enqueue").run
  assert.equal(cli("status", reused).jobs[0].reused_attempt, original.attempt)
  blocked(...expire)
  call(["supervise", "--once"])
  const consumer = cli(
    "check",
    "--pipeline",
    "consume",
    "--input",
    "tests/expected.txt",
    ...share,
    "--enqueue",
  ).run
  blocked(...expire)
  call(["supervise", "--once"])
  assert.equal(cli("status", consumer).conclusion, "succeeded")
  assert.deepEqual(cli("holds", run, "pack"), original)
  // Use an independent producer of the same bytes. Discard its add and
  // expiry replies and recover both from the CLI across controller stops.
  const timed = cli("rerun", run, "--enqueue").run
  call(["supervise", "--once"])
  const timedHolds = ["holds", timed, "pack"]
  const add = [...timedHolds, "add", digest, "0", "diagnosis"]
  const change = { action: "add", digest, revision: 0, reason: "diagnosis" }
  const deposit = (until, expected) =>
    post(worker, { run: timed, job: "pack", change: { ...change, until } }, expected, "artifact-holds")
  const utc = (ms) => new Date(ms).toISOString().replace(".000Z", "Z")
  await deposit("invalid", 400)
  await deposit("2020-01-01T00:00:00Z", 409)
  await deposit(utc(Date.now() + 370 * 86400000), 409)
  const deadline = Math.ceil(Date.now() / 1000) * 1000 + 3000
  const until = utc(deadline)
  await deposit(until, 200)
  const held = cli(...add, "--until", until)
  assert.deepEqual(held.deadlines, [{ reason: "diagnosis", until }])
  assert.deepEqual(held.holds, ["diagnosis"])
  assert.match(call(add, 2), /Cannot verify/)
  await deposit(utc(deadline + 1000), 409)
  const timedExpiry = { ...request, run: timed, revision: 1, elapsed: 1 }
  await post(worker, timedExpiry, 409)
  assert.deepEqual(cli(...timedHolds), held)
  await delay(Math.max(0, deadline - Date.now() + 30))
  assert.deepEqual(cli(...add, "--until", until), held)
  assert.deepEqual(get(timed), bytes)
  await post(worker, { ...timedExpiry, elapsed: 0 }, 400)
  await post(worker, timedExpiry, 200)
  const timedCommand = ["expire-artifact", timed, "pack", digest, "1", "cleanup", "--elapsed", "1"]
  const closed = cli(...timedCommand)
  assert.equal(closed.expired, true)
  assert.equal(closed.elapsed, 1)
  assert.equal(closed.revision, 2)
  assert.deepEqual(closed.holds, [])
  assert.equal(closed.deadlines, undefined)
  assert.match(call([...timedCommand.slice(0, -1), "01"], 2), /Usage/)
  assert.match(call(["artifact", timed, "pack"], 2), /expired/)
  assert.match(call(["-s", state, bin, ...expire], 2, "/usr/bin/flock"), /Cannot expire/)
  writeFileSync(path, "bad")
  try {
    blocked(...expire)
  } finally {
    writeFileSync(path, bytes)
  }
  // An unrelated queued run is safe. Offline backup still requires a drain.
  const fresh = cli("rerun", run, "--enqueue").run
  const archive = join(home, "archive")
  assert.match(call(["backup", archive], 1, server, state), /ownership/)
  assert.ok(!existsSync(archive))
  const lease = cli("access", "issue", "reader", run, "pack", "60", "--artifact", original.attempt, digest)
  const read = () =>
    fetch(`${base}/job/artifact/${original.attempt}`, {
      headers: { connection: "close", authorization: `Bearer ${lease.secret}` },
      signal: AbortSignal.timeout(10000),
    })
  const pending = await read()
  assert.equal(pending.status, 200)
  // Discard the first response and recover via the ordinary CLI.
  await post(worker, request, 200)
  const retired = cli(...expire)
  assert.deepEqual(retired, { ...original, revision: 1, expired: true })
  assert.deepEqual(Buffer.from(await pending.arrayBuffer()), bytes)
  assert.equal(cli("status", reused).jobs[0].artifact_expired, true)
  assert.equal((await read()).status, 404)
  assert.match(call(["artifact", run, "pack"], 2), /expired/)
  assert.deepEqual(readFileSync(path), bytes)
  blocked(...expire.slice(0, -1), "different")
  await stop()
  assert.deepEqual(cli(...timedCommand), closed)
  assert.deepEqual(cli(...expire), retired)
  assert.match(call(["backup", archive], 1, server, state), /active runs/)
  call(["supervise", "--once"])
  const timedHistory = JSON.parse(offline("retention", timed, "pack")).receipt.history
  assert.equal(timedHistory[0].until, until)
  assert.equal(timedHistory[1].elapsed, 1)
  assert.ok(Date.parse(timedHistory[1].recorded) >= deadline)
  assert.deepEqual(get(fresh), bytes)
  const holds = ["holds", fresh, "pack"]
  cli(...holds, "add", digest, "0", "release")
  cli(...holds, "add", digest, "1", "investigation")
  blocked("expire-artifact", fresh, "pack", digest, "2", "cleanup")
  cli(...holds, "remove", digest, "2", "release")
  cli(...holds, "remove", digest, "3", "investigation")
  const expireFresh = ["expire-artifact", fresh, "pack", digest, "4", "cleanup"]
  cli("candidate", "create", "--import", "pkg", fresh, "pack", digest)
  blocked(...expireFresh)
  // Keep the same continuous supervisor across two turns and live expiry.
  // Stop it under an exclusive directory lock to pin the idle interval
  // independently of the scheduler's wakeup time.
  const first = cli("rerun", run, "--enqueue").run
  supervisor = spawn(bin, ["supervise"], { cwd, env })
  const lines = createInterface({ input: supervisor.stderr, signal: AbortSignal.timeout(30000) })
  const events = lines[Symbol.asyncIterator]()
  const released = async (id) => {
    assert.equal((await events.next()).value, `Supervising: ${id}`)
    for (;;) {
      const { value, done } = await events.next()
      assert.ok(!done, "supervisor stopped early")
      if (value.startsWith("Released:")) {
        assert.equal(value, `Released: ${id} (exit 0)`)
        return
      }
    }
  }
  await released(first)
  const flock = (args, code = 0) => call(args, code, "/usr/bin/flock")
  flock(["-x", "-w", "5", state, "/usr/bin/kill", "-STOP", String(supervisor.pid)])
  flock(["-n", "-x", join(state, "locks"), "/usr/bin/true"], 1)
  assert.match(call(["supervise", "--once"], 2), /already owned/)
  const nextArchive = join(home, "blocked-backup")
  for (const args of [
    ["backup", nextArchive],
    ["audit"],
    ["upgrade", "--plan"],
    ["upgrade"],
    ["prune", digest],
  ]) {
    assert.match(call(args, 1, server, state), /ownership/)
  }
  assert.ok(!existsSync(nextArchive))
  assert.equal(cli("expire-artifact", first, "pack", digest, "0", "cleanup").expired, true)
  const nextRun = cli("rerun", run, "--enqueue").run
  // Model an inventory that spans a wakeup. The supervisor must wait
  // before even writing the next marker and must retain worker ownership.
  flock([
    "-x",
    state,
    "/usr/bin/bash",
    "-ec",
    'kill -CONT "$1"; sleep 1; test ! -e "$2"',
    "turn",
    String(supervisor.pid),
    join(state, "locks/current-local"),
  ])
  await released(nextRun)
  await stopSupervisor()
  assert.deepEqual(get(nextRun), bytes)
  // Exercise offline writes, an indefinite hold alongside an elapsed
  // one, candidate priority and restore before the expiry decision.
  const end = Math.ceil(Date.now() / 1000) * 1000 + 1000
  const offlineAdd = ["retention", nextRun, "pack", "hold", digest, "0", "trace", "--until", utc(end)]
  const offlineHeld = JSON.parse(offline(...offlineAdd)).receipt
  assert.deepEqual(offlineHeld.deadlines, [{ reason: "trace", until: utc(end) }])
  const firstPin = pinHistory(home, "timed-hold", offline)
  cli("holds", nextRun, "pack", "add", digest, "1", "audit")
  cli(...holds, "add", digest, "4", "review", "--until", utc(end))
  await delay(Math.max(0, end - Date.now() + 30))
  const clean = ["expire-artifact", nextRun, "pack", digest]
  blocked(...clean, "2", "cleanup", "--elapsed", "2")
  blocked(...clean, "2", "cleanup")
  blocked("expire-artifact", fresh, "pack", digest, "5", "cleanup", "--elapsed", "1")
  cli("holds", nextRun, "pack", "remove", digest, "2", "audit")
  assert.deepEqual(get(nextRun), bytes)
  const pin = offline("backup", archive)
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  env.DANUBE_STATE = restored
  offline("restore", archive, pin)
  const generation = cli("holds", run, "pack").generation
  const recovery = ["--recovery", generation]
  assert.deepEqual(cli(...timedCommand, ...recovery), { ...closed, generation })
  const finish = [...clean, "3", "cleanup", "--elapsed", "1"]
  blocked(...finish)
  const retire = ["retention", nextRun, "pack", "expire", digest, "3", "cleanup", "--elapsed", "1"]
  const final = JSON.parse(offline(...retire, ...recovery)).receipt
  assert.equal(final.elapsed, 1)
  assert.equal(final.expired, true)
  assert.deepEqual(JSON.parse(offline(...retire, ...recovery)).receipt, final)
  assert.equal(cli(...finish, ...recovery).revision, 4)
  pinHistory(home, "timed-closed", offline, firstPin.args)
  blocked(...expire)
  assert.deepEqual(cli(...expire, "--recovery", generation), { ...retired, generation })
  blocked(...expireFresh, "--recovery", generation)
  const retireConsumer = ["expire-artifact", consumer, "check", digest, "0", "cleanup"]
  blocked(...retireConsumer)
  assert.equal(cli(...retireConsumer, "--recovery", generation).expired, true)
  assert.deepEqual(get(fresh), bytes)
  offline("audit")
  console.log(
    "Passed: timed and indefinite holds, atomic expiry, pinned history, queued import, selective reuse, scoped lease, candidate, lost reply, restore and idle supervisor",
  )
} finally {
  await stopSupervisor()
  await stop()
  rmSync(home, { recursive: true, force: true })
}
