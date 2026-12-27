// Rehearse a binary update without a schema migration. When available,
// use an independently built dev-20 installation and its original compiler.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  appendFileSync,
  chmodSync,
  cpSync,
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
import { previousCompiler } from "./toolchain.mjs"

const current = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const previous = process.env.DANUBE_RUNTIME_BUNDLE
const intermediate = process.env.DANUBE_INTERMEDIATE_BUNDLE
const home = mkdtempSync(join(tmpdir(), "danube-runtime-"))
const state = join(home, "state")
const cwd = join(home, "checkout")
const env = { HOME: home, TMPDIR: home, PATH: "/usr/bin", GIT_CONFIG_NOSYSTEM: "1", DANUBE_STATE: state }
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), name)
  env[name] = process.env[name]
}
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")
function call(binary, args, code = 0, overrides = {}) {
  const proc = spawnSync(join(env.DANUBE_BACKEND, binary), args, {
    env: { ...env, ...overrides },
    cwd: binary === "danube" ? cwd : (overrides.DANUBE_STATE ?? state),
    encoding: "utf8",
    timeout: 60000,
  })
  if (proc.error) throw proc.error
  assert.equal(proc.status, code, `${args.join(" ")}: ${proc.stderr || proc.stdout}`)
  if (code === 1 || code === 2) {
    assert.equal(proc.stdout, "")
    return proc.stderr
  }
  return proc.stdout.trim()
}
const json = (...args) => JSON.parse(call("danube", args))
const admin = (...args) => call("danube-controller", args)
const flags = ["upgrade", "--check-runtime"]
const preview = (code, ...args) => JSON.parse(call("danube-controller", [...flags, ...args], code))
const rows = () => {
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  try {
    return ["installation", "runs", "transitions", "deliveries"].map((table) =>
      db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    )
  } finally {
    db.close()
  }
}
try {
  mkdirSync(state, { mode: 0o700 })
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  const git = (...args) =>
    execFileSync(
      "/usr/bin/git",
      ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args],
      { cwd, env },
    )
  git("init", "-q", "-b", "main")
  writeFileSync(join(cwd, "version"), "1.2.3\n")
  git("add", ".")
  git("commit", "-qm", "Check")
  const primary = join(current, "danube-evaluate")
  const old = previous ? join(previous, "danube-evaluate") : join(home, "earlier")
  if (previous) {
    assert.ok(previous.startsWith("/") && previous !== current)
    env.DANUBE_BLOOD_DIR = previousCompiler(previous, env)
  } else {
    cpSync(primary, old)
    appendFileSync(old, "different build")
  }
  assert.notEqual(hash(old), hash(primary))
  const middle = intermediate ? join(intermediate, "danube-evaluate") : join(home, "middle")
  if (intermediate) {
    assert.ok(intermediate.startsWith("/") && previous)
  } else {
    cpSync(primary, middle)
    appendFileSync(middle, "intermediate build")
  }
  assert.equal(new Set([hash(old), hash(middle), hash(primary)]).size, 3)
  env.DANUBE_BACKEND = previous ?? current
  env.DANUBE_EVALUATOR = old
  admin("bootstrap")
  const connect = ["connect", "--repository", "catalog", "main"]
  json(...connect, "--expect", json(...connect, "--plan").id)
  const grants = ["--connection", "catalog", "--input", "version"]
  const approve = (...args) => {
    const plan = json(...args, ...grants, "--plan").after
    assert.equal(json(...args, ...grants, "--expect", plan.activation).activation, plan.activation)
    return plan
  }
  const first = approve("activate", "verify")
  const pending = json("poll", "verify").receipt.run
  const before = rows()
  const pointer = join(state, "registrations/verify")
  const original = readFileSync(pointer)
  env.DANUBE_BACKEND = current
  env.DANUBE_BLOOD_DIR = process.env.DANUBE_BLOOD_DIR
  env.DANUBE_EVALUATOR = primary
  call("danube-controller", ["upgrade", "--plan", "--check-runtime"], 2)
  call("danube-controller", ["upgrade", "--plan"], 1)
  // The runtime-only path must never create missing history heads,
  // migrate an older format, or accept an orphaned custody record.
  for (const [name, sql, reason] of [
    ["schema", "UPDATE installation SET format='danube-dev-19'", /requires danube-dev-20/],
    ["missing", "DROP TABLE access_head", /Database error/],
    ["extra", "INSERT INTO custody_heads VALUES('unknown','bad')", /Unexpected custody head/],
  ]) {
    const fork = join(home, name)
    cpSync(state, fork, { recursive: true })
    const db = new DatabaseSync(join(fork, "danube.db"))
    db.exec(sql)
    db.close()
    assert.match(
      call("danube-controller", flags, 1, { DANUBE_STATE: fork, DANUBE_REPLAY_EVALUATOR: old }),
      reason,
    )
    const check = new DatabaseSync(join(fork, "danube.db"), { readOnly: true })
    assert.equal(
      check.prepare("SELECT format FROM installation").get().format,
      name === "schema" ? "danube-dev-19" : "danube-dev-20",
    )
    if (name === "missing")
      assert.equal(
        check.prepare("SELECT count(*) n FROM sqlite_master WHERE name='access_head'").get().n,
        0,
      )
    check.close()
  }
  const missing = call("danube-controller", flags, 1)
  assert.match(missing, /Evaluator changed/)
  assert.ok(missing.includes(pending) && missing.includes(first.evaluator.executable))
  assert.match(
    call("danube-controller", flags, 1, { DANUBE_REPLAY_EVALUATOR: "/usr/bin/true" }),
    /Evaluator changed/,
  )
  env.DANUBE_REPLAY_EVALUATOR = old
  const budget = ["--min-free", "1048576", "--window", "30"]
  const plan = preview(3, ...budget)
  assert.equal(plan.from, "danube-dev-20")
  assert.equal(plan.to, plan.from)
  assert.equal(plan.active, 1)
  assert.equal(plan.replay_waits, 1)
  assert.deepEqual(plan.evaluator, first.evaluator)
  assert.equal(plan.guard.window_seconds, 30)
  assert.deepEqual(plan.runtime, {
    primary: { executable: hash(primary), wasmtime: first.evaluator.wasmtime },
    registrations: 1,
    blocked: 1,
    replacements: [
      { registration: "verify", activation: first.activation, paused: false, evaluator: first.evaluator },
    ],
  })
  assert.deepEqual(rows(), before)
  assert.deepEqual(readFileSync(pointer), original)
  assert.match(call("danube-controller", flags, 1, { DANUBE_WASMTIME_LIB: home }), /Wasmtime/)
  writeFileSync(join(home, "libwasmtime.so"), "unexpected bytes")
  assert.match(
    call("danube-controller", flags, 1, { DANUBE_WASMTIME_LIB: home }),
    /Wasmtime runtime digest/,
  )
  const module = join(state, "objects", first.module)
  renameSync(module, `${module}.saved`)
  try {
    assert.match(call("danube-controller", flags, 1), /Missing|unsafe/)
  } finally {
    renameSync(`${module}.saved`, module)
  }
  json("pause", "verify", first.activation)
  const paused = preview(0)
  assert.equal(paused.runtime.blocked, 0)
  assert.equal(paused.runtime.replacements[0].paused, true)
  env.DANUBE_BACKEND = intermediate ?? current
  env.DANUBE_EVALUATOR = middle
  const next = approve("replace", "verify", first.activation)
  assert.notEqual(next.activation, first.activation)
  json("unpause", "verify", next.activation)
  const second = json("poll", "verify").receipt.run
  assert.notEqual(second, pending)
  env.DANUBE_BACKEND = current
  const mixed = preview(0)
  assert.deepEqual(mixed.runtime.replacements, [])
  assert.equal(mixed.runtime.registrations, 1)
  assert.equal(mixed.replay_waits, 2)
  assert.deepEqual(mixed.evaluator, first.evaluator)
  assert.deepEqual(mixed.second_evaluator, next.evaluator)
  assert.equal(mixed.additional_evaluators, undefined)
  env.DANUBE_EVALUATOR = primary
  const saved = rows()
  const unavailable = () => {
    const reason = call("danube-controller", flags, 1)
    assert.ok(reason.includes(second) && reason.includes(hash(middle)), reason)
    assert.deepEqual(rows(), saved)
    return reason
  }
  assert.match(unavailable(), /Evaluator changed/)
  const replay = join(home, "replay")
  mkdirSync(replay, { mode: 0o700 })
  env.DANUBE_REPLAY_EVALUATOR = replay
  const retain = (file) => join(replay, `danube-evaluate-${hash(file)}`)
  cpSync(old, retain(old))
  assert.match(unavailable(), /Missing historical/)
  symlinkSync(middle, retain(middle))
  assert.match(unavailable(), /trusted historical/)
  rmSync(retain(middle))
  cpSync(old, retain(middle))
  assert.match(unavailable(), /Evaluator changed/)
  rmSync(retain(middle))
  cpSync(middle, retain(middle))
  chmodSync(retain(middle), 0o770)
  assert.match(unavailable(), /trusted historical/)
  chmodSync(retain(middle), 0o500)
  chmodSync(replay, 0o770)
  assert.match(call("danube-controller", flags, 1), /trusted replay directory/)
  chmodSync(replay, 0o700)
  // Both binaries are available for replay. A new commit on the old
  // registration still needs a replacement approved on the new primary.
  const blocked = preview(3)
  assert.equal(blocked.runtime.replacements[0].activation, next.activation)
  writeFileSync(join(cwd, "version"), "1.2.4\n")
  git("commit", "-qam", "Next release")
  call("danube", ["poll", "verify"], 2)
  assert.deepEqual(rows(), saved)
  json("pause", "verify", next.activation)
  const last = approve("replace", "verify", next.activation)
  assert.equal(last.evaluator.executable, hash(primary))
  json("unpause", "verify", last.activation)
  const fresh = json("poll", "verify").receipt.run
  const three = preview(0)
  assert.equal(three.replay_waits, 3)
  assert.deepEqual(three.evaluator, first.evaluator)
  assert.deepEqual(three.second_evaluator, next.evaluator)
  assert.deepEqual(three.additional_evaluators, [last.evaluator])
  assert.deepEqual(three.runtime.replacements, [])
  rmSync(join(cwd, ".git"), { recursive: true })
  assert.deepEqual(preview(0), three)
  for (let i = 0; i < 3; i++) call("danube", ["supervise", "--once"])
  delete env.DANUBE_REPLAY_EVALUATOR
  rmSync(replay, { recursive: true })
  for (const id of [pending, second, fresh]) assert.equal(json("status", id).conclusion, "succeeded")
  const archive = join(home, "archive")
  const digest = admin("backup", archive)
  const drained = preview(0, ...budget, "--backup", archive, digest, "--max-age", "600")
  assert.equal(drained.guard.backup.manifest, digest)
  assert.equal(drained.active, 0)
  assert.equal(drained.evaluator, undefined)
  assert.equal(drained.second_evaluator, undefined)
  assert.equal(drained.additional_evaluators, undefined)
  assert.equal(drained.runtime.blocked, 0)
  admin("audit")
  console.log(
    JSON.stringify({
      exercise: "runtime-upgrade",
      previous: previous ? hash(join(previous, "SHA256SUMS")) : null,
      intermediate: intermediate ? hash(join(intermediate, "SHA256SUMS")) : null,
      pending,
      second,
      fresh,
      evaluators: [first, next, last].map((p) => p.evaluator.executable),
      runtime: plan.runtime,
    }),
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
