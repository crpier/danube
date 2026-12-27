import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { writeFileSync } from "node:fs"
import { newPublicKey } from "./login-keys.mjs"

const keyId = (key) => createHash("sha256").update(`danube-job-service-key-v1:${key}`).digest("hex")
const usage = ["access", "service", "collector"]

export async function jobServices({
  home,
  keys,
  members,
  entry,
  rules,
  apply,
  ask,
  explain,
  sign,
  claim,
  get,
  cli,
  branch,
  history,
  viewer,
  duringChange,
}) {
  const expires = (seconds) => new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")
  keys.collector = join(home, "collector")
  keys.next = join(home, "collector-next")
  const service = {
    id: "collector",
    kind: "service",
    active: true,
    key: newPublicKey(keys.collector),
    job_service: {
      organization: { name: "north" },
      owner: { name: "analysis" },
      client: "ci",
      expires: expires(180),
    },
  }
  const binding = {
    ...rules.find((r) => r.id === "original"),
    id: "collect",
    logs: false,
    diagnosis: true,
    subject: { kind: "member", id: service.id },
  }
  members.push(service)
  rules.push(binding)
  const create = (seconds = 60) => {
    const args = ask(branch)
    args[2] = service.id
    args[7] = String(seconds)
    return args
  }
  const read = async (grant) => {
    assert.equal((await get("/job", grant.secret)).outcome, "succeeded")
    assert.equal(grant.grants[0].recipient.kind, "service")
  }
  const active = apply()
  assert.deepEqual(active.added.observers, [{ rule: binding, members: ["collector"] }])
  const report = () => JSON.parse(cli(usage))
  const initial = report()
  assert.equal(initial.state, "active")
  assert.equal(initial.member, "collector")
  assert.deepEqual(initial.organization, service.job_service.organization)
  assert.deepEqual(initial.owner, service.job_service.owner)
  assert.equal(initial.client, "ci")
  assert.equal(initial.credentials.length, 1)
  assert.deepEqual(initial.credentials[0], {
    id: keyId(service.key),
    installed: initial.credentials[0].installed,
    expires: service.job_service.expires,
    invitations: 0,
    claims: 0,
    reads: 0,
  })
  for (const id of ["reviewer", "reporter", "unknown"]) cli(usage.with(-1, id), 2)
  await get("/job-services/collector", viewer, 401)
  await duringChange("roster", () => cli(usage, 2))
  explain(create(), "allowed", binding.id)
  explain([...create(), "--logs"], "insufficient_scope")
  explain(create().with(4, "other"), "no_binding")
  explain(create().with(-1, "south"), "no_binding")
  explain(create(240), "lifetime")
  cli(create(240), 2)
  cli(["login", "invite", service.id, keys.collector + ".pub"], 2)
  const issued = claim(sign([...create(), "--diagnosis"], "collector"))
  await get("/job-services/collector", issued.secret, 401)
  const claimed = report().credentials[0]
  assert.equal(claimed.claims, 1)
  assert.equal(claimed.last_read, undefined)
  assert.ok(Number.isFinite(Date.parse(claimed.last_claim)))
  await read(issued)
  const diagnosis = await get("/job/diagnosis", issued.secret)
  assert.equal(diagnosis.status.outcome, "succeeded")
  assert.equal(diagnosis.attempts[0].lines, undefined)
  assert.deepEqual(diagnosis.attempts[0].failed_cases, [])
  const unused = sign(create(), "collector")
  const firstKey = service.key
  const firstExpiry = service.job_service.expires
  service.job_service.expires = expires(900)
  assert.throws(apply, /stable roster/)
  service.key = newPublicKey(keys.next)
  assert.throws(apply, /stable roster/)
  service.job_service.retired = [firstKey]
  apply()
  const rotated = report()
  assert.notEqual(rotated.roster, initial.roster)
  assert.equal(rotated.credentials[0].retired, rotated.credentials[1].installed)
  assert.equal(rotated.credentials[0].invitations, 2)
  assert.equal(rotated.credentials[0].claims, 1)
  assert.equal(rotated.credentials[0].reads, 2)
  assert.equal(rotated.credentials[0].last_claim, claimed.last_claim)
  assert.equal(rotated.credentials[1].id, keyId(service.key))
  assert.equal(rotated.credentials[1].last_claim, undefined)
  await get("/job", issued.secret, 401)
  await get("/job/diagnosis", issued.secret, 401)
  assert.match(claim(unused, 2), /401/)
  assert.match(claim(sign(create(), "collector"), 2), /401/)
  const next = claim(sign(create(), "next"))
  await get("/job/diagnosis", next.secret, 403)
  await read(next)
  const currentKey = service.key
  service.key = firstKey
  service.job_service.retired.push(currentKey)
  assert.throws(apply, /Invalid, stale/)
  service.key = currentKey
  service.job_service.retired.pop()
  assert.notEqual(service.job_service.expires, firstExpiry)
  const teams = entry.teams
  entry.teams = []
  assert.throws(apply, /Invalid, stale/)
  await read(next)
  service.active = false
  rules.pop()
  apply()
  assert.equal(report().state, "disabled")
  await get("/job", next.secret, 401)
  entry.teams = teams
  service.active = true
  rules.push(binding)
  assert.throws(apply, /stable roster/)
  service.job_service.retired.push(currentKey)
  service.key = newPublicKey(join(home, "collector-rejoined"))
  apply()
  const rows = history(branch).filter((row) => row.permission.id === next.grants[0].id)
  assert.deepEqual(
    rows.map((row) => row.action),
    ["invite", "claim", "status", "status"],
  )
  assert.ok(rows.every((row) => row.permission.scope.organization.name === "north"))
  const latest = report()
  assert.equal(latest.state, "active")
  assert.equal(latest.credentials.length, 3)
  assert.deepEqual(latest.credentials[0], rotated.credentials[0])
  const previous = latest.credentials[1]
  assert.equal(previous.invitations, 2)
  assert.equal(previous.claims, 1)
  assert.equal(previous.reads, 2)
  assert.equal(previous.last_claim, rows[1].at)
  assert.equal(previous.last_read, rows[3].at)
  assert.equal(previous.retired, latest.credentials[2].installed)
  assert.equal(latest.credentials[2].reads, 0)
  const raw = JSON.stringify(latest)
  for (const hidden of [service.key, firstKey, currentKey, branch, issued.secret, next.grants[0].id]) {
    assert.ok(!raw.includes(hidden))
  }
  // Keep the first two credentials' reads attributable across both a
  // live rollover and a second rollover during suspended recovery.
  const expected = [...service.job_service.retired, service.key]
  for (let i = 4; i <= 15; i++) {
    keys.rotating = join(home, `collector-${i}`)
    const previousKey = service.key
    const fresh = newPublicKey(keys.rotating)
    if (i === 9) {
      service.key = fresh
      service.job_service.retired = []
      assert.throws(apply, /stable roster/)
      service.job_service.retired = [firstKey]
      assert.throws(apply, /stable roster/)
      service.job_service.retired = [previousKey]
      service.key = firstKey
      assert.throws(apply, /Invalid, stale/)
    } else {
      service.job_service.retired.push(previousKey)
    }
    service.key = fresh
    expected.push(fresh)
    const impact = apply()
    assert.deepEqual(impact.retired_services, i === 9 ? expected.slice(0, 7) : undefined)
    if (i === 9 || i === 15) await read(claim(sign(create(), "rotating")))
  }
  const all = report().credentials
  assert.deepEqual(
    all.map((c) => c.id),
    expected.map(keyId),
  )
  assert.deepEqual(all.slice(0, 2), latest.credentials.slice(0, 2))
  assert.equal(all[8].reads, 1)
  assert.equal(all[14].reads, 1)
  for (const [i, row] of all.entries()) assert.equal(row.retired, all[i + 1]?.installed)
  assert.throws(() => cli(["login", "invite", "reviewer", `${keys.collector}.pub`]), /unused login key/)
  return all
}

export function restoredService({ json, home, credentials }) {
  const suspended = json(...usage)
  assert.equal(suspended.state, "directory_closed")
  assert.deepEqual(suspended.credentials, credentials)
  const { suspension, record } = json("roster", "show")
  const { roster } = record
  for (const member of roster.members) {
    for (const entry of member.logins ?? []) entry.state = "retired"
  }
  const path = join(home, "restored-services.json")
  const resume = ["roster", "resume", suspension, path]
  roster.observed = new Date().toISOString()
  writeFileSync(path, JSON.stringify(roster))
  assert.throws(() => json(...resume, "--plan"), /stable roster/)
  const service = roster.members.find((member) => member.id === "collector")
  const batch = service.job_service.retired
  assert.equal(batch.length, 7)
  service.job_service.retired = [service.key]
  service.key = newPublicKey(join(home, "collector-restored"))
  writeFileSync(path, JSON.stringify(roster))
  const plan = json(...resume, "--plan")
  assert.deepEqual(plan.impact.retired_services, batch)
  const active = json(...resume, "--expect", plan.digest)
  assert.equal(active.record.roster.members.at(-1).key, service.key)
  assert.deepEqual(
    active.record.retired_services.map(keyId),
    credentials.slice(0, 14).map((c) => c.id),
  )
  const after = json(...usage)
  assert.equal(after.state, "active")
  assert.equal(after.credentials.length, 16)
  assert.deepEqual(after.credentials.slice(0, -2), credentials.slice(0, -1))
  assert.deepEqual(after.credentials.at(-2), {
    ...credentials.at(-1),
    retired: after.credentials.at(-1).installed,
  })
  assert.equal(after.credentials.at(-1).id, keyId(service.key))
  assert.equal(after.credentials.at(-1).last_claim, undefined)
}
