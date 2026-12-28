// Real controller, synthetic account and provider assertion. No external API.
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { enroll, readerAccount } from "./login-keys.mjs"

export async function githubSessions({ home, first, state, key, json, serve, stop, builds, cli, commit }) {
  const origin = "https://ci.example.test"
  const organization = { name: "north" }
  const registration = "check"
  const args = ["activate", registration, first, "main", "--input", "version"]
  const { after } = json(...args, "--plan")
  const { activation } = json(...args, "--expect", after.activation)
  const member = readerAccount("ada", key)
  const roster = {
    members: [member],
    observed: new Date().toISOString(),
    check_organizations: [
      {
        id: organization,
        registrations: [registration],
        members: [{ person: { name: member.id }, active: true, period: 1 }],
      },
    ],
    check_readers: [
      {
        organization,
        validator: { registration, activation },
        subject: { kind: "member", id: member.id },
        directory: "registrations",
        follow: "latest",
      },
    ],
  }
  if (builds) roster.check_readers = after.stages[0].jobs.map(({ id, recipe }) => ({
    ...roster.check_readers[0], diagnostic: { job: id, recipe, listed: true, logs: true, tests: true },
  }))
  const file = join(home, "owner.json")
  writeFileSync(file, JSON.stringify(roster))
  const set = ["roster", "set", "new", file]
  json(...set, "--expect", json(...set, "--plan").digest)
  const { revision } = enroll(json, member, key)
  const login = json(
    "login",
    "welcome",
    member.id,
    organization.name,
    origin,
    "--inspect-latest",
    registration,
  )
  const random = () => randomBytes(32).toString("hex")
  const binding = { user: 123, roster: revision, login, remember: random(), local_owner: true }
  const bind = (b) => writeFileSync(join(state, "github-login.json"), JSON.stringify(b), { mode: 0o600 })
  bind(binding)
  for (const dir of ["github-grants", "github-sessions"]) mkdirSync(join(state, dir), { mode: 0o700 })
  const path = join(state, "github-sessions/readers.db")
  let base
  const restart = async () => {
    await stop()
    base = new URL(await serve(state, origin)).origin
  }
  const request = async (token, status, scope, body, route = "session") => {
    const headers = {
      "Sec-Fetch-Site": "same-origin",
      "Danube-Web": "web-1",
      cookie: `__Host-danube-check=${token}`,
    }
    if (scope)
      Object.assign(headers, {
        Origin: origin,
        "Danube-Scope": scope,
        "Danube-Client": "browser",
        "Content-Type": "application/json",
      })
    const reply = await fetch(`${base}/api/v1/${route}`, {
      headers,
      method: scope ? "POST" : "GET",
      body: scope ? JSON.stringify(body) : undefined,
    })
    await reply.body?.cancel()
    assert.equal(reply.status, status, route)
    return reply.headers
  }
  const cookie = (headers) => {
    const value = headers.get("set-cookie")
    assert.match(
      value,
      /^__Host-danube-check=[0-9a-f]{64}; Path=\/; Max-Age=2592000; Secure; HttpOnly; SameSite=Strict$/,
    )
    return value.split(";")[0].split("=")[1]
  }
  const digest = (token) => createHash("sha256").update(`danube-check-session-v1:${token}`).digest("hex")
  const assertion = () => {
    const token = random()
    writeFileSync(
      join(state, "github-grants", digest(token)),
      JSON.stringify({ user: 123, origin, issued: Date.now() * 1e6 }),
      { mode: 0o600 },
    )
    return token
  }
  const issue = async () => {
    const token = assertion()
    const reply = await request(token, 200)
    assert.equal(reply.get("danube-login"), "github")
    const secret = cookie(reply)
    assert.notEqual(secret, token)
    await request(token, 401)
    assert.ok(!readFileSync(path).includes(secret))
    return { token: secret, scope: reply.get("danube-scope") }
  }
  await restart()
  const publicStatus = async (extra = {}) => {
    const r = await fetch(`${base}/api/v1/views/check`, {headers:{"Sec-Fetch-Site":"same-origin","Danube-Web":"web-1",...extra}})
    assert(!r.headers.has("set-cookie") && !r.headers.has("danube-scope"))
    await r.body?.cancel()
    return r.status
  }
  assert.equal(await publicStatus(),404)
  assert.equal(await publicStatus({cookie:"example=1"}),403)
  assert.equal(await publicStatus({"Danube-Scope":"scope"}),403)
  const opt=join(state,"public-status.json")
  writeFileSync(opt,JSON.stringify({publish_graph:true,origin,repository:{id:123,name:"example/widget"},pipeline:"check",validators:[{registration,activation}]}),{mode:0o600})
  assert.equal(await publicStatus(),404) // local registration cannot be published
  writeFileSync(opt,"{}")
  assert.equal(await publicStatus(),404)
  await request(random(), 401)
  const a = await issue()
  const b = await issue()
  if (builds) {
    const { manualBuilds } = await import("./manual-builds.mjs")
    return manualBuilds({ a, b, binding, activation, registration, first, state, json, cli, commit, restart, url: () => base })
  }
  await restart()
  assert.equal((await request(a.token, 200)).get("danube-scope"), a.scope)
  await request(a.token, 412, b.scope, {}, "views/check")
  await request(a.token, 200, a.scope, {}, "views/check")
  await request(b.token, 204, b.scope, {}, "session/sign-out")
  await stop()
  const db = new DatabaseSync(path)
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM devices").get().n, 1)
    db.prepare("UPDATE devices SET touched=touched-?,expires=expires-? WHERE bearer=?").run(
      5e13,
      5e13,
      digest(a.token),
    )
  } finally {
    db.close()
  }
  await restart()
  await request(b.token, 401)
  const rotated = cookie(await request(a.token, 200))
  await request(a.token, 401)
  assert.equal((await request(rotated, 200)).get("danube-scope"), a.scope)
  const c = await issue()
  const pending = assertion()
  await request(rotated, 204, a.scope, { all: true }, "session/sign-out")
  await restart()
  await request(pending, 401)
  await request(c.token, 401)
  await request(rotated, 401)
  const d = await issue()
  await restart()
  json("sessions", "revoke-person", member.id)
  await request(d.token, 401)
  const e = await issue()
  bind({ ...binding, remember: random() })
  await request(e.token, 401)
  // Legacy mappings keep the old short-lived session and restart semantics.
  bind({ user: 123, roster: revision, login })
  const ephemeral = assertion()
  assert.equal((await request(ephemeral, 200)).get("set-cookie"), null)
  await restart()
  await request(ephemeral, 401)
  console.log(
    "Passed: persistent GitHub sessions, controller restart, scope, rotation, logout, operator revocation and binding change",
  )
}
