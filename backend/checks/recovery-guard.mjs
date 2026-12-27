import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { enroll, newPublicKey, readerAccount } from "./login-keys.mjs"
import { pinHistory } from "./history-pin.mjs"
import { membershipOwners } from "./membership-owners.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-guard-"))
const state = join(home, "state")
const archive = join(home, "archive")
const env = { HOME: home, PATH: "/usr/bin", DANUBE_BACKEND: root, DANUBE_STATE: state }
const call = (name, args, offline = false) =>
  execFileSync(join(root, name), args, {
    cwd: offline ? home : env.DANUBE_STATE,
    env: offline ? { PATH: "/usr/bin", HOME: home, DANUBE_PORT: "auto" } : env,
    encoding: "utf8",
    stdio: "pipe",
    timeout: 15000,
  }).trim()
const cli = (...args) => call("danube", args)
const json = (...args) => JSON.parse(cli(...args))
const controller = (...args) => call("danube-controller", args)
const roster = join(home, "directory.json")
const file = join(home, "request.json")
const paths = ["first", "second"].map((id) => join(home, id))
const signatures = paths.map((p) => p + ".json")
const write = (path, body) => writeFileSync(path, JSON.stringify(body))
const show = () => json("roster", "show")
const apply = ["recovery", "apply", file, ...signatures]
const preview = () => json(...apply, "--plan")
const install = (plan) => json(...apply, "--expect", plan.digest)
const request = (previous, ...rest) => json("recovery", "request", previous, roster, "maintenance", ...rest)
const sign = (q, index, key = paths[index], site = q.request.installation.id) => {
  write(file, q)
  const args = ["recovery", "sign", site, index ? "ben" : "ada", file]
  const signer = (...flags) => JSON.parse(call("danube", [...args, ...flags], true))
  const plan = signer("--plan")
  assert.deepEqual(plan.proposal, q)
  assert.throws(() => signer("--expect", "0".repeat(64), "--key", key), /differs from preview/)
  const result = signer("--expect", plan.digest, "--key", key)
  write(signatures[index], result)
  return result
}
const pair = (q) => [sign(q, 0), sign(q, 1)]
const validator = { registration: "checks", activation: "a".repeat(64) }
const check = { ...validator, commit: "b".repeat(40) }
const check_readers = [{ validator, subject: { kind: "member", id: "reader" } }]
// Challenges deliberately don't disclose whether the requested registration
// exists. They still require an intact, active directory.
async function liveHistory(pointer, altered, good, marker, setup) {
  const child = spawn(join(root, "danube-controller"), ["serve"], {
    env,
    cwd: env.DANUBE_STATE,
    stdio: ["ignore", "pipe", "inherit"],
  })
  try {
    const [base] = await once(createInterface({ input: child.stdout }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    const challenge = async (expected) => {
      const reply = await fetch(`${base}/checks/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json", connection: "close" },
        body: JSON.stringify({ person: "reader", check }),
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(reply.status, expected)
      await reply.body?.cancel()
    }
    await challenge(200)
    write(pointer, altered)
    await challenge(401)
    writeFileSync(pointer, good)
    writeFileSync(marker, "1")
    await challenge(401)
    writeFileSync(marker, `setup:${setup}`)
    await challenge(401)
    writeFileSync(marker, setup)
    await challenge(200)
  } finally {
    if (child.exitCode === null && !child.signalCode) {
      const done = once(child, "exit")
      child.kill("SIGKILL")
      await done
    }
  }
}
try {
  mkdirSync(state, { mode: 0o700 })
  controller("bootstrap")
  const keys = paths.map(newPublicKey)
  const reader = join(home, "login")
  const member = readerAccount("reader", reader)
  const observe = (who = member) =>
    write(roster, { observed: new Date().toISOString(), members: [who], check_readers })
  observe()
  const setup = ["ada", paths[0] + ".pub", "ben", paths[1] + ".pub"]
  for (const bad of [setup.with(2, "ada"), setup.with(3, setup[1]), setup.with(0, "reader")]) {
    assert.throws(() => request("new", ...bad), /independent custodians/)
  }
  const a = request("new", ...setup)
  assert.throws(() => cli("roster", "set", "new", roster), /pending recovery setup/)
  assert.throws(() => sign(a, 0, paths[1]), /Expected custodian key/)
  assert.throws(() => sign(a, 0, paths[0], "0".repeat(64)), /Unexpected installation/)
  const edited = structuredClone(a)
  edited.roster.members[0].teams = ["qa"]
  assert.throws(() => sign(edited, 1), /Changed roster/)
  pair(a)
  const stale = preview()
  const b = request("new", ...setup)
  assert.notEqual(a.request.nonce, b.request.nonce)
  assert.throws(() => install(stale), /Stale recovery/)
  assert.throws(() => cli("recovery", "cancel", a.request.nonce), /Stale/)
  cli("recovery", "cancel", b.request.nonce)
  pair(b)
  assert.throws(() => preview(), /Stale recovery/)
  const setupRequest = request("new", ...setup)
  const [first, second] = pair(setupRequest)
  write(signatures[1], { ...second, signature: first.signature })
  assert.throws(() => preview(), /Invalid recovery signature/)
  write(signatures[1], second)
  const plan = preview()
  assert.deepEqual(plan.impact.recovery, setupRequest.request)
  assert.throws(() => install(stale), /differ from preview/)
  const installed = install(plan)
  assert.equal(readFileSync(join(state, "roster.required"), "utf8"), installed.revision)
  assert.throws(() => install(plan), /already active/)
  assert.throws(() => request("new", ...setup), /already active/)
  assert.deepEqual(show(), installed)
  assert.deepEqual(installed.record.guard, setupRequest.request.guard)
  assert.deepEqual(installed.record.roster.members, [member])
  const site = setupRequest.request.installation.id
  const repair = (id = site) => json("recovery", "suspend-setup", id)
  assert.throws(() => repair(), /No interrupted/)
  // Model both interruption points using the exact signed objects and
  // staging marker. A normal pin alone must never recreate a lost head.
  for (const stage of ["marker", "pointer", "suspended"]) {
    const dir = join(home, stage)
    cpSync(state, dir, { recursive: true })
    env.DANUBE_STATE = dir
    const pointer = join(dir, "roster.json")
    const marker = join(dir, "roster.required")
    if (stage === "marker") {
      rmSync(pointer)
      assert.throws(() => repair(), /No interrupted/)
      assert.throws(() => cli("roster", "set", "new", roster), /Missing roster pointer/)
      const bad = structuredClone(installed.record)
      bad.unlock.second = first.signature + "\n"
      const raw = JSON.stringify(bad)
      const digest = createHash("sha256").update(raw).digest("hex")
      writeFileSync(join(dir, "objects", digest), raw)
      writeFileSync(marker, `setup:${digest}`)
      assert.throws(() => repair(), /Invalid interrupted setup evidence/)
    }
    writeFileSync(marker, `setup:${installed.revision}`)
    assert.throws(show, /Interrupted guarded setup/)
    assert.throws(() => controller("audit"), /Missing roster pointer|Invalid directory setup pin/)
    assert.throws(() => repair("0".repeat(64)), /identity/)
    let suspended
    if (stage === "suspended") suspended = json("roster", "suspend", installed.revision).suspension
    const held = repair()
    assert.ok(held.suspended && held.suspension)
    if (suspended) assert.equal(held.suspension, suspended)
    assert.equal(held.revision, installed.revision)
    assert.equal(readFileSync(marker, "utf8"), installed.revision)
    assert.deepEqual(show(), held)
    assert.throws(() => repair(), /No interrupted/)
    assert.throws(() => cli("roster", "resume", held.suspension, roster), /both custodians/)
    assert.throws(() => install(plan), /Stale recovery/)
    controller("audit")
    env.DANUBE_STATE = state
  }
  env.DANUBE_STATE = join(home, "marker")
  observe()
  pair(request(show().suspension))
  assert.equal(install(preview()).suspended, false)
  controller("audit")
  env.DANUBE_STATE = state
  assert.throws(() => cli("login", "invite", member.id, paths[0] + ".pub"), /unused login key/)
  const reserved = []
  for (let i = 0; i < 8; i++) {
    const path = join(home, `prior-${i}`)
    reserved.push(newPublicKey(path))
    enroll(json, member, path)
  }
  enroll(json, member, reader)
  const active = show()
  assert.deepEqual(active.record.retired_logins, reserved)
  assert.equal(member.logins.length, 1)
  assert.deepEqual(active.record.guard, installed.record.guard)
  writeFileSync(join(state, "roster.required"), `setup:${installed.revision}`)
  assert.throws(() => repair(), /Inconsistent interrupted setup pointer/)
  writeFileSync(join(state, "roster.required"), installed.revision)
  observe({ ...member, logins: [{ state: "active", key: keys[1] }] })
  assert.throws(() => cli("roster", "set", active.revision, roster), /stable roster identities/)
  observe()
  const updated = json("roster", "set", active.revision, roster)
  assert.deepEqual(updated.record.guard, installed.record.guard)
  const activeHead = readFileSync(join(state, "roster.json"))
  const suspended = json("roster", "suspend", updated.revision)
  const pausedHead = readFileSync(join(state, "roster.json"))
  const pin = pinHistory(home, "paused", controller)
  assert.equal(pin.data.suspended, true)
  assert.equal(pin.data.runs, 0)
  assert.ok(!JSON.stringify(pin.data).includes(suspended.suspension))
  writeFileSync(join(state, "roster.json"), activeHead)
  controller("audit")
  assert.throws(() => controller("audit", "--history", ...pin.args), /History divergence/)
  writeFileSync(join(state, "roster.json"), pausedHead)
  observe()
  assert.throws(() => cli("roster", "resume", suspended.suspension, roster), /both custodians/)
  const unlock = request(suspended.suspension)
  assert.equal(unlock.request.previous, updated.revision)
  assert.equal(unlock.request.installation.id, installed.record.installation.id)
  const replies = pair(unlock)
  const resume = preview()
  const digest = controller("backup", archive)
  const reopened = install(resume)
  assert.equal(reopened.suspended, false)
  assert.equal(reopened.record.reset, true)
  assert.equal(JSON.parse(controller("audit", "--history", ...pin.args)).suspended, false)
  assert.throws(() => install(resume), /already active/)
  controller("audit")
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  env.DANUBE_STATE = restored
  const recovery = JSON.parse(controller("restore", archive, digest, "--history", ...pin.args))
  assert.equal(recovery.history, pin.args[1])
  assert.throws(() => repair(), /after restore/)
  const marker = join(restored, "roster.required")
  assert.equal(readFileSync(marker, "utf8"), installed.revision)
  assert.throws(() => install(resume), /Cannot read bounded file/)
  const held = show()
  assert.equal(held.suspended, true)
  assert.notEqual(held.suspension, suspended.suspension)
  assert.equal(JSON.parse(controller("audit", "--history", ...pin.args)).suspended, true)
  assert.throws(() => request(suspended.suspension), /Stale/)
  observe()
  pair(request(held.suspension))
  assert.throws(() => preview(), /Invalid recovery membership/)
  member.logins[0].state = "retired"
  observe()
  const fresh = request(held.suspension)
  assert.equal(fresh.request.generation, recovery.generation)
  const signed = pair(fresh)
  write(signatures[1], { ...signed[1], signature: replies[1].signature })
  assert.throws(() => preview(), /Invalid recovery signature/)
  write(signatures[1], signed[1])
  const current = install(preview())
  assert.equal(current.record.generation, recovery.generation)
  assert.deepEqual(current.record.guard, installed.record.guard)
  assert.deepEqual(current.record.retired_logins, reserved)
  assert.throws(() => cli("login", "invite", member.id, join(home, "prior-0.pub")), /unused login key/)
  observe()
  const later = json("roster", "set", current.revision, roster)
  assert.equal(JSON.parse(controller("audit", "--history", ...pin.args)).roster, later.revision)
  controller("audit")
  const altered = structuredClone(current.record)
  altered.unlock.first = first.signature
  const store = (record) => {
    const raw = JSON.stringify(record)
    const revision = createHash("sha256").update(raw).digest("hex")
    writeFileSync(join(restored, "objects", revision), raw, { mode: 0o600 })
    return revision
  }
  const revision = store({ ...later.record, previous: store(altered) })
  const pointer = join(restored, "roster.json")
  const original = readFileSync(pointer)
  const changed = { ...JSON.parse(original), revision }
  write(pointer, changed)
  assert.throws(show, /Invalid directory recovery history/)
  assert.throws(() => controller("audit"), /Invalid directory recovery signatures/)
  const emergency = json("roster", "suspend", revision)
  assert.equal(emergency.suspended, true)
  assert.throws(() => request(emergency.suspension), /Invalid directory recovery history/)
  writeFileSync(pointer, original)
  writeFileSync(marker, "1")
  assert.throws(show, /Invalid directory recovery history/)
  assert.throws(() => controller("audit"), /Invalid directory setup pin/)
  writeFileSync(marker, installed.revision)
  await liveHistory(pointer, changed, original, marker, installed.revision)
  controller("audit")
  console.log(
    "Passed: independent recovery custodians, setup, suspension, reissue, restore and signature replay",
  )
  await membershipOwners({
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
  })
} finally {
  rmSync(home, { recursive: true, force: true })
}
