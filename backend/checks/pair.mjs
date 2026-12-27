// One fixture through both transports. A required failure persists so
// the second attempt exhausts its retry and a linked run becomes possible.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { userInfo } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { frame, runView } from "../../web/src/contracts.ts"
import { apply, validate } from "../../web/src/feed.ts"
import { decodeChanges } from "../../web/src/wire.ts"
import { byRun, erase } from "./native.mjs"
import { sshWorker } from "./ssh-worker.mjs"
import { workerVM } from "./worker-vm.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const ctl = join(root, "danube-controller")
const runtime = process.env.DANUBE_NATIVE_DIR
assert.ok(runtime?.startsWith("/"))
const canonical = (view) => ({
  ...view,
  entities: view.entities.toSorted((a, b) => a.id.localeCompare(b.id)),
})

async function exercise(transport) {
  const home = mkdtempSync(join(userInfo().homedir, ".danube-pair-"))
  const state = join(home, "state")
  const cwd = join(home, "repo")
  const env = {
    HOME: home,
    TMPDIR: home,
    PATH: "/usr/bin",
    DANUBE_STATE: state,
    DANUBE_BACKEND: root,
    DANUBE_EVALUATOR: join(root, "danube-evaluate"),
    DANUBE_BLOOD_DIR: process.env.DANUBE_BLOOD_DIR,
    DANUBE_RUST_LIB: process.env.DANUBE_RUST_LIB,
    DANUBE_WASMTIME_LIB: process.env.DANUBE_WASMTIME_LIB,
  }
  const runs = []
  let server,
    sshd,
    base,
    credentials,
    diagnostics = ""
  const cli = (...args) =>
    execFileSync(bin, args, { env, cwd, encoding: "utf8", timeout: 60000, stdio: "pipe" })
  const json = (...args) => JSON.parse(cli(...args))
  const serve = async () => {
    server = spawn(ctl, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
    ;[base] = await once(createInterface({ input: server.stdout }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    credentials = JSON.parse(readFileSync(join(state, ".connection.json")))
    env.DANUBE_PORT = "auto"
  }
  const stop = async () => {
    delete env.DANUBE_PORT
    if (!server || server.exitCode !== null || server.signalCode) return
    const done = once(server, "exit")
    server.kill("SIGKILL")
    await done
  }
  const read = async (id, after) => {
    const headers = { authorization: `Bearer ${credentials.viewer}` }
    if (after) headers["last-event-id"] = after
    const res = await fetch(`${base}/runs/${id}${after ? "/changes" : ""}`, {
      headers,
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    if (after) return decodeChanges(body, "run", after)
    const view = runView.parse(body)
    validate(view, { kind: "run", org: "local", run: id }, { organizations: [{ id: "local" }] })
    return view
  }
  const send = async (cmd) => {
    const r = await fetch(`${base}/commands`, {
      method: "POST",
      headers: { authorization: `Bearer ${credentials.worker}`, "content-type": "application/json" },
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(10000),
    })
    if (!r.ok) {
      await r.body?.cancel()
      assert.equal(r.status, 409)
    }
    return { status: r.status, receipt: r.ok ? await r.json() : null }
  }
  const retry = (run, { attempt, decision }) => ({
    kind: "decide",
    key: `retry-${attempt}`,
    run,
    job: "web",
    attempt,
    decision,
    choice: "retry",
  })
  try {
    mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
    const source = readFileSync(join(import.meta.dirname, "pair.blood"), "utf8")
    const definition = join(cwd, "danube/pipelines/check.blood")
    writeFileSync(definition, source)
    writeFileSync(join(cwd, "response"), "503\n")
    if (transport === "vm") {
      const dir = join(home, "client")
      mkdirSync(dir, { mode: 0o700 })
      sshd = await workerVM({ bin, dir, log: (chunk) => (diagnostics += chunk) })
      env.DANUBE_WORKER_DIR = dir
    } else if (transport === "ssh") {
      const supervisor = join(home, "worker")
      const dir = join(home, "client")
      for (const dest of [supervisor, dir]) mkdirSync(dest, { mode: 0o700 })
      const worker = json("worker-admin", supervisor, "init", runtime).id
      sshd = await sshWorker({
        bin,
        runtime,
        supervisor,
        home,
        dir,
        worker,
        log: (chunk) => (diagnostics += chunk),
      })
      env.DANUBE_WORKER_DIR = dir
    } else env.DANUBE_NATIVE_DIR = runtime
    const { run } = json("check", "--input", "response", "--enqueue")
    runs.push(run)
    writeFileSync(definition, source.replace("manual_retry(300)", "manual_retry(5)"))
    writeFileSync(join(cwd, "response"), "changed after enqueue\n")
    await serve()
    if (transport === "vm") {
      const queued = json("status", run)
      const samples = []
      for (const [offset, relation] of [
        [-3000, "behind"],
        [3000, "ahead"],
      ]) {
        await sshd.skew(offset)
        const { clock, available, capacity } = json("doctor", "--worker").worker
        assert.equal(clock.relation, relation)
        assert.ok(clock.minimum_gap_ms > 1000 && clock.minimum_gap_ms <= 3100)
        assert.equal(capacity.free, 1)
        assert.equal(available, false)
        assert.throws(() => cli("supervise", "--once"), /Worker clock outside/)
        assert.deepEqual(json("status", run), queued)
        await sshd.retired(new Map())
        samples.push(clock)
      }
      await sshd.skew(0)
      const healthy = json("doctor", "--worker").worker
      assert.equal(healthy.clock.relation, "overlap")
      assert.equal(healthy.available, true)
      console.log(JSON.stringify({ exercise: "worker-clock", run, samples, recovered: healthy.clock }))
    }
    cli("supervise", "--once")
    const before = json("status", run)
    const [api, web] = before.jobs
    assert.equal(api.outcome, "succeeded")
    assert.equal(cli("artifact", run, "api"), "503\n")
    assert.equal(web.state, "awaiting_retry")
    const first = web.failure
    assert.equal(first.tests.cases[0].result, "failed")
    assert.deepEqual(byRun(run), [])
    const retired = new Map([
      [api.attempt, run],
      [first.attempt, run],
    ])
    await sshd?.retired?.(retired)
    const waiting = await read(run)
    const cmd = retry(run, first)
    assert.equal((await send({ ...cmd, choice: "expire", key: "early" })).status, 409)
    const replies = await Promise.all([send(cmd), send(cmd), send({ ...cmd, key: "competing-retry" })])
    assert.equal(replies.filter((x) => x.status === 201).length, 1)
    const accepted = replies.find((x) => x.status === 201).receipt
    assert.equal(accepted.revision, before.revision + 1)
    assert.equal(accepted.attempt, first.attempt)
    for (const reply of replies) if (reply.receipt) assert.deepEqual(reply.receipt, accepted)
    assert.equal((await read(run)).entities.find((e) => e.id === "web").reservedAttemptNumber, 2)
    await stop()
    await serve()
    const winner = replies[2].status === 201 ? { ...cmd, key: "competing-retry" } : cmd
    assert.deepEqual(replies.map((r) => r.status).sort(), winner === cmd ? [200, 201, 409] : [201, 409, 409])
    assert.deepEqual(await send(winner), { status: 200, receipt: accepted })
    cli("supervise", "--once")
    const done = json("status", run)
    assert.equal(done.conclusion, "failed")
    assert.deepEqual(done.jobs[0], api)
    const second = done.jobs[1]
    assert.deepEqual(second.failure, { ...first, choice: "retry" })
    assert.notEqual(second.attempt, first.attempt)
    assert.deepEqual(second.tests, first.tests)
    for (const id of [first.attempt, second.attempt]) {
      assert.equal(cli("logs", id), "503\n")
      assert.equal(cli("logs", id, "--service"), "seeded\n")
    }
    const changes = await read(run, waiting.cursor)
    assert.equal(changes.events.length, 4)
    const replay = changes.events.reduce((v, event) => apply(v, frame.parse(event)), waiting)
    assert.deepEqual(canonical(replay), canonical(await read(run)))
    assert.deepEqual(replay.entities.find((e) => e.id === "web").attempts, [first.attempt, second.attempt])
    const repeat = ["rerun", run, "--job", "web"]
    const plan = json(...repeat, "--plan")
    assert.deepEqual(plan.execute, ["web"])
    assert.deepEqual(plan.reuse, [{ job: "api", attempt: api.attempt }])
    const child = json(...repeat, "--enqueue").run
    runs.push(child)
    cli("supervise", "--once")
    const next = json("status", child)
    assert.equal(next.parent, run)
    assert.equal(next.jobs[0].reused_attempt, api.attempt)
    assert.equal(next.jobs[1].state, "awaiting_retry")
    const another = retry(child, next.jobs[1].failure)
    const [cancel, decision] = await Promise.all([
      send({ kind: "cancel", key: "stop", run: child }),
      send(another),
    ])
    assert.equal(cancel.status, 201)
    assert.ok([201, 409].includes(decision.status))
    cli("supervise", "--once")
    const cancelled = json("status", child)
    assert.equal(cancelled.conclusion, "cancelled")
    assert.equal(cancelled.jobs[1].attempt, null)
    assert.equal(cancelled.jobs[1].failure.choice, decision.status === 201 ? "retry" : null)
    assert.deepEqual(json("status", run), done)
    // Let the server's timer and command sweep compete at the end of a
    // short window. Both paths must reject a late reservation.
    writeFileSync(join(cwd, "response"), "503\n")
    const expiring = json("run", "web", "--input", "response", "--enqueue").run
    runs.push(expiring)
    rmSync(join(cwd, "danube"), { recursive: true })
    rmSync(join(cwd, "response"))
    cli("supervise", "--once")
    const pending = json("status", expiring)
    const failure = pending.jobs[0].failure
    assert.equal(pending.jobs[0].state, "awaiting_retry")
    const at = Date.parse(failure.deadline)
    const remaining = at - Date.now()
    assert.ok(remaining > 0 && remaining <= 5000)
    await delay(remaining + 10)
    const late = retry(expiring, failure)
    const rejected = await Promise.all([send(late), send({ ...late, key: "late-finish", choice: "finish" })])
    assert.deepEqual(
      rejected.map((r) => r.status),
      [409, 409],
    )
    cli("supervise", "--once")
    const expired = json("status", expiring)
    assert.equal(expired.conclusion, "failed")
    assert.equal(expired.revision, pending.revision + 1)
    assert.deepEqual(expired.jobs[0].failure, { ...failure, choice: "expire" })
    await stop()
    execFileSync(ctl, ["audit"], { env, cwd: state })
    const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
    try {
      for (const [id, expected] of [
        [run, ["api", "web", "web"]],
        [child, ["web"]],
        [expiring, ["web"]],
      ]) {
        const commands = db
          .prepare("SELECT command FROM transitions WHERE run=? ORDER BY revision")
          .all(id)
          .map((row) => JSON.parse(row.command))
        assert.deepEqual(
          commands
            .filter((c) => c.kind === "assign")
            .map((c) => c.job)
            .sort(),
          expected,
        )
        assert.deepEqual(byRun(id), [])
      }
    } finally {
      db.close()
    }
    retired.set(second.attempt, run)
    retired.set(another.attempt, child)
    retired.set(failure.attempt, expiring)
    await sshd?.retired?.(retired)
    console.log(
      JSON.stringify({
        exercise: "pair",
        transport,
        ...(transport === "vm" ? { boot: sshd.boot, uid: sshd.uid, worker: sshd.worker } : {}),
        run,
        first: first.attempt,
        second: second.attempt,
        reused: api.attempt,
        child,
        expiring,
        decision: decision.status,
      }),
    )
  } catch (error) {
    if (diagnostics) console.error(diagnostics.split("Kernel panic")[0].slice(-1500))
    throw error
  } finally {
    await stop()
    await sshd?.stop()
    for (const id of runs) erase(...byRun(id))
    rmSync(home, { recursive: true, force: true })
  }
}

if (process.argv[2] === "--vm") await exercise("vm")
else {
  for (const transport of ["local", "ssh"]) await exercise(transport)
  if (process.env.DANUBE_TEST_WORKER_VM === "1") await exercise("vm")
}
