import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"
import { browserChecks } from "./browser-checks.mjs"
import { enroll, readerAccount } from "./login-keys.mjs"
import * as native from "./native.mjs"

export async function browserStop(context) {
  const { home, cwd, bin, env, cli, json, state, commit, stop, controller } = context
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
  plan.stages.push(ci.Stage { label:"Build",tasks:[ci.Task {
    id:"compile",label:"Compile",input:"version",script:r#"sleep 4; printf '%s' "$1""# }] })
}`,
  )
  const registration = "compile"
  const args = ["activate", registration, commit("definition"), "main", "--input", "version"]
  const { activation } = json(...args, "--expect", json(...args, "--plan").after.activation)
  const validator = { registration, activation }
  const admit = (value) => {
    const check = { ...validator, commit: commit(value) }
    return { check, run: json("poll", registration).receipt.run }
  }
  const queued = admit("queued")
  const active = admit("active")
  const person = "ada"
  const key = join(home, "stop-key")
  const member = readerAccount(person, key)
  const organization = { name: "north" }
  const login = { person, organization, check: queued.check }
  const file = join(home, "roster.json")
  const subject = { kind: "member", id: person }
  const roster = {
    members: [member],
    check_organizations: [
      {
        id: organization,
        registrations: [registration],
        members: [{ person: { name: person }, period: 1, active: true, teams: ["build"] }],
      },
    ],
    check_readers: [{ subject, validator, organization }],
  }
  const install = (revision, added = false) => {
    roster.observed = new Date().toISOString()
    writeFileSync(file, JSON.stringify(roster))
    const args = ["roster", "set", revision, file]
    const plan = json(...args, "--plan")
    if (added) {
      assert.deepEqual(
        plan.impact.added.stops,
        roster.stops.map((rule) => ({ rule, members: [person] })),
      )
    }
    return json(...args, "--expect", plan.digest)
  }
  const site = install("new").record.installation.id
  const { revision } = enroll(json, member, key)
  const path = join(home, "stop.json")
  let worker, recorded, wrongSignature, attribution
  try {
    await browserChecks({
      ...context,
      site,
      login,
      key,
      async exerciseViewers({ begin, send, enter, watch, origin, restart }) {
        const prepare = (request, digest, signing = `${key}-signing`) => {
          writeFileSync(path, JSON.stringify(request))
          const args = ["checks", "sign-browser-stop", origin, site, person, path]
          args.push(...(digest ? ["--expect", digest, "--key", signing] : ["--plan"]))
          return JSON.parse(
            execFileSync(bin, args, {
              cwd: home,
              env: { PATH: "/usr/bin", HOME: "/nonexistent", DANUBE_STATE: "/nonexistent" },
              stdio: "pipe",
              encoding: "utf8",
            }),
          )
        }
        const order = (v, run, revision = 1) => {
          const request = { login: v.body.login, scope: v.scope, run, revision }
          const { digest, statement } = prepare(request)
          assert.ok(!JSON.stringify(statement).includes(v.scope))
          const packet = `danube-browser-stop-v1\n${JSON.stringify(statement)}\n`
          assert.equal(createHash("sha256").update(packet).digest("hex"), digest)
          return { signed: prepare(request, digest), digest, packet, viewer: v }
        }
        const submit = async ({ signed, digest, viewer }, code, extra) => {
          const r = await send("stop", signed, code, viewer.token, viewer.scope, extra)
          if (code >= 400) {
            assert.ok(!r.headers.has("danube-stop"))
            return
          }
          assert.equal(r.headers.get("danube-scope"), viewer.scope)
          assert.equal(r.headers.get("danube-stop"), digest)
          return r.json()
        }
        const first = order(await enter(await begin()), queued.run)
        await submit(first, 403)
        const team = { kind: "team", id: "build" }
        roster.stops = [
          { organization, validator, subject: team, run: queued.run },
          { organization, validator, subject, run: active.run },
        ]
        const granted = install(revision, true)
        await submit(first, 401)
        const expired = order(await enter(await begin()), queued.run)
        cli("pause", registration, activation)
        cli("unpause", registration, activation)
        await submit(expired, 401)
        const viewer = await enter(await begin())
        const choice = order(viewer, queued.run)
        const { signed, digest, packet } = choice
        recorded = choice
        const { request } = signed
        assert.throws(() => prepare({ ...request, revision: 2 }, digest), /differs/)
        assert.throws(() => prepare({ ...request, login: { ...request.login, follow: [validator] } }))
        await send("stop", signed, 401, undefined, viewer.scope)
        await send("stop", signed, 412, viewer.token)
        await submit(choice, 403, { origin: "https://other.example.test" })
        await submit(choice, 403, { authorization: "Bearer other" })
        await submit(order(viewer, "other"), 403)
        await submit(order(viewer, active.run), 409)
        await submit(order(viewer, queued.run, 2), 409)
        const second = await enter(await begin())
        await submit({ ...choice, viewer: second }, 412)
        await send("stop", signed, 401, second.token, viewer.scope)
        const wrong = prepare(request, digest, key)
        wrongSignature = wrong.signature
        await submit({ ...choice, signed: wrong }, 401)
        const signature = execFileSync(
          "/usr/bin/ssh-keygen",
          ["-q", "-Y", "sign", "-n", "danube-browser-retry-v2", "-f", `${key}-signing`],
          { input: packet, encoding: "utf8" },
        )
        await submit({ ...choice, signed: { request, signature } }, 401)
        const source = join(state, "objects", activation)
        const held = join(home, "held")
        renameSync(source, held)
        try {
          await submit(choice, 409)
        } finally {
          renameSync(held, source)
        }
        const stream = await watch(viewer)
        assert.equal((await stream.next()).revision, 1)
        const connection = JSON.parse(readFileSync(join(state, ".connection.json")))
        const direct = await fetch(`http://127.0.0.1:${connection.port}/dev/commands`, {
          method: "POST",
          headers: { authorization: `Bearer ${connection.worker}`, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "cancel",
            key: `stop-signed-${digest}`,
            run: queued.run,
            stop: { session: prepare(request).statement.session, revision: 1, signature: signed.signature },
          }),
        })
        assert.equal(direct.status, 409)
        await direct.body?.cancel()
        const db = new DatabaseSync(join(state, "danube.db"))
        db.exec(`CREATE TRIGGER refuse_stop BEFORE INSERT ON transitions
          WHEN NEW.request_key LIKE 'stop-signed-%' BEGIN SELECT RAISE(ABORT,'full'); END;`)
        try {
          await submit(choice, 503)
          assert.equal(db.prepare("SELECT revision FROM runs WHERE id=?").get(queued.run).revision, 1)
        } finally {
          db.exec("DROP TRIGGER refuse_stop")
          db.close()
        }
        const ack = await submit(choice, 201)
        assert.deepEqual(ack, { run: queued.run, revision: 2 })
        const cancelled = await stream.next()
        assert.equal(cancelled.revision, 2)
        assert.equal(cancelled.state, "cancelled")
        assert.ok(!("browser_stop" in cancelled))
        attribution = json("diagnose", queued.run).browser_stop
        assert.ok(Number.isFinite(Date.parse(attribution.recorded)))
        assert.deepEqual(attribution, {
          organization,
          person,
          revision: 2,
          recorded: attribution.recorded,
          digest,
        })
        assert.deepEqual(await submit(choice, 200), ack)
        await submit(order(second, queued.run), 409)
        await send("sign-out", {}, 204, viewer.token, viewer.scope)
        await stream.reset()
        await submit(choice, 401)

        const live = await enter(await begin({ ...request.login, check: active.check }))
        const stale = order(live, active.run)
        const feed = await watch(live, active.check)
        assert.equal((await feed.next()).revision, 1)
        worker = promisify(execFile)(bin, ["supervise", "--once"], { cwd, env, timeout: 30000 })
        for (const rev of [2, 3]) assert.equal((await feed.next()).revision, rev)
        await native.wait(() => native.byRun(active.run).some(native.started))
        await submit(stale, 409)
        const bound = order(live, active.run, 3)
        const receipt = await submit(bound, 201)
        assert.equal(receipt.revision, 4)
        const stopping = await feed.next()
        assert.equal(stopping.state, "pending")
        assert.equal(stopping.revision, 4)
        await worker
        const final = await feed.next()
        assert.equal(final.state, "cancelled")
        assert.equal(final.revision, 5)
        const summary = json("diagnose", active.run)
        assert.equal(summary.revision, 5)
        assert.equal(summary.browser_stop.revision, 4)
        assert.equal(summary.browser_stop.digest, bound.digest)
        assert.ok(!("browser_stop" in json("diagnose", active.run, "compile")))
        assert.deepEqual(await submit(bound, 200), receipt)
        roster.stops = []
        install(granted.revision)
        await submit(bound, 401)
        await feed.reset()
        const fresh = await enter(await begin())
        const denied = order(fresh, queued.run)
        await submit(denied, 403)
        await restart()
        await submit(denied, 401)
        await stop()
      },
    })
    const offline = (directory, ...args) =>
      execFileSync(controller, args, { cwd: directory, env, encoding: "utf8", stdio: "pipe" }).trim()
    offline(state, "audit")
    const db = new DatabaseSync(join(state, "danube.db"))
    const rows = db
      .prepare("SELECT run,revision,command FROM transitions WHERE request_key LIKE 'stop-signed-%'")
      .all()
    assert.equal(rows.length, 2)
    const { command } = rows.find((r) => r.run === queued.run)
    assert.ok(!command.includes(recorded.viewer.scope))
    assert.ok(!command.includes(recorded.viewer.token.split("=")[1]))
    const original = JSON.parse(command)
    assert.equal(original.key, `stop-signed-${recorded.digest}`)
    const allowed = join(home, "signers")
    writeFileSync(allowed, `${person} ssh-ed25519 ${member.key}\n`)
    writeFileSync(path, original.stop.signature)
    execFileSync(
      "/usr/bin/ssh-keygen",
      ["-q", "-Y", "verify", "-f", allowed, "-I", person, "-n", "danube-browser-stop-v1", "-s", path],
      { input: recorded.packet, stdio: "pipe" },
    )
    const write = db.prepare("UPDATE transitions SET command=? WHERE run=? AND revision=2")
    for (const change of [
      (c) => (c.stop.signature = wrongSignature),
      (c) => (c.stop.session = "f".repeat(64)),
      (c) => (c.stop.revision = 2),
      (c) => delete c.stop,
    ]) {
      const changed = structuredClone(original)
      change(changed)
      write.run(JSON.stringify(changed), queued.run)
      try {
        assert.throws(() => offline(state, "audit"))
        assert.throws(() => cli("verdict", registration, activation, queued.check.commit))
        assert.throws(() => cli("diagnose", queued.run))
      } finally {
        write.run(command, queued.run)
      }
    }
    db.close()
    const archive = join(home, "archive")
    const digest = offline(state, "backup", archive)
    const restored = join(home, "restored")
    mkdirSync(restored, { mode: 0o700 })
    offline(restored, "restore", archive, digest)
    offline(restored, "audit")
    const archived = JSON.parse(
      execFileSync(bin, ["diagnose", queued.run], { cwd, env: { ...env, DANUBE_STATE: restored } }),
    )
    assert.ok(archived.archived)
    assert.deepEqual(archived.browser_stop, attribution)
    console.log(JSON.stringify({ exercise: "browser-stop", queued: queued.run, bound: active.run }))
    console.log(
      "Passed: separate stop grants, revision races, bound exit, replay, revocation, audit and restore",
    )
  } finally {
    await worker?.catch(() => {})
    native.erase(...native.byRun(active.run))
  }
}
