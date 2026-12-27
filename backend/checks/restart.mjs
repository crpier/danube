// Exercise the real Blood executable with the browser's decoders and reducer.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { frame, runView } from "../../web/src/contracts.ts"
import { apply, validate } from "../../web/src/feed.ts"
import { decodeChanges } from "../../web/src/wire.ts"

const binary = join(process.env.DANUBE_TEST_BUNDLE ?? join(import.meta.dirname, ".."), "danube-controller")
const cwd = mkdtempSync(join(tmpdir(), "danube-state-"))
const dbPath = join(cwd, "danube.db")
const viewer = { organizations: [{ id: "local" }] }

function command(arg, status) {
  const proc = spawnSync(binary, [arg].flat(), { cwd, encoding: "utf8", timeout: 5000 })
  if (proc.error) throw proc.error
  assert.equal(proc.status, status, proc.stderr)
  return proc.stdout
}

// Exercise the pre-open checks without asking SQLite to inspect or
// checkpoint the crash image. All aliases live in this private fixture.
function rejectAliases() {
  const files = ["danube.db", "danube.db-wal", "danube.db-shm", "danube.db-journal", "controller.lock"]
  const alias = join(cwd, "alias")
  const main = readFileSync(dbPath)
  const wal = readFileSync(dbPath + "-wal")
  for (const name of files) {
    const file = join(cwd, name)
    const created = !existsSync(file)
    if (created) writeFileSync(file, "")
    linkSync(file, alias)
    try {
      for (const args of [["serve"], ["upgrade", "--check-runtime"], ["audit"]]) {
        const p = spawnSync(binary, args, { cwd, encoding: "utf8", timeout: 5000 })
        if (p.error) throw p.error
        assert.equal(p.status, 1)
        assert.equal(p.stdout, "")
        assert.match(p.stderr, /single link/)
        assert.ok(p.stderr.includes(name))
      }
    } finally {
      rmSync(alias)
      if (created) rmSync(file)
    }
    assert.deepEqual(readFileSync(dbPath), main)
    assert.deepEqual(readFileSync(dbPath + "-wal"), wal)
  }
}

function checked(raw, run) {
  const view = runView.parse(raw)
  validate(view, { kind: "run", run, org: "local" }, viewer)
  return view
}

function entity(view, id) {
  const item = view.entities.find((e) => e.id === id)
  assert.ok(item, `missing entity ${id}`)
  return item
}

let previous
async function session(work) {
  const p = spawn(binary, ["serve"], { cwd, stdio: ["ignore", "pipe", "inherit"] })
  const exit = once(p, "exit")
  const signal = AbortSignal.timeout(12000)
  try {
    const base = await Promise.race([
      once(p.stdout, "data", { signal }).then(([data]) => String(data).trim()),
      exit.then(() => {
        throw Error("controller exited before binding")
      }),
    ])
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/dev$/)
    const connection = JSON.parse(readFileSync(join(cwd, ".connection.json")))
    assert.equal(String(connection.port), new URL(base).port)
    const auth = (token) => ({ authorization: `Bearer ${token}` })
    const call = (path, opts = {}) =>
      fetch(base + path, { ...opts, headers: { ...auth(connection.worker), ...opts.headers }, signal })
    assert.equal((await fetch(base + "/recent/0", { signal })).status, 401)
    const viewerHeaders = auth(connection.viewer)
    assert.equal((await call("/recent/0", { headers: viewerHeaders })).status, 200)
    for (const path of ["/active/0", "/runs/unknown/work", "/queue/0", "/deliveries/name/id"])
      assert.equal((await call(path, { headers: viewerHeaders })).status, 401)
    assert.equal(
      (
        await call("/commands", {
          method: "POST",
          headers: { ...viewerHeaders, "content-type": "application/json" },
          body: JSON.stringify(start),
        })
      ).status,
      401,
    )
    if (previous) {
      for (const token of [previous.viewer, previous.worker])
        assert.equal((await call("/recent/0", { headers: auth(token) })).status, 401)
    }
    previous = connection
    const post = (body, headers) =>
      call("/commands", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      })
    async function send(body, status = 201) {
      const response = await post(body)
      assert.equal(response.status, status, JSON.stringify(body))
      if (response.ok) return response.json()
      await response.body?.cancel()
    }
    async function read(run) {
      const response = await call(`/runs/${run}`)
      assert.equal(response.status, 200)
      return checked(await response.json(), run)
    }
    async function stream(path, cursor) {
      const res = await call(path, { headers: { ...viewerHeaders, "last-event-id": cursor } })
      assert.equal(res.status, 200)
      assert.match(res.headers.get("content-type"), /^text\/event-stream/)
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
      let buffer = ""
      return async () => {
        while (!/\r?\n\r?\n/.test(buffer)) {
          const { value, done } = await reader.read()
          assert.ok(!done, "premature end of event stream")
          buffer += value
          assert.ok(buffer.length < 65536)
        }
        const [packet, ...rest] = buffer.split(/\r?\n\r?\n/)
        buffer = rest.join("\n\n")
        return Object.fromEntries(
          packet.split(/\r?\n/).map((line) => {
            const i = line.indexOf(":")
            return [line.slice(0, i), line.slice(i + 1).trim()]
          }),
        )
      }
    }
    async function sidebar(cursor) {
      const next = await stream("/activity/events", String(cursor))
      return async (expected) => {
        const fields = await next()
        assert.equal(fields.event, "activity.snapshot")
        assert.equal(fields.id, String(expected))
        const window = JSON.parse(fields.data)
        assert.equal(window.revision, expected)
        assert.doesNotMatch(fields.data, /inspection|attempt|sourceRevision|sourceCheck|jobId|tests/)
        return window
      }
    }
    async function follow(view) {
      const next = await stream(`/runs/${view.runId}/events`, view.cursor)
      return async () => {
        const fields = await next()
        const change = frame.parse(JSON.parse(fields.data))
        assert.equal(change.type, "run.changed")
        assert.equal(fields.id, change.cursor)
        assert.equal(change.revision, view.revision + 1)
        view = checked(apply(view, change), view.runId)
        return view
      }
    }
    await work({ call, post, send, read, follow, sidebar, viewerHeaders })
  } finally {
    p.kill("SIGKILL")
    const [code, reason] = await exit
    assert.equal(reason, "SIGKILL", `unexpected controller exit ${code}`)
  }
}

const start = { kind: "start", key: "push-1", source: "abc123" }
let run, first, beforeCrash, api, web, finished
const assign = (job, revision) => ({ kind: "assign", key: `claim-${job}`, run, job, revision })
const complete = (job, attempt, outcome = "succeeded") => ({
  kind: "complete",
  key: `finish-${job}`,
  run,
  job,
  attempt,
  outcome,
})

try {
  chmodSync(cwd, 0o755)
  command("bootstrap", 1)
  chmodSync(cwd, 0o700)
  command(["upgrade", "--plan"], 1)
  assert.ok(!existsSync(join(cwd, "controller.lock")))
  command("serve", 1)
  assert.ok(!existsSync(dbPath))
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    symlinkSync("absent", dbPath + suffix)
    command("bootstrap", 1)
    assert.ok(!existsSync(join(cwd, "absent")))
    rmSync(dbPath + suffix)
  }
  command("bootstrap", 0)
  command("bootstrap", 1)
  await session(async ({ call, post, send, read, follow, sidebar, viewerHeaders }) => {
    command("serve", 1)
    assert.deepEqual(await (await call("/activity", { headers: viewerHeaders })).json(), {
      revision: 1,
      active: 0,
      runs: [],
    })
    for (const [cursor, expected] of [
      ["0", 400],
      ["01", 400],
      ["run.1", 400],
      ["2", 409],
    ]) {
      assert.equal(
        (await call("/activity/events", { headers: { "last-event-id": cursor } })).status,
        expected,
      )
    }
    const activity = await sidebar(1)
    assert.equal((await call("/runs/unknown")).status, 404)
    assert.equal((await post(start, { origin: "https://example.test" })).status, 403)
    assert.equal((await post(start, { "sec-fetch-site": "same-origin" })).status, 403)
    assert.equal((await call("/recent/0", { headers: { origin: "https://example.test" } })).status, 403)
    assert.equal((await call("/logs/unknown")).status, 404)
    assert.equal((await post(start, { "content-type": "text/plain" })).status, 415)
    await send({ ...start, source: "a".repeat(32768) }, 413)
    await send({ ...start, key: "" }, 400)
    await send({ ...start, unknown: true }, 400)
    await send('{"kind":"start","key":"a","key":"b","source":"abc"}', 400)
    const responses = await Promise.all(Array.from({ length: 12 }, () => post(start)))
    assert.deepEqual(responses.map((r) => r.status).sort(), [...Array(11).fill(200), 201])
    const receipts = await Promise.all(responses.map((r) => r.json()))
    run = receipts[0].run
    for (const receipt of receipts) assert.deepEqual(receipt, { run, revision: 1 })
    await send({ ...start, source: "changed" }, 409)
    first = await read(run)
    assert.deepEqual(await activity(2), {
      revision: 2,
      active: 1,
      runs: [
        {
          id: run,
          number: 1,
          state: "active",
          pipelineId: "two-services",
          ref: "local",
          startedAt: first.about.startedAt,
        },
      ],
    })
    assert.equal(first.number, 1)
    assert.deepEqual(await (await call("/recent/2")).json(), { revision: 2, active: 1, runs: [] })
    assert.equal(first.about.sourceRevision, start.source)
    assert.deepEqual(first.stages[1].nodes, [{ id: "verify", needs: ["api", "web"] }])
    const next = await follow(first)
    await send(assign("verify", 1), 409)
    api = await send(assign("api", 1))
    assert.deepEqual(await activity(3), await (await call("/activity")).json())
    assert.equal(entity(await next(), api.attempt).state, "running")
    await send(assign("web", 1), 409)
    web = await send(assign("web", 2))
    assert.notEqual(api.attempt, web.attempt)
    assert.equal(entity(await next(), web.attempt).state, "running")
    await send(complete("api", web.attempt), 409)
    beforeCrash = await read(run)
    // Act as a client that lost the completion receipt after commit.
    const reply = await post(complete("web", web.attempt))
    assert.equal(reply.status, 201)
    await reply.body.cancel()
  })
  assert.ok(statSync(dbPath + "-wal").size > 32)
  rejectAliases()
  await session(async ({ send, read, follow, call, sidebar, viewerHeaders }) => {
    // Reconnect across four committed commands. Only the newest complete
    // window is needed; the run subscription still replays every revision.
    const activity = await sidebar(1)
    assert.deepEqual(await activity(5), await (await call("/activity")).json())
    const recovered = await read(run)
    assert.deepEqual(await (await call("/active/0")).json(), [recovered])
    assert.deepEqual(await (await call("/active/1")).json(), [])
    assert.equal(recovered.revision, 4)
    assert.equal(entity(recovered, "api").state, "executing")
    assert.equal(entity(recovered, "verify").state, "waiting")
    assert.equal(entity(recovered, "web").conclusion, "succeeded")
    const next = await follow(beforeCrash)
    assert.deepEqual(await next(), recovered)
    assert.deepEqual(await send(complete("web", web.attempt), 200), {
      run,
      revision: 4,
      attempt: web.attempt,
    })
    await send(complete("web", web.attempt, "failed"), 409)
    assert.deepEqual(await send(assign("api", 1), 200), api)
    await send(complete("api", api.attempt))
    assert.equal((await activity(6)).active, 1)
    assert.equal(entity(await next(), "verify").state, "queued")
    const verify = await send(assign("verify", 5))
    assert.equal(entity(await next(), verify.attempt).state, "running")
    await send(complete("verify", verify.attempt))
    assert.equal(entity(await next(), run).conclusion, "succeeded")
    finished = await read(run)
    await activity(7)
    const closed = await activity(8)
    assert.equal(closed.active, 0)
    assert.equal(closed.runs[0].conclusion, "succeeded")
    assert.equal(finished.revision, 7)
    await send({ ...assign("api", 7), key: "late" }, 409)
    const other = await send({ ...start, key: "push-2" })
    assert.equal((await read(other.run)).number, 2)
    const bad = await call(`/runs/${other.run}/events`, { headers: { "last-event-id": first.cursor } })
    assert.equal(bad.status, 400)
    const claimed = await send({ ...assign("api", 1), key: "other-api", run: other.run })
    await send({ ...complete("api", claimed.attempt, "failed"), key: "other-end", run: other.run })
    const failed = await read(other.run)
    assert.equal(entity(failed, "verify").conclusion, "blocked")
    assert.equal(entity(failed, "web").state, "queued")
    // Force startup recovery and enumeration to cross a page boundary.
    const history = (query, headers) =>
      call("/run-history", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(query),
      })
    const page = async (q) => {
      const response = await history(q)
      assert.equal(response.status, 200)
      assert.equal(response.headers.get("cache-control"), "no-store")
      return response.json()
    }
    assert.equal((await history({}, viewerHeaders)).status, 401)
    assert.equal((await history({}, { "content-type": "text/plain" })).status, 415)
    for (const q of [{ before: -1 }, { extra: 2 }, { number: 2, active: true }, { number: 2, before: 3 }])
      assert.equal((await history(q)).status, 400)
    for (let i = 3; i <= 32; i++) await send({ ...start, key: `push-${i}` })
    const full = await page({})
    assert.equal(full.runs.length, 32)
    assert.equal(full.next, undefined)
    for (let i = 33; i <= 36; i++) await send({ ...start, key: `push-${i}` })
    const head = await page({})
    assert.equal(head.next, 5)
    assert.deepEqual(head.runs.slice(4), full.runs.slice(0, 28))
    await send({ ...start, key: "push-37" })
    const rest = await page({ before: head.next })
    assert.deepEqual(rest.runs, full.runs.slice(28))
    assert.equal(rest.next, undefined)
    const active = await page({ active: true })
    assert.equal(active.next, 6)
    assert.deepEqual((await page({ before: active.next, active: true })).runs, full.runs.slice(27, 31))
    assert.deepEqual((await page({ number: 1 })).runs, [full.runs.at(-1)])
    assert.equal(full.runs.at(-1).id, run)
    assert.equal(full.runs.at(-1).sourceRevision, start.source)
    assert.equal(full.runs.at(-1).conclusion, "succeeded")
    assert.deepEqual((await page({ number: 38 })).runs, [])
    assert.deepEqual((await page({ before: 1 })).runs, [])
    const latest = await (await call("/activity")).json()
    assert.equal(latest.next, undefined)
    assert.deepEqual(latest.runs, active.runs.map(({ sourceRevision, ...row }) => row))
    assert.equal(latest.active, 36)
    assert.deepEqual(
      latest.runs.map((r) => r.number),
      Array.from({ length: 32 }, (_, i) => 37 - i),
    )
  })
  // An additive upgrade with outstanding work preserves the active queue.
  const v17 = new DatabaseSync(dbPath)
  const dropLogins =
    "DROP TABLE access_head; DROP TABLE custody_heads; DROP TABLE session_end_head; DROP TABLE session_ends; DROP TABLE login_head; DROP TABLE check_logins;"
  v17.exec(`${dropLogins} UPDATE installation SET format = 'danube-dev-17'`)
  v17.close()
  command("serve", 1)
  assert.deepEqual(JSON.parse(command(["upgrade", "--plan"], 0)), {
    from: "danube-dev-17",
    to: "danube-dev-20",
    active: 36,
    reservations: 0,
    replay_waits: 0,
    replay_prefixes: 0,
    assigned: 0,
    bound: 0,
    retained: 0,
    queue_waits: 0,
    retry_waits: 0,
  })
  command("upgrade", 0)
  command(["upgrade", "--plan"], 1)
  command("upgrade", 1)
  const v16 = new DatabaseSync(dbPath)
  assert.equal(v16.prepare("SELECT count(*) AS n FROM check_logins").get().n, 0)
  v16.exec(`${dropLogins} DROP TABLE github_checks; UPDATE installation SET format = 'danube-dev-16'`)
  v16.close()
  command("serve", 1)
  command("upgrade", 0)
  const v15 = new DatabaseSync(dbPath)
  v15.exec(
    `${dropLogins} DROP TABLE github_checks; DROP TABLE github_pushes; UPDATE installation SET format = 'danube-dev-15'`,
  )
  v15.close()
  command("serve", 1)
  command("upgrade", 0)
  const v13 = new DatabaseSync(dbPath)
  // Cached projections can predate today's browser contract. Subscribers
  // must see the exact current projection rebuilt from durable commands.
  v13.prepare("UPDATE transitions SET payload='obsolete' WHERE run=?").run(run)
  v13.exec(
    `${dropLogins} DROP TABLE github_checks; DROP TABLE github_pushes; DROP TABLE guest_probes; UPDATE installation SET format = 'danube-dev-13'`,
  )
  v13.close()
  command("serve", 1)
  command("upgrade", 0)
  command("upgrade", 1)
  const v9 = new DatabaseSync(dbPath)
  const dropSharing = `${dropLogins} DROP TABLE github_checks; DROP TABLE github_pushes; DROP TABLE guest_probes; DROP TABLE report_policy; DROP TABLE share_grants; DROP TABLE share_policy;`
  v9.exec(
    `${dropSharing} DROP TABLE reservations; DROP TABLE fleet; UPDATE installation SET format = 'danube-dev-9'`,
  )
  v9.close()
  command("serve", 1)
  command("upgrade", 0)
  command("upgrade", 1)
  const v8 = new DatabaseSync(dbPath)
  v8.exec(
    `${dropSharing} DROP TABLE reservations; DROP TABLE fleet; DROP TABLE recovery; UPDATE installation SET format = 'danube-dev-8'`,
  )
  v8.close()
  command("serve", 1)
  command("upgrade", 0)
  command("upgrade", 1)
  const v7 = new DatabaseSync(dbPath)
  v7.exec(
    `${dropSharing} DROP TABLE reservations; DROP TABLE fleet; DROP TABLE recovery; DROP TABLE access_events; UPDATE installation SET format = 'danube-dev-7'`,
  )
  v7.close()
  command("serve", 1)
  command("upgrade", 0)
  command("upgrade", 1)
  const dropNotifications = `${dropSharing} DROP TABLE reservations; DROP TABLE fleet; DROP TABLE recovery; DROP TABLE access_events; DROP TABLE notices; DROP TABLE notice_route;`
  const v6 = new DatabaseSync(dbPath)
  v6.exec(`${dropNotifications} UPDATE installation SET format = 'danube-dev-6'`)
  v6.close()
  command("serve", 1)
  command("upgrade", 0)
  command("upgrade", 1)
  const v5 = new DatabaseSync(dbPath)
  v5.exec(`${dropNotifications} DROP TABLE custody; UPDATE installation SET format = 'danube-dev-5'`)
  v5.close()
  command("serve", 1)
  command("upgrade", 0)
  command("upgrade", 1)
  const v4 = new DatabaseSync(dbPath)
  v4.exec(
    `${dropNotifications} DROP TABLE custody; DROP TABLE inbox; UPDATE installation SET format = 'danube-dev-4'`,
  )
  v4.close()
  command("serve", 1)
  command("upgrade", 0)
  command("upgrade", 1)
  const v3 = new DatabaseSync(dbPath)
  assert.equal(v3.prepare("SELECT count(*) n FROM inbox WHERE purpose='failure' AND unread=1").get().n, 1)
  v3.exec(
    `${dropNotifications} DROP TABLE custody; DROP TABLE inbox; DROP TABLE occurrences; UPDATE installation SET format = 'danube-dev-3'`,
  )
  v3.close()
  command("serve", 1)
  command("upgrade", 0)
  command("upgrade", 1)
  const v2 = new DatabaseSync(dbPath)
  v2.exec(
    `${dropNotifications} DROP TABLE custody; DROP TABLE inbox; DROP TABLE occurrences; DROP TABLE deliveries; UPDATE installation SET format = 'danube-dev-2'`,
  )
  v2.close()
  command("serve", 1)
  command("upgrade", 0)
  command("upgrade", 1)
  await session(async ({ read, follow, call, viewerHeaders }) => {
    assert.deepEqual(await read(run), finished)
    const active = await (await call("/active/0")).json()
    const queue = await (await call("/queue/0")).json()
    assert.deepEqual(queue, { ready: [], through: 33, more: true, last: 37 })
    assert.deepEqual(await (await call(`/queue/${queue.through}`)).json(), {
      ready: [],
      through: 37,
      more: false,
    })
    assert.deepEqual(
      active.map((v) => v.number),
      Array.from({ length: 32 }, (_, i) => i + 2),
    )
    const tail = await (await call("/active/33")).json()
    assert.deepEqual(
      tail.map((v) => v.number),
      [34, 35, 36, 37],
    )
    const next = await follow(first)
    let replayed = first
    for (let i = 2; i <= 7; i++) replayed = await next()
    const canonical = (view) => ({
      ...view,
      entities: view.entities.toSorted((a, b) => a.id.localeCompare(b.id)),
    })
    assert.deepEqual(canonical(replayed), canonical(finished))
    const page = async (after, status = 200) => {
      const r = await call(`/runs/${run}/changes`, {
        headers: { ...viewerHeaders, "last-event-id": after },
      })
      assert.equal(r.status, status)
      if (!r.ok) return r.body?.cancel()
      assert.equal(r.headers.get("cache-control"), "no-store")
      return decodeChanges(await r.json(), "run", after)
    }
    await page("other.1", 400)
    await page(`${run}.01`, 409)
    await page(`${run}.8`, 409)
    const head = await page(first.cursor)
    assert.equal(head.hasMore, true)
    assert.equal(head.events.length, 4)
    assert.equal(head.next, `${run}.5`)
    const end = await page(head.next)
    assert.equal(end.hasMore, false)
    assert.equal(end.events.length, 2)
    assert.equal(end.current.cursor, finished.cursor)
    const caughtUp = [...head.events, ...end.events].reduce(
      (view, c) => checked(apply(view, frame.parse(c)), run),
      first,
    )
    assert.deepEqual(canonical(caughtUp), canonical(replayed))
    const empty = await page(finished.cursor)
    assert.deepEqual(empty.events, [])
    assert.equal(empty.current.cursor, finished.cursor)
  })
  const historical = new DatabaseSync(dbPath)
  historical.prepare("UPDATE transitions SET attempt='wrong' WHERE run=? AND revision=2").run(run)
  historical.close()
  await session(async ({ call }) => {
    const response = await call(`/runs/${run}/events`, { headers: { "last-event-id": beforeCrash.cursor } })
    assert.equal(response.status, 503)
    await response.body?.cancel()
    const poll = await call(`/runs/${run}/changes`, { headers: { "last-event-id": beforeCrash.cursor } })
    assert.equal(poll.status, 503)
    await poll.body?.cancel()
  })
  const db = new DatabaseSync(dbPath)
  db.prepare("UPDATE transitions SET attempt=? WHERE run=? AND revision=2").run(api.attempt, run)
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok")
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [])
    assert.equal(db.prepare("SELECT count(*) n FROM transitions").get().n, 45)
    // Rebuild a v1 fixture with an active run, the real v1 revision
    // constraints, and no new optional fields in the finished graph.
    db.exec(`
      ${dropNotifications}
      DROP TABLE custody;
      DROP TABLE inbox;
      DROP TABLE occurrences;
      DROP TABLE deliveries;
      DROP INDEX transitions_attempt;
      DROP INDEX runs_active;
      ALTER TABLE transitions RENAME TO saved_transitions;
      ALTER TABLE runs RENAME TO saved_runs;
      CREATE TABLE runs (number INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, source TEXT NOT NULL,
        started TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 33), graph TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)));
      CREATE INDEX runs_active ON runs(active, number);
      CREATE TABLE transitions (run TEXT NOT NULL REFERENCES runs(id),
        revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 33), request_key TEXT NOT NULL UNIQUE,
        command TEXT NOT NULL, attempt TEXT, recorded TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(run, revision));
      INSERT INTO runs SELECT * FROM saved_runs WHERE number <= 2;
      UPDATE runs SET graph = json_remove(graph, '$.cancelled');
      INSERT INTO transitions SELECT * FROM saved_transitions WHERE run IN (SELECT id FROM runs) ORDER BY rowid;
      DROP TABLE saved_transitions;
      DROP TABLE saved_runs;
      UPDATE installation SET format = 'danube-dev-1';
    `)
  } finally {
    db.close()
  }
  command("serve", 1)
  command("upgrade", 1)
  const legacy = new DatabaseSync(dbPath)
  try {
    assert.equal(legacy.prepare("SELECT format FROM installation").get().format, "danube-dev-1")
    legacy.exec(
      "DELETE FROM transitions WHERE run IN (SELECT id FROM runs WHERE active=1); DELETE FROM runs WHERE active=1",
    )
    legacy.exec("UPDATE runs SET revision = 6")
  } finally {
    legacy.close()
  }
  // Invalid history fails after the table copy. All schema and data
  // changes must roll back, including the table renames.
  command("upgrade", 1)
  const rollback = new DatabaseSync(dbPath)
  try {
    assert.equal(rollback.prepare("SELECT format FROM installation").get().format, "danube-dev-1")
    assert.equal(rollback.prepare("SELECT count(*) n FROM transitions").get().n, 7)
    assert.equal(rollback.prepare("SELECT revision FROM runs").get().revision, 6)
    rollback.exec("UPDATE runs SET revision = 7")
  } finally {
    rollback.close()
  }
  command("upgrade", 0)
  command("upgrade", 1)
  await session(async ({ read, send }) => {
    assert.deepEqual(await read(run), finished)
    assert.deepEqual(await send(start, 200), { run, revision: 1 })
  })
  const upgraded = new DatabaseSync(dbPath)
  try {
    assert.equal(upgraded.prepare("SELECT format FROM installation").get().format, "danube-dev-20")
    assert.equal(upgraded.prepare("PRAGMA integrity_check").get().integrity_check, "ok")
    assert.deepEqual(upgraded.prepare("PRAGMA foreign_key_check").all(), [])
    upgraded.exec("UPDATE installation SET format = 'future'")
  } finally {
    upgraded.close()
  }
  command("serve", 1)
  command("upgrade", 1)
  console.log(
    "Passed: bootstrap, deduplication, graph, receipts, restart, SSE replay, web contract, integrity, upgrade and rollback",
  )
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
