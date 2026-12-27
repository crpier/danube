import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pinHistory } from "./history-pin.mjs"
import { trackedTips } from "./tracked-tips.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const home = mkdtempSync(join(tmpdir(), "danube-connections-"))
const cwd = join(home, "repo")
const state = join(home, "state")
const env = {
  HOME: home,
  PATH: "/usr/bin",
  TMPDIR: home,
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim()
function commit() {
  git("add", ".")
  git("commit", "-qm", "fixture")
  return git("rev-parse", "HEAD")
}
function cli(args, error, dir = cwd) {
  const p = spawnSync(bin, args, { cwd: dir, env, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, error instanceof RegExp ? 2 : (error ?? 0), p.stderr || p.stdout)
  if (error instanceof RegExp) {
    assert.match(p.stderr, error)
    assert.equal(p.stdout, "")
    return
  }
  return JSON.parse(p.stdout)
}
const hash = (data) => createHash("sha256").update(data).digest("hex")
const connect = ["connect", "--repository"]
const repo = [...connect, "catalog", "main"]
const scan = [...connect, "catalog", "--scan"]
const enable = ["activate", "required", "--connection", "catalog", "--input", "version"]
const admin = (...args) =>
  execFileSync(join(root, "danube-controller"), args, {
    cwd: env.DANUBE_STATE,
    env,
    encoding: "utf8",
    stdio: "pipe",
  }).trim()
try {
  const dir = join(cwd, "danube/pipelines")
  mkdirSync(dir, { recursive: true })
  git("init", "-q", "-b", "main", "--object-format=sha256")
  writeFileSync(join(cwd, "version"), "1.0.0\n")
  const start = commit()
  const empty = cli([...repo, "--plan"])
  assert.deepEqual(empty.inventory, { commit: start, entries: [], excluded: [] })
  assert.ok(!existsSync(state))
  const file = join(dir, "check.blood")
  cpSync(join(import.meta.dirname, "repository/danube/pipelines/check.blood"), file)
  cpSync(file, join(dir, "extra.blood"))
  writeFileSync(join(dir, "broken.blood"), "invalid Blood")
  symlinkSync("check.blood", join(dir, "linked.blood"))
  const initial = commit()
  writeFileSync(file, "uncommitted")
  const plan = cli([...repo, "--plan"])
  assert.equal(plan.connection.initial, initial)
  assert.equal(plan.connection.repository, join(cwd, ".git"))
  assert.equal(plan.id, hash(`danube-repository-v1:${JSON.stringify(plan.connection)}`))
  assert.deepEqual(plan.inventory, cli(["discover"]))
  assert.ok(!existsSync(state))
  cli([...repo, "--expect", empty.id], /differs from preview/)
  const result = cli([...repo, "--expect", plan.id])
  assert.deepEqual(result, { ...plan, preview: false })
  assert.deepEqual(cli(scan), result)
  assert.deepEqual(cli([...repo, "--expect", plan.id]), result)
  assert.ok(!existsSync(join(state, "registrations")))
  assert.ok(!existsSync(join(state, "danube.db")))
  const other = join(home, "copy")
  cpSync(cwd, other, { recursive: true })
  cli(scan, /another repository/, other)
  const unused = cli([...connect, "unused", "main", "--plan"], undefined, other)
  cli([...connect, "unused", "main", "--expect", unused.id], undefined, other)
  git("branch", "alternate", initial)
  cli([...connect, "catalog", "alternate", "--expect", plan.id], /already connected|differs from preview/)
  git("symbolic-ref", "refs/heads/alias", "refs/heads/main")
  cli([...connect, "other", "alias", "--plan"], /direct branch/)
  git("symbolic-ref", "--delete", "refs/heads/alias")
  for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
    assert.ok(process.env[name]?.startsWith("/"), name)
    env[name] = process.env[name]
  }
  admin("bootstrap")
  const idlePin = pinHistory(home, "idle", admin)
  assert.deepEqual(idlePin.data.sources.connections, [plan.id, unused.id].sort())
  assert.deepEqual(idlePin.data.sources.activations, [])
  assert.equal(idlePin.data.runs, 0)
  env.DANUBE_IMAGE = "62ac3f2f48ceaee3c4216d5d73b805ec647abdc5de07afbf0f7bca0f7369a71d"
  cli([...enable, "--plan"], /worker or image changed/)
  delete env.DANUBE_IMAGE
  cli(enable, /--plan/)
  cli([...enable, "--pipeline", "linked", "--plan"], /discovered entry/)
  cli([...enable, "--pipeline", "broken", "--plan"], /Compilation failed/)
  cli([...enable, "--definitions", other, "--plan"], /connection/)
  cli([...enable, "--cron", "0 * * * *", "--plan"], /connection/)
  const first = cli([...enable, "--plan"])
  assert.equal(first.after.connection, plan.id)
  assert.equal(first.after.definition, initial)
  git("restore", "danube/pipelines/check.blood")
  writeFileSync(join(cwd, "version"), "1.0.1\n")
  const next = commit()
  const current = cli(scan)
  assert.equal(current.inventory.commit, next)
  assert.equal(current.id, plan.id)
  cli([...enable, "--expect", first.after.activation], /differs from preview/)
  const preview = cli([...enable, "--plan"])
  const active = cli([...enable, "--expect", preview.after.activation])
  assert.equal(active.activation, preview.after.activation)
  const tip = ["poll", "required", "--tip", active.activation]
  const missing = cli(tip, 3)
  assert.equal(missing.coverage.verdict.state, "missing")
  assert.equal(missing.coverage.verdict.subject.commit, next)
  assert.ok(Number.isFinite(Date.parse(missing.observed_at)))
  assert.equal(missing.coverage.tracked, undefined)
  cli(tip, /another repository/, other)
  const extra = [
    "activate",
    "optional",
    "--connection",
    "catalog",
    "--pipeline",
    "extra",
    "--input",
    "version",
  ]
  const additional = cli([...extra, "--plan"])
  assert.equal(additional.after.connection, plan.id)
  cli([...extra, "--expect", additional.after.activation])
  const replace = ["replace", "required", active.activation]
  cli([...replace, next, "main", "--input", "version", "--plan"], /connection/)
  cli(
    [...replace, "--connection", "catalog", "--pipeline", "extra", "--input", "version", "--plan"],
    /entry/,
  )
  git("update-ref", "refs/heads/main", start, next)
  cli(scan, /descend/)
  cli(["poll", "required", "--plan"], /descend/)
  git("update-ref", "refs/heads/main", next, start)
  git("update-ref", "refs/heads/main", initial, next)
  cli(["poll", "required", "--plan"], /descend from the activated/)
  git("update-ref", "refs/heads/main", next, initial)
  git("branch", "alias-target", next)
  git("symbolic-ref", "refs/heads/main", "refs/heads/alias-target")
  cli(["poll", "required", "--plan"], /direct branch/)
  cli(tip, /direct branch/)
  git("update-ref", "--no-deref", "refs/heads/main", next)
  git("update-ref", "refs/danube/merge/queue", next)
  cli(["deliver", "required", "group", active.activation, next, "--merge-group", "queue"], /direct branch/)
  for (const bad of ["0".repeat(64), "a".repeat(40)]) {
    cli(["deliver", "required", "invalid", active.activation, bad], /direct branch/)
  }
  git("switch", "-qc", "trial")
  writeFileSync(file, "trial pipeline")
  commit()
  assert.equal(cli(scan).inventory.commit, next)
  const run = cli(["poll", "required"]).receipt.run
  assert.equal(cli(tip, 3).coverage.verdict.run, run)
  const explicit = ["deliver", "required", "same", active.activation, next, "--branch", "main"]
  assert.equal(cli(explicit).run, run)
  const otherBranch = explicit.with(2, "elsewhere").with(-1, "alias-target")
  const filtered = cli(otherBranch)
  assert.equal(filtered.run, null)
  assert.equal(filtered.observed, next)
  assert.deepEqual(filtered.event.branches, { pushed: "alias-target", subscribed: "main" })
  const why = ["delivery", "required", "elsewhere", "--explain"]
  const skipped = cli(why)
  assert.equal(skipped.reason, "branch_filtered")
  assert.equal(skipped.reference, "refs/heads/main")
  assert.equal(skipped.result, null)
  cli(otherBranch.with(-1, "main"), /conflict/)
  cli(otherBranch.slice(0, 5), /conflict/)
  cli(otherBranch.with(2, "stale-side").with(4, initial), /current pushed branch/)
  cli(otherBranch.with(2, "unsafe").with(-1, "../main"), /--branch/)
  git("branch", "-D", "alias-target")
  assert.deepEqual(cli(otherBranch), filtered)
  assert.deepEqual(cli(why), skipped)
  cli(otherBranch.with(2, "deleted"), /direct branch/)
  const receipt = join(state, "connections", "catalog")
  const intact = readFileSync(receipt)
  try {
    writeFileSync(receipt, "{}")
    cli(scan, /connection/)
    cli(["poll", "required"], /connection/)
    assert.throws(() => admin("audit"), /connection/)
  } finally {
    writeFileSync(receipt, intact)
  }
  for (let i = 0; i < 4 && !cli(["status", run]).conclusion; i++)
    execFileSync(bin, ["supervise", "--once"], { cwd: home, env, timeout: 60000 })
  assert.equal(cli(["status", run]).conclusion, "succeeded")
  await trackedTips({ home, state, root, env, git, cli, admin, activation: active.activation, run, next })
  const pin = pinHistory(home, "connected", admin, idlePin.args)
  assert.deepEqual(pin.data.sources.connections, [plan.id, unused.id].sort())
  // The historical activation proves the subscribed branch. The external
  // history pin additionally detects changes to an otherwise plausible push.
  const db = new DatabaseSync(join(state, "danube.db"))
  const body = db.prepare("SELECT event FROM deliveries WHERE delivery='elsewhere'").get().event
  const alter = db.prepare("UPDATE deliveries SET event=?,run=? WHERE delivery='elsewhere'")
  try {
    alter.run(body, run)
    assert.throws(() => admin("audit"), /Database error/)
    alter.run(body.replace('"subscribed":"main"', '"subscribed":"unrelated"'), null)
    cli(why, /explanation unavailable/)
    assert.throws(() => admin("audit"), /Database error/)
    alter.run(body.replace("alias-target", "another-side"), null)
    admin("audit")
    assert.throws(() => admin("audit", "--history", ...pin.args), /History divergence: source/)
  } finally {
    alter.run(body, null)
    db.close()
  }
  admin("audit", "--history", ...pin.args)
  const idle = join(state, "connections", "unused")
  const saved = readFileSync(idle)
  try {
    rmSync(idle)
    admin("audit")
    assert.throws(
      () => admin("audit", "--history", ...pin.args),
      /History divergence: repository connection/,
    )
  } finally {
    writeFileSync(idle, saved, { mode: 0o600 })
  }
  const archive = join(home, "archive")
  const update = [...replace, "--connection", "catalog", "--input", "version"]
  const old = cli([...update, "--plan"])
  assert.equal(old.after.prior_period, "0")
  const digest = admin("backup", archive)
  const restore = (name) => {
    env.DANUBE_STATE = join(home, name)
    mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
    return JSON.parse(admin("restore", archive, digest, "--history", ...pin.args)).generation
  }
  const sibling = restore("sibling")
  const stale = cli([...update, "--plan"])
  assert.equal(stale.after.connection_generation, sibling)
  const generation = restore("restored")
  assert.deepEqual(cli(otherBranch, undefined, home), filtered)
  assert.deepEqual(cli(why), { ...skipped, current: cli(["registration", "required"]) })
  assert.deepEqual(cli(scan), current)
  assert.equal(cli(["registration", "required"]).paused, true)
  cli(["poll", "required"], /paused/)
  assert.deepEqual(cli(["registration", "required", "--diff", active.activation]).after, preview.after)
  for (const prior of [old, stale])
    cli([...update, "--expect", prior.after.activation], /differs from preview/)
  const fresh = cli([...update, "--plan"])
  assert.equal(fresh.after.prior_period, "1")
  assert.equal(fresh.after.connection_generation, generation)
  assert.deepEqual(fresh.changes, ["connection_generation"])
  const renewed = cli([...update, "--expect", fresh.after.activation])
  assert.equal(renewed.paused, true)
  const revisions = cli(["registration", "required", "--history"]).items
  assert.deepEqual(
    revisions.map((r) => r.activation),
    [renewed.activation, active.activation],
  )
  assert.equal(revisions[0].connection_generation, generation)
  assert.ok(revisions.every((r) => r.connection === plan.id))
  const restored = env.DANUBE_STATE
  const pointer = join(restored, "registrations/required")
  const original = readFileSync(pointer)
  const forged = JSON.parse(readFileSync(join(restored, "objects", renewed.activation)))
  forged.connection_generation = sibling
  const data = JSON.stringify(forged)
  assert.equal(hash(data), stale.after.activation)
  const object = join(restored, "objects", hash(data))
  try {
    writeFileSync(object, data, { mode: 0o600 })
    writeFileSync(pointer, JSON.stringify({ ...renewed, activation: hash(data) }))
    assert.throws(() => admin("audit"), /Missing recovery generation for connected activation/)
  } finally {
    writeFileSync(pointer, original)
    rmSync(object)
  }
  admin("audit", "--history", ...pin.args)
  assert.equal(cli(["registration", "required", "--entry"]).paused, true)
  env.DANUBE_STATE = state
  const entry = () => cli(["registration", "required", "--entry"])
  const inspect = entry()
  assert.equal(inspect.activation, active.activation)
  assert.equal(inspect.connection, plan.id)
  assert.equal(inspect.entry.state, "unchanged")
  assert.equal(inspect.entry.commits, 1)
  const approvedBlob = git("rev-parse", `${next}:danube/pipelines/check.blood`)
  assert.equal(inspect.entry.approved_blob, approvedBlob)
  // Send an independent, superseded event through controller stdio. This
  // must check the observed branch even though it would submit no work.
  const route = (observed, delivery, activation = active.activation, subject = initial, branches) => {
    const event = { id: { registration: "required", delivery }, activation, subject, branches }
    return JSON.parse(
      execFileSync(join(root, "danube-controller"), ["stdio"], {
        cwd: state,
        env,
        encoding: "utf8",
        timeout: 15000,
        input: JSON.stringify({ Route: { 0: { event, observed, admission: null } } }),
      }),
    )
  }
  assert.equal(route(next, "earlier", active.activation, "0".repeat(64)), "Conflict")
  const observe = (pushed, subject, subscribed = "main") =>
    route(subject, "side", active.activation, subject, { pushed, subscribed })
  assert.equal(observe("alternate", initial, "other"), "Conflict")
  assert.equal(observe("alternate", next), "Conflict")
  assert.equal(observe("alternate", initial.slice(0, 40)), "Conflict")
  git("branch", "before-enrollment", start)
  assert.equal(observe("before-enrollment", start), "Conflict")
  git("symbolic-ref", "refs/heads/symbolic", "refs/heads/alternate")
  assert.equal(observe("symbolic", initial), "Conflict")
  git("symbolic-ref", "--delete", "refs/heads/symbolic")
  assert.equal(observe("alternate", initial).Delivery[0].run, null)
  assert.equal(route(next, "earlier").Delivery[0].observed, next)
  // A deleted file on the side branch never reached the integration branch.
  rmSync(file)
  commit()
  git("switch", "-q", "main")
  git("merge", "--no-ff", "-s", "ours", "-qm", "Keep the approved entry", "trial")
  assert.equal(entry().entry.commits, 2)
  const originalEntry = readFileSync(file)
  writeFileSync(file, "broken proposal")
  const broken = commit()
  assert.equal(entry().entry.state, "modified")
  cli([...update, "--plan"], /Compilation failed/)
  const stillActive = cli(["poll", "required", "--plan"])
  assert.equal(stillActive.checkout.definition, next)
  assert.equal(stillActive.checkout.subject, broken)
  assert.equal(cli(tip, 3).coverage.verdict.subject.commit, broken)
  assert.equal(route(broken, "modified").Delivery[0].observed, broken)
  rmSync(file)
  const gone = commit()
  assert.equal(entry().entry.state, "missing")
  assert.equal(entry().entry.interrupted, gone)
  assert.equal(route(gone, "blocked"), "Conflict")
  cli(["poll", "required"], /interrupted/)
  cli(tip, /interrupted/)
  const track = ["poll", "required", "--track", active.activation]
  const show = ["registration", "required"]
  const headPath = join(state, "registrations/required")
  const beforeStop = cli(show)
  assert.equal(beforeStop.paused, false)
  const beforeRemoval = join(home, "before-entry-stop")
  cpSync(state, beforeRemoval, { recursive: true })
  // An incomplete tree is not evidence that the file went away.
  const tree = git("rev-parse", `${gone}:danube/pipelines`)
  const objectPath = join(cwd, ".git/objects", tree.slice(0, 2), tree.slice(2))
  renameSync(objectPath, `${objectPath}.saved`)
  try {
    cli(track, /cannot confirm|readable first parents/i)
    assert.deepEqual(cli(show), beforeStop)
  } finally {
    renameSync(`${objectPath}.saved`, objectPath)
  }
  const locked = spawnSync("/usr/bin/flock", ["-s", join(state, "locks/source-policy"), bin, ...track], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30000,
  })
  assert.equal(locked.status, 2)
  assert.match(locked.stderr, /source-policy/)
  assert.deepEqual(cli(show), beforeStop)
  cli(track, /interrupted.*suspended/)
  const stopped = cli(show)
  const { suspension } = stopped
  assert.equal(stopped.paused, true)
  assert.equal(suspension.interrupted, gone)
  assert.equal(suspension.tip, gone)
  assert.equal(suspension.resumes, 0)
  assert.deepEqual(cli([...show, "--tips", active.activation]).items, [])
  assert.deepEqual(cli(["pause", "required", active.activation]), stopped)
  const stopPin = pinHistory(home, "stopped", admin, pin.args)
  assert.deepEqual(stopPin.data.sources.suspensions, [suspension.checksum])
  const backup = join(home, "stop-backup")
  const checksum = admin("backup", backup)
  env.DANUBE_STATE = join(home, "stop-restore")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  const recovered = JSON.parse(admin("restore", backup, checksum, "--history", ...stopPin.args))
  assert.deepEqual(cli(show, undefined, home), stopped)
  cli(
    ["unpause", "required", active.activation, "--recovery", recovered.generation],
    /reviewed replacement/,
  )
  cli([...replace, "--retained", "--recovery", recovered.generation, "--plan"], /reviewed replacement/)
  env.DANUBE_STATE = state
  // Even an identical rewind and a previously valid preview cannot
  // discard the suspension or restore authority for the old activation.
  git("update-ref", "refs/heads/main", next, gone)
  assert.equal(entry().entry.state, "unchanged")
  assert.deepEqual(entry().suspension, suspension)
  cli(["unpause", "required", active.activation], /reviewed replacement/)
  cli(["poll", "required"], /paused/)
  assert.equal(route(next, "blocked"), "Conflict")
  assert.equal(cli(["delivery", "required", "earlier"]).observed, next)
  cli([...update, "--expect", old.after.activation], /differs from preview/)
  const rewind = cli([...update, "--plan"])
  assert.deepEqual(rewind.changes, ["restoration"])
  assert.equal(rewind.after.prior_period, "1")
  assert.deepEqual(rewind.after.restoration, suspension)
  assert.notEqual(rewind.after.activation, old.after.activation)
  try {
    for (const bad of [
      { ...stopped, paused: false },
      { ...stopped, suspension: { ...suspension, tip: next } },
    ]) {
      writeFileSync(headPath, JSON.stringify(bad))
      cli(show, /Invalid registration pointer/)
      assert.throws(() => admin("audit"), /Invalid registration pointer/)
      assert.equal(route(next, "blocked"), "Conflict")
    }
    writeFileSync(headPath, JSON.stringify({ ...beforeStop, paused: true }))
    assert.throws(() => admin("audit", "--history", ...stopPin.args), /entry suspension missing/)
  } finally {
    writeFileSync(headPath, JSON.stringify(stopped))
    git("update-ref", "refs/heads/main", gone, next)
  }
  symlinkSync("extra.blood", file)
  const linked = commit()
  assert.equal(entry().entry.state, "excluded")
  assert.equal(route(linked, "blocked"), "Conflict")
  // Start a different observation history at the excluded version.
  git("update-ref", "refs/heads/main", broken, linked)
  const linkOnly = commit()
  const excluded = join(home, "excluded")
  cpSync(beforeRemoval, excluded, { recursive: true })
  env.DANUBE_STATE = excluded
  cli(track, /interrupted.*suspended/)
  assert.equal(cli(show).suspension.interrupted, linkOnly)
  admin("audit")
  env.DANUBE_STATE = state
  git("update-ref", "refs/heads/main", linked, linkOnly)
  rmSync(file)
  writeFileSync(file, originalEntry)
  const revived = commit()
  const history = entry().entry
  assert.equal(history.state, "recreated")
  assert.equal(history.current_blob, approvedBlob)
  assert.equal(history.interrupted, gone)
  env.DANUBE_STATE = beforeRemoval
  cli(track, /interrupted.*suspended/)
  const recreated = cli(show).suspension
  assert.equal(recreated.tip, revived)
  assert.equal(recreated.interrupted, gone)
  env.DANUBE_STATE = state
  assert.equal(route(revived, "blocked"), "Conflict")
  cli(["poll", "required", "--plan"], /paused/)
  cli(["delivery", "required", "blocked"], /Unknown/)
  assert.equal(cli(["delivery", "required", "earlier"]).observed, next)
  assert.equal(cli(["poll", "optional", "--plan"]).checkout.subject, revived)
  const approval = cli([...update, "--plan"])
  assert.equal(approval.after.definition, revived)
  assert.deepEqual(approval.after.restoration, suspension)
  const replacement = cli([...update, "--expect", approval.after.activation])
  assert.equal(replacement.paused, true)
  assert.equal(replacement.suspension, undefined)
  assert.deepEqual(cli([...show, "--diff", replacement.activation]).after.restoration, suspension)
  assert.deepEqual(cli([...show, "--history"]).items[0].restoration, suspension)
  const restoredCheck = cli(["unpause", "required", replacement.activation])
  assert.deepEqual(pinHistory(home, "reapproved", admin, stopPin.args).data.sources.suspensions, [
    suspension.checksum,
  ])
  const explained = cli(["delivery", "required", "earlier", "--explain"])
  assert.equal(explained.connection, plan.id)
  assert.equal(explained.definition, next)
  assert.equal(explained.reason, "tip_moved")
  assert.equal(explained.receipt.event.subject, initial)
  assert.equal(explained.current.activation, restoredCheck.activation)
  assert.deepEqual(cli(otherBranch), filtered)
  assert.deepEqual(cli(why), { ...skipped, current: restoredCheck })
  assert.equal(route(revived, "blocked", restoredCheck.activation).Delivery[0].observed, revived)
  assert.equal(entry().entry.state, "unchanged")
  assert.equal(cli(["poll", "required", "--plan"]).checkout.definition, revived)
  // Use real commits and one tree. Check both sides of the bounded walk
  // without launching one Git process per revision.
  const padding = Array.from(
    { length: 1025 },
    (_, i) =>
      `commit refs/heads/padding\ncommitter Tests <test@example.test> 1700000000 +0000\ndata 3\npad\n${i === 0 ? `from ${revived}\n` : ""}\n`,
  ).join("")
  execFileSync("/usr/bin/git", ["fast-import", "--quiet"], { cwd, env, input: padding })
  const last = git("rev-parse", "padding~1")
  git("update-ref", "refs/heads/main", last, revived)
  assert.equal(entry().entry.commits, 1025)
  assert.equal(route(last, "limit", restoredCheck.activation).Delivery[0].observed, last)
  const overflow = git("rev-parse", "padding")
  git("update-ref", "refs/heads/main", overflow, last)
  cli(["registration", "required", "--entry"], /1024/)
  cli(["poll", "required", "--track", restoredCheck.activation], /1024/)
  assert.deepEqual(cli(show), restoredCheck)
  assert.equal(route(overflow, "overflow", restoredCheck.activation), "Conflict")
  admin("audit", "--history", ...pin.args)
  console.log(
    "Passed: passive repository enrollment, independent approvals, recovery generations, first-parent continuity, removal, recreation and controller-side refusal",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
