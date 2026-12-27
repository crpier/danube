import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { acceptLogin, enroll, newPublicKey, readerAccount } from "./login-keys.mjs"
import { pinHistory } from "./history-pin.mjs"

export async function loginAuthorization({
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
}) {
  const path = (name) => join(home, `dual-${name}`)
  const state = path("state")
  mkdirSync(state, { mode: 0o700 })
  offline(state, "bootstrap")
  await serve(state)
  const registration = "verify"
  const { activation } = json("activate", registration, commit, "main", "--input", "version")
  json("poll", registration)
  cli("supervise", "--once")
  const validator = { registration, activation }
  const login = { person: "ada", check: { ...validator, commit } }
  const person = readerAccount(login.person, path("initial"))
  const signing = path("initial-signing")
  const custodians = ["iris", "ben"]
  const setup = custodians.flatMap((id) => {
    newPublicKey(path(id))
    return [id, path(id) + ".pub"]
  })
  const roster = {
    members: [person],
    check_readers: [{ validator, subject: { kind: "member", id: login.person } }],
  }
  const write = (file, value) => writeFileSync(file, JSON.stringify(value))
  const observe = () => {
    roster.observed = new Date().toISOString()
    write(path("roster"), roster)
  }
  const show = () => json("roster", "show")
  const independent = (...args) =>
    JSON.parse(
      execFileSync(bin, args, {
        env: { HOME: "/nonexistent", PATH: "/usr/bin", DANUBE_PORT: "auto", DANUBE_STATE: "/nonexistent" },
        cwd: home,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 10000,
      }),
    )
  const recover = (previous) => {
    observe()
    const packet = json(
      "recovery",
      "request",
      previous,
      path("roster"),
      "setup",
      ...(previous === "new" ? setup : []),
    )
    write(path("packet"), packet)
    const files = custodians.map((id) => {
      const args = ["recovery", "sign", packet.request.installation.id, id, path("packet")]
      const { digest } = independent(...args, "--plan")
      const file = path(`${id}.json`)
      write(file, independent(...args, "--expect", digest, "--key", path(id)))
      return file
    })
    const args = ["recovery", "apply", path("packet"), ...files]
    const plan = json(...args, "--plan")
    return { plan, apply: () => json(...args, "--expect", plan.digest) }
  }
  const setupRecord = recover("new").apply()
  const site = setupRecord.record.installation.id
  const enter = async (key, status = 200) => request("sign-in", await proof(login, key), status)
  const verdict = (session, status = 200) => request("verdict", login.check, status, session)
  enroll(json, person, path("initial"))
  const legacy = await enter(path("initial"))
  const expected = await verdict(legacy)
  assert.equal(expected.state, "failed")
  roster.login_policy = "member"
  observe()
  assert.throws(() => json("roster", "set", show().revision, path("roster"), "--plan"), /stable roster/)
  const paused = json("roster", "suspend", show().revision)
  assert.throws(() => recover(paused.suspension), /Invalid recovery membership/)
  person.logins[0].state = "retired"
  const adoption = recover(paused.suspension)
  assert.equal(adoption.plan.impact.added.login_policy, "member")
  adoption.apply()
  await verdict(legacy, 401)
  await enter(path("initial"), 401)
  const authorize = (accepted, key, pin, memberKey = signing, installation = site, id = login.person) => {
    write(path("acceptance"), accepted)
    const flags = pin ? ["--expect", pin, "--key", memberKey] : ["--plan"]
    return independent("login", "authorize", installation, id, path("acceptance"), key + ".pub", ...flags)
  }
  const invite = (key) => {
    const q = json("login", "invite", person.id, key + ".pub")
    assert.equal(q.member_key, person.key)
    return acceptLogin(q, key)
  }
  const apply = (body) => {
    write(path("authorized"), body)
    const args = ["login", "enroll", person.id, path("authorized")]
    const { digest, impact } = json(...args, "--plan")
    assert.deepEqual(impact.invitation, body.invitation)
    const current = json(...args, "--expect", digest)
    assert.deepEqual(current.record.enrollment, body)
    person.logins = current.record.roster.members[0].logins
    return current
  }
  const key = path("first")
  newPublicKey(key)
  const accepted = invite(key)
  const plan = authorize(accepted, key)
  assert.deepEqual(plan.invitation, accepted.invitation)
  assert.throws(() => apply(accepted), /member authorization/)
  assert.throws(() => authorize(accepted, path("initial")), /public key/)
  assert.throws(() => authorize(accepted, key, null, null, "f".repeat(64)), /Unexpected/)
  assert.throws(() => authorize(accepted, key, null, null, site, "zoe"), /Unexpected/)
  assert.throws(() => authorize(accepted, key, plan.digest, key), /member key/)
  const stale = authorize(accepted, key, plan.digest)
  assert.throws(() => authorize(stale, key), /Unexpected/)
  const fresh = invite(key)
  assert.throws(() => authorize(fresh, key, plan.digest), /differs/)
  assert.throws(() => apply(stale), /Stale/)
  assert.throws(() => apply({ ...fresh, authorization: stale.authorization }), /member authorization/)
  const approved = authorize(fresh, key, authorize(fresh, key).digest)
  const domain = "danube-login-authorization-v1"
  const packet = `${domain}\n${JSON.stringify(fresh.invitation)}\n`
  writeFileSync(path("allowed"), `ada ssh-ed25519 ${person.key}\n`)
  writeFileSync(path("signature"), approved.authorization)
  execFileSync(
    "/usr/bin/ssh-keygen",
    ["-Y", "verify", "-I", "ada", "-f", path("allowed"), "-n", domain, "-s", path("signature")],
    { input: packet, stdio: "pipe" },
  )
  const wrongPurpose = execFileSync(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-login-enrollment-v1", "-f", signing],
    { input: packet, encoding: "utf8" },
  )
  assert.throws(() => apply({ ...approved, authorization: wrongPurpose }), /member authorization/)
  assert.throws(() => apply({ ...approved, signature: stale.signature }), /enrollment signature/)
  apply(approved)
  const session = await enter(key)
  assert.deepEqual(await verdict(session), expected)
  const replace = (key) => {
    newPublicKey(key)
    const q = invite(key)
    return apply(authorize(q, key, authorize(q, key).digest))
  }
  const next = path("next")
  const rotated = replace(next)
  await verdict(session, 401)
  await enter(key, 401)
  assert.deepEqual(await verdict(await enter(next)), expected)
  // An unrelated observation cannot hide a replaced authorization.
  observe()
  const later = json("roster", "set", rotated.revision, path("roster"))
  const pointer = join(state, "roster.json")
  const good = readFileSync(pointer)
  const store = (body) => {
    const raw = JSON.stringify(body)
    const revision = createHash("sha256").update(raw).digest("hex")
    writeFileSync(join(state, "objects", revision), raw, { flag: "wx" })
    return revision
  }
  const altered = structuredClone(rotated.record)
  altered.enrollment.authorization = approved.authorization
  const revision = store({ ...later.record, previous: store(altered) })
  try {
    write(pointer, { ...JSON.parse(good), revision })
    assert.throws(show, /Invalid directory recovery history/)
    await request("challenge", login, 401)
    await stop()
    assert.throws(() => offline(state, "audit"), /Invalid login enrollment signature/)
  } finally {
    writeFileSync(pointer, good)
  }
  const prior = pinHistory(home, "authorized-logins", (...args) => offline(state, ...args))
  const backup = offline(state, "backup", path("archive"))
  const restored = path("restored")
  mkdirSync(restored, { mode: 0o700 })
  const receipt = JSON.parse(
    offline(restored, "restore", path("archive"), backup, "--history", ...prior.args),
  )
  await serve(restored)
  cli("unpause", registration, activation, "--recovery", receipt.generation)
  const held = show().suspension
  person.logins.at(-1).state = "retired"
  delete roster.login_policy
  assert.throws(() => recover(held), /Invalid recovery membership/)
  roster.login_policy = "member"
  recover(held).apply()
  const renewed = path("renewed")
  const current = replace(renewed)
  assert.equal(current.record.enrollment.invitation.generation, receipt.generation)
  await enter(next, 401)
  assert.deepEqual(await verdict(await enter(renewed)), { archived: receipt.generation, verdict: expected })
  await stop()
  offline(restored, "audit", "--history", ...prior.args)
  console.log(
    "Passed: member-authorized login adoption, two signatures, rotation, live revocation, historical verification and guarded restore",
  )
}
