import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { suiteObserver } from "./suite-observer.mjs"
import { suiteHistory } from "./suite-history.mjs"
import { shardRetry } from "./shard-retry.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const server = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-suites-"))
const state = join(home, "state")
const cwd = join(home, "checkout")
const archive = join(home, "archive")
const count = process.env.DANUBE_LONG_SUITE === "1" ? 80 : 4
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
const run = (args, code = 0, controller = false) => {
  const p = spawnSync(controller ? server : bin, args, {
    cwd: controller ? state : cwd,
    env,
    encoding: "utf8",
    timeout: 120000,
  })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr)
  return p
}
const json = (...args) => JSON.parse(run(args).stdout)
let controller, driver, base
const serve = async () => {
  controller = spawn(server, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  ;[base] = await once(createInterface({ input: controller.stdout }), "line", {
    signal: AbortSignal.timeout(10000),
  })
  env.DANUBE_PORT = "auto"
}
async function kill(proc) {
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    const exited = once(proc, "exit")
    proc.kill("SIGKILL")
    await exited
  }
  if (proc === controller) delete env.DANUBE_PORT
}
const show = (...args) => json("suite", "show", "qa", ...args)
const tests = (...args) => json("suite", "tests", "qa", ...args)
const testPage = (query, key = "worker") => {
  const credentials = JSON.parse(readFileSync(join(state, ".connection.json")))
  return fetch(`${base}/suite-tests`, {
    method: "POST",
    headers: { authorization: `Bearer ${credentials[key]}`, "content-type": "application/json" },
    body: JSON.stringify(query),
    signal: AbortSignal.timeout(10000),
  })
}
const advance = (id, generation, ...args) => ["suite", "run", "qa", id, generation, ...args]

// Reproduce loss between the controller commit and the driver's run-ID
// write. Exercise the private controller directly, without CLI preflight.
function interruptedAdmission(old, next) {
  const store = (value) => {
    const raw = JSON.stringify(value)
    const digest = createHash("sha256").update(raw).digest("hex")
    writeFileSync(join(state, "objects", digest), raw)
    return digest
  }
  const point = (record) => writeFileSync(join(state, "suites/qa"), store(record))
  const commit = (cmd) =>
    JSON.parse(
      execFileSync(server, ["stdio"], {
        cwd: state,
        env,
        input: JSON.stringify({ Commit: { 0: cmd } }),
        timeout: 15000,
      }),
    )
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const submission = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(old.results[0].run)
      .command,
  )
  db.close()
  assert.equal(commit(submission).Replayed[0].run, old.results[0].run)
  assert.equal(next.suite.template, old.suite.template)
  const snapshot = JSON.parse(readFileSync(join(state, "objects", submission.source)))
  for (const shard of [snapshot.shard, submission.graph.shard]) {
    shard.session = next.session
    shard.generation = next.suite.generation
    shard.count = next.suite.count
  }
  submission.key = `suite-${next.session}-1`
  submission.source = store(snapshot)
  assert.equal(commit(submission), "Conflict")
  const pending = { ...next, pending: true }
  point({ ...pending, claim: old.claim })
  assert.equal(commit(submission), "Conflict")
  point(pending)
  const { run } = commit(submission).Accepted[0]
  const assign = { kind: "assign", key: "premature", run, job: "accept", revision: 1 }
  assert.equal(commit(assign), "Conflict")
  const { claim, ...fields } = pending
  const bound = { ...fields, run, claim }
  point({ ...bound, claim: old.claim })
  assert.equal(commit(assign), "Conflict")
  point({ ...bound, state: "invalidated" })
  assert.equal(commit(assign), "Conflict")
  assert.equal(commit(submission).Replayed[0].run, run)
  point(pending)
  return run
}
try {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  const built = run([
    "run",
    "pack",
    "--pipeline",
    "package",
    "--input",
    "tools/pack.sh",
    "--input",
    "src/message.txt",
  ])
  const origin = /^Run: ([0-9a-f-]+)/m.exec(built.stderr)[1]
  const digest = json("status", origin).jobs[0].artifact.digest
  const candidate = json("candidate", "create", "--import", "api", origin, "pack", digest).candidate
  const flags = ["--pipeline", "acceptance", "--candidate", candidate]
  const owner = suiteObserver(home, run)
  const open = (prior, generation, total, seconds = 600, observed = false) => [
    "suite",
    "open",
    "qa",
    prior,
    generation,
    String(total),
    String(seconds),
    ...(observed ? owner.flags : []),
    ...flags,
  ]
  assert.match(run(["check", ...flags, "--enqueue"], 2).stderr, /suite open/)
  assert.match(run(open("new", "a", 81), 2).stderr, /shards/)
  const initial = json(...open("new", "a", count, 600, true))
  const session = initial.record.session
  assert.deepEqual(show(), initial)
  const empty = tests()
  assert.equal(empty.session, session)
  assert.equal(empty.summary.unstarted, count)
  assert.equal(empty.summary.executions, 0)
  assert.equal(empty.items.length, count)
  assert.ok(empty.items.every((item) => item.disposition === "unstarted" && !item.history))
  assert.match(run(advance(session, "a"), 2).stderr, /signed acceptance target claim/)
  const challenge = run(["suite", "request", "qa", session, "claim"]).stdout
  const attest = ["suite", "attest", "qa", session, "claim"]
  for (const bad of [
    owner.signature(challenge, owner.other),
    owner.signature(challenge, undefined, "danube-review-v1"),
    owner.signature(challenge.replace('"generation":"a"', '"generation":"b"')),
  ]) {
    assert.match(run([...attest, bad], 2).stderr, /Invalid acceptance target signature/)
    assert.deepEqual(show(), initial)
  }
  const claim = owner.sign(initial.record, "claim")
  const claimed = json(...claim)
  assert.deepEqual(json(...claim), claimed)
  const sample = (n, id = session) => ["suite", "sample", "qa", id, String(n)]
  assert.equal(run(sample(1), 2).stdout, "")
  assert.match(run(["suite", "request", "qa", session, "confirm"], 2).stderr, /unavailable/)
  assert.match(run(open(claimed.revision, "b", 2), 2).stderr, /reserved/)
  assert.match(run(["backup", archive], 1, true).stderr, /acceptance sessions/)
  const path = join(cwd, "danube/pipelines/acceptance.blood")
  const original = readFileSync(path, "utf8")
  writeFileSync(path, "invalid worktree source")
  await serve()
  // Stop at the boundary before the last shard. The controller and driver
  // both lose process state. The remaining shard must use the retained plan.
  for (let i = 1; i < count; i++) {
    const step = json(...advance(session, "a", "--once"))
    assert.equal(step.record.results.length, i)
    assert.equal(step.record.state, "active")
    assert.equal(step.record.pending, false)
  }
  await kill(controller)
  const before = show()
  assert.equal(before.record.results.length, count - 1)
  const progress = tests()
  assert.equal(progress.revision, before.revision)
  assert.equal(progress.summary.accepted, count - 1)
  assert.equal(progress.summary.unstarted, 1)
  assert.equal(progress.items.at(-1).disposition, "unstarted")
  // The final shard has not been admitted. Even with the original
  // evaluator installed for replay, a new shard requires that primary.
  const checkRuntime = ["upgrade", "--check-runtime"]
  const plan = JSON.parse(run(checkRuntime, 0, true).stdout)
  assert.equal(plan.active, 0)
  assert.equal(plan.acceptance.first.accepted, count - 1)
  assert.deepEqual(plan.acceptance.primary, plan.runtime.primary)
  env.DANUBE_REPLAY_EVALUATOR = env.DANUBE_EVALUATOR
  env.DANUBE_EVALUATOR = "/usr/bin/false"
  const refusal = run(checkRuntime, 1, true)
  assert.match(refusal.stderr, /Cannot admit next shard for qa/)
  assert.ok(refusal.stderr.includes(plan.runtime.primary.executable))
  env.DANUBE_EVALUATOR = env.DANUBE_REPLAY_EVALUATOR
  delete env.DANUBE_REPLAY_EVALUATOR
  assert.deepEqual(show(), before)
  await serve()
  const closing = JSON.parse(run(advance(session, "a"), 3).stdout)
  assert.equal(closing.record.state, "closing")
  for (const n of [0, "01", count + 1]) assert.equal(run(sample(n), 2).stdout, "")
  assert.equal(run(sample(1, "b".repeat(64)), 2).stdout, "")
  for (const n of [1, count]) {
    const observed = json(...sample(n))
    assert.deepEqual(observed.proof, closing.record.results[n - 1])
    assert.deepEqual(observed.shard, { session, ordinal: n, count, target: "qa", generation: "a" })
    assert.equal(createHash("sha256").update(JSON.stringify(observed.job)).digest("hex"), observed.proof.evidence)
    assert.equal(observed.job.report.stdout, `generation=a shard=${n}/${count}\n`)
  }
  assert.equal(tests().state, "closing")
  writeFileSync(path, original)
  await kill(controller)
  assert.match(run(checkRuntime, 1, true).stderr, /signed acceptance target cleanup/)
  assert.match(run(["backup", archive], 1, true).stderr, /acceptance sessions/)
  assert.match(run(open(closing.revision, "b", 2), 2).stderr, /reserved/)
  assert.match(run(["suite", "attest", "qa", session, "confirm", claim.at(-1)], 2).stderr, /signature/)
  assert.deepEqual(show(), closing)
  await serve()
  const confirmation = owner.sign(closing.record, "confirm")
  const finished = json(...confirmation)
  assert.deepEqual(json(...confirmation), finished)
  assert.equal(finished.record.state, "passed")
  assert.equal(run(sample(1), 2).stdout, "")
  assert.equal(finished.record.results.length, count)
  assert.deepEqual(finished.record.results.slice(0, -1), before.record.results)
  assert.equal(new Set(finished.record.results.map((result) => result.attempt)).size, count)
  assert.deepEqual(json(...advance(session, "a")), finished)
  const last = finished.record.results.at(-1)
  const evidence = (id, role = "worker") => {
    const access = JSON.parse(readFileSync(join(state, ".connection.json")))
    return fetch(`${base}/runs/${id}/evidence`, {
      headers: { authorization: `Bearer ${access[role]}` },
      signal: AbortSignal.timeout(10000),
    })
  }
  assert.equal((await evidence(last.run, "viewer")).status, 401)
  assert.equal((await evidence("missing")).status, 404)
  assert.equal((await evidence("BAD")).status, 400)
  const verified = await evidence(last.run)
  assert.equal(verified.status, 200)
  assert.equal(verified.headers.get("cache-control"), "no-store")
  assert.equal((await verified.json()).source, last.source)
  const report = tests()
  assert.equal(report.state, "passed")
  assert.equal(report.candidate, candidate)
  assert.equal(report.job, "accept")
  assert.equal(report.generation, "a")
  assert.equal(report.summary.accepted, count)
  assert.equal(report.summary.markers, count)
  assert.equal(report.summary.executions, count)
  assert.equal(report.summary.passed, count)
  assert.equal(report.summary.distinct_names, 1)
  assert.equal(report.summary.attempts, count)
  assert.equal(report.summary.retried, 0)
  assert.deepEqual(
    report.items.map((row) => row.history.run),
    finished.record.results.map((r) => r.run),
  )
  assert.deepEqual(report.items.at(-1).history, json("tests", last.run, "accept").current)
  assert.deepEqual(tests(before.revision), progress)
  const query = { target: "qa", revision: finished.revision }
  const substitute = async (record) => {
    const raw = JSON.stringify(record)
    const revision = createHash("sha256").update(raw).digest("hex")
    writeFileSync(join(state, "objects", revision), raw)
    try {
      assert.equal((await testPage({ ...query, revision })).status, 409)
      assert.equal(run(["suite", "tests", "qa", revision], 2).stdout, "")
    } finally {
      rmSync(join(state, "objects", revision))
    }
  }
  await substitute({ ...finished.record, release: { action: "confirm", signature: finished.record.claim } })
  await substitute({ ...finished.record, claim: finished.record.release.signature })
  assert.equal((await testPage(query, "viewer")).status, 401)
  assert.equal((await testPage({ ...query, first: 0 })).status, 400)
  assert.equal((await testPage({ ...query, first: 81 })).status, 400)
  if (count < 80) assert.equal((await testPage({ ...query, first: count + 1 })).status, 409)
  assert.equal((await testPage({ ...query, target: "another" })).status, 409)
  assert.equal((await testPage({ ...query, revision: session })).status, 409)
  const firstPage = await testPage(query)
  assert.equal(firstPage.status, 200)
  assert.equal(firstPage.headers.get("cache-control"), "no-store")
  const page = await firstPage.json()
  assert.deepEqual(page.items, report.items.slice(0, 8))
  assert.equal(page.next, count > 8 ? 9 : null)
  const tail = await (await testPage({ ...query, first: count })).json()
  assert.deepEqual(tail.items, [report.items.at(-1)])
  assert.equal(tail.next, null)
  const firstSource = join(state, "objects", finished.record.results[0].source)
  const saved = readFileSync(firstSource)
  writeFileSync(firstSource, "corrupt")
  assert.equal((await evidence(finished.record.results[0].run)).status, 409)
  assert.equal((await testPage(query)).status, 409)
  assert.equal(run(["suite", "tests", "qa"], 2).stdout, "")
  assert.match(run(advance(session, "a"), 2).stderr, /digest mismatch/)
  writeFileSync(firstSource, saved)
  assert.equal(json("status", last.run).shard.ordinal, count)
  assert.deepEqual(json("status", last.run).jobs[0].tests.policy.inventory, ["prefix", `shard-${count}`])
  assert.equal(last.passed, 2)
  assert.equal(run(["logs", last.attempt]).stdout, `generation=a shard=${count}/${count}\n`)
  assert.match(run(["resume", last.run], 2).stderr, /suite run/)
  assert.match(run(["rerun", last.run], 2).stderr, /new suite/)
  assert.match(
    run(["candidate", "evidence", candidate, last.run, "accept"], 2).stderr,
    /fresh required test/,
  )
  await kill(controller)
  const trace = suiteHistory({ home, state, server, env, run })
  const withdrawal = trace.invalidate(finished)
  const second = json(...open(withdrawal.retired.revision, "b", 2, 600, true))
  assert.equal(second.record.suite.previous, withdrawal.retired.revision)
  assert.match(
    run([...claim.slice(0, 3), second.record.session, "claim", claim.at(-1)], 2).stderr,
    /signature/,
  )
  const reserved = json(...owner.sign(second.record, "claim"))
  assert.match(run(advance(session, "a"), 2).stderr, /Stale/)
  const admitted = interruptedAdmission(finished.record, reserved.record)
  const waiting = tests()
  assert.equal(waiting.summary.pending, 1)
  assert.equal(waiting.items[0].history, null)
  assert.equal(waiting.summary.unstarted, 1)
  await serve()
  const recovered = json(...advance(second.record.session, "b", "--once"))
  assert.equal(recovered.record.results[0].run, admitted)
  assert.match(run(advance(second.record.session, "c"), 2).stderr, /Generation mismatch/)
  const changed = show()
  assert.equal(changed.record.state, "invalidated")
  assert.equal(changed.record.results.length, 1)
  assert.match(run(open(changed.revision, "c", 1), 2).stderr, /reserved/)
  const invalid = json(...owner.sign(changed.record, "discard"))
  assert.equal(invalid.record.release.action, "discard")
  assert.equal(JSON.parse(run(advance(second.record.session, "b"), 1).stdout).record.state, "invalidated")
  assert.deepEqual(show(finished.revision), finished)
  assert.deepEqual(tests(finished.revision), report)
  const drift = json(...open(invalid.revision, "b", 1, 600, true))
  json(...owner.sign(drift.record, "claim"))
  owner.replace("c")
  owner.replace("b")
  const uncertain = JSON.parse(run(advance(drift.record.session, "b"), 3).stdout)
  assert.equal(uncertain.record.state, "closing")
  assert.throws(() => owner.sign(uncertain.record, "confirm"), /target changed during suite/)
  const stopped = json("suite", "invalidate", "qa", drift.record.session)
  assert.match(run(["suite", "request", "qa", drift.record.session, "confirm"], 2).stderr, /unavailable/)
  const released = json(...owner.sign(stopped.record, "discard"))
  assert.equal(released.record.state, "invalidated")
  const retried = await shardRetry({
    state,
    server,
    env,
    path,
    original,
    owner,
    run,
    json,
    show,
    tests,
    open,
    advance,
    prior: released.revision,
    stop: () => kill(controller),
    start: serve,
  })
  writeFileSync(path, original.replace("shard-%s", "other-%s"))
  const misleading = json(...open(retried.prior, "c", 1))
  const partial = JSON.parse(run(advance(misleading.record.session, "c"), 1).stdout)
  assert.equal(partial.record.state, "failed")
  assert.equal(json("status", partial.record.run).conclusion, "failed")
  assert.equal(json("status", partial.record.run).jobs[0].tests.coverage, "partial")
  assert.deepEqual(partial.record.results, [])
  assert.equal(tests().summary.partial, 1)
  assert.deepEqual(tests().items[0].history.attempts[0].inventory_diff, {
    unreported: ["shard-1"],
    duplicates: [],
    unexpected: [1],
  })
  assert.equal(tests().summary.failed_shards, 1)
  assert.equal(tests().items[0].disposition, "rejected")
  await substitute({ ...partial.record, run: last.run })
  writeFileSync(path, original.replace('{"name":"prefix","result":"passed"},', ""))
  const markerOnly = json(...open(partial.revision, "marker", 1))
  const incomplete = JSON.parse(run(advance(markerOnly.record.session, "marker"), 1).stdout)
  assert.equal(incomplete.record.state, "failed")
  assert.equal(json("status", incomplete.record.run).jobs[0].tests.coverage, "partial")
  assert.deepEqual(tests().items[0].history.attempts[0].inventory_diff.unreported, ["prefix"])
  writeFileSync(
    path,
    original
      .replace('ci.inventory(.Json, ["prefix"])', "ci.json_tests(.Required)")
      .replace("shard-%s", "other-%s"),
  )
  const ordinary = json(...open(incomplete.revision, "unrelated", 1))
  const unrelated = JSON.parse(run(advance(ordinary.record.session, "unrelated"), 1).stdout)
  assert.equal(unrelated.record.state, "failed")
  assert.equal(json("status", unrelated.record.run).conclusion, "succeeded")
  assert.equal(tests().items[0].outcome, "succeeded")
  assert.equal(tests().summary.rejected, 1)
  assert.equal(tests().summary.markers, 0)
  writeFileSync(path, original.replace('> "$DANUBE_REPORT"', "> /dev/null"))
  const missing = json(...open(unrelated.revision, "d", 1))
  const rejected = JSON.parse(run(advance(missing.record.session, "d"), 1).stdout)
  assert.equal(rejected.record.state, "failed")
  assert.equal(json("status", rejected.record.run).jobs[0].tests.coverage, "missing")
  assert.equal(tests().summary.missing, 1)
  assert.deepEqual(tests().items[0].history.attempts[0].inventory_diff.unreported, ["prefix", "shard-1"])
  assert.equal(tests().summary.executions, 0)
  writeFileSync(path, original)
  const brief = json(...open(rejected.revision, "e", 1, 2, true))
  const delayed = owner.sign(brief.record, "claim")
  // The target was fenced, but the controller never received the claim.
  await delay(2100)
  assert.match(run(delayed, 2).stderr, /unavailable/)
  const expired = JSON.parse(run(advance(brief.record.session, "e"), 1).stdout)
  assert.equal(expired.record.state, "expired")
  assert.equal(expired.record.run, undefined)
  assert.match(run(open(expired.revision, "f", 2), 2).stderr, /reserved/)
  await kill(controller)
  assert.match(run(["backup", archive], 1, true).stderr, /acceptance sessions/)
  const clean = json(...owner.sign(expired.record, "discard"))
  assert.match(run(delayed, 2).stderr, /unavailable/)
  await serve()
  writeFileSync(path, original.replace('test "$1" -ge 1', 'sleep 2; test "$1" -ge 1'))
  const interrupted = json(...open(clean.revision, "f", 2))
  const start = advance(interrupted.record.session, "f")
  driver = spawn(bin, start, { env, cwd })
  const [line] = await once(createInterface({ input: driver.stderr }), "line", {
    signal: AbortSignal.timeout(10000),
  })
  assert.match(line, /^Run:/)
  await kill(driver)
  const pending = show()
  assert.equal(pending.record.pending, true)
  assert.equal(pending.record.run, line.slice(5))
  assert.equal(tests().items[0].history.run, pending.record.run)
  const retired = json("suite", "invalidate", "qa", interrupted.record.session)
  assert.equal(retired.record.pending, false)
  assert.equal(retired.record.state, "invalidated")
  assert.equal(json("status", pending.record.run).state, "finished")
  const cancelled = tests()
  assert.equal(cancelled.state, "invalidated")
  assert.equal(cancelled.summary.rejected, 1)
  assert.equal(cancelled.summary.unstarted, 1)
  assert.equal(cancelled.items[0].outcome, json("status", pending.record.run).conclusion)
  await kill(controller)
  const tamper = new DatabaseSync(join(state, "danube.db"))
  const lastTransition = tamper
    .prepare("SELECT rowid,command FROM transitions WHERE run=? ORDER BY revision DESC LIMIT 1")
    .get(last.run)
  const replace = tamper.prepare("UPDATE transitions SET command=? WHERE rowid=?")
  replace.run("{}", lastTransition.rowid)
  assert.equal(run(["suite", "show", "qa", finished.revision], 2).stdout, "")
  assert.equal(run(["suite", "tests", "qa", finished.revision], 2).stdout, "")
  replace.run(lastTransition.command, lastTransition.rowid)
  tamper.close()
  assert.deepEqual(tests(finished.revision), report)
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  assert.equal(db.prepare("SELECT count(*) n FROM runs WHERE active=1").get().n, 0)
  assert.equal(db.prepare("SELECT count(*) n FROM runs").get().n, count + 20)
  db.close()
  const pin = trace.replacement(withdrawal.second, retired.revision, withdrawal.retired.revision)
  trace.capacity(finished.record.suite, open)
  const manifest = run(["backup", archive], 0, true).stdout.trim()
  rmSync(state, { recursive: true })
  mkdirSync(state, { mode: 0o700 })
  run(["restore", archive, manifest, "--history", ...pin], 0, true)
  assert.deepEqual(show(), retired)
  assert.deepEqual(show(finished.revision), finished)
  const archived = tests(finished.revision)
  assert.equal(archived.summary.archived, count)
  assert.ok(archived.items.every((item) => item.archived))
  assert.deepEqual(
    archived.items.map((item) => item.history),
    report.items.map((item) => item.history),
  )
  assert.equal(tests(rejected.revision).summary.missing, 1)
  const recoveredRetry = tests(retried.finished.revision)
  assert.equal(recoveredRetry.summary.archived, 3)
  assert.deepEqual(recoveredRetry.items[1].history, retried.report.items[1].history)
  if (process.env.DANUBE_TEST_BUNDLE)
    console.log(
      JSON.stringify({
        exercise: "suites",
        candidate,
        session,
        prior: before.record.results.length,
        count,
        last,
        manifest,
        invalidated: invalid.revision,
        missing: rejected.record.run,
      }),
    )
  console.log(
    `Passed: ${count} actual shards, signed target claim and cleanup, restart before last, paged tests, incomplete inventories, expiry, invalidation, history rollback refusal and pinned restore`,
  )
} finally {
  await kill(driver)
  await kill(controller)
  rmSync(home, { recursive: true, force: true })
}
