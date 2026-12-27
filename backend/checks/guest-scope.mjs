// Real systemd scopes. Only run with a freshly assembled disposable bundle.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { jobs } from "./guest-jobs.mjs"
import { guestHistory } from "./guest-history.mjs"
import { pinHistory } from "./history-pin.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-scopes-"))
const state = join(home, "state")
const worker = join(home, "worker")
const source = join(home, "source")
const cli = join(root, "danube")
const ctl = join(root, "danube-controller")
const env = { HOME: home, TMPDIR: home, PATH: "/usr/bin", DANUBE_STATE: state, DANUBE_BACKEND: root }
if (process.env.DANUBE_VM_PREFIX) env.DANUBE_VM_PREFIX = process.env.DANUBE_VM_PREFIX
const run = (bin, args, input) =>
  execFileSync(bin, args, {
    cwd: bin === ctl ? state : home,
    env,
    timeout: 40000,
    encoding: "utf8",
    stdio: "pipe",
    input,
  })
const guest = (...args) => JSON.parse(run(cli, ["guest", ...args]))
const key = (name) => run("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", name])
const hash = (s) => createHash("sha256").update(s).digest("hex")
const at = (delta) =>
  new Date(Math.floor(Date.now() / 1000 + delta) * 1000).toISOString().replace(".000Z", "Z")
const slice = execFileSync(
  "systemctl",
  ["--user", "show", "--property=ControlGroup", "--value", "app.slice"],
  {
    encoding: "utf8",
  },
).trim()
const group = (domain) => `/sys/fs/cgroup${slice}/danube-probe-${domain}.scope`
const observer = join(worker, "observer")
const host = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
let server
let child
let smokeEvidence
let jobEvidence
try {
  const [bundle, fixture] = process.argv.slice(2)
  cpSync(bundle, source, { recursive: true })
  if (fixture) cpSync(fixture, state, { recursive: true })
  else {
    mkdirSync(state, { mode: 0o700 })
    run(ctl, ["bootstrap"])
  }
  const { generation } = JSON.parse(run(cli, ["workers", "restrict"]))
  key("publisher")
  guest("init", worker, join(home, "publisher.pub"))
  key(observer)
  const raw = run(cli, ["guest", "manifest", source, "1", at(-60), at(3600)])
  const signature = run(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-guest-bundle-v1", "-f", "publisher"],
    raw,
  )
  for (const file of [join(source, "manifest.json"), join(state, "guest-profile.json")]) {
    writeFileSync(file, raw)
    writeFileSync(file + ".sig", signature)
  }
  copyFileSync(join(home, "publisher.pub"), join(state, "guest-publisher.pub"))
  copyFileSync(observer + ".pub", join(state, "guest-observer.pub"))
  const scope = {
    host_boot: host,
    observer: readFileSync(observer + ".pub", "utf8").split(" ")[1],
    revision: 1,
  }
  guest("install", worker, "0", source)
  assert.throws(() => guest("probe", worker, "0"), /current approved/)
  assert.equal(guest("inspect"), null)
  const first = guest("probe", worker, "1")
  assert.deepEqual(first.id.scope, scope)
  assert.equal(first.digest, hash(hash(first.attempt)))
  assert.ok(first.retired && first.accepted)
  assert.ok(first.usage.cpu_us > 0 && first.usage.peak_bytes > 0 && first.usage.peak_tasks > 1)
  assert.deepEqual(guest("inspect", first.id.domain), first)
  assert.deepEqual(guest("recover", worker, first.id.domain), first)
  assert.ok(!existsSync(group(first.id.domain)))
  const offline = (...args) => run(ctl, args)
  const initial = pinHistory(home, "first-guest", offline)
  assert.equal(initial.data.guests.seq, 1)
  console.log("Scoped guest: observed and signed one boot", first.usage)

  server = spawn(ctl, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  const [base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  assert.equal(guest("inspect"), null)
  // Withhold the cleanup key pin after handoff. Even an accepted
  // result and an empty cgroup cannot give the slot back on their own.
  child = spawn(cli, ["guest", "probe", worker, "1"], { env, cwd: home, stdio: ["ignore", "pipe", "pipe"] })
  const interrupted = once(child, "exit")
  const [reservation] = await once(createInterface({ input: child.stderr }), "line", {
    signal: AbortSignal.timeout(8000),
  })
  const started = reservation.match(/^Guest reserved: ([a-f0-9-]{36})$/)?.[1]
  assert.ok(started, reservation)
  const handed = Date.now() + 7000
  while (!JSON.parse(readFileSync(join(worker, `probe-${started}.json`))).journal.attempt) {
    assert.ok(Date.now() < handed, "No scoped assignment")
    await delay(5)
  }
  renameSync(observer + ".pub", observer + ".offline")
  const [code] = await interrupted
  assert.equal(code, 2)
  const accepted = guest("inspect")
  assert.ok(accepted.accepted && accepted.attempt && accepted.usage)
  assert.equal(accepted.retired, "")
  assert.ok(!existsSync(group(accepted.id.domain)))
  assert.throws(() => guest("cancel", accepted.id.domain), /no longer preparing/)
  assert.equal(guest("status", worker).held, accepted.id.domain)
  assert.deepEqual(guest("recover", worker, first.id.domain), first)
  assert.equal(guest("status", worker).held, accepted.id.domain)
  assert.throws(() => guest("probe", worker, "1"), /Recover held guest/)
  assert.throws(() => guest("install", worker, "1", source), /Recover held guest/)
  assert.throws(() => guest("recover", worker, accepted.id.domain), /Observer key changed/)
  renameSync(observer + ".offline", observer + ".pub")
  const evidence = join(worker, `probe-${accepted.id.domain}.json`)
  const original = readFileSync(evidence)
  const modified = JSON.parse(original)
  modified.journal.result.usage.cpu_us += 1
  modified.checksum = hash(JSON.stringify(modified.journal))
  writeFileSync(evidence, JSON.stringify(modified))
  assert.throws(() => guest("recover", worker, accepted.id.domain), /differs from controller/)
  assert.deepEqual(guest("inspect"), accepted)
  writeFileSync(evidence, original)
  const policyFile = join(worker, "guest.json")
  const occupied = readFileSync(policyFile)
  const recovered = guest("recover", worker, accepted.id.domain)
  assert.ok(recovered.retired)
  assert.deepEqual(recovered, { ...accepted, retired: recovered.retired })
  assert.equal(guest("status", worker).held, undefined)
  // Model an interruption after the controller receipt but before the
  // durable local release. Only an exact replay may clear the marker.
  writeFileSync(policyFile, occupied)
  assert.throws(() => guest("probe", worker, "1"), /Recover held guest/)
  assert.deepEqual(guest("recover", worker, accepted.id.domain), recovered)
  assert.equal(guest("status", worker).held, undefined)
  console.log(
    "Scoped guest: missing cleanup pin preserved the accepted result and refused changed accounting",
  )
  // Kill only the new test scope. The outer observer must still be able
  // to reconcile either phase and must never manufacture a usage sample.
  for (const assigned of [false, true]) {
    child = spawn(cli, ["guest", "probe", worker, "1"], {
      env,
      cwd: home,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const finished = once(child, "exit")
    const [notice] = await once(createInterface({ input: child.stderr }), "line", {
      signal: AbortSignal.timeout(8000),
    })
    const id = notice.match(/^Guest reserved: ([a-f0-9-]{36})$/)?.[1]
    assert.ok(id, notice)
    const journal = join(worker, `probe-${id}.json`)
    const until = Date.now() + 6000
    for (;;) {
      const current = JSON.parse(readFileSync(journal)).journal
      assert.equal(current.id.domain, id)
      assert.equal(current.id.scope.host_boot, host)
      if (
        assigned
          ? current.attempt
          : existsSync(join(group(id), "memory.current")) &&
            Number(readFileSync(join(group(id), "memory.current"), "utf8")) > 100 * 1024 * 1024
      )
        break
      assert.ok(Date.now() < until, "Missing scoped guest phase")
      await delay(3)
    }
    execFileSync("systemctl", [
      "--user",
      "kill",
      "--signal=KILL",
      "--kill-whom=all",
      `danube-probe-${id}.scope`,
    ])
    assert.equal((await finished)[0], 2)
    const observed = guest("inspect", id)
    assert.equal(Boolean(observed.attempt), assigned)
    assert.equal(observed.accepted, "")
    assert.equal(observed.usage, undefined)
    assert.ok(observed.retired && !existsSync(group(id)))
    assert.deepEqual(guest("recover", worker, id), observed)
    assert.equal(guest("inspect"), null)
  }
  console.log("Scoped guest: loss before and after handoff consumed zero and one attempt respectively")
  child = spawn(cli, ["guest", "probe", worker, "1"], { env, cwd: home, stdio: ["ignore", "pipe", "pipe"] })
  const exit = once(child, "exit")
  const [line] = await once(createInterface({ input: child.stderr }), "line", {
    signal: AbortSignal.timeout(8000),
  })
  const domain = line.match(/^Guest reserved: ([a-f0-9-]{36})$/)?.[1]
  assert.ok(domain, line)
  const procs = join(group(domain), "cgroup.procs")
  const end = Date.now() + 5000
  for (;;) {
    if (existsSync(procs)) {
      const members = readFileSync(procs, "utf8").trim().split("\n")
      assert.ok(!members.includes(String(server.pid)) && !members.includes(String(child.pid)))
      if (
        members.some((pid) => {
          try {
            return readFileSync(`/proc/${pid}/comm`, "utf8").startsWith("qemu-system")
          } catch {
            return false
          }
        })
      )
        break
    }
    assert.ok(Date.now() < end, "No scoped QEMU")
    await delay(10)
  }
  child.kill("SIGSTOP")
  assert.throws(() => guest("recover", worker, domain), /policy busy/)
  const pending = guest("inspect")
  assert.equal(pending.id.domain, domain)
  assert.equal(pending.attempt, "")
  const token = JSON.parse(readFileSync(join(state, ".connection.json"))).worker
  const boot = randomUUID()
  const packet = {
    id: pending.id,
    policy: pending.policy,
    reserved: pending.reserved,
    deadline: pending.deadline,
    observer: pending.observer,
    boot,
  }
  const sign = (p, purpose = "danube-guest-ready-v1", signer = observer) =>
    run("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", purpose, "-f", signer], JSON.stringify(p) + "\n")
  for (const signature of [
    "",
    sign(packet, "danube-guest-retirement-v1"),
    sign(packet, "danube-guest-ready-v1", "publisher"),
    sign({ ...packet, boot: randomUUID() }),
    sign({ ...packet, policy: packet.policy + 1 }),
  ]) {
    const response = await fetch(`${base}/workers/probes`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ kind: "ready", id: pending.id, boot, signature }),
    })
    assert.equal(response.status, 409)
  }
  assert.deepEqual(guest("inspect"), pending)
  const cancelled = guest("cancel", domain)
  assert.ok(cancelled.cancelled && !cancelled.attempt && !cancelled.retired)
  assert.deepEqual(guest("cancel", domain), cancelled)
  const cancel = await fetch(`${base}/workers/probes`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ kind: "cancel", id: pending.id }),
  })
  assert.ok(cancel.ok)
  child.kill("SIGKILL")
  await exit
  assert.equal(child.signalCode, "SIGKILL")
  const shutdown = once(server, "exit")
  server.kill("SIGKILL")
  await shutdown
  delete env.DANUBE_PORT
  assert.ok(guest("inspect").cancelled)
  assert.equal(guest("status", worker).held, domain)
  if (fixture) {
    const preview = (...args) =>
      execFileSync(ctl, ["upgrade", "--check-runtime", ...args], {
        cwd: state,
        env: {
          ...env,
          DANUBE_EVALUATOR: join(root, "danube-evaluate"),
          DANUBE_WASMTIME_LIB: process.env.DANUBE_WASMTIME_LIB,
        },
        encoding: "utf8",
        stdio: "pipe",
      })
    const plan = JSON.parse(preview())
    assert.equal(plan.reservations, 0)
    assert.equal(plan.worker_holds, undefined)
    assert.deepEqual(plan.guest_hold, {
      domain,
      phase: "cleanup",
      reserved: pending.reserved,
      observed: plan.guest_hold.observed,
    })
    assert.throws(() => preview("--min-free", "1", "--window", "1"), /Reconcile pending guest probe/)
    console.log(JSON.stringify({ exercise: "upgrade-guest", hold: plan.guest_hold }))
  }
  assert.throws(() => guest("probe", worker, "1"), /Recover held guest/)
  const journal = join(worker, `probe-${domain}.json`)
  const saved = readFileSync(journal, "utf8")
  writeFileSync(journal, saved.replace(host, randomUUID()))
  assert.throws(() => guest("recover", worker, domain), /Invalid guest journal/)
  writeFileSync(journal, saved)
  assert.ok(guest("inspect").cancelled)
  const closed = guest("recover", worker, domain)
  assert.ok(closed.retired && closed.cancelled)
  assert.equal(closed.attempt, "")
  assert.equal(closed.usage, undefined)
  assert.ok(!existsSync(group(domain)))
  assert.equal(guest("status", worker).held, undefined)
  assert.throws(() => guest("cancel", domain), /no longer preparing/)
  assert.deepEqual(guest("recover", worker, domain), closed)
  console.log(
    "Scoped guest: controller outside budget, cancellation and dual SIGKILL recovered without assignment",
  )
  if (fixture) {
    const input = JSON.parse(readFileSync(join(fixture, "fixture.json")))
    const id = { generation, domain: randomUUID(), profile: hash(raw), input, scope }
    const grant = join(state, "guest-input.json")
    writeFileSync(grant, JSON.stringify(id) + "\n")
    const transfer = () => guest("probe", worker, "1", "--input", grant)
    const second = transfer()
    assert.deepEqual(second.id, id)
    assert.ok(second.usage.cpu_us && second.retired && second.accepted)
    assert.notEqual(second.boot, first.boot)
    assert.equal(second.digest, input.artifact.digest)
    assert.throws(transfer, /already used/)
    assert.ok(!readFileSync(join(worker, `probe-${id.domain}.json`), "utf8").includes('payload":'))
    console.log("Scoped guest: exact 32 KiB transfer under a separate budget", second.usage)

    const app = JSON.parse(readFileSync(join(fixture, "scratch-fixture.json")))
    const smokeGrant = join(state, "guest-scratch.json")
    const smoke = () => guest("probe", worker, "1", "--scratch", smokeGrant)
    const pin = (value) => writeFileSync(smokeGrant, JSON.stringify(value) + "\n")
    const fixed = { ...id, domain: randomUUID(), input: app.input, scratch: app.scratch }
    const reserve = (value) =>
      JSON.parse(run(ctl, ["stdio"], JSON.stringify({ Probe: { 0: { kind: "reserve", id: value } } })))
    // Neither a valid file grant nor arbitrary operator-supplied image
    // pins can switch on execution.
    pin(id)
    assert.throws(smoke, /Expected a scratch grant/)
    writeFileSync(grant, JSON.stringify(fixed) + "\n")
    assert.throws(transfer, /Unexpected guest grant/)
    assert.equal(reserve(fixed), "Conflict")
    for (const bad of [
      { ...fixed, input },
      { ...fixed, scratch: { ...app.scratch, manifest: `sha256:${hash("other")}` } },
      { ...fixed, scratch: { ...app.scratch, index: `sha256:${hash("other")}` } },
    ]) {
      pin(bad)
      assert.throws(smoke, /Invalid guest scope/)
      assert.throws(() => reserve(bad), /Invalid local controller request/)
    }
    assert.equal(guest("inspect"), null)
    // Echo the exact ELF under a data-only grant, then run that fixture
    // with an independent, single-use grant in a different guest.
    const echo = { ...id, domain: randomUUID(), input: app.input }
    writeFileSync(grant, JSON.stringify(echo) + "\n")
    const echoed = transfer()
    assert.equal(echoed.digest, app.input.artifact.digest)
    pin(fixed)
    const result = smoke()
    assert.deepEqual(result.id, fixed)
    assert.notEqual(result.boot, echoed.boot)
    assert.equal(result.digest, hash(hash(result.attempt) + "scratch\n"))
    assert.ok(result.usage.cpu_us && result.retired && result.accepted)
    assert.throws(smoke, /already used/)
    assert.deepEqual(guest("recover", worker, fixed.domain), result)
    rmSync(smokeGrant)
    rmSync(grant)
    assert.deepEqual(guest("inspect", fixed.domain), result)
    smokeEvidence = result
    pin({ ...fixed, domain: randomUUID() })
    console.log(
      "Scoped guest: data-only ELF echo, separate pinned bpack scratch execution and exact stdout",
    )
    jobEvidence = await jobs({ cli, ctl, state, worker, env, home, run, guest, result, group })
  }
  // Keep the reservation, change admission policy while this guest is
  // booting and enable immediately. Its original revision must stay stale.
  child = spawn(cli, ["guest", "probe", worker, "1"], { env, cwd: home, stdio: ["ignore", "pipe", "pipe"] })
  const drainedExit = once(child, "exit")
  const [before] = await once(createInterface({ input: child.stderr }), "line", {
    signal: AbortSignal.timeout(8000),
  })
  const preparing = before.match(/^Guest reserved: ([a-f0-9-]{36})$/)?.[1]
  assert.ok(preparing, before)
  assert.deepEqual(guest("drain", worker, "1", "1").gate, { revision: 2, draining: true })
  assert.throws(() => guest("enable", worker, "1", "1"), /Stale revision/)
  assert.throws(() => guest("enable", worker, "2", "2"), /current active/)
  assert.deepEqual(guest("enable", worker, "1", "2").gate, { revision: 3, draining: false })
  assert.equal((await drainedExit)[0], 2)
  const drained = guest("inspect", preparing)
  assert.equal(drained.id.scope.revision, 1)
  assert.ok(drained.retired && !drained.attempt && !drained.accepted && !drained.usage)
  if (fixture) {
    assert.throws(
      () => guest("probe", worker, "1", "--scratch", join(state, "guest-scratch.json")),
      /Unexpected guest grant/,
    )
  }
  assert.equal(guest("probe", worker, "1").id.scope.revision, 3)
  assert.equal(guest("drain", worker, "1", "3").gate.draining, true)
  assert.equal(guest("status", worker).gate.revision, 4)
  assert.throws(() => guest("probe", worker, "1"), /worker draining/)
  assert.deepEqual(guest("recover", worker, preparing), drained)
  guest("revoke", worker, "1")
  assert.throws(() => guest("enable", worker, "1", "4"), /current active/)
  console.log("Scoped guest: drain and immediate enable refused the old boot and preserved retirement")
  assert.throws(() => guest("probe", worker, "1"), /current approved/)
  assert.equal(guest("inspect"), null)
  const history = guestHistory(home, state, offline, initial)
  const archive = join(home, "archive")
  const checksum = run(ctl, ["backup", archive]).trim()
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  execFileSync(ctl, ["restore", archive, checksum, "--history", ...history], { env, cwd: restored })
  execFileSync(ctl, ["audit", "--history", ...history], { env, cwd: restored })
  env.DANUBE_STATE = restored
  assert.deepEqual(guest("inspect", first.id.domain), first)
  if (smokeEvidence) assert.deepEqual(guest("inspect", smokeEvidence.id.domain), smokeEvidence)
  assert.ok(!existsSync(join(restored, "guest-scratch.json")))
  if (jobEvidence) {
    assert.ok(!existsSync(join(restored, "guest-job.json")))
    assert.ok(!existsSync(join(restored, "guest-batch.json")))
    assert.deepEqual(guest("inspect", jobEvidence.batch.id.domain), jobEvidence.batch)
    assert.deepEqual(guest("inspect", jobEvidence.done.id.domain), jobEvidence.done)
    assert.equal(JSON.parse(run(cli, ["status", jobEvidence.ok])).conclusion, "succeeded")
    assert.equal(JSON.parse(run(cli, ["status", jobEvidence.lost])).conclusion, "failed")
  }
  const db = new DatabaseSync(join(restored, "danube.db"))
  const record = JSON.parse(
    db.prepare("SELECT body FROM guest_probes WHERE domain=?").get(first.id.domain).body,
  )
  const verifyAudit = () => execFileSync(ctl, ["audit"], { env, cwd: restored, stdio: "pipe" })
  if (jobEvidence) {
    // Retirement time is assigned by the controller after the observer
    // signs. Preserve every signature and the global offer order but
    // remove the required preparation delay.
    const domain = jobEvidence.failedBoot.id.domain
    const original = db.prepare("SELECT body FROM guest_probes WHERE domain=?").get(domain).body
    const change = db.prepare("UPDATE guest_probes SET body=?,checksum=? WHERE domain=?")
    const batchDomain = jobEvidence.batch.id.domain
    const archive = db.prepare("SELECT body FROM guest_probes WHERE domain=?").get(batchDomain).body
    for (const editBatch of [
      (row) => row.batch.grants.reverse(),
      (row) => delete row.batch,
      (row) => {
        delete row.batch
        delete row.offer.batch_through
      },
    ]) {
      const row = JSON.parse(archive)
      editBatch(row)
      const body = JSON.stringify(row)
      change.run(body, hash(body), batchDomain)
      assert.throws(verifyAudit, /Database error/)
    }
    change.run(archive, hash(archive), batchDomain)
    verifyAudit()
    const timeout = jobEvidence.timed
    const saved = db.prepare("SELECT graph FROM runs WHERE id=?").get(timeout).graph
    const omitted = JSON.parse(saved)
    assert.ok(omitted.queue_expired)
    delete omitted.queue_expired
    const edit = db.prepare("UPDATE runs SET graph=? WHERE id=?")
    edit.run(JSON.stringify(omitted), timeout)
    assert.throws(verifyAudit, /Database error/)
    edit.run(saved, timeout)
    const early = JSON.parse(original)
    early.offer.retired = jobEvidence.done.reserved
    const altered = JSON.stringify(early)
    change.run(altered, hash(altered), domain)
    assert.throws(verifyAudit, /Database error/)
    change.run(original, hash(original), domain)
    verifyAudit()
    const id = jobEvidence.ok
    const { graph } = db.prepare("SELECT graph FROM runs WHERE id=?").get(id)
    const { command } = db.prepare("SELECT command FROM transitions WHERE run=? AND revision=4").get(id)
    const changeGraph = db.prepare("UPDATE runs SET graph=? WHERE id=?")
    const changeReport = db.prepare("UPDATE transitions SET command=? WHERE run=? AND revision=4")
    // Both ordinary representations agree with each other. Only the
    // independent guest record establishes what the observer accepted.
    const changed = JSON.parse(graph)
    const report = JSON.parse(command)
    changed.stages[0].jobs[0].report.stdout = report.result.stdout = "other\n"
    changeGraph.run(JSON.stringify(changed), id)
    changeReport.run(JSON.stringify(report), id)
    assert.throws(verifyAudit, /Database error/)
    changeGraph.run(graph, id)
    changeReport.run(command, id)
    verifyAudit()
  }
  const replace = (value) => {
    const body = JSON.stringify(value)
    db.prepare("UPDATE guest_probes SET body=?,checksum=? WHERE domain=?").run(
      body,
      hash(body),
      first.id.domain,
    )
  }
  assert.match(record.readiness, /BEGIN SSH SIGNATURE/)
  assert.match(record.result, /BEGIN SSH SIGNATURE/)
  replace({ ...record, result: record.readiness })
  assert.throws(verifyAudit, /Database error/)
  replace({ ...record, readiness: record.retirement })
  assert.throws(verifyAudit, /Database error/)
  replace(record)
  verifyAudit()
  record.offer.usage.peak_bytes += 1
  replace(record)
  db.close()
  assert.throws(verifyAudit, /Database error/)
  console.log(
    "Passed: disposable per-domain scopes, external retirement, supervised crash recovery and audit",
  )
} finally {
  if (child?.exitCode === null && !child.signalCode) child.kill("SIGKILL")
  if (server?.exitCode === null && !server.signalCode) server.kill("SIGKILL")
  rmSync(home, { recursive: true, force: true })
}
