// The prior binaries create both waits. The new controller must decline
// migration before touching the schema if it cannot support replay.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { previousCompiler } from "./toolchain.mjs"

const old = process.env.DANUBE_PREVIOUS_BUNDLE
const current = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
assert.ok(old?.startsWith("/") && old !== current)
const home = mkdtempSync(join(tmpdir(), "danube-wait-"))
const state = join(home, "state")
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")
const env = { HOME: home, TMPDIR: home, PATH: "/usr/bin", DANUBE_STATE: state }
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"))
  env[name] = process.env[name]
}
function call(binary, args, expected = 0, overrides = {}) {
  const proc = spawnSync(join(env.DANUBE_BACKEND, binary), args, {
    cwd: binary === "danube" ? home : state,
    env: { ...env, ...overrides },
    encoding: "utf8",
    timeout: 60000,
  })
  if (proc.error) throw proc.error
  assert.equal(proc.status, expected, `${args[0]}: ${proc.stderr}`)
  return expected ? proc.stderr : proc.stdout
}
const json = (...args) => JSON.parse(call("danube", args))
const upgrade = (...args) => call("danube-controller", ["upgrade", ...args])
const unchanged = () => {
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  try {
    assert.equal(db.prepare("SELECT format FROM installation").get().format, "danube-dev-17")
    assert.deepEqual(
      db.prepare("SELECT name FROM sqlite_master WHERE name IN ('check_logins','login_head')").all(),
      [],
    )
    return db.prepare("SELECT * FROM transitions ORDER BY rowid").all()
  } finally {
    db.close()
  }
}
try {
  env.DANUBE_BACKEND = old
  env.DANUBE_BLOOD_DIR = previousCompiler(old, env)
  env.DANUBE_EVALUATOR = join(old, "danube-evaluate")
  const executable = sha(env.DANUBE_EVALUATOR)
  mkdirSync(state, { mode: 0o700 })
  cpSync(join(import.meta.dirname, "repository/danube"), join(home, "danube"), { recursive: true })
  writeFileSync(join(home, "version"), "1.2.3\n")
  writeFileSync(
    join(home, "danube/pipelines/retry.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"unit", label:"Test", retry:ci.manual_retry(300), script:"echo original; exit 9" }
    plan.stages.push(ci.Stage { label:"Check", tasks:[task] })
}`,
  )
  const err = call("danube", ["check", "--pipeline", "retry", "--retain"], 3)
  const waiting = /^Run: ([0-9a-f-]+)/m.exec(err)[1]
  const retry = json("status", waiting)
  assert.equal(retry.jobs[0].state, "awaiting_retry")
  const { attempt, decision, deadline } = retry.jobs[0].failure
  const { run } = json("check", "--input", "version", "--enqueue", "--queue-timeout", "600")
  const dynamic = json("status", run)
  assert.equal(dynamic.jobs.length, 1)
  assert.ok(Date.parse(dynamic.queue_deadline) > Date.parse(deadline))
  const replacement = join(current, "danube-evaluate")
  const packaged = sha(replacement)
  const mixed = packaged !== executable
  const original = env.DANUBE_EVALUATOR
  env.DANUBE_EVALUATOR = replacement
  // Both admissions still go through the predecessor controller. Its
  // second admission uses the new executable with the same Wasmtime.
  const newer = mixed
    ? json("check", "--input", "version", "--enqueue", "--key", "new-evaluator").run
    : null
  if (newer) assert.notEqual(newer, run)
  const inbox = json("inbox", "--all")
  const rows = unchanged()
  rmSync(join(home, "danube"), { recursive: true })
  rmSync(join(home, "version"))
  env.DANUBE_BACKEND = current
  env.DANUBE_BLOOD_DIR = process.env.DANUBE_BLOOD_DIR
  if (mixed) env.DANUBE_REPLAY_EVALUATOR = original
  const wasmtime = sha(join(env.DANUBE_WASMTIME_LIB, "libwasmtime.so"))
  const preview = JSON.parse(upgrade("--plan"))
  assert.deepEqual(preview, {
    from: "danube-dev-17",
    to: "danube-dev-20",
    active: mixed ? 3 : 2,
    reservations: 0,
    replay_waits: mixed ? 2 : 1,
    replay_prefixes: 0,
    assigned: 0,
    bound: 0,
    retained: mixed ? 3 : 2,
    queue_waits: 1,
    retry_waits: 1,
    first_queue: { run, deadline: dynamic.queue_deadline },
    first_retry: { run: waiting, job: "unit", attempt, decision, deadline },
    evaluator: { executable, wasmtime },
    ...(mixed ? { second_evaluator: { executable: packaged, wasmtime } } : {}),
  })
  assert.deepEqual(unchanged(), rows)
  const guarded = ["--min-free", "1048576", "--window", "30"]
  const { guard, ...checked } = JSON.parse(upgrade("--plan", ...guarded))
  assert.deepEqual(checked, preview)
  assert.equal(guard.backup, undefined)
  assert.ok(guard.available_bytes >= guard.minimum_bytes)
  for (const flags of [["--plan"], []]) {
    for (const [minimum, seconds, reason] of [
      ["18446744073709551615", "1", /Insufficient state filesystem space/],
      ["1", "301", /Retry deadline/],
      ["1", "601", /Queue deadline/],
    ]) {
      assert.match(
        call("danube-controller", ["upgrade", ...flags, "--min-free", minimum, "--window", seconds], 1),
        reason,
      )
      assert.deepEqual(unchanged(), rows)
    }
  }
  for (const [overrides, reason] of [
    [{ DANUBE_EVALUATOR: join(home, "missing") }, /Missing Wasm evaluator/],
    [{ DANUBE_EVALUATOR: "/usr/bin/true" }, /Evaluator changed/],
    ...(mixed
      ? [
          [{ DANUBE_REPLAY_EVALUATOR: "" }, /Evaluator changed/],
          [{ DANUBE_REPLAY_EVALUATOR: "relative" }, /absolute DANUBE_REPLAY_EVALUATOR/],
          [{ DANUBE_REPLAY_EVALUATOR: "/usr/bin/true" }, /Evaluator changed/],
          [{ DANUBE_EVALUATOR: original }, /Evaluator changed/],
        ]
      : []),
    [{ DANUBE_WASMTIME_LIB: home }, /Cannot read Wasmtime/],
  ]) {
    for (const flags of [["--plan"], []]) {
      assert.match(call("danube-controller", ["upgrade", ...flags], 1, overrides), reason)
      assert.deepEqual(unchanged(), rows)
    }
  }
  for (const [work, kind] of [
    [retry, "execution"],
    [dynamic, "replay"],
  ]) {
    const object = join(state, "objects", work.source)
    const bytes = readFileSync(object)
    rmSync(object)
    for (const flags of [["--plan"], []]) {
      const error = call("danube-controller", ["upgrade", ...flags], 1)
      assert.match(error, new RegExp(`retained ${kind} inputs for ${work.run}: "snapshot"`))
      assert.deepEqual(unchanged(), rows)
    }
    writeFileSync(object, bytes, { mode: 0o600 })
  }
  const start = performance.now()
  upgrade(...guarded)
  const elapsed_ms = Math.ceil(performance.now() - start)
  assert.deepEqual(json("status", waiting), retry)
  assert.deepEqual(json("status", run), dynamic)
  assert.deepEqual(json("inbox", "--all"), inbox)
  const args = ["retry", waiting, "unit", attempt, String(decision)]
  const receipt = json(...args)
  assert.deepEqual(json(...args), receipt)
  call("danube", ["resume", waiting], 1)
  assert.equal(json("status", waiting).conclusion, "failed")
  assert.equal(call("danube", ["logs", attempt]), "original\n")
  call("danube", ["supervise", "--once"])
  const done = json("status", run)
  assert.equal(done.conclusion, "succeeded")
  assert.deepEqual(
    done.jobs.map((job) => job.id),
    ["version", "build"],
  )
  if (newer) {
    delete env.DANUBE_REPLAY_EVALUATOR
    call("danube", ["supervise", "--once"])
    assert.equal(json("status", newer).conclusion, "succeeded")
  }
  call("danube-controller", ["audit"])
  console.log(JSON.stringify({ exercise: "previous-wait", preview, packaged, run, waiting, elapsed_ms }))
} finally {
  rmSync(home, { recursive: true, force: true })
}
