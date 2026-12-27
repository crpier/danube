import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { enroll, readerAccount } from "./login-keys.mjs"
import { pinHistory } from "./history-pin.mjs"

export async function membershipOwners({
  home,
  env,
  roster,
  call,
  json,
  controller,
  show,
  request,
  pair,
  install,
  preview,
  setup,
  liveHistory,
}) {
  const state = join(home, "managed")
  mkdirSync(state, { mode: 0o700 })
  env.DANUBE_STATE = state
  controller("bootstrap")
  const path = (name) => join(home, `managed-${name}`)
  const people = ["manager", "zoe", "dana", "sam"]
  const members = people.map((id) => readerAccount(id, path(id)))
  const active = (name, teams) => ({ person: { name }, active: true, period: 1, teams })
  const manager = active("manager", ["admins", "qa"])
  const zoe = active("zoe", ["qa"])
  const sam = active("sam", ["qa", "reviewers"])
  const qa = { team: { name: "qa" } }
  const reviewers = { team: { name: "reviewers" } }
  const north = {
    id: { name: "north" },
    registrations: ["checks"],
    membership_team: { name: "admins" },
    managed_teams: [qa, reviewers],
    members: [manager, zoe, sam],
  }
  const south = { id: { name: "south" }, registrations: ["other"], members: [active("dana", ["private"])] }
  const input = {
    members,
    check_organizations: [north, south],
    check_readers: [
      {
        organization: north.id,
        subject: { kind: "team", id: "qa" },
        validator: { registration: "checks", activation: "a".repeat(64) },
      },
    ],
  }
  const write = () => writeFileSync(roster, JSON.stringify(input))
  const observe = () => {
    delete north.membership_approval
    for (const rule of north.managed_teams) delete rule.approval
    input.observed = new Date().toISOString()
    write()
  }
  observe()
  pair(request("new", ...setup))
  const first = install(preview())
  const site = first.record.installation.id
  const set = () => {
    write()
    const args = ["roster", "set", show().revision, roster]
    const plan = json(...args, "--plan")
    return () => json(...args, "--expect", plan.digest)
  }
  const propose = (name = "manager", org = "north", team) => {
    write()
    return json("memberships", "request", roster, org, name, ...(team ? ["--team", team] : []))
  }
  const sign = (
    q,
    pin,
    key = path(q.owner.person.name) + "-signing",
    installation = site,
    team = q.team?.name,
  ) => {
    const file = path("membership.json")
    writeFileSync(file, JSON.stringify(q))
    const flags = pin ? ["--expect", pin, "--key", key] : ["--plan"]
    const args = ["memberships", "sign", installation, q.owner.person.name, file]
    if (team) args.push("--team", team)
    return JSON.parse(call("danube", [...args, ...flags], true))
  }
  const countersign = (rule, person = "sam") => {
    const packet = propose(person, "north", rule.team.name)
    rule.approval = sign(packet, sign(packet).digest)
    return packet
  }
  const approve = () => {
    const q = propose()
    north.membership_approval = sign(q, sign(q).digest)
    return q
  }
  const dana = active("dana", ["qa", "reviewers"])
  north.members.push(dana)
  zoe.teams.push("reviewers")
  observe()
  assert.throws(set, /stable roster identities|membership/)
  assert.throws(() => propose("dana"), /independent/)
  assert.throws(() => propose("manager", "south"), /independent/)
  manager.teams.push("reviewers")
  assert.throws(() => propose(), /independent/)
  manager.teams.pop()
  const q = propose()
  assert.equal(q.roster, first.revision)
  assert.deepEqual(
    q.grants.map((g) => g.person.name),
    ["dana", "zoe"],
  )
  assert.deepEqual(q.grants[0].teams, dana.teams)
  assert.equal(q.grants[0].key, members[2].key)
  assert.doesNotMatch(JSON.stringify(q), /private|south/)
  const plan = sign(q)
  assert.deepEqual(plan.request, q)
  assert.throws(() => sign(q, null, null, "f".repeat(64)), /identity/)
  assert.throws(() => sign(q, plan.digest, path("manager")), /manager key/)
  const changed = structuredClone(q)
  changed.grants[0].teams.push("admins")
  assert.throws(() => sign(changed, plan.digest), /differs/)
  const approval = sign(q, plan.digest)
  north.membership_approval = approval
  assert.throws(set, /stable roster identities/)
  assert.throws(() => propose("dana", "north", "qa"), /independent/)
  assert.throws(() => propose("zoe", "north", "qa"), /independent/)
  assert.throws(() => propose("sam", "north", "other"), /independent/)
  const scoped = countersign(qa)
  assert.deepEqual(scoped.team, qa.team)
  assert.deepEqual(scoped.grants, [{ ...q.grants[0], teams: ["qa"] }])
  assert.doesNotMatch(JSON.stringify(scoped), /reviewers|zoe|south|private/)
  assert.throws(() => sign(scoped, null, null, site, null), /identity/)
  assert.throws(() => sign(scoped, null, null, site, "reviewers"), /identity/)
  assert.throws(() => sign(q, null, null, site, "qa"), /identity/)
  assert.throws(set, /stable roster identities/)
  const review = countersign(reviewers)
  assert.deepEqual(
    review.grants.map((g) => g.person.name),
    ["dana", "zoe"],
  )
  const original = qa.approval
  qa.approval = reviewers.approval
  assert.throws(set, /membership signature/)
  delete qa.approval
  countersign(qa, "manager")
  assert.throws(set)
  qa.approval = original
  dana.teams.push("admins")
  assert.throws(set, /membership signature/)
  dana.teams.pop()
  north.membership_approval = { ...approval, signature: first.record.unlock.first }
  assert.throws(set, /membership signature/)
  north.membership_approval = approval
  const admitted = set()()
  assert.equal(admitted.record.previous, first.revision)
  enroll(json, members[2], path("dana"))
  assert.deepEqual(show().record.roster.check_organizations[0].membership_approval, approval)
  assert.deepEqual(show().record.roster.check_organizations[0].managed_teams, [qa, reviewers])
  controller("audit")
  // Neither enrollment nor a later membership edit may hide an invalid
  // sponsorship at the original observation.
  dana.teams = []
  dana.active = false
  zoe.teams = ["qa"]
  observe()
  const removed = set()()
  assert.equal(removed.record.roster.check_organizations[0].membership_approval, undefined)
  north.managed_teams.pop()
  observe()
  assert.throws(set, /stable roster identities/)
  north.managed_teams.push(reviewers)
  north.membership_team.name = "qa"
  observe()
  assert.throws(set, /stable roster identities|membership/)
  north.membership_team.name = "admins"
  dana.active = true
  assert.throws(() => propose(), /independent/)
  dana.period = 2
  dana.teams = ["qa"]
  north.membership_approval = approval
  assert.throws(set)
  observe()
  const reentry = approve()
  assert.equal(reentry.grants[0].period, 2)
  qa.approval = original
  assert.throws(set)
  delete qa.approval
  assert.equal(countersign(qa).grants[0].period, 2)
  const returned = set()()
  observe()
  const current = set()()
  const pointer = join(state, "roster.json")
  const good = readFileSync(pointer)
  const store = (record) => {
    const raw = JSON.stringify(record)
    const revision = createHash("sha256").update(raw).digest("hex")
    writeFileSync(join(state, "objects", revision), raw, { mode: 0o600 })
    return revision
  }
  const altered = structuredClone(returned.record)
  altered.roster.check_organizations[0].managed_teams[0].approval.signature = original.signature
  const revision = store({ ...current.record, previous: store(altered) })
  const bad = { ...JSON.parse(good), revision }
  writeFileSync(pointer, JSON.stringify(bad))
  assert.throws(show, /Invalid directory recovery history/)
  assert.throws(() => controller("audit"), /membership signature/)
  assert.equal(json("roster", "suspend", revision).suspended, true)
  writeFileSync(pointer, good)
  await liveHistory(pointer, bad, good, join(state, "roster.required"), first.revision)

  // Loss of the last manager never prevents suspension. Two custodians
  // can staff the original team during recovery.
  manager.teams = []
  sam.teams = ["qa"]
  observe()
  set()()
  const prior = pinHistory(home, "managed", controller)
  const archive = path("archive")
  const digest = controller("backup", archive)
  const restored = path("restored")
  mkdirSync(restored, { mode: 0o700 })
  env.DANUBE_STATE = restored
  const recovery = JSON.parse(controller("restore", archive, digest, "--history", ...prior.args))
  members[2].logins[0].state = "retired"
  manager.teams = ["admins"]
  sam.teams = ["qa", "reviewers"]
  observe()
  pair(request(show().suspension))
  install(preview())
  zoe.teams.push("admins")
  dana.teams.push("reviewers")
  observe()
  assert.equal(approve().generation, recovery.generation)
  assert.equal(countersign(reviewers).generation, recovery.generation)
  set()()
  controller("audit", "--history", ...prior.args)
  console.log(
    "Passed: organization admission, independent team countersignatures, removal, reentry, guarded restore and historical signatures",
  )
}
