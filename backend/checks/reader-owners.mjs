import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { enroll, newPublicKey, readerAccount } from "./login-keys.mjs"
import { browserChecks } from "./browser-checks.mjs"
import { auditLogins } from "./login-history.mjs"

export async function readerOwners({
  home,
  bin,
  cli,
  json,
  serve,
  stop,
  offline,
  proof,
  request,
  commit,
  advance,
  browserLab,
}) {
  const state = join(home, "owners")
  const file = join(home, "owners.json")
  const packet = join(home, "reader-request.json")
  const keys = (person) => join(home, `owner-${person}`)
  const sha = (text) => createHash("sha256").update(text).digest("hex")
  mkdirSync(state, { mode: 0o700 })
  offline(state, "bootstrap")
  await serve(state)
  const registration = "verify"
  const { activation } = json("activate", registration, commit, "main", "--input", "version")
  const { recipe } = json("registration", registration, "--diff", activation).after.stages[0].jobs[0]
  const { run } = json("poll", registration).receipt
  cli("supervise", "--once")
  const validator = { registration, activation }
  const additional = ["docs", "lint", "package"].map((registration) => ({
    registration,
    // Keep an independent template for the capacity evidence-loss test.
    activation: json(
      "activate",
      registration,
      commit,
      "main",
      "--input",
      "version",
      ...(registration === "package" ? ["--queue-timeout", "120"] : []),
    ).activation,
  }))
  const north = { name: "north" }
  const people = ["zoe", "ada", "bo", "eve"]
  const members = people.map((id) => readerAccount(id, keys(id)))
  const org = {
    id: north,
    registrations: [registration, ...additional.map((v) => v.registration)],
    members: people.map((name) => ({
      person: { name },
      active: true,
      period: 1,
      teams: [name === "bo" ? "owners" : name === "eve" ? "other" : "qa"],
    })),
    reader_owners: [{ registration, team: { name: "owners" } }],
  }
  const roster = { members, check_organizations: [org], check_readers: [] }
  const show = () => json("roster", "show")
  const write = () => writeFileSync(file, JSON.stringify(roster))
  const plan = (previous = show().revision) => {
    write()
    const args = ["roster", "set", previous, file]
    const { impact, digest } = json(...args, "--plan")
    return { impact, apply: () => json(...args, "--expect", digest) }
  }
  roster.observed = new Date().toISOString()
  const first = plan("new").apply()
  const site = first.record.installation.id
  // Fill the reader's complete login list before the last enrollment
  // below. Recovery must allow a ninth key under the same person ID.
  for (let i = 1; i < 8; i++) {
    const key = keys(`ada-${i}`)
    newPublicKey(key)
    enroll(json, members[1], key)
  }
  for (const member of members.slice(0, 3)) enroll(json, member, keys(member.id))
  const reserved = members[1].logins.map((entry) => entry.key)
  assert.equal(reserved.length, 8)
  const prior = show()
  const rule = {
    validator,
    organization: north,
    directory: "registrations",
    follow: "latest",
    work: "concurrent",
    capacity: "dedicated",
    subject: { kind: "team", id: "qa" },
    diagnostic: { job: "version", recipe, logs: true, listed: true },
  }
  roster.check_readers = [
    rule,
    ...additional.map((validator) => ({
      validator,
      organization: north,
      ...(validator.registration === "docs" ? { directory: "registrations" } : {}),
      ...(validator.registration !== "lint" ? { follow: "latest" } : {}),
      ...(validator.registration === "package" ? { work: "concurrent", capacity: "dedicated" } : {}),
      ...(validator.registration === "docs" ? { work: "concurrent" } : {}),
      subject: { kind: "member", id: "ada" },
    })),
    ...[additional[0], additional[2]].map((validator) => ({
      validator,
      organization: north,
      capacity: "slots_only",
      subject: { kind: "member", id: "ada" },
    })),
  ]
  roster.observed = new Date().toISOString()
  const proposal = (person = "bo") => {
    write()
    return json("readers", "request", file, "1", person)
  }
  const sign = (q, pin, key = `${keys("bo")}-signing`, installation = site, person = "bo") => {
    writeFileSync(packet, JSON.stringify(q))
    const tail = pin ? ["--expect", pin, "--key", key] : ["--plan"]
    return JSON.parse(
      execFileSync(bin, ["readers", "sign", installation, person, packet, ...tail], {
        cwd: home,
        env: { HOME: "/nonexistent", PATH: "/usr/bin", DANUBE_PORT: "auto", DANUBE_STATE: "/nonexistent" },
        encoding: "utf8",
        stdio: "pipe",
        timeout: 10000,
      }),
    )
  }
  assert.throws(() => plan(), /Invalid, stale/)
  org.members[1].teams.push("owners")
  assert.throws(() => proposal("ada"), /independent/)
  org.members[1].teams.pop()
  org.members[0].teams = ["owners"]
  assert.throws(() => proposal("zoe"), /ownership/)
  org.members[0].teams = ["qa"]
  const q = proposal()
  assert.equal(q.roster, prior.revision)
  assert.deepEqual(q.owner.team, { name: "owners" })
  assert.deepEqual(
    q.recipients,
    ["ada", "zoe"].map((name) => ({
      person: { name },
      period: 1,
      login: sha(`danube-reader-key-v1:${members.find((m) => m.id === name).logins.at(-1).key}`),
    })),
  )
  assert.throws(() => sign(q, null, null, "f".repeat(64)), /identity/)
  const preview = sign(q)
  assert.deepEqual(preview.request, q)
  assert.throws(() => sign(q, preview.digest, keys("bo")), /owner key/)
  const changed = structuredClone(q)
  changed.rule.diagnostic.tests = true
  assert.throws(() => sign(changed, preview.digest), /differs/)
  rule.approval = sign(q, preview.digest)
  delete rule.directory
  assert.throws(() => plan(), /reader signature/)
  rule.directory = "registrations"
  delete rule.capacity
  assert.throws(() => plan(), /reader signature/)
  delete rule.work
  assert.throws(() => plan(), /reader signature/)
  delete rule.follow
  assert.throws(() => plan(), /reader signature/)
  rule.follow = "latest"
  rule.work = "concurrent"
  rule.capacity = "dedicated"
  rule.diagnostic.tests = true
  assert.throws(() => plan(), /reader signature/)
  delete rule.diagnostic.tests
  rule.diagnostic.live = true
  assert.throws(() => plan(), /reader signature/)
  delete rule.diagnostic.live
  org.members[0].teams = ["other"]
  assert.throws(() => plan(), /reader signature/)
  org.members[0].teams = ["qa"]
  const valid = plan()
  assert.deepEqual(valid.impact.added.check_readers[0].members, ["zoe", "ada"])
  const installed = valid.apply()
  const login = { person: "ada", check: { ...validator, commit }, organization: north }
  const enter = async (target, status = 200) =>
    request("sign-in", await proof(target, keys(target.person)), status)
  // The reader's own enrollment and signed rule are intact, but the
  // original delegation predates both. Require continuity back to setup.
  const setup = join(state, "objects", first.revision)
  const setupBytes = readFileSync(setup)
  rmSync(setup)
  try {
    await enter(login, 401)
  } finally {
    writeFileSync(setup, setupBytes, { flag: "wx" })
  }
  const session = await enter(login)
  assert.equal((await request("verdict", login.check, 200, session)).state, "failed")
  const diagnostic = await enter({
    ...login,
    person: "zoe",
    diagnostic: { job: "version", access: "status" },
  })
  const status = await request("job", { kind: "status", run }, 200, diagnostic)
  assert.equal(status.run, run)
  assert.equal(status.job, "version")
  await request("job", { kind: "status", run }, 403, session)
  await enter({ ...login, person: "bo" }, 401)
  await enter({ ...login, diagnostic: { job: "version", access: "tests" } }, 401)
  const pointer = join(state, "roster.json")
  const head = readFileSync(pointer)
  const bad = structuredClone(installed.record)
  bad.roster.check_readers[0].approval.signature = sign(changed, sign(changed).digest).signature
  const raw = JSON.stringify(bad)
  const revision = sha(raw)
  const path = join(state, "objects", revision)
  writeFileSync(path, raw, { flag: "wx" })
  writeFileSync(pointer, JSON.stringify({ ...JSON.parse(head), revision }))
  await enter(login, 401)
  // The primary registration has an ordinary direct grant. The broken
  // approval belongs to a different registration in the signed watch.
  await stop()
  const alteredWatch = {
    ...login,
    check: { ...additional[0], commit },
    watch: [login.check],
    browser: "https://ci.example.test",
    installation: { id: site },
  }
  await browserChecks({
    home,
    bin,
    cli,
    json,
    serve,
    stop,
    request,
    site,
    login,
    run,
    state,
    key: keys("ada"),
    alteredWatch,
  })
  assert.throws(() => offline(state, "audit"), /Invalid check reader signature/)
  writeFileSync(pointer, head)
  rmSync(path)
  offline(state, "audit")
  const browser = { home, bin, cli, json, serve, stop, request, site, login, run, proof, offline }
  const watched = await browserChecks({
    ...browser,
    state,
    key: keys("ada"),
    advance,
    additional,
    browserLab,
  })
  auditLogins(state, offline, watched)
  offline(state, "audit")
  const archive = join(home, "owners-backup")
  const digest = offline(state, "backup", archive)
  const rotation = keys("new")
  newPublicKey(rotation)
  let again
  await browserChecks({
    ...browser,
    state,
    additional,
    key: keys("ada"),
    async changeDirectory(checkHidden) {
      const { registration, activation } = additional[0]
      cli("pause", registration, activation)
      const args = [
        "replace",
        registration,
        activation,
        commit,
        "main",
        "--input",
        "version",
        "--queue-timeout",
        "120",
      ]
      const preview = json(...args, "--plan")
      const next = json(...args, "--expect", preview.after.activation)
      assert.notEqual(next.activation, activation)
      cli("unpause", registration, next.activation)
      await checkHidden()
      again = await enter(login)
      assert.throws(() => json("login", "invite", "ada", `${rotation}.pub`), /unused login key/)
      enroll(json, members[3], keys("eve"))
    },
  })
  await request("verdict", login.check, 401, again)
  const present = await enter(login)
  roster.observed = new Date().toISOString()
  assert.throws(() => plan(), /stable roster|Invalid, stale/)
  delete rule.approval
  org.members[3].teams = ["qa"]
  const wider = proposal()
  assert.deepEqual(
    wider.recipients.map((r) => r.person.name),
    ["ada", "eve", "zoe"],
  )
  rule.approval = sign(wider, sign(wider).digest)
  plan().apply()
  await request("verdict", login.check, 401, present)
  const eve = await enter({ ...login, person: "eve" })
  roster.observed = new Date().toISOString()
  roster.check_readers = []
  org.reader_owners = []
  assert.throws(() => plan(), /stable roster/)
  org.reader_owners = [{ registration, team: { name: "owners" } }]
  plan().apply()
  await request("verdict", login.check, 401, eve)
  const rotated = enroll(json, members[1], rotation)
  assert.deepEqual(rotated.plan.impact.retired_logins, reserved)
  assert.deepEqual(show().record.retired_logins, reserved)
  await stop()
  offline(state, "audit")
  const restored = join(home, "owners-restored")
  mkdirSync(restored, { mode: 0o700 })
  const recovery = JSON.parse(offline(restored, "restore", archive, digest))
  offline(restored, "audit")
  await serve(restored)
  const suspended = show()
  assert.equal(suspended.suspended, true)
  assert.equal(suspended.revision, installed.revision)
  await request("challenge", login, 401)
  cli("unpause", registration, activation, "--recovery", recovery.generation)
  const restoredRoster = suspended.record.roster
  const ada = restoredRoster.members.find((m) => m.id === "ada")
  for (const m of restoredRoster.members) {
    for (const entry of m.logins ?? []) entry.state = "retired"
  }
  restoredRoster.observed = new Date().toISOString()
  delete restoredRoster.check_readers
  writeFileSync(file, JSON.stringify(restoredRoster))
  const resume = ["roster", "resume", suspended.suspension, file]
  json(...resume, "--expect", json(...resume, "--plan").digest)
  const replacement = keys("recovered")
  newPublicKey(replacement)
  const fresh = enroll(json, ada, replacement)
  assert.equal(fresh.plan.impact.invitation.generation, recovery.generation)
  assert.deepEqual(fresh.plan.impact.retired_logins, reserved)
  assert.equal(ada.logins.length, 1)
  for (const name of ["ada", "ada-1", "ada-7"]) {
    assert.throws(() => json("login", "invite", "zoe", `${keys(name)}.pub`), /unused login key/)
  }
  // With no approved readers the controller refuses even a challenge.
  await request("challenge", login, 401)
  const direct = {
    validator,
    organization: north,
    subject: { kind: "member", id: "ada" },
    follow: "latest",
  }
  restoredRoster.observed = new Date().toISOString()
  restoredRoster.check_readers = [direct]
  writeFileSync(file, JSON.stringify(restoredRoster))
  const grant = json("readers", "request", file, "1", "bo")
  assert.equal(grant.generation, recovery.generation)
  assert.equal(grant.recipients[0].login, sha(`danube-reader-key-v1:${ada.logins[0].key}`))
  direct.approval = sign(grant, sign(grant).digest)
  writeFileSync(file, JSON.stringify(restoredRoster))
  const set = ["roster", "set", fresh.revision, file]
  const renewed = json(...set, "--expect", json(...set, "--plan").digest)
  assert.deepEqual(renewed.record.retired_logins, reserved)
  await enter(login, 401)
  const recovered = await request("sign-in", await proof(login, replacement))
  assert.equal((await request("verdict", login.check, 200, recovered)).archived, recovery.generation)
  await stop()
  offline(restored, "audit")
  const altered = structuredClone(renewed.record)
  altered.retired_logins.reverse()
  const text = JSON.stringify(altered)
  const newHead = join(restored, "roster.json")
  const good = readFileSync(newHead)
  writeFileSync(join(restored, "objects", sha(text)), text, { flag: "wx" })
  writeFileSync(newHead, JSON.stringify({ ...JSON.parse(good), revision: sha(text) }))
  assert.throws(() => offline(restored, "audit"), /Invalid roster history/)
  writeFileSync(newHead, good)
  offline(restored, "audit")
  const archived = await browserChecks({
    ...browser,
    state: restored,
    key: replacement,
    archived: recovery.generation,
  })
  auditLogins(restored, offline, archived)
  console.log(
    "Passed: signed team and direct check grants, withdrawal, suspended restore, ninth login, fresh approval, archived verdict and retirement audit",
  )
}
