// Real HTTP/1.1 development controller. Time command submission through
// decoded SSE and a confirming read. This excludes browser rendering.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

const cwd = mkdtempSync(join(tmpdir(), "danube-streams-"))
const root = process.env.DANUBE_TEST_BUNDLE ?? join(import.meta.dirname, "..")
const ctl = join(root, "danube-controller")
const connection = () => JSON.parse(readFileSync(join(cwd, ".connection.json")))
const percentiles = (times) => {
  times.sort((a, b) => a - b)
  const at = (p) => Math.ceil(times[Math.ceil(times.length * p) - 1])
  return { samples: times.length, p95: at(0.95), p99: at(0.99) }
}
let server
const stop = new AbortController()
const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(60000)])
try {
  execFileSync(ctl, ["bootstrap"], { cwd })
  server = spawn(ctl, ["serve"], { cwd, stdio: ["ignore", "pipe", "inherit"] })
  const base = String((await once(server.stdout, "data", { signal }))[0]).trim()
  const { worker, viewer } = connection()
  async function call(path, token, body, cursor) {
    return fetch(base + path, {
      signal,
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(cursor ? { "last-event-id": cursor } : {}),
      },
      body: body && JSON.stringify(body),
    })
  }
  async function read(path, token, body, status = 200) {
    const r = await call(path, token, body)
    assert.equal(r.status, status, path + " " + (body?.kind ?? ""))
    return r.json()
  }
  let serial = 0
  const command = (cmd) => read("/commands", worker, { ...cmd, key: `k-${++serial}` }, 201)
  const digest = "b".repeat(64)
  const job = { id: "test", label: "Test", recipe: digest, phase: "Queued", dependencies: [] }
  const graph = { stages: [{ label: "Tests", jobs: [job] }] }
  const { run: seed } = await command({ kind: "submit", source: digest, graph })
  const { attempt } = await command({ kind: "assign", job: job.id, run: seed, revision: 1 })
  await command({ kind: "bind", attempt, container: digest, run: seed })
  const text = ("error".padEnd(63, "x") + "\n").repeat(2048)
  assert.equal(text.length, 131072)
  const object = `danube-stderr-v1 ${seed} test ${attempt}\n${text}`
  const sealed = createHash("sha256").update(object).digest("hex")
  mkdirSync(join(cwd, "objects"), { recursive: true, mode: 0o700 })
  writeFileSync(join(cwd, "objects", sealed), object, { flag: "wx", mode: 0o600 })
  const result = {
    image: digest,
    code: 0,
    stdout: "row\n".repeat(512),
    stderr: text.slice(0, 2048),
    stderr_log: sealed,
    memory: "no_kill",
  }
  const sealStdout = (run, id) => {
    const data = `danube-stdout-v1 ${run} test ${id}\n${text}`
    const pointer = createHash("sha256").update(data).digest("hex")
    writeFileSync(join(cwd, "objects", pointer), data, { flag: "wx", mode: 0o600 })
    return pointer
  }
  const report = async (run, attempt, result, status) => {
    const response = await call("/commands", worker, {
      kind: "report",
      job: job.id,
      attempt,
      run,
      result,
      key: `k-${++serial}`,
    })
    assert.equal(response.status, status)
    await response.body?.cancel()
  }
  // The byte count fits, but the job declared an ordinary stdout value.
  const output = { image: digest, code: 0, stdout: "", stderr: "", memory: "no_kill" }
  await report(seed, attempt, { ...output, stdout_log: sealStdout(seed, attempt) }, 409)
  await command({ kind: "report", job: job.id, attempt, run: seed, result })
  const query = { job: job.id, run: seed, attempt, position: { kind: "tail" } }
  const verbose = { stages: [{ label: "Tests", jobs: [{ ...job, stdout: "log" }] }] }
  const { run: second } = await command({ kind: "submit", source: digest, graph: verbose })
  const { attempt: other } = await command({ kind: "assign", job: job.id, run: second, revision: 1 })
  await command({ kind: "bind", attempt: other, container: "c".repeat(64), run: second })
  const stdout_log = sealStdout(second, other)
  const extended = { ...output, stdout_log }
  await report(second, other, { ...extended, stdout: "partial" }, 400)
  await report(second, other, { ...extended, stderr_log: stdout_log }, 409)
  const excess = `danube-stderr-v1 ${second} test ${other}\n${text.slice(0, 2112)}`
  const extraId = createHash("sha256").update(excess).digest("hex")
  writeFileSync(join(cwd, "objects", extraId), excess, { flag: "wx", mode: 0o600 })
  await report(second, other, { ...extended, stderr: text.slice(0, 2048), stderr_log: extraId }, 409)
  await report(second, other, extended, 201)
  let stdout = false
  const logs = async () => {
    stdout = !stdout
    const stream = stdout ? "stdout" : "stderr"
    const page = await read(
      "/log-pages",
      viewer,
      stdout ? { ...query, run: second, attempt: other } : query,
    )
    assert.equal(page.records.length, 50)
    assert.equal(page.records.at(-1).id, `${stream}-2048`)
  }
  await logs()
  const { run } = await command({ kind: "start", source: "fixture" })
  const initial = await read("/activity", viewer)
  const follow = async (activity, token = viewer, status = 200, cursor = 1) => {
    const path = activity ? "/activity/events" : `/runs/${run}/events`
    const r = await call(path, token, null, activity ? String(initial.revision) : `${run}.${cursor}`)
    assert.equal(r.status, status, path)
    if (status === 503) assert.equal(r.headers.get("retry-after"), "1")
    if (!r.ok) {
      await r.body?.cancel()
      return
    }
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader()
    let tail = ""
    return {
      close: () => reader.cancel(),
      next: async () => {
        while (true) {
          while (!/\r?\n\r?\n/.test(tail)) {
            const { done, value } = await reader.read()
            assert.ok(!done, "unexpected stream termination")
            tail += value
            assert.ok(tail.length < 262144)
          }
          const [packet, ...rest] = tail.split(/\r?\n\r?\n/)
          tail = rest.join("\n\n")
          if (packet.startsWith(":")) continue
          const data = JSON.parse(packet.match(/^data: *(.+)$/m)[1])
          return { data, at: performance.now() }
        }
      },
    }
  }
  const many = (n, fn) => Promise.all(Array.from({ length: n }, fn))
  const activity = await many(20, () => follow(true))
  const watched = await many(20, () => follow(false))
  const paused = await follow(true)
  const operator = await follow(false, worker)
  const extra = await many(6, () => follow(false))
  // Both roles consume the same stream budget. Ordinary reads and writes
  // retain connection headroom, including the operator's rotation request.
  await follow(true, viewer, 503)
  await follow(false, worker, 503)
  const full = await call("/inbox/events", worker)
  assert.equal(full.status, 503)
  assert.equal(full.headers.get("retry-after"), "1")
  await full.body?.cancel()
  await follow(true, "a".repeat(64), 401)
  const sidebar = [],
    direct = [],
    watchedTimes = [],
    ack = []
  let revision = initial.revision
  const issue = async (cmd, watchedRevision) => {
    const start = performance.now()
    const screens = activity.map((s) => s.next())
    const updates = watchedRevision ? [...watched, ...extra, operator].map((s) => s.next()) : []
    const pages = many(4, logs)
    const receipt = await command(cmd)
    ack.push(performance.now() - start)
    const snapshot = await read("/activity", viewer)
    direct.push(performance.now() - start)
    assert.equal(snapshot.revision, ++revision)
    for (const { data, at } of await Promise.all(screens)) {
      assert.deepEqual(data, snapshot)
      sidebar.push(at - start)
    }
    for (const { data, at } of await Promise.all(updates)) {
      assert.equal(data.revision, watchedRevision)
      assert.equal(data.cursor, `${run}.${watchedRevision}`)
      watchedTimes.push(at - start)
    }
    await pages
    return receipt
  }
  const api = await issue({ kind: "assign", job: "api", run, revision: 1 }, 2)
  const poll = async (token, after, status = 200) => {
    const response = await call(`/runs/${run}/changes`, token, null, `${run}.${after}`)
    assert.equal(response.status, status)
    if (!response.ok) return response.body?.cancel()
    return response.json()
  }
  assert.equal((await poll(viewer, 1)).current.cursor, `${run}.2`)
  for (let i = 0; i < 48; i++) await issue({ kind: "start", source: `source-${i}` })
  await issue({ kind: "complete", run, job: "api", attempt: api.attempt, outcome: "succeeded" }, 3)
  assert.equal((await paused.next()).data.revision, initial.revision + 1)
  await paused.close()
  const resumed = await follow(true)
  assert.equal((await resumed.next()).data.revision, revision)
  const rotate = () =>
    execFileSync(join(root, "danube"), ["view", "--rotate"], {
      cwd,
      env: { DANUBE_STATE: cwd },
      stdio: "pipe",
      timeout: 5000,
    })
  rotate()
  const revoked = [...watched, ...activity, ...extra, resumed]
  for (const s of revoked)
    assert.deepEqual((await s.next()).data, { type: "view.reset", reason: "reauthorize" })
  // A noncooperative reader can ignore reset and keep its socket. None
  // of these old streams should become free until the reactor sees EOF.
  await follow(false, connection().viewer, 503, 3)
  await poll(viewer, 1, 401)
  assert.deepEqual(
    (await poll(connection().viewer, 1)).events.map((e) => e.revision),
    [2, 3],
  )
  rotate()
  await follow(false, connection().viewer, 503, 3)
  await Promise.all(revoked.map((s) => s.close()))
  await delay(50)
  const fresh = await follow(false, connection().viewer, 200, 3)
  await command({ kind: "assign", job: "web", run, revision: 3 })
  assert.deepEqual((await fresh.next()).data, (await operator.next()).data)
  console.log(
    "Passed: 20 concurrent activity and run pairs, stalled reader, 128 KiB log pages, overload, rotation and recovery. Loopback ms:",
    {
      ack: percentiles(ack),
      activity: percentiles(sidebar),
      watched: percentiles(watchedTimes),
      direct: percentiles(direct),
    },
  )
} finally {
  stop.abort()
  if (server && server.exitCode === null && !server.signalCode) {
    server.kill("SIGKILL")
    await once(server, "exit")
  }
  rmSync(cwd, { recursive: true, force: true })
}
