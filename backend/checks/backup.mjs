import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { pinHistory } from "./history-pin.mjs"
import { witnessChecks } from "./witness.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const server = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-backup-"))
const state = join(home, "state")
const fresh = join(home, "fresh")
const bad = join(home, "bad")
const archive = join(home, "archive")
const cwd = join(home, "checkout")
const env = {
  HOME: home,
  PATH: "/usr/bin",
  TMPDIR: home,
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const run = (exe, args, dir, code = 0) => {
  const p = spawnSync(exe, args, { cwd: dir, env, timeout: 60000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr)
  return code ? p.stderr : p.stdout
}
const cli = (...args) => run(bin, args, cwd)
const backup = (code = 0) => run(server, ["backup", archive], state, code)
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim()
let controller
try {
  for (const dir of [fresh, bad]) mkdirSync(dir, { mode: 0o700 })
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-qm", "Base")
  const ref = git("rev-parse", "HEAD")
  const registration = JSON.parse(
    cli(
      "activate",
      "verify",
      ref,
      "main",
      "--pipeline",
      "package",
      "--fixed",
      "tools/pack.sh",
      "--input",
      "src/message.txt",
      "--input",
      "tests/expected.txt",
    ),
  )
  const poll = JSON.parse(cli("poll", "verify"))
  const id = poll.receipt.run
  const event = ["deliver", "verify", "push-1", registration.activation, ref]
  const delivery = JSON.parse(cli(...event))
  assert.equal(delivery.run, id)
  assert.match(backup(1), /active runs/)
  assert.match(run(server, ["audit", "--history"], state, 1), /active runs/)
  assert.match(run(server, ["audit", "--delivery"], state, 1), /active runs/)
  assert.ok(!existsSync(archive))
  cli("supervise", "--once")
  const before = JSON.parse(cli("status", id))
  assert.equal(before.conclusion, "succeeded")
  const output = before.jobs[0].artifact
  const file = join(state, "objects/artifacts", output.digest)
  const bytes = readFileSync(file)
  const snap = join(state, "objects", before.source)
  const snapshot = readFileSync(snap)
  rmSync(snap)
  assert.match(backup(1), /Missing, oversized or unsafe file/)
  writeFileSync(snap, snapshot)
  assert.equal(before.retained, true)
  const held = spawnSync("/usr/bin/flock", ["-s", state, server, "backup", archive], {
    cwd: state,
    env,
    encoding: "utf8",
    timeout: 5000,
  })
  assert.equal(held.status, 1, held.stderr)
  assert.match(held.stderr, /ownership/)
  writeFileSync(file, "bad")
  assert.match(backup(1), /Invalid stored artifact/)
  writeFileSync(file, bytes)
  const marker = join(state, "locks/current-local")
  writeFileSync(marker, id)
  assert.match(backup(1), /cleanup/)
  rmSync(marker)
  controller = spawn(server, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  await once(createInterface({ input: controller.stdout }), "line", { signal: AbortSignal.timeout(5000) })
  assert.match(backup(1), /ownership/)
  controller.kill("SIGKILL")
  await once(controller, "exit")
  assert.ok(existsSync(join(state, ".connection.json")))
  const stale = spawnSync("/usr/bin/flock", ["-x", join(state, "controller.lock"), bin, "view"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 5000,
  })
  assert.equal(stale.status, 2)
  assert.equal(stale.stdout, "")
  assert.match(stale.stderr, /not serving/)
  assert.match(run(server, ["backup", join(state, "nested")], state, 1), /outside controller state/)
  const pin = (dir, name, prior) => pinHistory(home, name, (...args) => run(server, args, dir), prior)
  const baseline = pin(state, "baseline")
  assert.equal(baseline.data.runs, 1)
  assert.deepEqual(baseline.data.custody, [0])
  assert.equal(baseline.data.roster, "")
  assert.equal(baseline.data.fleet.seq, 1)
  assert.equal(baseline.data.retirements, undefined)
  const digest = backup().trim()
  // Capture an independently retainable pin with the same exclusive
  // ownership as the archive. Keep the original backup for comparison.
  const historyCopy = join(home, "history-copy")
  const first = ["backup", historyCopy, "--history"]
  for (const flags of [[], [baseline.args[0]], ["new", baseline.args[1]], ["relative", baseline.args[1]]]) {
    assert.match(run(server, [...first, ...flags], state, 2), /Usage:/)
  }
  assert.match(run(server, [...first, baseline.args[0], "0".repeat(64)], state, 1), /History digest/)
  assert.ok(!existsSync(historyCopy))
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")
  const verifyReceipt = (dir, receipt, prior, expected, parent) => {
    assert.deepEqual(receipt, {
      manifest: hash(readFileSync(join(dir, "manifest.json"))),
      previous: prior,
      history: expected.args[1],
      record: readFileSync(expected.args[0], "utf8"),
      ...(parent ? { parent } : {}),
    })
    assert.equal(hash(receipt.record), receipt.history)
    run(server, ["inspect-backup", dir, receipt.manifest], cwd)
  }
  const keepReceipt = (name, bytes) => {
    const path = join(home, `${name}.receipt`)
    writeFileSync(path, bytes, { mode: 0o600, flag: "wx" })
    return ["--receipt", path, hash(bytes)]
  }
  const firstText = run(server, [...first, "new"], state)
  const firstReceipt = keepReceipt("first", firstText)
  const initialPin = JSON.parse(firstText)
  verifyReceipt(historyCopy, initialPin, "", baseline)
  const fromReceipt = ["inspect-backup", historyCopy, ...firstReceipt]
  const inspection = JSON.parse(run(server, [...fromReceipt, "--max-age", "3600"], cwd))
  assert.equal(inspection.manifest, initialPin.manifest)
  assert.ok(!existsSync(join(cwd, "controller.lock")))
  assert.equal(run(server, ["audit", ...firstReceipt], state), initialPin.record)
  for (const flags of [
    ["restore", historyCopy, ...firstReceipt, "--history", ...baseline.args],
    ["inspect-backup", historyCopy, initialPin.manifest, ...firstReceipt],
    ["audit", "--receipt"],
    ["backup", join(home, "invalid"), "--receipt", "new"],
  ])
    assert.match(run(server, flags, state, 2), /Usage:/)
  assert.match(run(server, [...fromReceipt, "--max-age", "01"], cwd, 2), /max-age/)
  for (const [i, text] of [
    firstText.trimEnd(),
    `${firstText}\n`,
    `{"history":"${initialPin.history}",${firstText.slice(1)}`,
    JSON.stringify({ ...initialPin, extra: true }) + "\n",
    JSON.stringify({ ...initialPin, previous: "bad" }) + "\n",
    JSON.stringify({ ...initialPin, history: hash("different") }) + "\n",
    JSON.stringify({ ...initialPin, record: "{}", history: hash("{}") }) + "\n",
    initialPin.record,
  ].entries()) {
    const malformed = keepReceipt(`malformed-${i}`, text)
    assert.match(
      run(server, ["inspect-backup", historyCopy, ...malformed], cwd, 1),
      /Invalid (backup receipt|history record)/,
    )
  }
  const alias = join(home, "receipt-symlink")
  symlinkSync(firstReceipt[1], alias)
  assert.match(
    run(server, ["audit", "--receipt", alias, firstReceipt[2]], state, 1),
    /Cannot read backup receipt/,
  )
  const wrongDigest = firstReceipt.with(2, initialPin.history)
  const wrongDestination = join(home, "wrong-digest")
  assert.match(
    run(server, ["backup", wrongDestination, ...wrongDigest], state, 1),
    /receipt digest mismatch/,
  )
  assert.ok(!existsSync(wrongDestination))
  assert.match(run(server, ["restore", historyCopy, ...wrongDigest], bad, 1), /receipt digest mismatch/)
  assert.ok(!existsSync(join(bad, ".restoring")))
  const fromActive = join(home, "active-restore")
  mkdirSync(fromActive, { mode: 0o700 })
  const activeRecovery = JSON.parse(
    run(server, ["restore", historyCopy, ...firstReceipt, "--max-age", "3600"], fromActive),
  )
  assert.equal(activeRecovery.history, initialPin.history)
  assert.equal(activeRecovery.manifest, initialPin.manifest)
  assert.equal(activeRecovery.max_age_seconds, 3600)
  assert.equal(JSON.parse(readFileSync(join(fromActive, "registrations/verify"))).paused, true)
  run(server, ["audit", ...firstReceipt], fromActive)
  // Simulate a reset which reports success but leaves a valid destination
  // enabled after commit. Original bytes and history agree. A reopened
  // installation must still refuse both witness publication and service.
  const fault = join(home, "incomplete-reset")
  cpSync(historyCopy, fault, { recursive: true })
  const dbPart = join(fault, "part-0")
  const injected = new DatabaseSync(dbPart)
  injected.exec(`CREATE TRIGGER missed_reset AFTER UPDATE ON recovery BEGIN
    UPDATE notice_route SET destination='${hash("unexpected")}' WHERE singleton=1;
    END;`)
  injected.close()
  const changed = JSON.parse(readFileSync(join(fault, "manifest.json")))
  changed.parts[0].digest = hash(readFileSync(dbPart))
  changed.parts[0].bytes = statSync(dbPart).size
  const text = JSON.stringify(changed)
  writeFileSync(join(fault, "manifest.json"), text)
  const faultyReceipt = keepReceipt(
    "faulty",
    JSON.stringify({ ...initialPin, manifest: hash(text) }) + "\n",
  )
  run(server, ["inspect-backup", fault, ...faultyReceipt], cwd)
  const ledger = join(home, "unpublished")
  mkdirSync(ledger, { mode: 0o700 })
  for (const action of ["restore", "rehearse-restore"]) {
    const target = join(home, `fault-${action}`)
    mkdirSync(target, { mode: 0o700 })
    const failed = spawnSync(server, [action, fault, ...faultyReceipt, "--witness", ledger, "new"], {
      cwd: target,
      encoding: "utf8",
      env,
      timeout: 30000,
    })
    assert.equal(failed.status, 1, failed.stderr)
    assert.match(failed.stderr, /did not retain recovery restrictions/)
    assert.equal(failed.stdout, "")
    assert.deepEqual(readdirSync(ledger), [])
    assert.equal(readFileSync(join(target, ".restoring"), "utf8"), hash(text))
    assert.match(run(server, ["audit"], target, 1), /incomplete restore/)
  }
  const pausedDir = join(home, "paused-copy")
  const pausedCopy = ["backup", pausedDir, "--history", ...baseline.args]
  const pointer = join(state, "registrations/verify")
  const active = readFileSync(pointer)
  cli("pause", "verify", registration.activation)
  const pausedPin = pin(state, "paused", baseline.args)
  const pausedText = run(server, pausedCopy, state)
  const pausedReceipt = keepReceipt("paused", pausedText)
  const updatedPin = JSON.parse(pausedText)
  verifyReceipt(pausedDir, updatedPin, initialPin.history, pausedPin)
  assert.notEqual(updatedPin.history, initialPin.history)
  assert.equal(run(server, ["audit", ...firstReceipt], state), updatedPin.record)
  const continued = join(home, "continued")
  const nextText = run(server, ["backup", continued, "--early-resume", ...firstReceipt], state)
  const nextReceipt = JSON.parse(nextText)
  verifyReceipt(continued, nextReceipt, initialPin.history, pausedPin, firstReceipt[2])
  await witnessChecks({
    home,
    state,
    server,
    env,
    run,
    keepReceipt,
    first: { dir: historyCopy, flags: firstReceipt },
    second: { dir: continued, flags: keepReceipt("second", nextText) },
  })
  assert.match(
    run(server, ["inspect-backup", pausedDir, ...firstReceipt], cwd, 1),
    /Manifest digest mismatch/,
  )
  // A correct manifest paired with an older valid prefix can pass byte
  // inspection. Restoration must also establish the exact capture.
  const swapped = keepReceipt(
    "swapped",
    JSON.stringify({ ...initialPin, manifest: updatedPin.manifest }) + "\n",
  )
  run(server, ["inspect-backup", pausedDir, ...swapped], cwd)
  const wrongHistory = join(home, "wrong-history")
  mkdirSync(wrongHistory, { mode: 0o700 })
  assert.match(
    run(server, ["restore", pausedDir, ...swapped], wrongHistory, 1),
    /differs from archived history/,
  )
  assert.ok(existsSync(join(wrongHistory, ".restoring")))
  assert.match(run(server, ["audit"], wrongHistory, 1), /incomplete restore/)
  // A restore pauses every registration. That automatic action cannot
  // compensate for an archive missing an independently witnessed pause.
  const staleDir = join(home, "missing-pause")
  mkdirSync(staleDir, { mode: 0o700 })
  assert.match(
    run(server, ["restore", archive, digest, "--history", ...pausedPin.args], staleDir, 1),
    /pause or resume missing/,
  )
  assert.ok(existsSync(join(staleDir, ".restoring")))
  const pausedRestore = join(home, "paused-restore")
  mkdirSync(pausedRestore, { mode: 0o700 })
  const external = join(home, "external.json")
  writeFileSync(external, updatedPin.record, { mode: 0o600 })
  const recover = ["restore", pausedDir, updatedPin.manifest, "--history", external, updatedPin.history]
  assert.equal(JSON.parse(run(server, recover, pausedRestore)).history, updatedPin.history)
  writeFileSync(pointer, active)
  assert.match(run(server, ["audit", ...pausedReceipt], state, 1), /pause or resume missing/)
  assert.match(
    run(server, ["backup", wrongDestination, ...pausedReceipt], state, 1),
    /pause or resume missing/,
  )
  assert.ok(!existsSync(wrongDestination))
  for (const options of [[], ["--early-resume"], ["--early-resume", "--pin-artifacts"]]) {
    const dir = join(home, "diverged")
    const p = spawnSync(server, ["backup", dir, ...options, "--history", external, updatedPin.history], {
      cwd: state,
      env,
      encoding: "utf8",
      timeout: 10000,
    })
    assert.equal(p.status, 1, p.stderr)
    assert.equal(p.stdout, "")
    assert.match(p.stderr, /pause or resume missing/)
    assert.doesNotMatch(p.stderr, /may resume/)
    assert.ok(!existsSync(dir))
  }
  assert.deepEqual(JSON.parse(run(server, ["audit", "--delivery"], state)), {
    publications: [],
    rollouts: [],
  })
  assert.match(digest, /^[0-9a-f]{64}$/)
  assert.equal(statSync(archive).mode & 0o777, 0o700)
  const manifest = readFileSync(join(archive, "manifest.json"))
  assert.equal(createHash("sha256").update(manifest).digest("hex"), digest)
  const { parts, capture, format } = JSON.parse(manifest)
  assert.equal(format, "danube-offline-2")
  assert.ok(Date.parse(capture.snapshot) <= Date.parse(capture.copied))
  const inspect = ["inspect-backup", archive, digest]
  const checked = JSON.parse(run(server, inspect, cwd))
  assert.deepEqual(checked.capture, capture)
  assert.equal(checked.manifest, digest)
  assert.equal(
    checked.bytes,
    parts.reduce((sum, p) => sum + p.bytes, 0),
  )
  assert.equal(checked.parts, parts.length)
  assert.ok(checked.age_seconds >= 0)
  assert.ok(!existsSync(join(cwd, "controller.lock")))
  assert.equal(readdirSync(archive).length, parts.length + 1)
  assert.equal(parts[0].area, "database")
  assert.ok(parts.every((p) => !p.name.includes(".connection") && !p.name.includes("lock")))
  assert.match(backup(1), /new directory/)
  const restore = ["restore", archive, digest]
  assert.match(
    run(server, [...restore, "--history", baseline.args[0], "0".repeat(64)], bad, 1),
    /History digest/,
  )
  assert.ok(!existsSync(join(bad, ".restoring")))
  assert.match(run(server, [...inspect, "--history", ...baseline.args], cwd, 2), /Usage:/)
  for (const limit of ["0", "012", "-1", "9223372037"]) {
    assert.match(run(server, [...restore, "--max-age", limit], bad, 2), /max-age/)
  }
  // Re-pin deliberately inconsistent inventories to isolate clock and
  // duplicate destination validation from the independent digest check.
  const replace = (change) => {
    const data = JSON.parse(manifest)
    change(data)
    const raw = JSON.stringify(data)
    writeFileSync(join(archive, "manifest.json"), raw)
    return createHash("sha256").update(raw).digest("hex")
  }
  const old = replace((m) => {
    m.capture.snapshot = "2024-01-01T00:00:00Z"
  })
  assert.match(run(server, ["inspect-backup", archive, old], cwd, 1), /maximum age/)
  assert.match(run(server, ["restore", archive, old], bad, 1), /maximum age/)
  assert.match(run(server, ["rehearse-restore", archive, old], bad, 1), /maximum age/)
  assert.ok(
    JSON.parse(run(server, ["inspect-backup", archive, old, "--max-age", "9223372036"], cwd)).age_seconds >
      86400,
  )
  const future = replace((m) => {
    m.capture.copied = "2200-01-01T00:00:00Z"
  })
  assert.match(run(server, ["restore", archive, future], bad, 1), /future/)
  const duplicate = replace((m) => m.parts.push(m.parts[0]))
  assert.match(run(server, ["inspect-backup", archive, duplicate], cwd, 1), /Duplicate/)
  assert.match(run(server, ["restore", archive, duplicate], bad, 1), /Duplicate/)
  assert.ok(!existsSync(join(bad, ".restoring")))
  // Every retained object (including the activation itself) is intact,
  // but there is no installed history justifying the delivery or run.
  const detached = join(home, "detached")
  mkdirSync(detached, { mode: 0o700 })
  const missingHead = replace((m) => {
    assert.equal(m.parts.at(-1).area, "registration")
    m.parts.pop()
  })
  run(server, ["inspect-backup", archive, missingHead], cwd)
  assert.match(run(server, ["restore", archive, missingHead], detached, 1), /Database error/)
  assert.ok(existsSync(join(detached, ".restoring")))
  assert.match(run(server, ["audit"], detached, 1), /incomplete/)
  writeFileSync(join(archive, "manifest.json"), manifest)
  assert.match(run(server, restore, state, 1), /empty/)
  assert.match(run(server, ["restore", archive, "0".repeat(64)], bad, 1), /Manifest digest/)
  const part = join(archive, `part-${parts.findIndex((p) => p.area === "artifact")}`)
  rmSync(part)
  symlinkSync(file, part)
  assert.match(run(server, inspect, cwd, 1), /unsafe file/)
  assert.match(run(server, restore, bad, 1), /unsafe file/)
  assert.ok(existsSync(join(bad, ".restoring")))
  assert.match(run(server, ["bootstrap"], bad, 1), /incomplete/)
  rmSync(part)
  writeFileSync(part, bytes)
  rmSync(state, { recursive: true })
  const restoreOutput = run(server, [...restore, "--max-age", "600", "--history", ...baseline.args], fresh)
  const recovery = JSON.parse(restoreOutput)
  const cold = ["audit", "--recovery", hash(restoreOutput)]
  assert.deepEqual(JSON.parse(run(server, cold, fresh)).recovery, recovery)
  assert.match(run(server, cold.with(-1, hash(restoreOutput.trim())), fresh, 1), /pinned restore receipt/)
  assert.match(run(server, cold.with(-1, digest), fresh, 1), /pinned restore receipt/)
  assert.equal(recovery.history, baseline.args[1])
  assert.equal(recovery.manifest, digest)
  assert.equal(recovery.max_age_seconds, 600)
  assert.deepEqual(recovery.capture, capture)
  assert.ok(Date.parse(recovery.started) >= Date.parse(capture.copied))
  assert.ok(Date.parse(recovery.verified) >= Date.parse(recovery.started))
  assert.ok(Number.isInteger(recovery.elapsed_ms) && recovery.elapsed_ms >= 0)
  assert.match(recovery.generation, /^[a-f0-9]{64}$/)
  const other = join(home, "other")
  mkdirSync(other, { mode: 0o700 })
  const again = JSON.parse(run(server, restore, other))
  assert.match(run(server, cold, other, 1), /pinned restore receipt/)
  assert.equal(again.max_age_seconds, 86400)
  assert.notEqual(again.generation, recovery.generation)
  const recovered = pin(fresh, "recovered", baseline.args)
  assert.equal(recovered.data.fleet.seq, 2)
  assert.ok(!JSON.stringify(recovered.data).includes(recovery.generation))
  assert.equal(recovery.binding, "fleet_v1")
  assert.match(
    run(server, ["audit", "--history", ...recovered.args], other, 1),
    /History divergence: worker policy/,
  )
  const legacy = new DatabaseSync(join(other, "danube.db"))
  legacy.exec("DROP TABLE access_head; DROP TABLE custody_heads")
  legacy.exec(`DROP TABLE session_end_head; DROP TABLE session_ends; DROP TABLE login_head; DROP TABLE check_logins; DROP TABLE github_checks; DROP TABLE github_pushes; DROP TABLE guest_probes; DROP TABLE report_policy; DROP TABLE share_grants; DROP TABLE share_policy; DROP TABLE reservations; DROP TABLE fleet;
    UPDATE recovery SET body=json_remove(body,'$.through_run','$.binding');
    UPDATE installation SET format='danube-dev-9'`)
  legacy.close()
  run(server, ["upgrade"], other)
  const { binding, ...legacyReceipt } = again
  assert.equal(binding, "fleet_v1")
  assert.deepEqual(JSON.parse(run(server, ["audit"], other)).recovery, legacyReceipt)
  env.DANUBE_STATE = other
  assert.equal(JSON.parse(cli("workers", "show")).generation, again.generation)
  assert.match(run(bin, ["resume", id], cwd, 2), /before restore/)
  assert.deepEqual(JSON.parse(run(server, ["audit"], fresh)).recovery, recovery)
  assert.ok(!existsSync(join(fresh, ".connection.json")))
  assert.ok(!existsSync(join(fresh, ".restoring")))
  const db = new DatabaseSync(join(fresh, "danube.db"), { readOnly: true })
  assert.equal(db.prepare("pragma integrity_check").get().integrity_check, "ok")
  assert.deepEqual(db.prepare("pragma foreign_key_check").all(), [])
  db.close()
  env.DANUBE_STATE = fresh
  assert.deepEqual(JSON.parse(cli("doctor")).controller.recovery, recovery)
  assert.equal(JSON.parse(cli("workers", "show")).generation, recovery.generation)
  assert.match(run(bin, ["resume", id], cwd, 2), /before restore/)
  assert.match(run(bin, ["rerun", id, "--enqueue"], cwd, 2), /409/)
  assert.deepEqual(JSON.parse(cli("status", id)), before)
  assert.deepEqual(JSON.parse(cli("registration", "verify")), { ...registration, paused: true })
  assert.match(
    run(
      bin,
      [
        "replace",
        "verify",
        registration.activation,
        "--retained",
        "--recovery",
        recovery.generation,
        "--plan",
      ],
      cwd,
      2,
    ),
    /enrolled worker/,
  )
  assert.deepEqual(JSON.parse(cli(...event)), delivery)
  assert.deepEqual(JSON.parse(cli("delivery", "verify", "push-1")), delivery)
  assert.match(run(bin, ["poll", "verify"], cwd, 2), /paused/)
  const resume = ["unpause", "verify", registration.activation]
  assert.match(run(bin, resume, cwd, 2), /recovery/)
  assert.match(run(bin, [...resume, "--recovery", again.generation], cwd, 2), /recovery/)
  cli(...resume, "--recovery", recovery.generation)
  assert.match(run(server, cold, fresh, 1), /registration is active/)
  assert.deepEqual(JSON.parse(cli("poll", "verify")), poll)
  const archivedCheck = (generation) => {
    const p = spawnSync(bin, ["verdict", "verify", registration.activation, ref], {
      cwd,
      env,
      encoding: "utf8",
    })
    assert.equal(p.status, 3, p.stderr)
    const record = JSON.parse(p.stdout)
    assert.equal(record.archived, generation)
    assert.equal(record.verdict.run, id)
    return record.verdict
  }
  const checkedBefore = archivedCheck(recovery.generation)
  // This state has no roster and was unrestricted before the first
  // restore. Clearing just the recovery row used to look like a manual
  // switch to restricted workers, making the old check current again.
  const damaged = join(home, "damaged")
  cpSync(fresh, damaged, { recursive: true })
  const change = new DatabaseSync(join(damaged, "danube.db"))
  const receipt = change.prepare("SELECT body FROM recovery").get().body
  const policy = JSON.parse(change.prepare("SELECT body FROM fleet ORDER BY seq DESC LIMIT 1").get().body)
  const hashReceipt = (text) => createHash("sha256").update(`danube-recovery-v1:${text}`).digest("hex")
  assert.equal(policy.recovery, hashReceipt(receipt))
  const save = (text, fleet) => {
    change.prepare("UPDATE recovery SET body=?").run(text)
    change
      .prepare("UPDATE fleet SET body=? WHERE generation=?")
      .run(JSON.stringify(fleet), recovery.generation)
  }
  const altered = JSON.stringify({ ...recovery, manifest: "a".repeat(64) })
  const unbound = { ...policy }
  delete unbound.recovery
  env.DANUBE_STATE = damaged
  for (const [body, fleet] of [
    ["", policy],
    [altered, policy],
    [receipt, unbound],
    [receipt, { ...policy, recovery: "b".repeat(64) }],
  ]) {
    save(body, fleet)
    assert.match(run(bin, ["verdict", "verify", registration.activation, ref], cwd, 2), /Database error/)
    assert.match(run(server, ["audit"], damaged, 1), /Database error/)
  }
  // Rewriting both copies can satisfy local consistency. The independent
  // observation must still bind the exact recovery receipt.
  save(altered, { ...policy, recovery: hashReceipt(altered) })
  change.close()
  run(server, ["audit"], damaged)
  assert.match(
    run(server, ["audit", "--history", ...recovered.args], damaged, 1),
    /History divergence: worker policy/,
  )
  env.DANUBE_STATE = fresh
  assert.deepEqual(execFileSync(bin, ["artifact", id, "pack"], { cwd, env }), bytes)
  assert.match(cli("logs", before.jobs[0].attempt), /packed/)
  assert.deepEqual(JSON.parse(cli("rerun", id, "--job", "verify", "--plan")).execute, ["verify"])
  controller = spawn(server, ["serve"], { cwd: fresh, env, stdio: ["ignore", "pipe", "inherit"] })
  await once(createInterface({ input: controller.stdout }), "line", { signal: AbortSignal.timeout(5000) })
  env.DANUBE_PORT = "auto"
  assert.deepEqual(JSON.parse(cli("doctor")).controller.recovery, recovery)
  // This archive predates any roster. A later revocation could be absent.
  assert.match(run(bin, ["access", "issue", "bot", id, "pack", "60"], cwd, 2), /409/)
  const key = join(home, "person")
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key])
  const account = {
    id: "reader",
    kind: "person",
    active: true,
    key: readFileSync(`${key}.pub`, "utf8").split(" ")[1],
  }
  const roster = join(home, "roster.json")
  const { activation } = registration
  const { recipe } = JSON.parse(cli("registration", "verify", "--diff", activation)).after.stages[0].jobs[0]
  const scope = { job: "pack", seconds: 300, subject: { kind: "member", id: account.id } }
  const observers = [
    { ...scope, id: "exact", client: "archive", resource: { kind: "run", run: id } },
    {
      ...scope,
      id: "live",
      client: "ci",
      resource: { kind: "validation", registration: "verify", activation, recipe },
    },
  ]
  const observe = (observed) =>
    writeFileSync(roster, JSON.stringify({ observed, members: [account], observers }))
  observe(capture.snapshot)
  const set = (pin) => ["roster", "set", pin, roster]
  assert.match(run(bin, set("new"), cwd, 2), /Stale/)
  assert.match(run(bin, set(again.generation), cwd, 2), /Stale/)
  assert.match(run(bin, set(recovery.generation), cwd, 2), /after recovery/)
  observe(new Date().toISOString())
  const preview = JSON.parse(cli(...set(recovery.generation), "--plan"))
  assert.equal(preview.impact.generation, recovery.generation)
  assert.deepEqual(preview.impact.added.members, [account])
  assert.equal(existsSync(join(fresh, "roster.required")), false)
  const installed = JSON.parse(cli(...set(recovery.generation), "--expect", preview.digest))
  const explain = (client, code) => {
    const args = ["access", "explain", account.id, installed.revision, client, id, "pack", "60"]
    const p = spawnSync(bin, args, { cwd, env, encoding: "utf8" })
    assert.equal(p.status, code, p.stderr)
    return JSON.parse(p.stdout)
  }
  assert.deepEqual(explain("ci", 1), { state: "no_binding" })
  assert.deepEqual(explain("archive", 0), { state: "allowed", rule: "exact" })
  controller.kill("SIGKILL")
  await once(controller, "exit")
  delete env.DANUBE_PORT
  const second = join(home, "second")
  const observed = pin(fresh, "observed", baseline.args)
  assert.equal(observed.data.roster, installed.revision)
  assert.match(run(server, ["audit", "--history", ...observed.args], other, 1), /History divergence/)
  const behind = join(home, "behind")
  mkdirSync(behind, { mode: 0o700 })
  assert.match(run(server, [...restore, "--history", ...observed.args], behind, 1), /History divergence/)
  assert.ok(existsSync(join(behind, ".restoring")))
  assert.match(run(server, ["audit"], behind, 1), /incomplete/)
  const secondDigest = run(server, ["backup", second], fresh).trim()
  const next = join(home, "next")
  mkdirSync(next, { mode: 0o700 })
  const third = JSON.parse(run(server, ["restore", second, secondDigest], next))
  env.DANUBE_STATE = next
  assert.notEqual(third.generation, recovery.generation)
  cli(...resume, "--recovery", third.generation)
  assert.deepEqual(archivedCheck(third.generation), checkedBefore)
  const suspended = JSON.parse(cli("roster", "show"))
  assert.ok(suspended.suspended)
  assert.equal(suspended.revision, installed.revision)
  const refresh = ["roster", "resume", suspended.suspension, roster]
  assert.match(run(bin, refresh, cwd, 2), /after recovery/)
  observe(new Date().toISOString())
  const resumed = JSON.parse(cli(...refresh, "--plan"))
  assert.equal(resumed.impact.resume, true)
  assert.equal(resumed.impact.expected, suspended.suspension)
  assert.equal(resumed.impact.generation, third.generation)
  assert.match(run(bin, [...refresh, "--expect", preview.digest], cwd, 2), /differ from preview/)
  assert.deepEqual(JSON.parse(cli("roster", "show")), suspended)
  assert.equal(JSON.parse(cli(...refresh, "--expect", resumed.digest)).suspended, false)
  assert.deepEqual(JSON.parse(run(server, ["audit"], next)).recovery, third)
  const updated = pin(next, "resumed", observed.args)
  assert.notEqual(updated.data.roster, observed.data.roster)
  // The next generation replaces the active recovery receipt. The
  // independent pin still protects the previous generation's digest.
  const prior = new DatabaseSync(join(next, "danube.db"))
  const rewrite = prior.prepare("UPDATE fleet SET body=? WHERE generation=?")
  rewrite.run(JSON.stringify(unbound), recovery.generation)
  run(server, ["audit"], next)
  assert.match(
    run(server, ["audit", "--history", ...observed.args], next, 1),
    /History divergence: worker policy/,
  )
  rewrite.run(JSON.stringify(policy), recovery.generation)
  prior.close()
  assert.deepEqual(pin(next, "unchanged", updated.args).data, updated.data)
  cpSync(join(fresh, "roster.json"), join(next, "roster.json"))
  assert.match(run(bin, ["roster", "show"], cwd, 2), /generation/)
  assert.match(run(server, ["audit"], next, 1), /generation/)
  console.log(
    JSON.stringify({
      exercise: "restore",
      run: id,
      manifest: digest,
      bytes: checked.bytes,
      parts: checked.parts,
      generation: recovery.generation,
      elapsed_ms: recovery.elapsed_ms,
      artifact: output.digest,
    }),
  )
  console.log(
    `Passed: snapshot age, byte inspection, fenced restore after SIGKILL (${recovery.elapsed_ms} ms), independent generations, fresh roster and Git reauthorization, receipts and artifacts`,
  )
} finally {
  if (controller && controller.signalCode === null && controller.exitCode === null)
    controller.kill("SIGKILL")
  rmSync(home, { recursive: true, force: true })
}
