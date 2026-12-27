// Loopback protocol pressure: distinct enrollment, login and scope for
// each viewer. Browser rendering and TLS are measured separately.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { browserChecks } from "./browser-checks.mjs"
import { enroll, readerAccount } from "./login-keys.mjs"

const distribution = (times) => {
  const sorted = times.toSorted((a, b) => a - b)
  const at = (p) => Math.ceil(sorted[Math.ceil(sorted.length * p) - 1])
  return { samples: times.length, p95: at(0.95), p99: at(0.99) }
}

export async function browserViewers({
  home,
  bin,
  cli,
  json,
  state,
  first,
  commit,
  serve,
  stop,
  preparePressure,
  runCli,
  audit,
  sustained,
}) {
  const organization = { name: "north" }
  const path = (id) => join(home, id)
  const registrations = ["alpha", "beta", "delta", "gamma"]
  const validators = registrations.map((registration) => ({
    registration,
    activation: json("activate", registration, first, "main", "--input", "version").activation,
  }))
  const teams = ["design", "build"]
  const wide = sustained?.wide
  const team = (i) => teams[i % 2]
  const visible = (i) => validators.filter((_, j) => j !== 3 - (i % 2))
  const members = Array.from({ length: 20 }, (_, i) => readerAccount(`viewer-${i}`, path(`viewer-${i}`)))
  const roster = {
    members,
    observed: new Date().toISOString(),
    check_organizations: [
      {
        id: organization,
        registrations,
        members: members.map(({ id }, i) => ({
          person: { name: id },
          active: true,
          period: 1,
          teams: wide ? [team(i), "shared"] : [team(i)],
        })),
      },
    ],
    check_readers: teams.flatMap((id, i) =>
      visible(i).map((validator) => ({
        organization,
        validator,
        subject: { kind: "team", id },
        directory: "registrations",
        follow: "latest",
      })),
    ),
  }
  // Populate the other rows with genuine completed admissions. Keep
  // three distinct views: only reader zero sees the last quiet row.
  const quiet = []
  if (wide) {
    for (let i = 0; i < 48; i++) {
      const registration = `service-validation-pipeline-${String(i).padStart(2, "0")}`
      const { activation } = json("activate", registration, first, "main", "--input", "version")
      const validator = { registration, activation }
      const { run } = json("poll", registration).receipt
      cli("cancel", run)
      registrations.push(registration)
      roster.check_readers.push({
        organization,
        validator,
        subject: i === 47 ? { kind: "member", id: members[0].id } : { kind: "team", id: "shared" },
        directory: "registrations",
        follow: "latest",
      })
      quiet.push({ validator, run })
    }
  }
  let live
  if (sustained) {
    const { livePressure } = await import("./browser-sustain.mjs")
    live = livePressure({ ...sustained, bin, json, commit, organization, person: members[0].id })
    registrations.push(live.rule.validator.registration)
    roster.check_readers.push(live.rule)
  }
  const file = path("observers.json")
  writeFileSync(file, JSON.stringify(roster))
  const set = ["roster", "set", "new", file]
  const { record } = json(...set, "--expect", json(...set, "--plan").digest)
  for (const member of members) enroll(json, member, path(member.id))
  const decoded = [],
    reads = [],
    pages = [],
    versus = []
  const login = {
    person: members[0].id,
    organization,
    directory: "registrations",
    installation: record.installation,
  }
  await browserChecks({
    home,
    bin,
    cli,
    json,
    state,
    serve,
    stop,
    login,
    streamTimeout: live ? 150000 : 30000,
    key: path(members[0].id),
    site: record.installation.id,
    async exerciseViewers({ send, begin, enter, watch, origin }) {
      const readLog = await preparePressure()
      const open = async (i, listing = false) => {
        const person = members[i].id
        const moving = live && i === 0 ? visible(i).slice(0, 2) : visible(i)
        const fixed = quiet.slice(0, 50 - moving.length)
        const others = fixed.map(({ validator }) => validator)
        const follow = [...moving, ...others]
        if (wide) assert.equal(follow.length, 50)
        const query = listing ? { organization } : { organization, follow }
        const entry = await begin({ ...login, ...query, person, browser: origin })
        const purpose = listing ? "danube-browser-directory-v1" : "danube-browser-activity-v1"
        const signature = execFileSync(
          "/usr/bin/ssh-keygen",
          ["-q", "-Y", "sign", "-n", purpose, "-f", path(person)],
          {
            input: JSON.stringify(entry.p) + "\n",
            encoding: "utf8",
            stdio: "pipe",
          },
        )
        const session = await enter(entry, { challenge: entry.p.challenge, signature })
        const get = (route, body = query, status = 200) =>
          send(route, body, status, session.token, session.scope)
        const direct = async () => {
          const response = await get(listing ? "directory" : "activity")
          assert.equal(response.headers.get("danube-scope"), session.scope)
          return response.json()
        }
        return { i, session, follow, moving, fixed, others, get, direct, stream: () => watch(session, query) }
      }
      const viewers = []
      for (let i = 0; i < members.length; i++) {
        const viewer = await open(i)
        const feed = await viewer.stream()
        const value = await feed.next()
        assert.deepEqual(value.directory, { organization, registrations: [...visible(i), ...viewer.others] })
        assert.deepEqual(
          value.branches.slice(0, viewer.moving.length),
          viewer.moving.map((validator) => ({ validator, latest: null })),
        )
        viewer.fixed.forEach(({ validator, run }, j) => {
          const row = value.branches[viewer.moving.length + j]
          assert.deepEqual(row.validator, validator)
          assert.deepEqual(row.latest.subject, { ...validator, commit: first })
          assert.equal(row.latest.run, run)
          assert.equal(row.latest.state, "cancelled")
          assert.equal(row.latest.revision, 2)
        })
        assert.deepEqual(await viewer.direct(), value)
        await feed.next("view.current")
        viewers.push({ ...viewer, feed, value })
      }
      assert.equal(new Set(viewers.map((v) => v.session.scope)).size, 20)
      if (live) {
        const exercise = live.exercise({
          viewers,
          validators,
          begin,
          enter,
          watch,
          send,
          origin,
          login,
          runCli,
          readLog,
          pages,
          reads,
          decoded,
          versus,
          distribution,
        })
        const windows = await exercise.catch(async (error) => {
          const values = await sustained.metrics().catch(() => undefined)
          if (values) {
            console.error("Activity stream closures:", {
              overflows: values.danube_activity_overflows_total,
              timeouts: values.danube_activity_write_timeouts_total,
            })
          }
          throw error
        })
        await sustained.measure(windows)
        if (sustained.jobs) {
          // Measure the exact same final projections without concurrent
          // command commits or log reads. Keep these out of the mixed rates.
          const before = await sustained.metrics()
          const times = []
          const cpu = sustained.reactorNs()
          for (let i = 0; i < 300; i++) {
            const viewer = viewers[i % 3]
            const start = performance.now()
            const value = await viewer.direct()
            times.push((performance.now() - start) * 1000)
            assert.deepEqual(value, viewer.value)
          }
          const reactorMeanUs = Math.round((sustained.reactorNs() - cpu) / (1000 * times.length))
          const after = await sustained.metrics()
          const delta = (kind) => {
            const key = `danube_controller_phase_seconds_${kind}{phase="activity"}`
            return after[key] - before[key]
          }
          assert.equal(delta("count"), times.length)
          console.log(
            JSON.stringify({
              exercise: "signed-activity-idle",
              ...(wide ? { branches: 50 } : {}),
              reactorMeanUs,
              controllerMeanUs: Math.round((delta("sum") * 1e6) / times.length),
              directUs: distribution(times),
            }),
          )
        }
        return
      }
      const extra = await open(1, true)
      await extra.get("directory-events", undefined, 429)
      assert.deepEqual(await extra.direct(), viewers[1].value.directory)
      await viewers[0].get("activity", { organization, follow: visible(1) }, 403)
      let running = true
      const pressure = async () => {
        while (running) {
          assert.ok(pages.length < 32768, "Log readers exhausted the pressure budget before churn finished")
          const start = performance.now()
          await readLog()
          pages.push(performance.now() - start)
        }
      }
      const change = async (validator, sha, run) => {
        const affected = viewers.filter((v) => visible(v.i).includes(validator))
        const arrivals = Promise.all(
          affected.map(async (v) => {
            const value = await v.feed.next()
            return { v, value, at: performance.timeOrigin + performance.now() }
          }),
        )
        const command = async () => {
          const id = run ?? JSON.parse(await runCli("poll", validator.registration)).receipt.run
          if (run) await runCli("cancel", id)
          const representatives = new Map(affected.map((v) => [team(v.i), v]))
          const direct = new Map()
          await Promise.all(
            [...representatives].map(async ([name, v]) => {
              const start = performance.now()
              const value = await v.direct()
              const at = performance.now()
              reads.push(at - start)
              direct.set(name, { value, at: performance.timeOrigin + at })
            }),
          )
          return { id, direct }
        }
        const [frames, { id, direct }] = await Promise.all([arrivals, command()])
        for (const { v, value, at } of frames) {
          const reply = direct.get(team(v.i))
          assert.deepEqual(value, reply.value)
          const next = structuredClone(v.value)
          const j = visible(v.i).indexOf(validator)
          const { latest } = value.branches[j]
          assert.deepEqual(latest.subject, { ...validator, commit: sha })
          assert.equal(latest.run, id)
          assert.equal(latest.revision, run ? 2 : 1)
          assert.equal(latest.state, run ? "cancelled" : "pending")
          next.branches[j].latest = latest
          assert.deepEqual(value, next)
          v.value = value
          decoded.push({ run: id, revision: latest.revision, at })
          versus.push(at - reply.at)
        }
        return id
      }
      const churn = async () => {
        try {
          for (let round = 0; round < 6; round++) {
            const sha = commit(`4.0.${round}`)
            const before = pages.length
            const runs = []
            for (const v of validators) runs.push(await change(v, sha))
            for (const v of validators.toReversed()) await change(v, sha, runs.pop())
            assert.ok(pages.length > before, `No concurrent log reads in round ${round}`)
          }
        } finally {
          running = false
        }
      }
      await Promise.all([churn(), pressure(), pressure()])
      assert.equal(decoded.length, 720)
      assert.ok(pages.length >= 100, `Only ${pages.length} log reads`)
      // No extra snapshots, including on viewers missing the final change.
      await Promise.all(viewers.map((v) => v.feed.next("view.current")))
      const removed = viewers.shift()
      cli("sessions", "revoke-person", members[0].id)
      await removed.feed.reset()
      await removed.get("activity", undefined, 401)
      // Remove a second reader so lighter subscriptions reach the
      // connection limit while two subject slots are still free.
      const ended = viewers.pop()
      await ended.get("sign-out", {}, 204)
      await ended.feed.reset()
      const directories = []
      for (let i = 1; i <= 6; i++) {
        const viewer = i === 1 ? extra : await open(i, true)
        const feed = await viewer.stream()
        assert.deepEqual(await feed.next(), await viewer.direct())
        directories.push({ feed, viewer })
      }
      const spare = await open(7, true)
      await spare.get("directory-events", undefined, 503)
      // Reset stops delivery. The connection is still charged until
      // the client actually releases the HTTP stream.
      const lastDirectory = directories.pop()
      await lastDirectory.viewer.get("sign-out", {}, 204)
      await spare.get("directory-events", undefined, 503)
      await lastDirectory.feed.reset()
      const last = await spare.stream()
      assert.deepEqual(await last.next(), await spare.direct())
      const sha = commit("4.1.0")
      const run = await change(validators[0], sha)
      await change(validators[0], sha, run)
      assert.equal(decoded.length, 756)
      await last.close()
      // A revoked reader cannot rejoin when an unrelated stream closes.
      await removed.get("activity-events", undefined, 401)
      await Promise.all(directories.map(({ feed }) => feed.close()))
      await Promise.all(viewers.map(async (v) => assert.deepEqual(await v.direct(), v.value)))
      await Promise.all(viewers.map((v) => v.feed.close()))
      // These views share compiled code. The last capture belongs only
      // to the first viewer's team, and must be checked independently.
      const [one, two] = viewers
      const object = (id) => join(state, "objects", id)
      const rows = one.value.branches
      const moduleOf = ({ latest }) => JSON.parse(readFileSync(object(latest.source))).module
      const modules = new Set([...rows, ...two.value.branches].map(moduleOf))
      assert.equal(modules.size, 1)
      const unique = rows.at(-1)
      assert.ok(two.follow.every((v) => v.activation !== unique.validator.activation))
      // Reusing a prior comparison still requires all four exact files.
      // Change one byte without changing the file size or inode.
      const activation = unique.validator.activation
      const template = JSON.parse(readFileSync(object(activation))).snapshot
      for (const id of [activation, unique.latest.source, template, moduleOf(unique)]) {
        assert.deepEqual(await one.direct(), one.value)
        const path = object(id)
        const original = readFileSync(path)
        const changed = Buffer.from(original)
        changed[changed.length - 1] ^= 1
        try {
          writeFileSync(path, changed)
          await one.get("activity", undefined, 409)
        } finally {
          writeFileSync(path, original)
        }
      }
      const interrupt = async (id, shared) => {
        const feed = await one.stream()
        assert.deepEqual(await feed.next(), one.value)
        await feed.next("view.current")
        const held = join(home, "held-evidence")
        renameSync(object(id), held)
        try {
          await one.get("activity", undefined, 409)
          if (shared) await two.get("activity", undefined, 409)
          else assert.deepEqual(await two.direct(), two.value)
          await feed.reset()
        } finally {
          renameSync(held, object(id))
        }
        assert.deepEqual(await one.direct(), one.value)
      }
      await interrupt(unique.latest.source, false)
      await interrupt(moduleOf(unique), true)
      // Prime both direct and stream reads. The same published pointer
      // must never let a missing or edited roster confirm the old view.
      const membership = object(JSON.parse(readFileSync(join(state, "roster.json"))).revision)
      const held = join(home, "held-membership")
      let viewer = one
      for (const edit of [false, true]) {
        const feed = await viewer.stream()
        assert.deepEqual(await feed.next(), one.value)
        await feed.next("view.current")
        const original = readFileSync(membership)
        renameSync(membership, held)
        try {
          if (edit) writeFileSync(membership, Buffer.concat([original, Buffer.from("\n")]), { mode: 0o600 })
          await feed.reset()
          await viewer.get("activity", undefined, 401)
        } finally {
          renameSync(held, membership)
        }
        await viewer.get("activity", undefined, 401)
        viewer = await open(one.i)
        assert.deepEqual(await viewer.direct(), one.value)
      }
    },
  })
  await stop()
  audit()
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  try {
    const time = db.prepare("SELECT recorded FROM transitions WHERE run=? AND revision=?")
    const decisions = decoded.map(
      ({ run, revision, at }) => at - Date.parse(time.get(run, revision).recorded),
    )
    assert.ok(decisions.every((ms) => ms >= 0))
    console.log(
      JSON.stringify({
        exercise: sustained?.jobs
          ? "signed-activity-jobs"
          : live
            ? "signed-activity-sustained"
            : "signed-activity",
        people: 20,
        ...(wide ? { branches: 50 } : {}),
        decisionToDecodeMs: distribution(decisions),
        ...(versus.length ? { decodeMinusDirectMs: distribution(versus) } : {}),
        directMs: distribution(reads),
        logPageMs: distribution(pages),
      }),
    )
  } finally {
    db.close()
  }
}
