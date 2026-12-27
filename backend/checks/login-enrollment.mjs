import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { acceptLogin, enroll, newPublicKey, readerAccount } from "./login-keys.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-enrollment-"))
const state = join(home, "state")
const restored = join(home, "restored")
const archive = join(home, "archive")
const env = { HOME: home, PATH: "/usr/bin", DANUBE_BACKEND: root, DANUBE_STATE: state }
const run = (binary, args) =>
  execFileSync(join(root, binary), args, {
    env,
    cwd: env.DANUBE_STATE,
    encoding: "utf8",
    stdio: "pipe",
    timeout: 15000,
  }).trim()
const cli = (...args) => run("danube", args)
const json = (...args) => JSON.parse(cli(...args))
const offline = (...args) => run("danube-controller", args)
const dir = join(home, "reader")
const key = join(dir, "login")
const input = join(home, "members.json")
const file = join(home, "proof.json")
const show = () => json("roster", "show")
const invite = (person = "ada", path = key) => json("login", "invite", person, `${path}.pub`)
const args = ["login", "enroll", "ada", file]
const preview = (proof) => {
  writeFileSync(file, JSON.stringify(proof))
  return json(...args, "--plan")
}
try {
  for (const path of [dir, state, restored]) mkdirSync(path, { mode: 0o700 })
  offline("bootstrap")
  const member = readerAccount("ada", key)
  const other = readerAccount("ben", join(dir, "ben"))
  other.active = false
  const service = { id: "bot", key: newPublicKey(join(home, "bot")), kind: "service", active: true }
  const members = [member, other, service]
  const observe = (op, prior, people = members) => {
    writeFileSync(input, JSON.stringify({ observed: new Date().toISOString(), members: people }))
    return json("roster", op, prior, input)
  }
  const injected = structuredClone(members)
  injected[0].logins = [{ key: readFileSync(`${key}.pub`, "utf8").split(" ")[1], state: "active" }]
  assert.throws(() => observe("set", "new", injected), /login invite/)
  const first = observe("set", "new")
  assert.throws(() => observe("set", first.revision, injected), /login invite/)
  for (const id of ["bot", "ben", "unknown"]) assert.throws(() => invite(id), /active person/)
  assert.throws(() => invite("ada", `${key}-signing`), /unused login key/)
  const site = first.record.installation.id
  const a = invite()
  assert.equal(a.installation.id, site)
  assert.throws(() => acceptLogin(a, key, "f".repeat(64)), /Unexpected login identity/)
  assert.throws(() => acceptLogin(a, key, site, "ben"), /Unexpected login identity/)
  assert.throws(() => acceptLogin(a, join(dir, "ben")), /mismatched login key/)
  const accepted = acceptLogin(a, key)
  const initial = preview(accepted)
  const b = invite()
  assert.notEqual(a.nonce, b.nonce)
  assert.throws(() => cli("login", "cancel", "ada", a.nonce), /Stale/)
  assert.throws(() => cli(...args, "--expect", initial.digest), /Stale/)
  const second = acceptLogin(b, key)
  const plan = preview(second)
  assert.notEqual(plan.digest, initial.digest)
  assert.throws(() => cli(...args, "--expect", initial.digest), /differ from preview/)
  cli("login", "cancel", "ada", b.nonce)
  assert.throws(() => preview(second), /Stale/)
  const c = invite()
  assert.throws(() => preview({ ...second, invitation: c }), /signature/)
  const signed = acceptLogin(c, key)
  const current = preview(signed)
  assert.throws(() => cli(...args), /Usage/)
  assert.deepEqual(show(), first)
  cli(...args, "--expect", current.digest)
  assert.throws(() => cli(...args, "--expect", current.digest), /Stale/)
  const installed = show()
  assert.deepEqual(installed.record.enrollment, signed)
  assert.equal(installed.record.roster.observed, first.record.roster.observed)
  assert.throws(() => invite(), /unused login key/)
  member.logins = installed.record.roster.members[0].logins
  const next = join(dir, "replacement")
  newPublicKey(next)
  const pending = acceptLogin(invite("ada", next), next)
  preview(pending)
  const digest = offline("backup", archive)
  env.DANUBE_STATE = restored
  const firstRecovery = JSON.parse(offline("restore", archive, digest))
  assert.equal(show().record.installation.id, site)
  assert.equal(existsSync(join(restored, "locks/login-ada")), false)
  assert.throws(() => preview(pending), /suspended/)
  assert.throws(() => observe("resume", show().suspension), /Retire restored login keys/)
  member.logins[0].state = "retired"
  observe("resume", show().suspension)
  assert.throws(() => preview(pending), /Stale/)
  enroll(json, member, next)
  assert.deepEqual(
    member.logins.map((entry) => entry.state),
    ["retired", "active"],
  )
  offline("audit")

  // An archive made after re-enrollment still cannot transfer authority
  // to a second recovery of this installation.
  const later = join(home, "later")
  const pin = offline("backup", later)
  const twice = join(home, "twice")
  mkdirSync(twice, { mode: 0o700 })
  env.DANUBE_STATE = twice
  const secondRecovery = JSON.parse(offline("restore", later, pin))
  assert.notEqual(firstRecovery.generation, secondRecovery.generation)
  assert.equal(show().record.generation, firstRecovery.generation)
  assert.equal(show().record.installation.id, site)
  assert.throws(() => observe("resume", show().suspension), /Retire restored login keys/)
  member.logins.at(-1).state = "retired"
  const resumed = observe("resume", show().suspension)
  assert.equal(resumed.record.generation, secondRecovery.generation)
  assert.throws(() => invite("ada", next), /unused login key/)
  const latest = join(dir, "latest")
  newPublicKey(latest)
  const renewed = enroll(json, member, latest)
  assert.equal(renewed.plan.impact.invitation.generation, secondRecovery.generation)
  offline("audit")

  // Use real, valid membership entries to leave less than one key of
  // headroom. Rollover must also work before the eight-key boundary.
  const full = structuredClone(members)
  const directory = { observed: new Date().toISOString(), members: full }
  const size = () => JSON.stringify(directory).length
  while (size() < 32700) {
    const id = `reader-${full.length}`
    const entry = readerAccount(id, join(dir, id))
    full.push(entry)
    if (size() > 32768) {
      full.pop()
      break
    }
    entry.teams = []
    for (let i = 0; i < 16 && size() < 32700; i++) {
      entry.teams.push(`team-${i}`.padEnd(Math.min(96, 32765 - size()), "a"))
    }
  }
  assert.ok(size() > 32675 && size() <= 32768)
  writeFileSync(input, JSON.stringify(directory))
  const packed = json("roster", "set", renewed.revision, input)
  assert.equal(packed.record.retired_logins, undefined)
  const retired = full[0].logins.map((entry) => entry.key)
  const replacement = join(dir, "after-rollover")
  newPublicKey(replacement)
  const compact = enroll(json, full[0], replacement)
  assert.deepEqual(compact.plan.impact.retired_logins, retired)
  assert.deepEqual(show().record.retired_logins, retired)
  assert.equal(full[0].logins.length, 1)
  assert.throws(() => invite("ada", key), /unused login key/)
  const reused = { id: "another", active: true, kind: "service", key: retired[0] }
  assert.throws(() => observe("set", compact.revision, [...full, reused]), /Invalid, stale/)
  assert.equal(show().revision, compact.revision)
  offline("audit")
  env.DANUBE_STATE = restored

  // Even when the roster contents and pointer agree, a substituted proof
  // must fail verification against the actual invitation.
  const record = show().record
  record.enrollment.signature = accepted.signature
  const raw = JSON.stringify(record)
  const revision = createHash("sha256").update(raw).digest("hex")
  writeFileSync(join(restored, "objects", revision), raw)
  const head = join(restored, "roster.json")
  writeFileSync(head, JSON.stringify({ ...JSON.parse(readFileSync(head)), revision }))
  assert.throws(() => offline("audit"), /Invalid login enrollment signature/)
  console.log(
    "Passed: closed login enrollment, identity binding, cancellation, reissue, preview, rotation, suspended restore and proof audit",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
