import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"

export async function organizationChecks({ json, file, rule, login, key, proof, request, expected }) {
  const { members } = json("roster", "show").record.roster
  const { person, check } = login
  const north = { name: "north" }
  const south = { name: "south" }
  const scoped = { ...login, organization: north }
  const entry = { person: { name: person }, period: 1, active: true }
  const organizations = [
    { id: north, registrations: [check.registration], members: [entry] },
    { id: south, registrations: ["alternate"], members: [{ ...entry, teams: ["qa"] }] },
  ]
  const grant = { ...rule, organization: north }
  const prepare = (orgs = organizations, reader = grant, extra = []) => {
    const observed = new Date().toISOString()
    writeFileSync(
      file,
      JSON.stringify({ members, observed, check_organizations: orgs, check_readers: [reader, ...extra] }),
    )
    const args = ["roster", "set", json("roster", "show").revision, file]
    const plan = json(...args, "--plan")
    return { args, impact: plan.impact, apply: () => json(...args, "--expect", plan.digest) }
  }
  const signIn = async (target, status) => request("sign-in", await proof(target, key), status)
  const previous = await signIn(login, 200)
  const initial = prepare()
  assert.throws(() => json(...initial.args), /--expect/)
  assert.deepEqual(initial.impact.added.check_organizations, organizations)
  assert.deepEqual(initial.impact.added.check_readers, [{ rule: grant, members: [] }])
  assert.deepEqual(initial.impact.removed.check_readers, [{ rule, members: [person] }])
  initial.apply()
  await request("verdict", check, 401, previous)
  // Both installation membership and membership in the other organization
  // include "qa". Neither satisfies this reader.
  await signIn(scoped, 401)
  await signIn(login, 401)
  await signIn({ ...login, organization: south }, 401)
  assert.throws(() => prepare([], rule), /stable roster/)
  assert.throws(() => prepare(organizations, rule), /Invalid, stale/)
  entry.teams = ["qa"]
  const team = prepare()
  assert.deepEqual(team.impact.added.check_readers, [{ rule: grant, members: [person] }])
  team.apply()
  const active = await signIn(scoped, 200)
  assert.deepEqual(await request("verdict", check, 200, active), expected)
  assert.equal(json("sessions", "list").sessions[0].membership_period, 1)
  const pending = await proof(scoped, key)
  delete entry.teams
  entry.active = false
  const removal = prepare()
  assert.deepEqual(removal.impact.removed.check_readers, [{ rule: grant, members: [person] }])
  removal.apply()
  entry.active = true
  entry.teams = ["qa"]
  assert.throws(() => prepare(), /stable roster/)
  entry.period = 2
  prepare().apply()
  // No session requests occurred while suspended.
  await request("sign-in", pending, 401)
  await request("verdict", check, 401, active)
  // Even a freshly enrolled reader with an explicit diagnostic rule can
  // read only the archived verdict of a run from before recovery.
  const diagnostic = { job: "version", recipe: "d".repeat(64), logs: true, tests: true }
  prepare(organizations, { ...grant, diagnostic }).apply()
  const archive = await signIn({ ...scoped, diagnostic: { job: "version", access: "status" } }, 200)
  assert.deepEqual(await request("verdict", check, 200, archive), expected)
  await request("job", { kind: "status", run: expected.verdict.run }, 409, archive)
  prepare().apply()
  const current = await signIn(scoped, 200)
  assert.deepEqual(await request("verdict", check, 200, current), expected)
  const history = json("sessions", "history").sign_ins
  assert.deepEqual(
    [history[0], history[2]].map((row) => row.login),
    [scoped, scoped],
  )
  assert.deepEqual(
    history.slice(0, 4).map((row) => row.membership_period),
    [2, 2, 1, undefined],
  )
  const { activation } = json("activate", "alternate", check.commit, "main", "--input", "version")
  const validator = { registration: "alternate", activation }
  const both = prepare(organizations, grant, [{ ...rule, validator, organization: south }])
  both.apply()
  const across = { ...login, organization: south, check: { ...validator, commit: check.commit } }
  const one = await signIn(scoped, 200)
  const two = await signIn(across, 200)
  const namespace = "danube-check-sessions-v1"
  const order = async (action, target = scoped) => ({
    action,
    claim: await proof(target, key, namespace, action),
  })
  const list = { kind: "list" }
  const activeRows = json("sessions", "list").sessions
  const [ours, theirs] = activeRows
  const selected = { kind: "revoke", id: ours.id }
  const other = { kind: "revoke", id: theirs.id }
  const signedList = await order(list)
  const view = await request("sessions", signedList)
  assert.deepEqual(view, { challenge: signedList.claim.challenge, result: { sessions: [ours] } })
  await request("sessions", signedList, 401)
  await request("sessions", { action: list, claim: await proof(scoped, key) }, 401)
  await request("sessions", { action: list, claim: await proof(scoped, key, namespace) }, 401)
  await request("sessions", await order({ kind: "revoke_person", person: entry.person }), 400)
  await request("sessions", await order({ kind: "revoke", id: "bad" }), 400)
  await request("sessions", await order(list), 400, one)
  await request("sign-in", (await order(list)).claim, 401)
  await request("sign-out-all", (await order(selected)).claim, 401)
  const changed = await order(other)
  await request("sessions", { ...changed, action: selected }, 401)
  await request("sessions", changed, 401)
  const outOfScope = await order(other)
  assert.deepEqual(await request("sessions", outOfScope), {
    challenge: outOfScope.claim.challenge,
    result: { sessions: [], revoked: theirs.id },
  })
  assert.deepEqual(json("sessions", "list").sessions, activeRows)
  const pendingOne = await proof(scoped, key)
  const selectedSession = await request("sign-in", pendingOne)
  const revoke = { kind: "revoke", id: json("sessions", "list").sessions.at(-1).id }
  const pendingAfter = await order(list)
  for (let i = 0; i < 2; i++) {
    const signed = await order(revoke)
    const reply = await request("sessions", signed)
    assert.deepEqual(reply.result, { sessions: [], revoked: revoke.id })
  }
  assert.deepEqual((await request("sessions", pendingAfter)).result, { sessions: [ours] })
  await request("verdict", check, 401, selectedSession)
  assert.equal(json("sessions", "history").sign_ins[0].ended.reason, "sign_out_one")
  assert.deepEqual(json("sessions", "list").sessions, activeRows)
  const pendingNorth = await proof(scoped, key)
  const pendingSouth = await proof(across, key)
  const end = await proof(scoped, key, "danube-check-sign-out-all-v1")
  await request("sign-out-all", end, 204)
  const signed = json("sessions", "history").sign_ins
  assert.equal(signed[0].ended.reason, "sign_out_one")
  assert.equal(signed[1].ended, undefined)
  assert.equal(signed[2].ended.reason, "sign_out_all")
  await request("verdict", check, 401, one)
  await request("sign-in", pendingNorth, 401)
  assert.equal((await request("verdict", across.check, 200, two)).state, "missing")
  await request("sign-in", pendingSouth, 200)
  const last = await signIn(scoped, 200)
  assert.equal(json("sessions", "list").sessions.length, 3)
  json("sessions", "revoke-person", person)
  const ended = json("sessions", "history").sign_ins.slice(0, 5)
  assert.deepEqual(
    ended.map((s) => s.ended.reason),
    ["revoke_person", "revoke_person", "sign_out_one", "revoke_person", "sign_out_all"],
  )
  assert.equal(ended[0].ended.at, ended[3].ended.at)
  assert.deepEqual(json("sessions", "list"), { sessions: [] })
  await request("verdict", check, 401, last)
  await request("verdict", across.check, 401, two)
  return last
}
