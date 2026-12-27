import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"
import { browserChecks } from "./browser-checks.mjs"
import { enroll, readerAccount } from "./login-keys.mjs"

// Use real registrations, runs, login evidence and a fixed selection.
// The signed order deliberately differs from the directory order.
export async function browserSidebar(options) {
  const { home, key, state, cli, json, first, commit, stop, controller, env } = options
  const organization = { name: "north" }
  const keys = [key, ...Array.from({ length: 20 }, (_, i) => join(home, `observer-${i}`))]
  const members = keys.map((path, i) => readerAccount(`viewer-${i}`, path))
  const member = members[0]
  const all = Array.from({ length: 51 }, (_, i) => {
    const registration = `service-validation-pipeline-${String(i).padStart(2, "0")}`
    const { activation } = json("activate", registration, first, "main", "--input", "version")
    return { registration, activation }
  })
  const validators = all.slice(0, 50)
  const follow = validators.toReversed()
  const file = join(home, "members.json")
  const roster = {
    members,
    observed: new Date().toISOString(),
    check_organizations: [
      {
        id: organization,
        registrations: all.map((v) => v.registration),
        members: members.map(({ id }, i) => ({
          person: { name: id },
          active: true,
          period: 1,
          teams: ["build", i % 2 ? "docs" : "test"],
        })),
      },
    ],
    check_readers: all.map((validator, i) => ({
      organization,
      validator,
      subject: { kind: "team", id: i === 0 ? "test" : i === 50 ? "docs" : "build" },
      directory: "registrations",
      follow: "latest",
    })),
  }
  writeFileSync(file, JSON.stringify(roster))
  const set = ["roster", "set", "new", file]
  const { record } = json(...set, "--expect", json(...set, "--plan").digest)
  for (const [i, who] of members.entries()) enroll(json, who, keys[i])
  const check = { ...follow[0], commit: first }
  const login = {
    person: member.id,
    installation: record.installation,
    organization,
    directory: "registrations",
    follow,
    check,
  }
  const query = { organization, follow }
  const decoded = []
  await browserChecks({
    ...options,
    login,
    site: record.installation.id,
    streamTimeout: 90000,
    async exerciseViewers({ send, begin, enter, watch, origin, sign, claim, restart }) {
      const request = { ...login, browser: origin }
      const other = all[50]
      await send("challenge", { ...request, follow: [...follow, other] }, 400)
      const denied = await begin({ ...request, follow: follow.with(-1, other) })
      await send("sign-in", claim(denied.p), 401, denied.token)
      const pending = await begin(request)
      const preview = sign(pending.p)
      assert.deepEqual(preview.request.login, request)
      assert.throws(() => sign({ ...pending.p, login: { ...request, follow: validators } }, preview.digest))
      const old = await enter(pending)
      const empty = await watch(old, query)
      assert.deepEqual(await empty.next(), {
        directory: { organization, registrations: validators },
        branches: follow.map((validator) => ({ validator, latest: null })),
      })
      await empty.next("view.current")
      await empty.close()
      for (const v of all) {
        const { run } = json("poll", v.registration).receipt
        cli("cancel", run)
      }
      await restart()
      await send("activity", query, 401, old.token, old.scope)
      const session = await enter(await begin(request))
      const get = (route, body, status = 200) => send(route, body, status, session.token, session.scope)
      const direct = async () => (await get("activity", query)).json()
      for (const list of [validators, follow.slice(0, -1), follow.with(-1, other)]) {
        await get("activity", { organization, follow: list }, 403)
        await get("activity-events", { organization, follow: list }, 403)
      }
      const start = performance.now()
      const initial = await direct()
      const coldMs = Math.ceil(performance.now() - start)
      assert.deepEqual(initial.directory, { organization, registrations: validators })
      assert.equal(initial.branches.length, 50)
      for (const [i, row] of initial.branches.entries()) {
        assert.deepEqual(row.latest.subject, { ...follow[i], commit: first })
        assert.equal(row.latest.state, "cancelled")
      }
      const bytes = Buffer.byteLength(JSON.stringify(initial))
      assert.ok(bytes > 32768 && bytes < 65536, `${bytes} bytes`)
      const sidebar = await watch(session, query)
      assert.deepEqual(await sidebar.next(), initial)
      await sidebar.next("view.current")
      const fixed = await watch(session, check)
      const original = initial.branches[0].latest
      assert.deepEqual(await fixed.next(), original)
      await fixed.next("view.current")
      const extra = await enter(await begin(request))
      await send("activity-events", query, 429, extra.token, extra.scope)
      await send("events", check, 429, extra.token, extra.scope)
      const second = commit("2.0.0")
      const { run } = json("poll", check.registration).receipt
      const changed = await sidebar.next()
      assert.deepEqual(changed, await direct())
      assert.deepEqual(changed.branches.slice(1), initial.branches.slice(1))
      assert.equal(changed.branches[0].latest.run, run)
      assert.equal(changed.branches[0].latest.subject.commit, second)
      assert.deepEqual(await (await get("verdict", check)).json(), original)
      await get("verdict", { ...check, commit: second }, 403)
      cli("cancel", run)
      assert.deepEqual(await sidebar.next(), await direct())
      const evidence = join(state, "objects", initial.branches.at(-1).latest.source)
      renameSync(evidence, `${evidence}.held`)
      try {
        await get("activity", query, 409)
        await sidebar.reset()
        assert.deepEqual(await (await get("verdict", check)).json(), original)
      } finally {
        renameSync(`${evidence}.held`, evidence)
      }
      const resumed = await watch(session, query)
      assert.deepEqual(await resumed.next(), await direct())
      await resumed.next("view.current")
      const mid = follow[27]
      cli("pause", mid.registration, mid.activation)
      cli("unpause", mid.registration, mid.activation)
      await get("activity", query, 401)
      await Promise.all([resumed.reset(), fixed.reset()])
      const current = await enter(await begin(request))
      const final = await watch(current, query)
      assert.deepEqual(
        await final.next(),
        await (await send("activity", query, 200, current.token, current.scope)).json(),
      )
      await final.next("view.current")
      const { sessions } = json("sessions", "list")
      assert.equal(sessions.length, 1)
      assert.deepEqual(sessions[0].login, request)
      json("sessions", "revoke", sessions[0].id)
      await final.reset()
      await send("activity", query, 401, current.token, current.scope)
      const { sign_ins } = json("sessions", "history")
      assert.equal(sign_ins.length, 4)
      assert.equal(sign_ins[0].ended.reason, "revoke")
      for (const item of sign_ins) assert.deepEqual(item.login, request)
      console.log(JSON.stringify({ exercise: "signed-sidebar", branches: follow.length, bytes, coldMs, run }))
      await restart()
      await audience({ ...options, begin, enter, send, watch, request, members, keys, all, decoded })
      // Exercise the reader's own response limit as well as the operator's.
      // A person can hold multiple sessions even with no open subscriptions.
      await restart()
      let port
      for (let i = 0; i < 20; i++) {
        const entry = await begin(request)
        port = String(entry.p.port)
        await enter(entry)
      }
      const active = json("sessions", "list")
      assert.equal(active.sessions.length, 20)
      assert.ok(Buffer.byteLength(JSON.stringify(active)) > 128 * 1024)
      const reader = (person, path) =>
        json(
          "checks",
          port,
          person,
          check.registration,
          check.activation,
          check.commit,
          "--organization",
          organization.name,
          "--key",
          path,
          "--sessions",
        )
      assert.deepEqual(reader(member.id, key), active)
      assert.deepEqual(reader(members[1].id, keys[1]), { sessions: [] })
    },
  })
  await stop()
  const browser = []
  if (process.env.DANUBE_TEST_BROWSER === "1") {
    const { sidebarTLS } = await import("./browser-sidebar-tls.mjs")
    await sidebarTLS({ ...options, members, keys, all, login, browser })
  }
  execFileSync(controller, ["audit"], { cwd: state, env, timeout: 60000 })
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  try {
    const time = db.prepare("SELECT recorded FROM transitions WHERE run=? AND revision=?")
    const latency = decoded.map(({ run, revision, at }) => at - Date.parse(time.get(run, revision).recorded))
    assert.ok(latency.every((ms) => ms >= 0))
    const distribution = (times) => {
      const sorted = times.toSorted((a, b) => a - b)
      const at = (p) => Math.ceil(sorted[Math.ceil(sorted.length * p) - 1])
      return { samples: times.length, p95: at(0.95), p99: at(0.99) }
    }
    console.log(
      JSON.stringify({
        exercise: "signed-sidebars",
        people: 20,
        branches: 50,
        decisionToDecodeMs: distribution(latency),
        decodeMinusDirectMs: distribution(decoded.map(({ at, direct }) => at - direct)),
      }),
    )
    if (browser.length) {
      const dom = browser.map(({ run, revision, at }) => at - Date.parse(time.get(run, revision).recorded))
      assert.ok(dom.every((ms) => ms >= 0))
      console.log(
        JSON.stringify({
          exercise: "chromium-sidebars",
          people: 20,
          branches: 50,
          ingress: process.env.DANUBE_TEST_NGINX ? "nginx-h2" : "node-https",
          decisionToDomMs: distribution(dom),
          decodeToDomMs: distribution(browser.map(({ dom }) => dom)),
          domMinusDirectMs: distribution(browser.map(({ at, direct }) => at - direct)),
          directMs: distribution(
            browser.flatMap(({ duration }) => (duration === undefined ? [] : [duration])),
          ),
        }),
      )
    }
  } finally {
    db.close()
  }
  console.log(
    "Passed: 50 signed branches, fixed selection, restart, evidence loss, pause, revocation and audit",
  )
}

// Two teams share 49 latest results. Each has one private result and a
// different signed order. Start both direct reads immediately after each
// command and compare every changed stream with its team's response.
async function audience(options) {
  const { begin, enter, send, watch, request, members, keys, all, decoded, json, bin, cwd, env, commit } =
    options
  const { organization, check } = request
  const now = () => performance.timeOrigin + performance.now()
  const open = async (i, full = true) => {
    const registrations = i % 2 ? all.slice(1) : all.slice(0, 50)
    const follow = i % 2 ? registrations : registrations.toReversed()
    const query = { organization, follow }
    const entry = await begin({ ...request, person: members[i].id, follow })
    const signature = execFileSync(
      "/usr/bin/ssh-keygen",
      ["-q", "-Y", "sign", "-n", "danube-browser-activity-v1", "-f", keys[i]],
      { input: JSON.stringify(entry.p) + "\n", encoding: "utf8", stdio: "pipe" },
    )
    const proof = { challenge: entry.p.challenge, signature }
    if (!full) {
      const response = await send("sign-in", proof, 429, entry.token)
      assert.equal(response.headers.get("retry-after"), "30")
      return
    }
    const session = await enter(entry, proof)
    const get = (route, status = 200) => send(route, query, status, session.token, session.scope)
    const direct = async () => (await get("activity")).json()
    const value = await direct()
    assert.deepEqual(value.directory, { organization, registrations })
    assert.deepEqual(
      value.branches.map((row) => row.validator),
      follow,
    )
    assert.ok(value.branches.every(({ latest }) => latest.state === "cancelled"))
    return { session, follow, query, direct, get, value, team: i % 2 }
  }
  const subscribe = async (v) => {
    v.feed = await watch(v.session, v.query)
    assert.deepEqual(await v.feed.next(), v.value)
    await v.feed.next("view.current")
  }
  const viewers = []
  for (let i = 0; i < 20; i++) {
    const v = await open(i)
    await subscribe(v)
    viewers.push(v)
  }
  const fixed = await watch(viewers[0].session, check)
  assert.deepEqual((await fixed.next()).subject, check)
  await fixed.next("view.current")
  const spare = await open(20)
  await spare.get("activity-events", 429)
  // The byte budget, independent of the number of open streams, fills
  // before 64 sessions. A refused login must leave no audit entry.
  const size = (v) => Buffer.byteLength(JSON.stringify(v.session.body.login))
  let bytes = viewers.reduce((n, v) => n + size(v), size(spare))
  let count = viewers.length + 1
  while (bytes + size(spare) <= 160 * 1024) {
    bytes += size(await open(20))
    count++
  }
  await open(20, false)
  const { sessions } = json("sessions", "list")
  assert.equal(sessions.length, count)
  assert.ok(Buffer.byteLength(JSON.stringify(sessions)) > 128 * 1024)
  const page = json("sessions", "history")
  assert.equal(page.sign_ins.length, 16)
  assert.equal(json("sessions", "history", String(page.before)).sign_ins.length, count + 4 - 16)
  const change = async (validator, prior) => {
    const affected = viewers.filter((v) => v.follow.includes(validator))
    const arrivals = Promise.all(affected.map(async (v) => ({ v, value: await v.feed.next(), at: now() })))
    const args = prior ? ["cancel", prior] : ["poll", validator.registration]
    const { stdout } = await promisify(execFile)(bin, args, { env, cwd, timeout: 60000 })
    const run = prior ?? JSON.parse(stdout).receipt.run
    const teams = new Map(affected.map((v) => [v.team, v]))
    const direct = new Map()
    await Promise.all(
      [...teams].map(async ([team, v]) => {
        const value = await v.direct()
        direct.set(team, { value, at: now() })
      }),
    )
    for (const { v, value, at } of await arrivals) {
      const observed = direct.get(v.team)
      assert.deepEqual(value, observed.value)
      const j = v.follow.indexOf(validator)
      const { latest } = value.branches[j]
      assert.equal(latest.run, run)
      assert.equal(latest.revision, prior ? 2 : 1)
      v.value.branches[j].latest = latest
      assert.deepEqual(value, v.value)
      decoded.push({ run, revision: latest.revision, at, direct: observed.at })
    }
    return run
  }
  commit("3.0.0")
  for (const v of [all[0], all[50], all[23], all[49]]) await change(v, await change(v))
  assert.equal(decoded.length, 120)
  await Promise.all(viewers.map((v) => v.feed.next("view.current")))
  const removed = viewers.shift()
  json("sessions", "revoke-person", members[0].id)
  await Promise.all([removed.feed.reset(), fixed.reset()])
  await removed.get("activity", 401)
  spare.value = await spare.direct()
  await subscribe(spare)
  viewers.push(spare)
  await change(all[17], await change(all[17]))
  assert.equal(decoded.length, 160)
  // The controller can finish several poll evaluations together. Each
  // stream must handle consecutive full snapshots larger than 32 KiB.
  const shared = [all[4], all[19], all[33], all[48]]
  const batch = async (runs) => {
    const receive = async (v) => {
      const observed = new Map()
      for (let i = 0; i < shared.length; i++) {
        const value = await v.feed.next()
        const j = value.branches.findIndex((row, index) => {
          const prior = v.value.branches[index].latest
          return row.latest.run !== prior.run || row.latest.revision !== prior.revision
        })
        assert.ok(j >= 0 && shared.includes(v.follow[j]) && !observed.has(v.follow[j]))
        const { latest } = value.branches[j]
        assert.equal(latest.revision, runs ? 2 : 1)
        assert.equal(latest.state, runs ? "cancelled" : "pending")
        observed.set(v.follow[j], latest.run)
        v.value.branches[j].latest = latest
        assert.deepEqual(value, v.value)
      }
      return shared.map((validator) => observed.get(validator))
    }
    const write = async (v, i) => {
      const args = runs ? ["cancel", runs[i]] : ["poll", v.registration]
      const { stdout } = await promisify(execFile)(bin, args, { env, cwd, timeout: 60000 })
      return runs ? runs[i] : JSON.parse(stdout).receipt.run
    }
    const [results, ids] = await Promise.all([
      Promise.all(viewers.map(receive)),
      Promise.all(shared.map(write)),
    ])
    for (const result of results) assert.deepEqual(result, ids)
    return ids
  }
  const start = performance.now()
  try {
    for (let i = 0; i < 4; i++) {
      commit(`3.1.${i}`)
      await batch(await batch())
    }
  } catch (error) {
    console.error("Activity stream closures:", await options.pressure())
    throw error
  }
  const elapsedMs = Math.ceil(performance.now() - start)
  assert.deepEqual(await options.pressure(), { overflows: 0, timeouts: 0 })
  for (const v of viewers) assert.deepEqual(await v.direct(), v.value)
  console.log(JSON.stringify({ exercise: "sidebar-bursts", changes: 32, replacements: 640, elapsedMs }))
  // Missing private evidence must end just the feeds displaying it. The
  // other team can still observe new shared work while the file is absent.
  const affected = viewers.filter((v) => v.follow.includes(all[0]))
  const unaffected = viewers.filter((v) => !v.follow.includes(all[0]))
  assert.equal(affected.length, 10)
  const own = affected[0].value.branches.find((row) => row.validator.registration === all[0].registration)
  assert.ok(unaffected.every((v) => v.value.branches.every((b) => b.latest.source !== own.latest.source)))
  const file = join(options.state, "objects", own.latest.source)
  renameSync(file, `${file}.held`)
  try {
    await affected[0].get("activity", 409)
    await Promise.all(affected.map((v) => v.feed.reset()))
    viewers.splice(0, viewers.length, ...unaffected)
    await change(all[2], await change(all[2]))
    assert.equal(decoded.length, 180)
    await Promise.all(unaffected.map((v) => v.feed.close()))
  } finally {
    renameSync(`${file}.held`, file)
  }
  await Promise.all(affected.map(async (v) => assert.equal((await v.direct()).branches.length, 50)))
}
