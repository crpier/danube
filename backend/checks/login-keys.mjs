import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

export function newPublicKey(path) {
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path])
  return readFileSync(`${path}.pub`, "utf8").split(" ")[1]
}

// Keep signing and interactive credentials separate, including in the
// public GitHub and merge queue fixtures.
export function readerAccount(id, path) {
  newPublicKey(path)
  return {
    id,
    kind: "person",
    active: true,
    key: newPublicKey(`${path}-signing`),
  }
}

// Only the recipient sees the private file. No controller state or live
// service is available to the acceptance command.
export function acceptLogin(offer, path, installation = offer.installation.id, id = offer.person.name) {
  const file = `${path}.invitation.json`
  writeFileSync(file, JSON.stringify(offer))
  const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
  const args = ["login", "accept", installation, id, file, "--key", path]
  return JSON.parse(
    execFileSync(join(root, "danube"), args, {
      env: { HOME: dirname(path), PATH: "/usr/bin", DANUBE_PORT: "auto" },
      cwd: dirname(path),
      encoding: "utf8",
      stdio: "pipe",
      timeout: 10000,
    }),
  )
}

export function enroll(json, member, path) {
  const before = json("roster", "show")
  const offer = json("login", "invite", member.id, `${path}.pub`)
  assert.equal(offer.roster, before.revision)
  assert.equal(offer.generation, before.record.generation)
  assert.deepEqual(offer.installation, before.record.installation)
  const proof = acceptLogin(offer, path, before.record.installation.id, member.id)
  const file = `${path}.acceptance.json`
  writeFileSync(file, JSON.stringify(proof))
  const args = ["login", "enroll", member.id, file]
  const plan = json(...args, "--plan")
  assert.deepEqual(plan.impact.invitation, offer)
  assert.deepEqual(json("roster", "show"), before)
  const { record, revision } = json(...args, "--expect", plan.digest)
  assert.deepEqual(record.enrollment, proof)
  assert.equal(record.roster.observed, before.record.roster.observed)
  assert.equal(record.previous, before.revision)
  assert.deepEqual(record.installation, before.record.installation)
  member.logins = record.roster.members.find((m) => m.id === member.id).logins
  assert.deepEqual(member.logins.at(-1), { key: offer.key, state: "active" })
  return { plan, revision }
}

// Exercise the real roster writer after restoring a pre-revocation
// archive. Keep the person's signing identity and team membership fixed.
export async function rotateLogin({ json, file, rule, login, path, signing, proof, request, expected }) {
  const { revision, record } = json("roster", "show")
  const { members } = record.roster
  const person = members.find((m) => m.id === login.person)
  const { check } = login
  const before = await request("sign-in", await proof(login, path))
  const pending = await proof(login, path)
  const change = (prior) => {
    writeFileSync(
      file,
      JSON.stringify({ members, observed: new Date().toISOString(), check_readers: [rule] }),
    )
    const args = ["roster", "set", prior, file]
    const plan = json(...args, "--plan")
    return { plan, apply: () => json(...args, "--expect", plan.digest).revision }
  }
  const prefix = person.logins.slice(0, -1)
  const old = person.logins.at(-1)
  old.state = "retired"
  const removal = change(revision)
  assert.deepEqual(removal.plan.impact.removed.check_readers, [{ rule, members: [login.person] }])
  const retired = removal.apply()
  await request("verdict", check, 401, before)
  await request("sign-in", pending, 401)
  for (const key of [path, signing]) await request("sign-in", await proof(login, key), 401)

  const next = `${path}-replacement`
  const fresh = { key: newPublicKey(next), state: "active" }
  for (const keys of [
    [],
    [fresh],
    [{ ...old, state: "active" }],
    [old, { ...old, state: "active" }],
    [old, { key: person.key, state: "active" }],
    [old, { key: members[0].logins[0].key, state: "active" }],
    [old, fresh, { key: newPublicKey(`${path}-extra`), state: "active" }],
  ]) {
    person.logins = [...prefix, ...keys]
    assert.throws(() => change(retired), /stable roster|Invalid, stale/)
    assert.equal(json("roster", "show").revision, retired)
  }
  person.logins = [...prefix, old]
  const rotation = enroll(json, person, next)
  assert.deepEqual(rotation.plan.impact.added.check_readers, [{ rule, members: [login.person] }])
  await request("sign-in", await proof(login, path), 401)
  const session = await request("sign-in", await proof(login, next))
  assert.deepEqual(await request("verdict", check, 200, session), expected)
  return session
}
