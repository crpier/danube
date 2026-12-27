// Same-process rotation must detach both viewer feeds before later
// commits while leaving the worker's subscription and credential alone.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

const cwd = mkdtempSync(join(tmpdir(), "danube-viewer-"))
const ctl = join(import.meta.dirname, "../danube-controller")
const cli = join(import.meta.dirname, "../danube")
const file = join(cwd, ".connection.json")
const connection = () => JSON.parse(readFileSync(file))
const rotate = (token) => ({
  expected: createHash("sha256").update(`danube-local-viewer-v1:${token}`).digest("hex"),
})
let server
try {
  execFileSync(ctl, ["bootstrap"], { cwd })
  server = spawn(ctl, ["serve"], { cwd, stdio: ["ignore", "pipe", "inherit"] })
  const signal = AbortSignal.timeout(15000)
  const base = String((await once(server.stdout, "data", { signal }))[0]).trim()
  const { viewer, worker, port } = connection()
  async function call(path, token, status, body, extra) {
    const res = await fetch(base + path, {
      signal,
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...extra },
      body: body && JSON.stringify(body),
    })
    assert.equal(res.status, status, path)
    if (!res.ok) await res.body?.cancel()
    return res
  }
  const command = async (q) => (await call("/commands", worker, 201, q)).json()
  const { run } = await command({ kind: "start", key: "start", source: "fixture" })
  const events = `/runs/${run}/events`
  const follow = async (path, token, cursor) => {
    const res = await call(path, token, 200, undefined, { "last-event-id": cursor })
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    let text = ""
    return async () => {
      while (!/\r?\n\r?\n/.test(text)) {
        const { value, done } = await reader.read()
        if (done) return "closed"
        text += value
        assert.ok(text.length < 65536)
      }
      const [packet, ...rest] = text.split(/\r?\n\r?\n/)
      text = rest.join("\n\n")
      return JSON.parse(packet.match(/^data: *(.+)$/m)[1])
    }
  }
  // Failed subscriptions must release tracking entries on close.
  for (let i = 0; i < 68; i++) await call(events, viewer, 409, undefined, { "last-event-id": `${run}.2` })
  const activity = await follow("/activity/events", viewer, "2")
  const watched = await follow(events, viewer, `${run}.1`)
  const control = await follow(events, worker, `${run}.1`)
  const path = "/viewer/rotate"
  const old = rotate(viewer)
  await call(path, viewer, 401, old)
  await call(path, worker, 403, old, { "sec-fetch-site": "same-origin" })
  await call(path, worker, 409, rotate("stale"))
  await call(path, worker, 400, { expected: "" })
  const assigned = await command({ kind: "assign", job: "api", key: "assign", run, revision: 1 })
  assert.equal((await activity()).revision, 3)
  assert.deepEqual(await watched(), await control())
  await call(path, worker, 204, old)
  const reset = { type: "view.reset", reason: "reauthorize" }
  assert.deepEqual(await activity(), reset)
  assert.deepEqual(await watched(), reset)
  const next = connection()
  assert.equal(next.port, port)
  assert.equal(next.worker, worker)
  assert.notEqual(next.viewer, viewer)
  await call(path, worker, 409, old)
  for (const route of ["/activity", "/activity/events", "/recent/0", `/runs/${run}`, events])
    await call(route, viewer, 401)
  await call("/log-pages", viewer, 401, {})
  const fresh = await follow(events, next.viewer, `${run}.2`)
  await command({
    kind: "complete",
    key: "done",
    run,
    job: "api",
    attempt: assigned.attempt,
    outcome: "succeeded",
  })
  const update = await control()
  assert.equal(update.revision, 3)
  assert.deepEqual(await fresh(), update)
  for (const oldStream of [activity, watched])
    assert.ok(["closed", "quiet"].includes(await Promise.race([oldStream(), delay(100, "quiet")])))

  // Make atomic replacement fail. Old authority must remain fenced even
  // though the CLI can still have a copy of the preceding connection.
  renameSync(file, `${file}.saved`)
  mkdirSync(file)
  await call(path, worker, 503, rotate(next.viewer))
  assert.deepEqual(await fresh(), reset)
  await call("/activity", next.viewer, 401)
  rmdirSync(file)
  renameSync(`${file}.saved`, file)
  const env = { DANUBE_STATE: cwd }
  assert.equal(execFileSync(cli, ["view", "--rotate"], { cwd, env, encoding: "utf8" }), "")
  await call("/activity", next.viewer, 401)
  await call("/activity", connection().viewer, 200)
  assert.equal(connection().worker, worker)
  console.log(
    "Passed: live viewer rotation, worker continuity, stale requests, failed replacement and repair",
  )
} finally {
  if (server && server.exitCode === null && !server.signalCode) {
    server.kill("SIGKILL")
    await once(server, "exit")
  }
  rmSync(cwd, { recursive: true, force: true })
}
