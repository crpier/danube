// Real retained pipeline, one approved disposable route. Use only in
// guest-scope's disposable controller, with its own keys and namespace.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { guestLive } from "./guest-live.mjs"
import { checkFleetPreparations } from "./guest-fleet.mjs"

export async function jobs({ cli, ctl, state, worker, env, home, run, guest, result, group }) {
  const { generation, domain, scratch, input } = result.id
  const json = (...args) => JSON.parse(run(cli, args))
  const send = (q) => JSON.parse(run(ctl, ["stdio"], JSON.stringify(q)))
  const commit = (cmd) => send({ Commit: { 0: { key: randomUUID(), ...cmd } } })
  const status = (id) => json("status", id)
  const queue = (id) => json("queue").ready.find((entry) => entry.run === id)?.state
  const pub = join(state, "guest-publisher.pub")
  const sig = join(state, "guest-profile.json.sig")
  const originalPub = readFileSync(pub)
  const originalSig = readFileSync(sig)
  run("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", "alternative"])
  const otherSig = run(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-guest-bundle-v1", "-f", "alternative"],
    readFileSync(join(state, "guest-profile.json")),
  )
  const changedPublisher = (check) => {
    writeFileSync(pub, readFileSync(join(home, "alternative.pub")))
    writeFileSync(sig, otherSig)
    try {
      check()
    } finally {
      writeFileSync(pub, originalPub)
      writeFileSync(sig, originalSig)
    }
  }
  changedPublisher(() => assert.throws(() => guest("allow", domain, generation, "0"), /policy conflict/))
  const route = guest("allow", domain, generation, "0")
  const { pin } = route
  const budget = () => json("workers", "budget", pin)
  assert.equal(route.slots, 1)
  assert.equal(route.guest.qualification, domain)
  assert.equal(budget().free, 1)
  assert.throws(() => guest("allow", domain, generation, "1"), /policy conflict/)
  for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
    assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
    env[name] = process.env[name]
  }
  env.TMPDIR = home
  env.DANUBE_EVALUATOR = join(env.DANUBE_BACKEND, "danube-evaluate")
  const spec = [input.run, input.job, input.artifact.digest, "layout"]
  assert.equal(json("pack", ...spec).manifest, scratch.manifest)
  delete env.DANUBE_NATIVE_DIR
  mkdirSync(join(home, "danube/pipelines"), { recursive: true })
  const path = join(home, "danube/pipelines/check.blood")
  writeFileSync(
    path,
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.scratch_check("smoke","Disposable smoke",ci.imported("probe"),"${scratch.manifest}","${scratch.index}")
    plan.stages.push(ci.Stage { label:"Image", tasks:[task] })
}`,
  )
  run("/usr/bin/git", ["init", "-q"])
  run("/usr/bin/git", ["add", "danube"])
  run("/usr/bin/git", [
    "-c",
    "user.name=Tests",
    "-c",
    "user.email=tests@example.test",
    "commit",
    "-qm",
    "Smoke",
  ])
  const args = ["check", "--scratch", "probe", ...spec, "--guest", pin]
  assert.throws(() => json(...args), /--enqueue/)
  const plan = json(...args, "--plan")
  assert.equal(plan.worker, pin)
  assert.equal(plan.image, result.id.profile)
  const submit = (key) => json(...args, "--enqueue", "--expect", plan.source, "--key", key).run
  const ok = submit("success")
  assert.equal(submit("success"), ok)
  const lost = submit("loss")
  const cancelled = submit("cancel")
  const draining = submit("drain")
  const blocked = submit("withdraw")
  const held = submit("cleanup")
  rmSync(path)
  rmSync(join(home, "layout"), { recursive: true })
  assert.equal(status(ok).revision, 1)
  assert.equal(status(ok).qualification, domain)
  assert.equal(queue(ok), "ready")
  assert.equal(commit({ kind: "assign", run: ok, job: "smoke", revision: 1 }), "Conflict")
  const file = join(state, "guest-job.json")
  const install = (grant) => writeFileSync(file, JSON.stringify(grant) + "\n")
  const command = ["guest", "probe", worker, "1", "--job", file]
  const grant = guest("grant", ok)
  assert.equal(grant.work.source, plan.source)
  const reserve = (id) => send({ Probe: { 0: { kind: "reserve", id } } })
  assert.equal(reserve(grant), "Conflict")
  for (const work of [
    { ...grant.work, recipe: "d".repeat(64) },
    { ...grant.work, job: "changed" },
  ]) {
    const bad = { ...grant, work }
    install(bad)
    assert.equal(reserve(bad), "Conflict")
  }
  install(grant)
  changedPublisher(() => {
    assert.equal(reserve(grant), "Conflict")
    assert.equal(queue(ok), "guest_blocked")
    assert.equal(status(ok).guest_issue, "profile")
    assert.equal(budget().guest.issue, "profile")
    assert.equal(budget().free, 0)
    assert.throws(() => guest("grant", ok), /profile unavailable/)
    assert.throws(() => guest("batch", "60", "--ready", pin, "1"), /profile unavailable/)
  })
  const retained = join(state, "objects", plan.source)
  const original = readFileSync(retained)
  writeFileSync(retained, "{}")
  assert.equal(reserve(grant), "Conflict")
  assert.equal(status(ok).guest_issue, "snapshot")
  writeFileSync(retained, original)
  assert.equal(queue(ok), "ready")
  assert.throws(() => guest("probe", worker, "1", "--scratch", file), /Unexpected guest grant/)
  const interrupt = async (id, phase) => {
    const g = guest("grant", id)
    install(g)
    const child = spawn(cli, command, { env, cwd: home, stdio: ["ignore", "pipe", "pipe"] })
    const exit = once(child, "exit")
    try {
      const [line] = await once(createInterface({ input: child.stderr }), "line", {
        signal: AbortSignal.timeout(8000),
      })
      assert.equal(line, `Guest reserved: ${g.domain}`)
      const journal = join(worker, `probe-${g.domain}.json`)
      const end = Date.now() + 7000
      while (
        phase === "assigned" || phase === "cleanup" || phase === "drain"
          ? !JSON.parse(readFileSync(journal)).journal.attempt
          : !existsSync(join(group(g.domain), "cgroup.procs"))
      ) {
        assert.ok(Date.now() < end, "Missing guest phase")
        await delay(3)
      }
      if (phase === "drain") {
        child.kill("SIGSTOP")
        try {
          assert.equal(queue(id), "bound")
          run(cli, ["cancel", id])
          assert.equal(budget().free, 0)
        } finally {
          child.kill("SIGCONT")
        }
        assert.equal((await exit)[0], 0)
        const closed = guest("inspect", g.domain)
        assert.ok(closed.retired && closed.accepted)
        assert.equal(status(id).conclusion, "cancelled")
        assert.equal(status(id).revision, 5)
        assert.equal(run(cli, ["logs", closed.attempt]), "scratch\n")
        assert.equal(budget().free, 1)
        return
      } else if (phase === "cleanup") {
        const key = join(worker, "observer.pub")
        const pub = readFileSync(key)
        rmSync(key)
        try {
          assert.equal((await exit)[0], 2)
          const current = guest("inspect", g.domain)
          assert.ok(current.accepted && !current.retired)
          assert.equal(status(id).conclusion, "succeeded")
          assert.equal(queue(id), "cleanup")
          assert.equal(queue(blocked), "capacity")
          assert.equal(budget().free, 0)
          const preview = JSON.parse(run(ctl, ["upgrade", "--check-runtime"]))
          assert.equal(preview.reservations, 1)
          assert.equal(preview.guest_hold.domain, g.domain)
          assert.equal(preview.guest_hold.run, id)
          assert.equal(preview.guest_hold.attempt, current.attempt)
          assert.equal(preview.guest_hold.phase, "cleanup")
          assert.equal(preview.worker_holds.length, 1)
          assert.equal(preview.worker_holds[0].slot.attempt, current.attempt)
          assert.equal(preview.worker_holds[0].slot.phase, "cleanup")
          assert.equal(preview.worker_holds[0].max_remaining_ms, undefined)
          const { attempt } = current
          const work = send({ Work: { 0: id } }).Work[0]
          const container = work.graph.stages[0].jobs[0].container
          const request = { generation, pin, run: id, attempt, container }
          assert.equal(send({ Cleanup: { 0: request } }), "Conflict")
          assert.equal(budget().free, 0)
        } finally {
          writeFileSync(key, pub)
        }
        assert.ok(guest("recover", worker, g.domain).retired)
        assert.equal(budget().free, 1)
        return
      } else if (phase === "assigned") {
        child.kill("SIGKILL")
        assert.equal((await exit)[1], "SIGKILL")
        const current = guest("inspect", g.domain)
        assert.equal(queue(id), "bound")
        assert.equal(status(id).revision, 3)
        assert.equal(budget().free, 0)
        const close = { run: id, job: "smoke", attempt: current.attempt }
        assert.equal(commit({ ...close, kind: "complete", outcome: "succeeded" }), "Conflict")
        assert.equal(
          commit({
            ...close,
            kind: "report",
            result: {
              image: plan.image,
              code: 0,
              stdout: "scratch\n",
              stderr: "",
              scratch,
              memory: "no_kill",
            },
          }),
          "Conflict",
        )
      } else if (phase === "boot") {
        execFileSync("systemctl", [
          "--user",
          "kill",
          "--signal=KILL",
          "--kill-whom=all",
          `danube-probe-${g.domain}.scope`,
        ])
      } else {
        child.kill("SIGSTOP")
        assert.equal(queue(id), "preparing")
        assert.equal(status(id).jobs[0].state, "preparing")
        assert.equal(budget().free, 0)
        const { preparing } = budget()
        assert.equal(preparing.run, id)
        assert.equal(preparing.domain, g.domain)
        assert.equal(preparing.fenced, false)
        assert.equal(Date.parse(preparing.deadline) - Date.parse(preparing.reserved), 8000)
        const preview = JSON.parse(run(ctl, ["upgrade", "--check-runtime"]))
        assert.equal(preview.reservations, 0)
        assert.equal(preview.worker_holds, undefined)
        assert.equal(preview.guest_hold.domain, g.domain)
        assert.equal(preview.guest_hold.run, id)
        assert.equal(preview.guest_hold.attempt, undefined)
        assert.equal(preview.guest_hold.phase, "preparing")
        if (phase === "cancel") run(cli, ["cancel", id])
        else json("workers", "withdraw", generation, "1", pin)
        assert.equal(queue(id), "cleanup")
        assert.deepEqual(budget().preparing, { ...preparing, fenced: true })
        child.kill("SIGCONT")
      }
      if (phase !== "assigned") assert.equal((await exit)[0], 2)
      const closed = guest("recover", worker, g.domain)
      assert.ok(closed.retired && !closed.accepted)
      assert.equal(Boolean(closed.attempt), phase === "assigned")
      return closed
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
    }
  }
  const failedBoot = await interrupt(ok, "boot")
  const backoff = async (id, other, closed, n, workerPin, unused) => {
    const b = json("workers", "budget", workerPin)
    const failure = b.boot_failures
    assert.equal(b.free, 0)
    assert.equal(b.boot_blocked, true)
    assert.equal(b.held.length, 0)
    assert.equal(failure.domain, closed.id.domain)
    assert.equal(failure.retired, closed.retired)
    assert.equal(failure.failures, n)
    assert.equal(failure.suspended, n === 3)
    assert.equal(closed.boot_policy.prior_failures, n - 1)
    const state = n === 3 ? "boot_suspended" : "boot_backoff"
    assert.equal(queue(id), state)
    assert.equal(queue(other), state)
    assert.equal(status(id).jobs[0].state, state)
    assert.throws(() => guest("grant", other), /backoff|suspended/)
    install(unused)
    assert.equal(reserve(unused), "Conflict")
    assert.equal(guest("inspect"), null)
    if (n === 3) {
      assert.equal(failure.retry_at, undefined)
      return
    }
    assert.equal(Date.parse(failure.retry_at) - Date.parse(closed.retired), n * 3000)
    await delay(Math.max(0, Date.parse(failure.retry_at) - Date.now() + 10))
    assert.equal(queue(other), "ready")
  }
  await backoff(ok, lost, failedBoot, 1, pin, grant)
  assert.equal(status(ok).revision, 1)
  assert.equal(queue(ok), "ready")
  assert.equal(budget().free, 1)
  install(grant)
  const done = json(...command)
  assert.deepEqual(done.boot_policy, { qualification: domain, prior_failures: 1 })
  assert.equal(budget().boot_failures, undefined)
  assert.ok(done.accepted && done.retired && done.attempt)
  assert.notEqual(failedBoot.id.domain, done.id.domain)
  assert.equal(status(ok).conclusion, "succeeded")
  assert.equal(status(ok).revision, 4)
  assert.equal(status(ok).jobs[0].attempt, done.attempt)
  assert.equal(run(cli, ["logs", done.attempt]), "scratch\n")
  assert.equal(queue(ok), undefined)
  assert.equal(budget().free, 1)
  assert.deepEqual(guest("recover", worker, done.id.domain), done)
  assert.throws(() => guest("grant", ok), /ready guest job/)
  assert.throws(() => json(...command), /already used/)
  const stopped = await interrupt(lost, "assigned")
  assert.equal(status(lost).conclusion, "failed")
  assert.equal(status(lost).jobs[0].attempt, stopped.attempt)
  assert.equal(status(lost).revision, 4)
  assert.equal(status(lost).jobs[0].exit_code, undefined)
  assert.equal(status(lost).jobs[0].logs, false)
  assert.equal(budget().free, 1)
  await interrupt(held, "cleanup")
  await interrupt(draining, "drain")
  const cancelledBoot = await interrupt(cancelled, "cancel")
  assert.ok(cancelledBoot.cancelled)
  assert.equal(budget().boot_failures, undefined)
  assert.equal(status(cancelled).conclusion, "cancelled")
  assert.equal(status(cancelled).revision, 2)
  assert.equal(queue(cancelled), undefined)
  await interrupt(blocked, "withdraw")
  assert.equal(status(blocked).revision, 1)
  assert.equal(queue(blocked), "worker_blocked")
  run(cli, ["cancel", blocked])
  const qualify = (revision, ...options) => {
    const grantFile = join(state, "guest-scratch.json")
    writeFileSync(grantFile, JSON.stringify({ ...result.id, domain: randomUUID() }) + "\n")
    const q = guest("probe", worker, "1", "--scratch", grantFile)
    return guest("allow", q.id.domain, generation, String(revision), ...options)
  }
  const second = qualify(2)
  assert.notEqual(second.pin, pin)
  run("/usr/bin/git", ["restore", "danube"])
  env.DANUBE_NATIVE_DIR = process.env.DANUBE_NATIVE_DIR
  assert.equal(json("pack", ...spec).manifest, scratch.manifest)
  delete env.DANUBE_NATIVE_DIR
  const newRun = (key) => json(...args.with(-1, second.pin), "--enqueue", "--key", key).run
  const a = newRun("first-boot")
  const b = newRun("second-boot")
  const unused = guest("grant", b)
  for (const [i, id] of [a, b, a].entries()) {
    const closed = await interrupt(id, "boot")
    assert.equal(closed.boot_policy.qualification, second.guest.qualification)
    await backoff(id, id === a ? b : a, closed, i + 1, second.pin, unused)
    assert.equal(status(id).revision, 1)
    if (i === 0) {
      // An unrelated successful probe cannot reset this route.
      assert.ok(guest("probe", worker, "1").accepted)
      const g = guest("grant", a)
      install(g)
      assert.equal(reserve(g).Probe[0].fresh, true)
      const cancelled = guest("cancel", g.domain)
      const signature = run(
        "/usr/bin/ssh-keygen",
        ["-q", "-Y", "sign", "-n", "danube-guest-retirement-v1", "-f", join(worker, "observer")],
        JSON.stringify(cancelled) + "\n",
      )
      const retired = send({ Probe: { 0: { kind: "retire", id: g, attempt: "", signature } } })
      assert.ok(retired.Probe[0].offer.retired)
      assert.equal(json("workers", "budget", second.pin).boot_failures.failures, 1)
      // Alter only a non-tail failure, preserving the later administrative
      // probe and genuine cancellation. A recomputed checksum cannot turn
      // that failed preparation into another neutral cancellation.
      install(unused)
      const db = new DatabaseSync(join(state, "danube.db"))
      const domain = closed.id.domain
      const original = db.prepare("SELECT body FROM guest_probes WHERE domain=?").get(domain).body
      const replace = (body) =>
        db
          .prepare("UPDATE guest_probes SET body=?,checksum=? WHERE domain=?")
          .run(body, createHash("sha256").update(body).digest("hex"), domain)
      try {
        const row = JSON.parse(original)
        row.offer.cancelled = row.offer.reserved
        replace(JSON.stringify(row))
        assert.throws(() => reserve(unused), /Database error/)
      } finally {
        replace(original)
        db.close()
      }
      assert.equal(guest("inspect"), null)
    }
  }
  json("workers", "withdraw", generation, "3", second.pin)
  const replacement = qualify(4)
  assert.equal(json("workers", "budget", replacement.pin).free, 1)
  for (const id of [a, b]) {
    assert.equal(queue(id), "worker_blocked")
    run(cli, ["cancel", id])
  }
  console.log("Guest jobs: route-wide preparation backoff, third-loss suspension and fresh qualification")
  const batchRun = (key) => json(...args.with(-1, replacement.pin), "--enqueue", "--key", key).run
  const ready = (pin, max = "8") => guest("batch", "120", "--ready", pin, max)
  assert.throws(() => ready(replacement.pin), /No ready jobs/)
  assert.throws(() => ready(second.pin), /No approved guest route/)
  for (const n of ["0", "9", "01", "-1"]) assert.throws(() => ready(replacement.pin, n), /--ready/)
  const one = batchRun("batch-one")
  const omit = batchRun("batch-omit")
  const two = batchRun("batch-two")
  const outside = batchRun("outside")
  const propose = (...runs) => guest("batch", "120", ...runs)
  const local = join(worker, "guest-batch.json")
  const remote = join(state, "guest-batch.json")
  const bytes = (batch) => JSON.stringify(batch) + "\n"
  const permit = (batch, index = 0) => ({
    ...batch.grants[index],
    batch: {
      pin: batch.pin,
      issued: batch.issued,
      expires: batch.expires,
      digest: createHash("sha256").update(bytes(batch)).digest("hex"),
    },
  })
  const setup = (batch) => {
    for (const path of [local, remote]) writeFileSync(path, bytes(batch))
  }
  const supervise = () => guest("supervise", worker, "1")
  assert.throws(() => propose(one, one), /unique runs/)
  assert.throws(() => guest("batch", "301", one), /seconds/)
  const expired = propose(one)
  expired.issued = "2021-01-01T00:00:00Z"
  expired.expires = "2021-01-01T00:02:00Z"
  setup(expired)
  assert.throws(supervise, /expired/)
  assert.equal(reserve(permit(expired)), "Conflict")
  assert.equal(guest("inspect", expired.grants[0].domain), null)
  assert.deepEqual(
    propose(two, one).grants.map((g) => g.work.run),
    [two, one],
  )
  const batch = ready(replacement.pin, "3")
  assert.equal(batch.pin, replacement.pin)
  assert.deepEqual(
    batch.grants.map((g) => g.work.run),
    [one, omit, two],
  )
  writeFileSync(remote, bytes(batch))
  assert.equal(reserve(batch.grants[0]), "Conflict")
  assert.equal(reserve(permit({ ...batch, grants: batch.grants.slice(0, 1) })), "Conflict")
  assert.equal(reserve(permit(batch, 2)), "Conflict")
  assert.equal(guest("inspect", batch.grants[2].domain), null)
  writeFileSync(local, bytes({ ...batch, grants: [batch.grants[0], batch.grants[0]] }))
  assert.throws(supervise, /Invalid guest batch/)
  setup(batch)
  run(cli, ["cancel", omit])
  const batchCmd = ["guest", "supervise", worker, "1"]
  const interruptBatch = async (revoke) => {
    const child = spawn(cli, batchCmd, { env, cwd: home, stdio: ["ignore", "pipe", "pipe"] })
    const exit = once(child, "exit")
    try {
      const [line] = await once(createInterface({ input: child.stderr }), "line", {
        signal: AbortSignal.timeout(8000),
      })
      assert.equal(line, `Guest reserved: ${batch.grants[0].domain}`)
      assert.throws(supervise, /policy busy/)
      if (revoke) {
        rmSync(remote)
        assert.equal((await exit)[0], 2)
      } else {
        child.kill("SIGKILL")
        assert.equal((await exit)[1], "SIGKILL")
      }
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
    }
  }
  await interruptBatch(true)
  const revoked = guest("inspect", batch.grants[0].domain)
  assert.ok(revoked.retired && !revoked.assigned)
  assert.equal(status(one).revision, 1)
  assert.equal(guest("inspect", batch.grants[2].domain), null)
  assert.throws(() => ready(replacement.pin), /No ready jobs/)
  const waitForBoot = async () => {
    const failure = json("workers", "budget", replacement.pin).boot_failures
    await delay(Math.max(0, Date.parse(failure.retry_at) - Date.now() + 10))
  }
  await waitForBoot()
  batch.grants[0] = propose(one).grants[0]
  setup(batch)
  await interruptBatch(false)
  const pending = guest("inspect")
  assert.deepEqual(pending.id, permit(batch))
  writeFileSync(local, bytes(expired))
  assert.throws(supervise, /outside this batch/)
  setup(batch)
  const retired = supervise()
  assert.equal(retired.length, 1)
  assert.ok(retired[0].retired && !retired[0].attempt)
  assert.equal(status(two).revision, 1)
  await waitForBoot()
  batch.grants[0] = propose(one).grants[0]
  setup(batch)
  const completed = supervise()
  assert.equal(completed.length, 2)
  assert.deepEqual(
    completed.map((o) => o.id.work.run),
    [one, two],
  )
  assert.deepEqual(completed[0].id, permit(batch))
  assert.ok(completed[1].batch_through > completed[0].batch_through)
  assert.ok(completed.every((o) => o.accepted && o.retired && o.attempt))
  assert.notEqual(completed[0].boot, completed[1].boot)
  assert.equal(guest("inspect", batch.grants[1].domain), null)
  assert.deepEqual(supervise(), [])
  assert.equal(status(outside).revision, 1)
  assert.deepEqual(
    ready(replacement.pin).grants.map((g) => g.work.run),
    [outside],
  )
  console.log("Guest jobs: bounded batch, revoked handoff, supervisor restart, cancelled and unlisted runs")
  const timedArgs = [...args.with(-1, replacement.pin), "--queue-timeout"]
  for (const invalid of ["0", "03", "-1", "86401"]) {
    assert.throws(() => json(...timedArgs, invalid, "--plan"), /queue-timeout/)
  }
  assert.throws(() => json("check", "--queue-timeout", "30"), /requires --enqueue/)
  const preview = json(...timedArgs, "4", "--plan")
  assert.equal(preview.queue_seconds, 4)
  assert.throws(
    () => json(...timedArgs, "5", "--enqueue", "--expect", preview.source),
    /differs from preview/,
  )
  const timed = () =>
    json(...timedArgs, "4", "--enqueue", "--expect", preview.source, "--key", "timed-boot").run
  const id = timed()
  const deadline = status(id).queue_deadline
  assert.equal(json("queue").ready.find((row) => row.run === id).queue_deadline, deadline)
  const limit = propose(outside, id)
  assert.equal(limit.grants[1].work.queue_deadline, deadline)
  setup(limit)
  assert.equal(reserve(permit(limit, 1)), "Conflict")
  run(cli, ["cancel", outside])
  const extended = structuredClone(limit)
  extended.grants[1].work.queue_deadline = limit.expires
  setup(extended)
  assert.equal(reserve(permit(extended, 1)), "Conflict")
  const wrongSkip = structuredClone(limit)
  wrongSkip.grants[0].work.recipe = "b".repeat(64)
  setup(wrongSkip)
  assert.equal(reserve(permit(wrongSkip, 1)), "Conflict")
  setup(limit)
  const agent = spawn(cli, batchCmd, { env, cwd: home, stdio: ["ignore", "pipe", "pipe"] })
  const ended = once(agent, "exit")
  try {
    const [line] = await once(createInterface({ input: agent.stderr }), "line", {
      signal: AbortSignal.timeout(8000),
    })
    assert.equal(line, `Guest reserved: ${limit.grants[1].domain}`)
    agent.kill("SIGSTOP")
    const capacity = () => json("workers", "budget", replacement.pin)
    assert.equal(capacity().preparing.deadline, deadline)
    assert.equal(queue(id), "preparing")
    // No controller is running between these calls. Its next invocation
    // must close both the queued run and its preparation in one write.
    await delay(Math.max(0, Date.parse(deadline) - Date.now() + 20))
    const stopped = status(id)
    assert.equal(stopped.conclusion, "cancelled")
    assert.equal(stopped.revision, 2)
    assert.equal(stopped.jobs[0].attempt, null)
    assert.ok(Date.parse(stopped.queue_expired) >= Date.parse(deadline))
    assert.equal(guest("inspect").cancelled, stopped.queue_expired)
    assert.equal(capacity().free, 0)
    assert.equal(capacity().preparing.fenced, true)
    assert.equal(queue(id), "cleanup")
    agent.kill("SIGCONT")
    assert.equal((await ended)[0], 2)
    assert.deepEqual(supervise(), [])
    assert.equal(capacity().free, 1)
    assert.equal(capacity().boot_failures, undefined)
    assert.equal(queue(id), undefined)
    assert.equal(timed(), id)
    assert.deepEqual(status(id), stopped)
  } finally {
    if (agent.exitCode === null && !agent.signalCode) agent.kill("SIGKILL")
  }
  // The skipped run really was cancelled. A new, correctly signed claim
  // that this reservation preceded the cancellation must fail replay.
  const batchDb = new DatabaseSync(join(state, "danube.db"))
  const timedDomain = limit.grants[1].domain
  const raw = batchDb.prepare("SELECT body FROM guest_probes WHERE domain=?").get(timedDomain).body
  const store = (body) =>
    batchDb
      .prepare("UPDATE guest_probes SET body=?,checksum=? WHERE domain=?")
      .run(body, createHash("sha256").update(body).digest("hex"), timedDomain)
  try {
    const row = JSON.parse(raw)
    assert.deepEqual(row.batch, limit)
    assert.equal(
      row.offer.batch_through,
      batchDb.prepare("SELECT rowid FROM transitions WHERE run=? AND revision=2").get(outside).rowid,
    )
    row.offer.batch_through--
    row.retirement = run(
      "/usr/bin/ssh-keygen",
      ["-q", "-Y", "sign", "-n", "danube-guest-retirement-v1", "-f", join(worker, "observer")],
      bytes({ ...row.offer, retired: "" }),
    )
    store(JSON.stringify(row))
    assert.deepEqual(guest("inspect", timedDomain), row.offer)
    assert.throws(() => run(ctl, ["audit"]), /Database error/)
  } finally {
    store(raw)
    batchDb.close()
  }
  run(ctl, ["audit"])
  console.log(
    "Guest jobs: admission deadline survived restart, cancelled preparation and kept capacity until disposal",
  )
  await guestLive({
    pin: replacement.pin,
    ctl,
    cli,
    state,
    worker,
    env,
    home,
    guest,
    install,
    command,
    submit: (seconds, key) => json(...timedArgs, seconds, "--enqueue", "--key", key).run,
  })
  async function checkPreparations() {
    json("workers", "withdraw", generation, "5", replacement.pin)
    const limited = qualify(6, "--preparations", "2", "12")
    const limit = { count: 2, seconds: 12 }
    assert.deepEqual(limited.guest.preparations, limit)
    const usage = () => json("workers", "budget", limited.pin).preparations
    const queued = (key) => json(...args.with(-1, limited.pin), "--enqueue", "--key", key).run
    const x = queued("limited-one")
    const y = queued("limited-two")
    const firstGrant = guest("grant", x)
    const again = guest("grant", x)
    const preissued = guest("grant", y)
    install(firstGrant)
    const firstOffer = reserve(firstGrant).Probe[0].offer
    assert.deepEqual(firstOffer.boot_policy.preparations, { limit, used: 0 })
    assert.equal(usage().used, 1)
    assert.equal(reserve(firstGrant).Probe[0].fresh, false)
    const stopped = guest("cancel", firstGrant.domain)
    const sign = (offer) =>
      run(
        "/usr/bin/ssh-keygen",
        ["-q", "-Y", "sign", "-n", "danube-guest-retirement-v1", "-f", join(worker, "observer")],
        JSON.stringify(offer) + "\n",
      )
    const close = { kind: "retire", id: firstGrant, attempt: "", signature: sign(stopped) }
    assert.ok(send({ Probe: { 0: close } }).Probe[0].offer.retired)
    assert.equal(usage().used, 1)
    assert.deepEqual(
      ready(limited.pin).grants.map((g) => g.work.run),
      [x],
    )
    assert.equal(usage().used, 1)
    assert.ok(guest("probe", worker, "1").accepted)
    assert.equal(usage().used, 1)
    install(again)
    const accepted = guest(...command.slice(1))
    assert.ok(accepted.accepted && accepted.retired)
    assert.deepEqual(accepted.boot_policy.preparations, { limit, used: 1 })
    const full = usage()
    assert.equal(full.used, 2)
    assert.equal(Date.parse(full.retry_at) - Date.parse(firstOffer.reserved), 12000)
    assert.equal(queue(y), "preparation_limit")
    assert.equal(status(y).jobs[0].state, "preparation_limit")
    assert.throws(() => guest("grant", y), /preparation limit/)
    assert.throws(() => ready(limited.pin), /preparation limit/)
    install(preissued)
    assert.equal(reserve(preissued), "Conflict")
    assert.equal(guest("inspect", preissued.domain), null)
    assert.equal(status(y).revision, 1)
    await delay(Math.max(0, Date.parse(full.retry_at) - Date.now() + 10))
    assert.equal(queue(y), "ready")
    assert.ok(guest(...command.slice(1)).accepted)
    // Even a freshly signed cancellation cannot misstate the count that
    // preceded the very first preparation on this route.
    const db = new DatabaseSync(join(state, "danube.db"))
    const original = db.prepare("SELECT body FROM guest_probes WHERE domain=?").get(firstGrant.domain).body
    const change = (body) =>
      db
        .prepare("UPDATE guest_probes SET body=?,checksum=? WHERE domain=?")
        .run(body, createHash("sha256").update(body).digest("hex"), firstGrant.domain)
    try {
      const row = JSON.parse(original)
      row.offer.boot_policy.preparations.used = 1
      row.retirement = sign({ ...row.offer, retired: "" })
      change(JSON.stringify(row))
      assert.throws(() => run(ctl, ["audit"]), /Database error/)
    } finally {
      change(original)
      db.close()
    }
    console.log("Guest jobs: rolling preparation limit, signed cancellation, grant fencing and recovery")
    json("workers", "withdraw", generation, "7", limited.pin)
    await checkFleetPreparations({
      json,
      env,
      guest,
      run,
      cli,
      ctl,
      worker,
      state,
      result,
      args,
      install,
      send,
      sign,
    })
  }
  await checkPreparations()
  run(ctl, ["audit"])
  console.log(
    "Guest jobs: retained pipeline, boot loss, one assignment, signed stdout, lost attempt, cancellation and withdrawal",
  )
  return { ok, done, lost, failedBoot, batch: completed[0], timed: id }
}
