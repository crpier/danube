import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { newPublicKey } from "./login-keys.mjs"
import { suiteObserver } from "./suite-observer.mjs"

// An approval from the target owner cannot release a worker reservation.
// Check both the decision and historical command order on a real link.
export function linkedShardRetry({ home, state, cwd, cli, source, admin, remember }) {
  const json = (...args) => JSON.parse(cli(args))
  const owner = suiteObserver(home, (args) => ({ stdout: cli(args) + "\n" }))
  const path = join(cwd, "danube/pipelines/acceptance.blood")
  const script = readFileSync(path, "utf8")
    .replace("shard: ci.shard(),", "shard: ci.shard(), retry: ci.manual_retry(300),")
    .replace('imported("api")', 'imported("source")')
    .replace("\\000\\377", "\\377\\000")
    .replace('"prefix","result":"passed"', '"prefix","result":"failed"')
  writeFileSync(path, script)
  const { candidate } = json("candidate", "create", ...source)
  const { record } = json(
    "suite",
    "open",
    "qa",
    "new",
    "linked",
    "1",
    "600",
    ...owner.flags,
    "--pipeline",
    "acceptance",
    "--candidate",
    candidate,
  )
  json(...owner.sign(record, "claim"))
  const drive = ["suite", "run", "qa", record.session, "linked"]
  cli(drive, 3)
  const { record: pending } = json("suite", "show", "qa")
  const id = pending.run
  remember(id)
  const db = new DatabaseSync(join(state, "danube.db"))
  try {
    const graph = JSON.parse(db.prepare("SELECT graph FROM runs WHERE id=?").get(id).graph)
    const { failure } = graph.stages[0].jobs[0]
    const signed = owner.sign(pending, "retry", failure)
    const { released, container, proof } = db
      .prepare("SELECT released,container,proof FROM reservations WHERE attempt=?")
      .get(failure.attempt)
    assert.ok(released > 0)
    assert.match(proof, /BEGIN SSH SIGNATURE/)
    const update = db.prepare("UPDATE reservations SET released=?, container=?, proof=? WHERE attempt=?")
    try {
      update.run(0, "", "", failure.attempt)
      cli(signed, 2)
      update.run(released, container, pending.claim, failure.attempt)
      cli(signed, 2)
    } finally {
      update.run(released, container, proof, failure.attempt)
    }
    assert.equal(json(...signed).revision, 5)
    const at = db.prepare("SELECT rowid FROM transitions WHERE run=? AND revision=5").get(id).rowid
    try {
      update.run(at, container, proof, failure.attempt)
      cli(["suite", "tests", "qa"], 2)
    } finally {
      update.run(released, container, proof, failure.attempt)
    }
    cli(drive, 1)
    const { record: ended } = json("suite", "show", "qa")
    const { summary, items } = json("suite", "tests", "qa")
    assert.equal(summary.retried, 1)
    assert.equal(summary.failed, 2)
    for (const { attempt } of items[0].history.attempts)
      assert.equal(admin("attempt", attempt).phase, "retired")
    json(...owner.sign(ended, "discard"))
    console.log(JSON.stringify({ exercise: "linked-shard-retry", run: id, summary }))
  } finally {
    db.close()
  }
}

function reviewRetried({ state, run, json, owner, path, original, finished }) {
  const { suite } = finished.record
  // Joint evidence is still a separate, clean run, even when the
  // acceptance policy explicitly permits an observed second attempt.
  writeFileSync(
    path,
    original.replace("shard: ci.shard(),", "").replace(
      /script: r#"[\s\S]*?"#,/,
      `script: r#"test -s package.bin
            echo '[{"name":"prefix","result":"passed"}]' > "$DANUBE_REPORT""#,`,
    ),
  )
  const check = run(["check", "--pipeline", "acceptance", "--candidate", suite.candidate])
  const joint = /^Run: ([0-9a-f-]+)/m.exec(check.stderr)[1]
  const policyFile = join(state, "..", "allow-retried.json")
  const rosterFile = join(state, "..", "qa-roster.json")
  const members = [
    { id: "dev", key: newPublicKey(join(state, "..", "qa-requester")), active: true, kind: "person" },
    { id: "ana", key: owner.otherKey, active: true, kind: "person" },
  ]
  writeFileSync(rosterFile, JSON.stringify({ observed: new Date().toISOString(), members }))
  const install = ["roster", "set", "new", rosterFile]
  const policy = {
    target: "gated",
    roster: json(...install, "--expect", json(...install, "--plan").digest).revision,
    requester: "dev",
    lifetime: 600,
    test_source: json("status", joint).source,
    test_job: "accept",
    reviewers: [{ id: "ana", key: owner.otherKey }],
    slots: [{ id: "release", people: ["ana"] }],
    acceptance: {
      target: "qa",
      generation: suite.generation,
      count: suite.count,
      template: suite.template,
      revision: finished.revision,
      max_age: 600,
      observer: owner.observer,
    },
  }
  const open = ["review", "open", "gated", "new", policyFile, suite.candidate, joint, "accept"]
  writeFileSync(policyFile, JSON.stringify(policy))
  assert.match(run(open, 2).stderr, /does not satisfy/)
  policy.acceptance.allow_retried = true
  writeFileSync(policyFile, JSON.stringify(policy))
  const revision = run(open).stdout.trim()
  const packet = run(["review", "ballot", "gated", revision, "ana", "release", "approve"]).stdout
  assert.deepEqual(JSON.parse(packet).acceptance, policy.acceptance)
  const ballot = join(state, "..", "qa-ballot")
  writeFileSync(ballot, packet)
  const signature = owner.signature(packet, owner.other, "danube-review-v1")
  run(["review", "vote", "gated", ballot, signature])
  assert.equal(json("review", "show", "gated").status, "approved")
}

export async function shardRetry({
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
  prior,
  stop,
  start,
}) {
  // The fixture supplies the observer a separate copy of the complete
  // failed attempt. Never take its digest from the packet being signed.
  const approval = (record) => {
    const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
    const { graph } = db.prepare("SELECT graph FROM runs WHERE id=?").get(record.run)
    db.close()
    return owner.sign(record, "retry", JSON.parse(graph).stages[0].jobs[0].failure)
  }
  const retry = original.replace("shard: ci.shard(),", "shard: ci.shard(), retry: ci.manual_retry(300),")
  writeFileSync(path, retry)
  assert.match(run(open(prior, "unsigned", 1), 2).stderr, /require --observer-key/)
  writeFileSync(path, retry.replace('ci.inventory(.Json, ["prefix"])', "ci.json_tests(.Required)"))
  run(open(prior, "no-inventory", 1, 600, true), 2)
  // Timed assertion in the test fixture only: the worker sees identical
  // frozen arguments, files and script on both real Casket attempts.
  const script = retry
    .replace(
      `printf '[{"name":"prefix","result":"passed"`,
      `test ! -e stale
            touch stale
            result=passed
            if [ "$1" = 2 ] && [ "$(date +%s)" -lt "$3" ]; then result=failed; fi
            printf '[{"name":"prefix","result":"%s"`,
    )
    .replace(`]' "$1"`, `]' "$result" "$1"`)
  writeFileSync(path, script)
  const until = Math.ceil(Date.now() / 1000) + 20
  const generation = String(until)
  const initial = json(...open(prior, generation, 3, 600, true))
  const { session, suite } = initial.record
  assert.deepEqual(suite.retry, { seconds: 300 })
  json(...owner.sign(initial.record, "claim"))
  const drive = advance(session, generation)
  const paused = run(drive, 3)
  assert.match(paused.stderr, /Awaiting QA approval/)
  const pending = JSON.parse(paused.stdout)
  const { record } = pending
  assert.equal(record.state, "active")
  assert.equal(record.results.length, 1)
  assert.ok(record.pending)
  const id = record.run
  assert.equal(tests().summary.pending, 1)
  assert.equal(tests().summary.failed, 1)
  const { window, actions } = json("diagnose", id, "accept")
  assert.deepEqual(actions, ["finish"])
  const decide = ["retry", id, "accept", window.attempt, String(window.decision)]
  run(decide, 2)
  const signed = approval(record)
  run([...signed.slice(0, -1), owner.signature("unrelated")], 2)
  assert.deepEqual(show(), pending)
  await stop()
  const commit = (command) =>
    JSON.parse(
      execFileSync(server, ["stdio"], {
        cwd: state,
        env,
        input: JSON.stringify({ Commit: { 0: command } }),
        timeout: 15000,
      }),
    )
  const cmd = {
    kind: "decide",
    key: `qa-retry-${window.attempt}`,
    run: id,
    job: "accept",
    attempt: window.attempt,
    decision: window.decision,
    choice: "retry",
    qa: { suite, signature: readFileSync(signed.at(-1), "utf8") },
  }
  const { qa, ...unsigned } = cmd
  assert.equal(commit(unsigned), "Conflict")
  assert.equal(commit({ ...unsigned, key: "ordinary-retry" }), "Conflict")
  assert.equal(commit({ ...cmd, qa: { suite, signature: record.claim } }), "Conflict")
  assert.equal(
    commit({ ...cmd, qa: { ...cmd.qa, suite: { ...suite, generation: "changed" } } }),
    "Conflict",
  )
  const previous = join(state, "objects", record.results[0].source)
  const raw = readFileSync(previous)
  writeFileSync(previous, "damaged")
  assert.equal(commit(cmd), "Conflict")
  writeFileSync(previous, raw)
  const approved = json(...signed)
  assert.equal(approved.revision, 5)
  assert.deepEqual(json(...signed), approved)
  assert.deepEqual(commit(cmd).Replayed[0], approved)
  assert.equal(tests().items[1].history.attempts[0].choice, "retry")
  const changeProof = (edited) => {
    const db = new DatabaseSync(join(state, "danube.db"))
    const sql = db.prepare("UPDATE transitions SET command=? WHERE run=? AND revision=5")
    assert.equal(sql.run(JSON.stringify(edited), id).changes, 1)
    db.close()
  }
  const changed = { ...cmd, qa: { suite, signature: record.claim } }
  changeProof(changed)
  assert.equal(run(["suite", "tests", "qa"], 2).stdout, "")
  run(drive, 2)
  changeProof(cmd)
  assert.equal(json("status", id).revision, 5)
  await start()
  await delay(Math.max(0, until * 1000 - Date.now() + 100))
  writeFileSync(path, "invalid worktree source")
  const closing = JSON.parse(run(drive, 3).stdout)
  assert.equal(closing.record.state, "closing")
  assert.deepEqual(closing.record.results[0], record.results[0])
  const result = closing.record.results[1]
  assert.equal(result.run, id)
  assert.ok(result.retried)
  assert.notEqual(result.attempt, window.attempt)
  const finished = json(...owner.sign(closing.record, "confirm"))
  const report = tests()
  assert.equal(report.state, "passed")
  assert.equal(report.summary.accepted, 3)
  assert.equal(report.summary.attempts, 4)
  assert.equal(report.summary.retried, 1)
  assert.equal(report.summary.failed, 1)
  assert.equal(report.summary.passed, 3)
  assert.deepEqual(
    report.items[1].history.attempts.map((a) => a.passed),
    [false, true],
  )
  assert.equal(tests(pending.revision).items[1].disposition, "pending")
  assert.deepEqual(tests(pending.revision).items[1].history, report.items[1].history)
  reviewRetried({ state, run, json, owner, path, original, finished })
  await stop()
  changeProof(changed)
  assert.equal(run(["suite", "show", "qa"], 2).stdout, "")
  run(["audit"], 1, true)
  changeProof(cmd)
  run(["audit"], 0, true)
  await start()
  // A second failure is final. No third attempt or cleanup shortcut.
  writeFileSync(path, retry.replace('"prefix","result":"passed"', '"prefix","result":"failed"'))
  const bad = json(...open(finished.revision, "always", 1, 600, true))
  assert.equal(json("review", "show", "gated").status, "superseded")
  json(...owner.sign(bad.record, "claim"))
  const again = advance(bad.record.session, "always")
  const failed = JSON.parse(run(again, 3).stdout)
  json(...approval(failed.record))
  const exhausted = JSON.parse(run(again, 1).stdout)
  assert.equal(exhausted.record.state, "failed")
  assert.equal(tests().summary.failed, 2)
  assert.equal(tests().summary.retried, 1)
  run(["suite", "request", "qa", bad.record.session, "retry"], 2)
  const released = json(...owner.sign(exhausted.record, "discard"))
  const declined = json(...open(released.revision, "decline", 1, 600, true))
  json(...owner.sign(declined.record, "claim"))
  const decline = advance(declined.record.session, "decline")
  const last = JSON.parse(run(decline, 3).stdout)
  const { window: refuse } = json("diagnose", last.record.run, "accept")
  owner.replace("another")
  owner.replace("decline")
  assert.throws(() => approval(last.record), /target changed/)
  json("finish", last.record.run, "accept", refuse.attempt, String(refuse.decision))
  const ended = JSON.parse(run(decline, 1).stdout)
  assert.equal(tests().items[0].history.attempts[0].choice, "finish")
  assert.equal(tests().summary.retried, 0)
  let final = json(...owner.sign(ended.record, "discard"))
  const failedScript = retry.replace('"prefix","result":"passed"', '"prefix","result":"failed"')
  for (const [generation, program] of [
    ["partial", failedScript.replace("shard-%s", "other-%s")],
    ["missing", failedScript.replace('> "$DANUBE_REPORT"', "> /dev/null")],
    ["skipped", failedScript.replace('"prefix","result":"failed"', '"prefix","result":"skipped"')],
    ["cancel", failedScript],
    ["late", failedScript.replace("manual_retry(300)", "manual_retry(5)")],
    ["expired", failedScript],
  ]) {
    writeFileSync(path, program)
    const { record } = json(
      ...open(final.revision, generation, 1, generation === "expired" ? 5 : 600, true),
    )
    json(...owner.sign(record, "claim"))
    const drive = advance(record.session, generation)
    const pending = ["cancel", "late", "expired"].includes(generation)
    let result = JSON.parse(run(drive, pending ? 3 : 1).stdout)
    if (pending) {
      const signed = approval(result.record)
      if (generation === "cancel") {
        result = json("suite", "invalidate", "qa", record.session)
        assert.equal(result.record.state, "invalidated")
        assert.equal(tests().summary.cancelled, 1)
      } else {
        const { window } = json("diagnose", result.record.run, "accept")
        // Restart past one deadline with the other still live. The first
        // controller invocation must refuse even an authentic approval.
        await stop()
        const deadline = generation === "late" ? window.deadline : record.suite.expires
        await delay(Math.max(0, Date.parse(deadline) - Date.now() + 100))
        assert.equal(
          commit({
            ...cmd,
            key: `qa-retry-${window.attempt}`,
            run: result.record.run,
            attempt: window.attempt,
            decision: window.decision,
            qa: { suite: record.suite, signature: readFileSync(signed.at(-1), "utf8") },
          }),
          "Conflict",
        )
        await start()
        run(signed, 2)
        result = JSON.parse(run(drive, 1).stdout)
        if (generation === "late") assert.equal(tests().items[0].history.attempts[0].choice, "expire")
        else assert.equal(result.record.state, "expired")
      }
      run(signed, 2)
    } else {
      assert.equal(result.record.state, "failed")
      assert.equal(tests().summary[generation], 1)
    }
    assert.equal(tests().summary.attempts, 1)
    run(["suite", "request", "qa", record.session, "retry"], 2)
    final = json(...owner.sign(result.record, "discard"))
  }
  console.log(
    JSON.stringify({
      exercise: "shard-retry",
      run: id,
      session,
      revision: finished.revision,
      summary: report.summary,
    }),
  )
  return { prior: final.revision, finished, report }
}
