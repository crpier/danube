// Start with an actual offline restore: no live worker approvals, controller
// key or guest policy survives it. Re-enroll the connected test worker and
// use only artifacts built under the new generation.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { copyFileSync, cpSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { linkedProgram } from "./guest-linked-program.mjs"

export async function linkedGuest({ driver, home, archive, saved, pin, image, oldRun, pack }) {
  const root = driver.DANUBE_BACKEND
  const state = join(home, "guest-controller")
  const worker = join(home, "guest-worker")
  const cwd = join(home, "guest-project")
  const bundle = join(home, "guest-source")
  const env = {
    ...driver,
    DANUBE_STATE: state,
    DANUBE_LINK_DIR: undefined,
    DANUBE_VM_PREFIX: process.env.DANUBE_VM_PREFIX,
  }
  const call = (bin, args, input, dir = cwd, settings = env) =>
    execFileSync(bin, args, {
      cwd: dir,
      env: settings,
      encoding: "utf8",
      stdio: "pipe",
      input,
      timeout: 60000,
    })
  const ctl = (args, input) => call(join(root, "danube-controller"), args, input, state)
  const cli = (...args) => call(join(root, "danube"), args)
  const json = (...args) => JSON.parse(cli(...args))
  const guest = (...args) => json("guest", ...args)
  const linked = (...args) =>
    call(join(root, "danube"), args, undefined, cwd, { ...env, DANUBE_LINK_DIR: driver.DANUBE_LINK_DIR })
  const reserve = (id) =>
    JSON.parse(ctl(["stdio"], JSON.stringify({ Probe: { 0: { kind: "reserve", id } } })))
  const at = (delta) =>
    new Date(Math.floor(Date.now() / 1000 + delta) * 1000).toISOString().replace(".000Z", "Z")
  const write = (file, o) => writeFileSync(file, JSON.stringify(o) + "\n")
  mkdirSync(state, { mode: 0o700 })
  cpSync(join(root, "checks/repository"), cwd, { recursive: true })
  cpSync(process.env.DANUBE_GUEST_BUNDLE, bundle, { recursive: true })
  call("/usr/bin/git", ["init", "-q"])
  const { generation } = JSON.parse(ctl(["restore", archive, saved]))
  const enroll = (revision) => {
    linked("workers", "invite", generation, String(revision), pin, image)
    linked("workers", "allow", generation, String(revision + 1), pin, image)
  }
  for (const file of ["launch-key", "launch-key.pub"])
    copyFileSync(join(driver.DANUBE_STATE, file), join(state, file))
  enroll(0)
  const build = JSON.parse(linked(...pack)).run
  linked("supervise", "--once")
  const result = json("status", build)
  assert.equal(result.conclusion, "succeeded")
  const {
    attempt,
    artifact: { digest },
  } = result.jobs[0]
  const key = (name) => call("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", name])
  const publisher = join(home, "guest-publisher")
  key(publisher)
  guest("init", worker, publisher + ".pub")
  key(join(worker, "observer"))
  copyFileSync(join(worker, "observer.pub"), join(state, "guest-observer.pub"))
  copyFileSync(publisher + ".pub", join(state, "guest-publisher.pub"))
  const manifest = cli("guest", "manifest", bundle, "1", at(-60), at(3600))
  const signature = call(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-guest-bundle-v1", "-f", publisher],
    manifest,
  )
  for (const file of [join(bundle, "manifest.json"), join(state, "guest-profile.json")]) {
    writeFileSync(file, manifest)
    writeFileSync(file + ".sig", signature)
  }
  guest("install", worker, "0", bundle)
  const propose = (run, ...flags) =>
    guest("propose", worker, "1", "--sqlite", run, "pack", digest, ...flags)
  assert.throws(() => propose(build), /direct local/)
  assert.throws(() => propose(build, "--from-link", "a".repeat(64)), /linked/)
  assert.throws(() => propose(oldRun, "--from-link", pin), /current/)
  const id = propose(build, "--from-link", pin)
  assert.deepEqual(id.linked_source, { pin, approval: 2 })
  const grant = join(state, "guest-sqlite.json")
  const stripped = { ...id, linked_source: undefined }
  write(grant, stripped)
  assert.equal(reserve(stripped), "Conflict")
  const archived = json("status", oldRun)
  const old = {
    ...id,
    input: { ...id.input, run: oldRun, source: archived.source, attempt: archived.jobs[0].attempt },
  }
  assert.deepEqual(archived.jobs[0].artifact, id.input.artifact)
  write(grant, old)
  assert.equal(reserve(old), "Conflict")
  assert.throws(() => reserve({ ...id, service: undefined }), /Invalid local controller request/)
  write(grant, id)
  const db = new DatabaseSync(join(state, "danube.db"))
  const proof = db.prepare("SELECT proof FROM reservations WHERE attempt=?").get(attempt).proof
  const setProof = db.prepare("UPDATE reservations SET proof=? WHERE attempt=?")
  const damaged = (check) => {
    setProof.run(signature, attempt)
    try {
      check()
    } finally {
      setProof.run(proof, attempt)
    }
  }
  damaged(() => {
    assert.throws(() => propose(build, "--from-link", pin), /producer evidence/)
    assert.equal(reserve(id), "Conflict")
    assert.equal(guest("inspect"), null)
  })
  const q = guest("probe", worker, "1", "--sqlite", grant)
  assert.ok(q.accepted && q.retired)
  const route = guest("allow", id.domain, generation, "2")
  assert.deepEqual(route.guest.linked_source, id.linked_source)
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.sqlite_check("lookup","Database",ci.imported("probe"))
    plan.stages.push(ci.Stage { label:"Check", tasks:[task] })
}`,
  )
  const enqueue = () =>
    json("check", "--import", "probe", build, "pack", digest, "--guest", route.pin, "--enqueue").run
  damaged(() => assert.throws(enqueue, /409/))
  const ok = enqueue()
  const pending = enqueue()
  const states = () =>
    json("queue")
      .ready.filter((item) => item.worker === route.pin)
      .map((item) => item.state)
  assert.deepEqual(states(), ["ready", "ready"])
  const job = guest("grant", ok)
  assert.deepEqual(job.linked_source, id.linked_source)
  const path = join(state, "guest-job.json")
  write(path, job)
  damaged(() => {
    assert.equal(reserve(job), "Conflict")
    assert.deepEqual(states(), ["imports_blocked", "imports_blocked"])
    assert.equal(json("status", ok).jobs[0].state, "imports_blocked")
    assert.throws(() => guest("batch", "60", "--ready", route.pin, "1"), /No ready/)
  })
  assert.deepEqual(states(), ["ready", "ready"])
  // The slot belongs to a real preparation. Replace the producer proof
  // after reservation and keep it damaged through the handoff decision.
  const boot = spawn(join(root, "danube"), ["guest", "probe", worker, "1", "--job", path], {
    cwd,
    env,
    stdio: ["ignore", "ignore", "pipe"],
  })
  const stopped = once(boot, "exit")
  try {
    const [line] = await once(createInterface({ input: boot.stderr }), "line", {
      signal: AbortSignal.timeout(8000),
    })
    assert.equal(line, `Guest reserved: ${job.domain}`)
    boot.kill("SIGSTOP")
    setProof.run(signature, attempt)
    assert.equal(json("status", ok).jobs[0].state, "preparing")
    assert.deepEqual(states(), ["preparing", "capacity"])
    assert.equal(reserve(job).Probe[0].fresh, false)
    boot.kill("SIGCONT")
    assert.equal((await stopped)[0], 2)
  } finally {
    setProof.run(proof, attempt)
    if (boot.exitCode === null && !boot.signalCode) boot.kill("SIGKILL")
  }
  const closed = guest("recover", worker, job.domain)
  assert.ok(closed.retired && !closed.attempt && !closed.accepted)
  assert.equal(json("status", ok).revision, 1)
  const { boot_failures } = json("workers", "budget", route.pin)
  assert.equal(boot_failures.failures, 1)
  await delay(Math.max(0, Date.parse(boot_failures.retry_at) - Date.now() + 10))
  const retry = guest("grant", ok)
  assert.notEqual(retry.domain, job.domain)
  write(path, retry)
  const observed = guest("probe", worker, "1", "--job", path)
  assert.ok(observed.retired && observed.accepted)
  assert.equal(cli("logs", observed.attempt), "sqlite verified\n")
  const submission = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(pending).command,
  )
  const commit = (cmd) => JSON.parse(ctl(["stdio"], JSON.stringify({ Commit: { 0: cmd } })))
  const unused = guest("grant", pending)
  write(path, unused)
  db.close()
  json("workers", "withdraw", generation, "3", pin)
  for (const reissued of [false, true]) {
    if (reissued) enroll(4)
    assert.equal(reserve(unused), "Conflict")
    assert.equal(commit(submission).Replayed[0].run, pending)
    assert.equal(commit({ ...submission, key: "after-withdrawal" }), "Conflict")
    assert.throws(enqueue, /withdrawn/)
    assert.throws(() => guest("grant", pending))
    assert.equal(json("status", pending).revision, 1)
    assert.equal(json("status", pending).jobs[0].state, "imports_blocked")
  }
  assert.throws(() => propose(build, "--from-link", pin), /producer evidence/)
  const changed = { ...id, domain: randomUUID(), linked_source: { pin, approval: 6 } }
  write(grant, changed)
  assert.equal(reserve(changed), "Conflict")
  cli("cancel", pending)
  json("workers", "withdraw", generation, "6", route.pin)
  await linkedProgram({
    root,
    home,
    cwd,
    state,
    worker,
    env,
    pin,
    publisher,
    generation,
    call,
    cli,
    json,
    guest,
    linked,
    reserve,
    at,
    write,
    enroll,
  })
  ctl(["audit"])
  const archive2 = join(home, "guest-archive")
  const restored = join(home, "guest-restored")
  mkdirSync(restored, { mode: 0o700 })
  call(
    join(root, "danube-controller"),
    ["restore", archive2, ctl(["backup", archive2]).trim()],
    undefined,
    restored,
  )
  call(join(root, "danube-controller"), ["audit"], undefined, restored)
  console.log(
    "Passed: restored controller, fresh signed SSH build, separate SQLite grant, retirement verification and permanent withdrawal fence",
  )
}
