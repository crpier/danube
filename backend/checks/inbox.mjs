import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { watchInbox } from "./inbox-feed.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const server = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-inbox-"))
const state = join(home, "state")
const env = { HOME: home, PATH: "/usr/bin", DANUBE_BACKEND: root, DANUBE_STATE: state }
const run = (exe, args, expected = 0) => {
  const out = spawnSync(exe, args, { cwd: env.DANUBE_STATE, env, encoding: "utf8", timeout: 10000 })
  if (out.error) throw out.error
  assert.equal(out.status, expected, out.stderr)
  return expected ? out.stderr : out.stdout
}
const inbox = (...args) => JSON.parse(run(bin, ["inbox", ...args]))
let proc, base, credentials
async function serve() {
  proc = spawn(server, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  ;[base] = await once(createInterface({ input: proc.stdout }), "line", {
    signal: AbortSignal.timeout(10000),
  })
  credentials = JSON.parse(readFileSync(join(state, ".connection.json")))
  env.DANUBE_PORT = "auto"
}
async function stop() {
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    const exited = once(proc, "exit")
    proc.kill("SIGKILL")
    await exited
  }
  delete env.DANUBE_PORT
}
const post = (path, data, token = credentials.worker) =>
  fetch(`${base}/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(5000),
  })
async function commit(data, status = 201) {
  const response = await post("commands", data)
  assert.equal(response.status, status, JSON.stringify(data))
  return await response.json()
}
try {
  mkdirSync(state, { mode: 0o700 })
  run(server, ["bootstrap"])
  assert.deepEqual(inbox(), { items: [], before: null })
  await serve()
  assert.equal((await post("inbox", {}, credentials.viewer)).status, 401)
  assert.equal((await post("inbox/ack", {}, credentials.viewer)).status, 401)
  await watchInbox(base, credentials.viewer, 401)
  await watchInbox(base, credentials.worker, 403, { origin: new URL(base).origin })
  await watchInbox(base, credentials.worker, 400, { "last-event-id": "1" })
  const feed = await watchInbox(base, credentials.worker)
  await feed.expect(inbox())
  await feed.quiet()
  assert.equal((await post("inbox", { before: -1 })).status, 400)
  assert.equal((await post("inbox/ack", { run: "bad", purpose: "retry", revision: 0 })).status, 400)
  const ids = []
  for (let i = 0; i < 18; i++) {
    const { run: id } = await commit({ kind: "start", source: "private-source", key: `push-${i}` })
    ids.unshift(id)
    const { attempt } = await commit({
      kind: "assign",
      job: "api",
      revision: 1,
      run: id,
      key: `claim-${i}`,
    })
    const result = { kind: "complete", job: "api", outcome: "failed", attempt, run: id, key: `finish-${i}` }
    const receipt = await commit(result)
    assert.deepEqual(await commit(result, 200), receipt)
    if (i < 17) await commit({ kind: "cancel", run: id, key: `cancel-${i}` })
    await feed.expect(inbox())
  }
  const first = inbox()
  assert.equal(first.items.length, 16)
  assert.ok(first.before > 0)
  const last = inbox("--before", String(first.before))
  assert.equal(last.before, null)
  assert.deepEqual(
    [...first.items, ...last.items].map((x) => x.run),
    ids,
  )
  assert.doesNotMatch(JSON.stringify(first), /private-source|stdout|stderr|label/)
  // There is still an older page. Changing only its first entry must
  // neither replace the visible page nor postpone its confirmation.
  const older = last.items[0]
  inbox("ack", older.run, older.purpose, String(older.revision))
  assert.deepEqual(inbox(), first)
  await feed.quiet()
  const item = first.items[0]
  assert.equal(item.revision, 3)
  assert.equal(item.causes.length, 1)
  const ack = { run: item.run, purpose: item.purpose, revision: item.revision }
  const second = await watchInbox(base, credentials.worker)
  await second.expect(first)
  const reply = await post("inbox/ack", ack)
  assert.equal(reply.status, 200)
  await reply.body.cancel()
  await Promise.all([feed.expect(inbox()), second.expect(inbox())])
  await Promise.all([feed.close(), second.close()])
  await stop()
  const args = ["ack", item.run, item.purpose, "3"]
  assert.deepEqual(inbox(...args), { ...item, unread: false })
  assert.equal(inbox().items[0].run, ids[1])
  await serve()
  const recovered = await watchInbox(base, credentials.worker)
  await recovered.expect(inbox())
  const { attempt } = await commit({
    kind: "assign",
    job: "web",
    revision: 3,
    run: item.run,
    key: "sibling",
  })
  assert.equal(inbox("--all").items[0].unread, false)
  await commit({ kind: "complete", job: "web", outcome: "failed", attempt, run: item.run, key: "second" })
  assert.equal((await post("inbox/ack", ack)).status, 409)
  assert.match(run(bin, ["inbox", ...args], 2), /changed or closed/)
  const both = inbox().items[0]
  await recovered.expect(inbox())
  assert.equal(both.revision, 5)
  assert.deepEqual(
    both.causes.map((x) => x.job),
    ["api", "web"],
  )
  const seen = inbox("ack", item.run, item.purpose, "5")
  assert.equal(seen.unread, false)
  await recovered.expect(inbox())
  await recovered.close()
  const all = inbox("--all")
  await stop()
  const archive = join(home, "archive")
  const digest = run(server, ["backup", archive]).trim()
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  env.DANUBE_STATE = restored
  run(server, ["restore", archive, digest])
  assert.deepEqual(inbox("--all"), all)
  assert.deepEqual(inbox("ack", item.run, item.purpose, "5"), seen)
  const db = new DatabaseSync(join(restored, "danube.db"))
  assert.equal(db.prepare("SELECT count(*) n FROM inbox").get().n, 18)
  assert.equal(db.prepare("SELECT count(*) n FROM transitions").get().n, 73)
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [])
  db.prepare("UPDATE inbox SET body='[]' WHERE run=?").run(item.run)
  db.close()
  assert.match(run(bin, ["inbox", "--all"], 2), /Database error/)
  assert.match(run(server, ["backup", join(home, "bad")], 1), /Database error/)
  console.log(
    "Passed: live operator inbox, quiet confirmations, private paging, lost acknowledgement, restart, stale read refusal, unchanged run history, restore and corruption refusal",
  )
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
