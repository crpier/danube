import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { liveHolds } from "./holds.mjs"
import { pinHistory } from "./history-pin.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const server = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-retention-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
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
const run = (exe, args, code = 0) => {
  const p = spawnSync(exe, args, {
    cwd: exe === bin ? cwd : env.DANUBE_STATE,
    env,
    timeout: 60000,
    encoding: "utf8",
  })
  if (p.error) throw p.error
  assert.equal(p.status, code, `${args.join(" ")}: ${p.stderr}`)
  if (code) assert.equal(p.stdout, "")
  return p
}
const cli = (...args) => JSON.parse(run(bin, args).stdout)
const offline = (...args) => JSON.parse(run(server, args).stdout)
const deny = (...args) => run(server, args, 1).stderr
const rejected = (...args) => run(bin, args, 2).stderr
const execute = (...args) => /^Run: ([0-9a-f-]+)/m.exec(run(bin, args).stderr)[1]
const get = (id, job = "pack") => execFileSync(bin, ["artifact", id, job], { env, cwd })
const inspect = (id, job = "pack") => offline("retention", id, job)
const status = (id) => cli("status", id)
const check = [
  "check",
  "--pipeline",
  "package",
  "--input",
  "tools/pack.sh",
  "--input",
  "src/message.txt",
  "--input",
  "tests/expected.txt",
  "--retain",
]
let child
async function stop() {
  if (child && child.signalCode === null && child.exitCode === null) {
    const exited = once(child, "exit")
    child.kill("SIGKILL")
    await exited
  }
  delete env.DANUBE_PORT
}
try {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  const first = execute(...check)
  const before = status(first)
  const pack = before.jobs[0]
  const digest = pack.artifact.digest
  const bytes = get(first)
  const path = join(state, "objects/artifacts", digest)
  const grant = ["--import", "upstream", first, "pack", digest]
  const reuse = execute("rerun", first, "--job", "verify")
  assert.equal(status(reuse).jobs[0].reused_attempt, pack.attempt)
  const reused = cli("diagnose", reuse, "pack")
  assert.equal(reused.status.state, "reused")
  assert.deepEqual(reused.attempts, [])
  assert.deepEqual(reused.actions, [])
  const times = cli("timings", reuse)
  assert.deepEqual(times.jobs[0].steps, [{ phase: "reused", from: 1, elapsed_ms: null }])
  assert.equal(times.totals.peak_attempts, 1)
  assert.deepEqual(times.critical_path, [
    { kind: "job", job: "verify", from: 1, through: times.revision, elapsed_ms: times.elapsed_ms },
  ])
  // Both consumers are ready together. Only the last one to commit
  // belongs on the path, regardless of declaration or dispatch order.
  const initial = cli("timings", first)
  const last = initial.jobs.filter((job) => job.steps.at(-1).from === initial.revision)
  assert.equal(last.length, 1)
  assert.ok(["verify", "inspect"].includes(last[0].job))
  assert.deepEqual(
    initial.critical_path.map((s) => s.job),
    ["pack", last[0].job],
  )
  assert.equal(initial.critical_path[1].from, initial.jobs[0].steps.at(-1).from)
  assert.equal(times.totals.bound_ms, times.jobs[1].steps.find((s) => s.phase === "bound").elapsed_ms)
  const estimates = (id) => cli("timings", id, "--estimates").estimates
  assert.deepEqual(estimates(first), { truncated: false, jobs: [] })
  const prediction = estimates(reuse)
  assert.equal(prediction.truncated, false)
  assert.deepEqual(prediction.jobs, [
    {
      job: "verify",
      milliseconds: prediction.jobs[0].milliseconds,
      p95_ms: prediction.jobs[0].milliseconds,
      samples: 1,
      match: "same",
    },
  ])
  assert.ok(prediction.jobs[0].milliseconds > 0)
  const db = new DatabaseSync(join(state, "danube.db"))
  const report = JSON.parse(
    db
      .prepare("SELECT command FROM transitions WHERE run=? AND attempt=? ORDER BY revision DESC LIMIT 1")
      .get(first, pack.attempt).command,
  )
  assert.equal(report.kind, "report")
  const submission = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(first).command,
  )
  db.exec("DROP TABLE access_head; DROP TABLE custody_heads")
  db.exec(
    "DROP TABLE session_end_head; DROP TABLE session_ends; DROP TABLE login_head; DROP TABLE check_logins; DROP TABLE github_checks; DROP TABLE github_pushes; DROP TABLE guest_probes; DROP TABLE report_policy; DROP TABLE share_grants; DROP TABLE share_policy; DROP TABLE reservations; DROP TABLE fleet; DROP TABLE recovery; DROP TABLE access_events; DROP TABLE notices; DROP TABLE notice_route; DROP TABLE custody; UPDATE installation SET format='danube-dev-5'",
  )
  db.close()
  run(server, ["upgrade"])
  assert.deepEqual(status(first), before)
  assert.equal(inspect(first).receipt.revision, 0)
  assert.match(rejected("holds", reuse, "pack"), /Cannot verify/)
  assert.match(rejected("holds", first, "pack", "expire", digest, "0", "cleanup"), /Usage:/)
  assert.match(deny("retention", reuse, "pack"), /directly executed/)
  const hold = ["retention", first, "pack", "hold", digest, "0", "audit"]
  const held = offline(...hold)
  assert.deepEqual(held.receipt.holds, ["audit"])
  const baseline = pinHistory(home, "held", (...args) => run(server, args).stdout)
  assert.deepEqual(baseline.data.custody, [1])
  assert.deepEqual(offline(...hold), held)
  assert.match(deny(...hold.slice(0, -1), "other"), /Stale/)
  const expire = (id, rev = "0", job = "pack") => ["retention", id, job, "expire", digest, rev, "cleanup"]
  assert.match(deny(...expire(first, "1")), /held/)
  assert.match(deny("retention", first, "pack", "release", digest, "1", "wrong"), /hold change/)
  assert.equal(offline("retention", first, "pack", "release", digest, "1", "audit").receipt.revision, 2)
  assert.match(deny(...hold), /Stale/)
  const imported = cli(
    "check",
    "--pipeline",
    "consume",
    "--input",
    "tests/expected.txt",
    ...grant,
    "--enqueue",
  ).run
  assert.match(deny(...expire(first, "2")), /active runs/)
  const activeHold = ["holds", first, "pack", "add", digest, "2", "queued"]
  assert.deepEqual(cli(...activeHold).holds, ["queued"])
  run(bin, ["supervise", "--once"])
  assert.deepEqual(cli(...activeHold).holds, ["queued"])
  assert.match(deny(...expire(first, "3")), /held/)
  assert.deepEqual(cli("holds", first, "pack", "remove", digest, "3", "queued").holds, [])
  assert.deepEqual(get(imported, "check"), bytes)
  const locked = spawnSync("/usr/bin/flock", ["-s", state, server, ...expire(first, "2")], {
    cwd: state,
    env,
    encoding: "utf8",
  })
  assert.equal(locked.status, 1)
  assert.match(locked.stderr, /ownership/)
  const gone = offline(...expire(first, "4"))
  assert.ok(gone.receipt.expired)
  assert.deepEqual(offline(...expire(first, "4")), gone)
  assert.equal(cli("holds", first, "pack").expired, true)
  assert.match(rejected("holds", first, "pack", "add", digest, "5", "late"), /Cannot verify/)
  assert.equal(status(first).revision, before.revision)
  assert.equal(status(first).jobs[0].artifact_expired, true)
  assert.equal(status(reuse).jobs[0].artifact_expired, true)
  assert.match(rejected("artifact", first, "pack"), /expired/)
  assert.match(rejected("artifact", reuse, "pack"), /expired/)
  assert.match(rejected("candidate", "create", ...grant), /expired/)
  assert.match(rejected("rerun", first, "--job", "verify", "--plan"), /expired/)
  assert.match(rejected("rerun", imported, "--plan"), /expired/)
  assert.deepEqual(get(imported, "check"), bytes)
  const live = offline("prune", digest)
  assert.equal(live.references, 2)
  assert.equal(live.live, 1)
  assert.match(deny("prune", digest, "--expect", live.generation), /live references/)
  offline(...expire(imported, "0", "check"))
  const dead = offline("prune", digest)
  assert.equal(dead.live, 0)
  assert.notEqual(dead.generation, live.generation)
  const remove = ["prune", digest, "--expect", dead.generation]
  const clone = join(home, "copy")
  writeFileSync(clone, bytes)
  rmSync(path)
  symlinkSync(clone, path)
  assert.match(deny(...remove), /unsafe file/)
  rmSync(path)
  writeFileSync(path, "bad")
  assert.match(deny(...remove), /mismatched content/)
  writeFileSync(path, bytes)
  const alias = join(home, "expired-alias")
  linkSync(path, alias)
  try {
    assert.match(deny(...remove), /unsafe file/)
    for (const flags of [[], ["--early-resume"], ["--early-resume", "--pin-artifacts"]]) {
      const archive = join(home, `alias-backup-${flags.length}`)
      assert.match(deny("backup", archive, ...flags), /unsafe file/)
      assert.equal(existsSync(join(archive, "manifest.json")), false)
    }
    assert.deepEqual(readFileSync(path), bytes)
  } finally {
    rmSync(alias)
  }
  assert.deepEqual(offline(...remove), { ...dead, present: false })
  assert.ok(!existsSync(path))
  assert.equal(cli("expire-artifact", first, "pack", digest, "4", "cleanup").expired, true)
  assert.deepEqual(offline(...remove), { ...dead, present: false })
  const pruned = join(home, "pruned")
  const checksum = run(server, ["backup", pruned]).stdout.trim()
  const copy = join(home, "pruned-state")
  mkdirSync(copy, { mode: 0o700 })
  env.DANUBE_STATE = copy
  run(server, ["restore", pruned, checksum])
  assert.deepEqual(cli("timings", reuse), times)
  assert.deepEqual(estimates(reuse), { truncated: false, jobs: [] })
  const renewed = offline("prune", digest)
  assert.notEqual(renewed.generation, dead.generation)
  assert.deepEqual(renewed, { ...dead, present: false, generation: renewed.generation })
  assert.match(deny(...remove), /Stale prune generation/)
  assert.deepEqual(offline("prune", digest, "--expect", renewed.generation), renewed)
  assert.match(rejected("artifact", first, "pack"), /expired/)
  env.DANUBE_STATE = state
  child = spawn(server, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  const [base] = await once(createInterface({ input: child.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  const { worker } = JSON.parse(readFileSync(join(state, ".connection.json")))
  const post = async (command, expected) => {
    const response = await fetch(`${base}/commands`, {
      method: "POST",
      headers: { authorization: `Bearer ${worker}`, "content-type": "application/json" },
      body: JSON.stringify(command),
    })
    assert.equal(response.status, expected)
    if (response.ok) return response.json()
    await response.body?.cancel()
  }
  assert.equal((await post(report, 200)).attempt, pack.attempt)
  // A fresh completion needs independently verified bytes. A rejected
  // report must leave its key unused and the dependent checks waiting.
  const { run: manual } = await post({ ...submission, key: "manual" }, 201)
  const { attempt } = await post(
    { kind: "assign", key: "assign", run: manual, revision: 1, job: "pack" },
    201,
  )
  await post({ kind: "bind", key: "bind", run: manual, attempt, container: "a".repeat(64) }, 201)
  const result = { ...report, run: manual, attempt, key: "report" }
  await post(result, 409)
  writeFileSync(path, "wrong")
  await post(result, 409)
  assert.equal(status(manual).revision, 3)
  assert.equal(status(manual).jobs[1].state, "waiting")
  rmSync(path)
  await post({ kind: "cancel", key: "cancel", run: manual }, 201)
  const stopped = structuredClone(result)
  delete stopped.result.artifact
  stopped.result.code = 1
  await post(stopped, 201)
  const rerun = {
    kind: "rerun",
    parent: first,
    source: before.source,
    revision: before.revision,
    selected: "verify",
    supervised: true,
    key: "fresh",
  }
  await post(rerun, 409)
  const previous = status(imported)
  await post(
    { ...rerun, parent: imported, source: previous.source, revision: previous.revision, selected: "" },
    409,
  )
  assert.match(deny(...remove), /ownership/)
  const next = execute("rerun", first)
  assert.deepEqual(get(next), bytes)
  assert.deepEqual(estimates(reuse), prediction)
  const projected = estimates(next)
  assert.deepEqual(
    projected.jobs.map(({ job, samples }) => [job, samples]),
    [
      ["pack", 1],
      ["verify", 2],
      ["inspect", 1],
    ],
  )
  const {
    held: liveReceipt,
    added,
    release,
  } = await liveHolds({ base, state, cli, rejected, get, run: next, digest, path, bytes })
  assert.match(rejected("artifact", first, "pack"), /expired/)
  assert.match(
    rejected("access", "issue", "bot", first, "pack", "60", "--artifact", pack.attempt, digest),
    /409/,
  )
  assert.equal(status(first).jobs[0].artifact_expired, true)
  await stop()
  assert.deepEqual(cli(...added), liveReceipt)
  assert.deepEqual(estimates(next), projected)
  assert.deepEqual(inspect(next).receipt.holds, liveReceipt.holds)
  assert.match(deny(...expire(next, "1")), /held/)
  assert.deepEqual(cli(...release).holds, [])
  assert.equal(
    offline("retention", next, "pack", "release", digest, "1", liveReceipt.holds[0]).receipt.revision,
    2,
  )
  assert.match(rejected(...added), /Cannot verify/)
  assert.match(deny(...remove), /Stale prune generation/)
  assert.deepEqual(get(next), bytes)
  const { candidate } = cli("candidate", "create", "--import", "pkg", next, "pack", digest)
  assert.deepEqual(inspect(next).candidates, [candidate])
  assert.match(deny(...expire(next, "2")), /held by a candidate/)
  // The full rerun above still has a parent. Produce the same bytes from
  // a separate original admission to check that custody is receipt-specific.
  const independent = execute(...check)
  assert.equal(status(independent).jobs[0].artifact.digest, digest)
  assert.deepEqual(get(independent), bytes)
  const latest = pinHistory(home, "latest", (...args) => run(server, args).stdout, baseline.args)
  assert.ok(latest.data.runs > baseline.data.runs)
  assert.deepEqual(latest.data.custody, [5, 1, 2, 0])
  const archive = join(home, "archive")
  const pin = run(server, ["backup", archive]).stdout.trim()
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  env.DANUBE_STATE = restored
  run(server, ["restore", archive, pin])
  assert.deepEqual(inspect(first), gone)
  assert.deepEqual(get(next), bytes)
  assert.match(rejected("artifact", first, "pack"), /expired/)
  const generation = offline("audit").recovery.generation
  assert.match(deny(...expire(next)), /recovery/)
  assert.match(deny(...expire(next), "--recovery", "a".repeat(64)), /recovery/)
  assert.match(deny(...expire(next, "2"), "--recovery", generation), /held by a candidate/)
  const restoreHold = ["holds", next, "pack", "add", digest, "2", "archive"]
  assert.match(rejected(...restoreHold), /Cannot verify/)
  assert.match(rejected(...restoreHold, "--recovery", "a".repeat(64)), /Cannot verify/)
  assert.equal(cli("holds", next, "pack").generation, generation)
  assert.deepEqual(cli(...restoreHold, "--recovery", generation).holds, ["archive"])
  const protect = ["retention", next, "pack", "hold", digest, "2", "archive", "--recovery", generation]
  assert.deepEqual(offline(...protect).receipt.holds, ["archive"])
  assert.deepEqual(
    cli("holds", next, "pack", "remove", digest, "3", "archive", "--recovery", generation).holds,
    [],
  )
  assert.match(deny(...expire(next, "4"), "--recovery", generation), /held by a candidate/)
  assert.deepEqual(offline("audit", "--history", ...latest.args).custody, [5, 1, 4, 0])
  // A later producer supplies identical bytes. Dropping only the final
  // expiry would otherwise leave a legal, apparently readable receipt.
  const truncated = new DatabaseSync(join(restored, "danube.db"))
  assert.equal(gone.receipt.history.at(-1).action, "expire")
  truncated
    .prepare("UPDATE custody SET history=? WHERE run=?")
    .run(JSON.stringify(gone.receipt.history.slice(0, -1)), first)
  truncated.close()
  for (const id of [first, reuse, next]) assert.match(rejected("artifact", id, "pack"), /Database error/)
  assert.match(rejected("prune-artifact", digest), /Database error/)
  assert.match(deny("prune", digest), /Database error/)
  assert.deepEqual(get(independent), bytes)
  const damaged = new DatabaseSync(join(restored, "danube.db"))
  damaged.prepare("DELETE FROM custody WHERE run=?").run(first)
  damaged.close()
  for (const id of [first, reuse, next]) assert.match(rejected("artifact", id, "pack"), /Database error/)
  assert.deepEqual(get(independent), bytes)
  assert.match(deny("prune", digest), /Database error/)
  if (process.env.DANUBE_TEST_BUNDLE)
    console.log(
      JSON.stringify({
        exercise: "retention",
        first,
        attempt: pack.attempt,
        digest,
        reuse,
        imported,
        checksum,
        pin,
      }),
    )
  console.log(
    "Passed: custody upgrade, holds, expiry, independent duplicate bytes, reuse and import refusal, generation-fenced pruning, lost report, candidate pin and restore",
  )
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
