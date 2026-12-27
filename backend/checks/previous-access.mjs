import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

// Start from the dev-18 sign-in fixture. This installation keeps its
// own registration, roster, check results, grants and retry decision.
export async function previousAccess({
  home,
  state,
  old,
  current,
  key,
  select,
  cli,
  json,
  offline,
  serve,
}) {
  const fork = join(home, "observer")
  cpSync(state, fork, { recursive: true })
  select(old, fork)
  const branch = json("poll", "verify").receipt.run
  cli("supervise", "--once")
  assert.equal(json("status", branch).conclusion, "succeeded")
  const local = json("check", "--pipeline", "reports", "--enqueue").run
  cli("supervise", "--once")
  const { attempt, decision } = json("status", local).jobs[0].failure
  const { record, revision } = json("roster", "show")
  const roster = record.roster
  const member = roster.members[0].id
  const common = { subject: { kind: "member", id: member }, client: "ci", seconds: 120 }
  const read = { ...common, id: "read", job: "version", resource: { kind: "run", run: branch } }
  const retry = {
    ...common,
    id: "retry",
    job: "suite",
    resource: { kind: "run", run: local },
    retry: { attempt, decision },
  }
  roster.observed = new Date().toISOString()
  roster.observers = [read, retry]
  const file = join(home, "observer-roster.json")
  writeFileSync(file, JSON.stringify(roster))
  const args = ["roster", "set", revision, file]
  const applied = json(...args, "--expect", json(...args, "--plan").digest)
  const grant = await serve(async (port) => {
    const claim = (rule, purpose, ...flags) => {
      const path = join(home, `${rule.id}.json`)
      const raw = cli(
        "access",
        "invite",
        member,
        applied.revision,
        "ci",
        rule.resource.run,
        rule.job,
        "120",
        ...flags,
      )
      writeFileSync(path, `${raw}\n`)
      execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", purpose, "-f", `${key}-signing`, path])
      return json("access", "claim", port, path, `${path}.sig`)
    }
    const request = async (lease, suffix, options = {}) => {
      const response = await fetch(`http://127.0.0.1:${port}/dev/job${suffix}`, {
        ...options,
        headers: { authorization: `Bearer ${lease.secret}`, "content-type": "application/json" },
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(response.status, suffix ? 201 : 200)
      return response.json()
    }
    const reader = claim(read, "danube-observation-v1")
    for (let i = 0; i < 17; i++) assert.equal((await request(reader, "")).outcome, "succeeded")
    json("access", "revoke", reader.grants[0].id)
    const lease = claim(retry, "danube-job-retry-v1", "--retry", attempt, String(decision))
    const ack = await request(lease, "/retry", { method: "POST", body: JSON.stringify(retry.retry) })
    assert.equal(ack.attempt, attempt)
    return lease.grants[0].id
  })
  cli("supervise", "--once")
  const result = json("status", local)
  assert.equal(result.conclusion, "failed")
  offline("audit")
  for (const damage of ["rule", "gap", "retry"]) {
    const broken = join(home, `damaged-observer-${damage}`)
    cpSync(fork, broken, { recursive: true })
    select(current, broken)
    const path = join(broken, "danube.db")
    const db = new DatabaseSync(path)
    if (damage === "rule") {
      // Change the whole grant consistently. Only the roster can refute it.
      assert.equal(
        db
          .prepare("UPDATE access_events SET body=json_set(body,'$.permission.rule','unknown') WHERE run=?")
          .run(branch).changes,
        20,
      )
    } else if (damage === "gap") {
      db.exec("DELETE FROM access_events WHERE seq=4")
    } else {
      // Removing the final three records leaves a gapless journal.
      assert.equal(db.prepare("DELETE FROM access_events WHERE grant_id=?").run(grant).changes, 3)
      assert.equal(db.prepare("SELECT max(seq) n FROM access_events").get().n, 20)
    }
    db.close()
    for (const flags of [["--plan"], []]) {
      assert.throws(
        () => offline("upgrade", ...flags),
        (error) => error.status === 1,
      )
      const copy = new DatabaseSync(path, { readOnly: true })
      assert.equal(copy.prepare("SELECT format FROM installation").get().format, "danube-dev-18")
      assert.equal(
        copy.prepare("SELECT count(*) n FROM sqlite_master WHERE name='session_ends'").get().n,
        0,
      )
      copy.close()
    }
  }
  select(current, fork)
  const plan = JSON.parse(offline("upgrade", "--plan"))
  assert.equal(plan.active, 0)
  assert.deepEqual(plan.job_access, {
    runs: 2,
    events: 23,
    issued: 0,
    invitations: 2,
    claims: 2,
    reads: 17,
    retries: 1,
    revocations: 1,
  })
  offline("upgrade")
  assert.deepEqual(json("status", local), result)
  await serve(() => {
    assert.deepEqual(json("access", "list"), { grants: [] })
    const events = json("access", "history", local).events
    assert.deepEqual(
      events.map((e) => e.action),
      ["retry", "claim", "invite"],
    )
    assert.ok(events.every((e) => e.permission.id === grant))
  })
  offline("audit")
  console.log(JSON.stringify({ exercise: "previous-access", access: plan.job_access }))
  select(old, state)
}
