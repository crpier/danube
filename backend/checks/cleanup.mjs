import * as native from "./native.mjs"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { runView } from "../../web/src/contracts.ts"
import { validate } from "../../web/src/feed.ts"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const server = join(root, "danube-controller")
const cwd = mkdtempSync(join(tmpdir(), "danube-cleanup-"))
const connection = join(cwd, ".connection.json")
const env = {
  HOME: cwd,
  PATH: "/usr/bin",
  TMPDIR: cwd,
  DANUBE_BACKEND: root,
  DANUBE_STATE: cwd,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  DANUBE_PIPELINE: resolve(import.meta.dirname, "../check.wasm"),
  DANUBE_PORT: "auto",
}
for (const name of ["DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const cli = (args, code = 0) => {
  const p = spawnSync(bin, args, { cwd, env, timeout: 30000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr)
  return p
}
const status = (id) => JSON.parse(cli(["status", id]).stdout)
const owned = new Set()
let controller
async function serve() {
  controller = spawn(server, ["serve"], { cwd, env, stdio: ["ignore", "pipe", "inherit"] })
  await once(createInterface({ input: controller.stdout }), "line", { signal: AbortSignal.timeout(5000) })
}
async function stop(child) {
  if (child && child.signalCode === null && child.exitCode === null) {
    child.kill("SIGKILL")
    await once(child, "exit")
  }
}
// Drop the request before commit, or the reply afterwards. Keep the same
// private filesystem state and exercise the real Casket daemon throughout.
async function interrupt(args, kind, before, delayed = false) {
  const access = JSON.parse(readFileSync(connection))
  const gate = Promise.withResolvers()
  let held = false
  const proxy = createServer(async (req, res) => {
    try {
      let body = ""
      for await (const chunk of req) body += chunk
      const command = body ? JSON.parse(body) : null
      const mixed = kind === "mixed" && command?.kind === "bind" && !held
      if (mixed) held = true
      const block =
        mixed || (kind === "cleanup" ? req.url === "/dev/workers/cleanup" : command?.kind === kind)
      if (block && before) {
        gate.resolve(command)
        return
      }
      const response = await fetch(`http://127.0.0.1:${access.port}${req.url}`, {
        method: req.method,
        body: body || undefined,
        headers: { "content-type": "application/json", authorization: req.headers.authorization },
      })
      let data = await response.text()
      if (block && response.status === (kind === "cleanup" ? 200 : 201)) {
        if (mixed) {
          const sibling = await native.wait(() =>
            native
              .byRun(command.run)
              .find((id) => id !== command.container && native.state(id) === "exited"),
          )
          owned.add(sibling)
        }
        gate.resolve(command)
        if (!delayed) return
        const ack = JSON.parse(data)
        const { run, attempt, container } = command
        assert.deepEqual(ack.launch, {
          run,
          attempt,
          container,
          revision: ack.revision,
          issued: ack.launch.issued,
        })
        assert.ok(Number.isFinite(Date.parse(ack.launch.issued)))
        ack.launch.issued = "2001-01-01T00:00:00Z"
        data = JSON.stringify(ack)
      }
      res.writeHead(response.status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(data),
      })
      res.end(data)
    } catch (error) {
      gate.reject(error)
    }
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  writeFileSync(connection, JSON.stringify({ ...access, port: proxy.address().port }))
  const child = spawn(bin, args, { cwd, env })
  let errors = ""
  child.stderr.on("data", (chunk) => (errors += chunk))
  try {
    const exited = once(child, "exit", { signal: AbortSignal.timeout(15000) })
    const command = await Promise.race([
      gate.promise,
      exited.then(() => {
        throw Error(errors)
      }),
    ])
    if (command.container) owned.add(command.container)
    if (delayed) {
      assert.equal((await exited)[0], 2, errors)
      assert.match(errors, /expired launch authorization/)
      const replay = await fetch(`http://127.0.0.1:${access.port}/dev/commands`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${access.worker}` },
        body: JSON.stringify(command),
      })
      assert.equal(replay.status, 200)
      const receipt = await replay.json()
      assert.equal(receipt.attempt, command.attempt)
      assert.equal(receipt.launch, undefined)
    }
    return command
  } finally {
    await stop(child)
    writeFileSync(connection, JSON.stringify(access))
    proxy.closeAllConnections()
    proxy.close()
  }
}
const submit = ["run", "api", "--input", "api"]
const journal = (cmd) => join(cwd, "locks", `cleanup-${cmd.attempt}`)
const created = (id) => assert.equal(native.state(id), "created")
const absent = (id) => assert.ok(!native.list(() => true).includes(id))
// A fresh driver can stage privately while another operation owns the
// inventory. An attempt that appears meanwhile must prevent publication.
async function competingPreparation() {
  const root = env.DANUBE_NATIVE_DIR
  const prior = new Set(readdirSync(root))
  const lock = spawn("/usr/bin/flock", ["-x", join(root, "attempts"), "/usr/bin/cat"])
  const released = once(lock, "exit")
  let child
  try {
    const ready = once(lock.stdout, "data", { signal: AbortSignal.timeout(5000) })
    lock.stdin.write("locked\n")
    await ready
    child = spawn(bin, submit, { cwd, env })
    const exit = once(child, "exit", { signal: AbortSignal.timeout(40000) })
    let errors = ""
    child.stderr.on("data", (chunk) => (errors += chunk))
    const staged = await native.wait(() =>
      readdirSync(root).find(
        (dir) =>
          !prior.has(dir) &&
          /^stage-[a-f0-9]{64}$/.test(dir) &&
          readdirSync(join(root, dir)).includes("request"),
      ),
    )
    const {
      run,
      assignment: { attempt },
      image,
    } = JSON.parse(readFileSync(join(root, staged, "request")))
    const id = staged.slice(6)
    owned.add(id)
    const record = JSON.parse(readFileSync(journal({ attempt })))
    assert.equal(record.run, run)
    assert.ok(!record.container)
    absent(id)
    const competing = native.orphan("", image, run, attempt)
    owned.add(competing)
    lock.stdin.end()
    assert.equal((await released)[0], 0)
    assert.equal((await exit)[0], 2, errors)
    assert.match(errors, /Uncertain preparation/)
    assert.ok(!readdirSync(root).includes(staged))
    assert.deepEqual(native.byRun(run), [competing])
    created(competing)
    native.erase(competing)
    cli(["resume", run, "api", "--input", "api"])
    const result = status(run)
    assert.equal(result.conclusion, "succeeded")
    assert.equal(result.jobs[0].attempt, attempt)
    assert.deepEqual(native.byRun(run), [])
  } finally {
    if (!lock.stdin.writableEnded) lock.stdin.end()
    await released
    await stop(child)
  }
}
try {
  writeFileSync(join(cwd, "api"), "1.2.3\n")
  execFileSync(server, ["bootstrap"], { cwd })
  await serve()
  await competingPreparation()
  for (const lostId of [false, true]) {
    const cmd = await interrupt(submit, "bind", true)
    created(cmd.container)
    cli(["cancel", cmd.run])
    const before = status(cmd.run)
    const data = JSON.parse(readFileSync(journal(cmd)))
    if (lostId) data.container = ""
    writeFileSync(journal(cmd), JSON.stringify({ ...data, request: "0".repeat(64) }))
    assert.match(cli(["drain", cmd.run], 2).stderr, /assignment mismatch/)
    created(cmd.container)
    writeFileSync(journal(cmd), JSON.stringify(data))
    cli(["drain", cmd.run])
    absent(cmd.container)
    assert.deepEqual(status(cmd.run), before)
  }
  const prepared = await interrupt(submit, "bind", true)
  cli(["resume", prepared.run, "api", "--input", "api"])
  assert.equal(status(prepared.run).jobs[0].attempt, prepared.attempt)
  absent(prepared.container)
  // Only one of the two launch replies arrived. A damaged pre-start
  // request must not strand the other worker's already completed result.
  {
    writeFileSync(join(cwd, "web"), "1.2.3\n")
    const inputs = ["--input", "api", "--input", "web"]
    const cmd = await interrupt(["check", ...inputs], "mixed", false)
    const sibling = native.byRun(cmd.run).find((id) => id !== cmd.container)
    const { attempt } = native.request(sibling).assignment
    const record = JSON.parse(readFileSync(journal(cmd)))
    assert.equal(record.before_start, true)
    const resume = ["resume", cmd.run, "all", ...inputs]
    writeFileSync(journal(cmd), JSON.stringify({ ...record, request: "0".repeat(64) }))
    assert.match(cli(resume, 2).stderr, /Interrupted preparation mismatch/)
    absent(sibling)
    created(cmd.container)
    assert.equal(status(cmd.run).jobs.find((job) => job.attempt === attempt).outcome, "succeeded")
    writeFileSync(journal(cmd), JSON.stringify(record))
    cli(resume)
    const done = status(cmd.run)
    assert.equal(done.conclusion, "succeeded")
    assert.ok(done.jobs.some((job) => job.attempt === attempt))
    assert.ok(done.jobs.some((job) => job.interrupted_attempt === cmd.attempt))
    absent(cmd.container)
  }
  // Repeat the crash boundaries on a one-slot restricted enrollment.
  const dir = join(cwd, "engine")
  mkdirSync(dir, { mode: 0o700 })
  cli(["worker-admin", dir, "init", env.DANUBE_NATIVE_DIR, "--slots", "1"])
  env.DANUBE_ENROLLMENT = dir
  const { generation } = JSON.parse(cli(["workers", "restrict"]).stdout)
  const health = () => JSON.parse(cli(["doctor", "--worker"]).stdout).worker
  const { pin, image } = health()
  cli(["workers", "allow", generation, "0", pin, image])
  const budget = () => JSON.parse(cli(["workers", "budget", pin]).stdout)
  const held = () => JSON.parse(cli(["workers", "reservations", pin]).stdout).held
  // A stale fresh reply cannot start Casket. Only a verified retirement
  // can free the original reservation for the bounded replacement.
  {
    const cmd = await interrupt(submit, "bind", false, true)
    created(cmd.container)
    assert.equal(JSON.parse(readFileSync(journal(cmd))).before_start, true)
    assert.equal(budget().free, 0)
    const workerAttempt = () => JSON.parse(cli(["worker-admin", dir, "attempt", cmd.attempt]).stdout)
    assert.equal(workerAttempt().phase, "prepared")
    const [bound] = held()
    assert.equal(bound.attempt, cmd.attempt)
    assert.equal(bound.phase, "bound")
    assert.equal(bound.lease_limit_seconds, undefined)
    assert.equal(bound.past_lease_limit, undefined)
    assert.ok(bound.phase_ms >= 0)
    cli(["resume", cmd.run, "api", "--input", "api"])
    absent(cmd.container)
    assert.equal(workerAttempt().start_issued, false)
    assert.equal(workerAttempt().phase, "retired")
    const done = status(cmd.run)
    assert.equal(done.conclusion, "succeeded")
    assert.equal(done.jobs[0].interrupted_attempt, cmd.attempt)
    assert.notEqual(done.jobs[0].attempt, cmd.attempt)
    const diagnosis = JSON.parse(cli(["diagnose", cmd.run, "api"]).stdout)
    assert.equal(diagnosis.attempts.length, 2)
    assert.equal(diagnosis.attempts[0].reason, "interrupted_preparation")
    assert.equal(diagnosis.attempts[0].lines, undefined)
    assert.equal(diagnosis.attempts[1].attempt, done.jobs[0].attempt)
    assert.deepEqual(diagnosis.actions, [])
    const summary = JSON.parse(cli(["diagnose", cmd.run]).stdout)
    assert.deepEqual(summary.interrupted, [{ job: "api", attempt: cmd.attempt }])
    assert.deepEqual(summary.recovered, [])
    const { jobs, totals } = JSON.parse(cli(["timings", cmd.run]).stdout)
    const steps = jobs[0].steps
    assert.equal(totals.peak_attempts, 1)
    assert.equal(totals.active_ms, totals.attempt_ms)
    assert.ok(totals.bound_ms >= steps[2].elapsed_ms + steps[5].elapsed_ms)
    assert.equal(totals.awaiting_retry_ms, 0)
    assert.deepEqual(
      steps.map((step) => step.phase),
      ["queued", "assigned", "bound", "queued", "assigned", "bound", "finished"],
    )
    assert.equal(steps[2].attempt, cmd.attempt)
    assert.equal(steps[5].attempt, done.jobs[0].attempt)
    assert.equal(budget().free, 1)
  }
  // The driver can have a pre-start journal while the worker has already
  // recorded start intent. Neither Casket's "created" status nor a lost
  // removal reply may then authorize a fresh attempt.
  {
    const cmd = await interrupt(submit, "bind", false)
    const path = join(dir, `attempt-${cmd.attempt}.json`)
    const file = JSON.parse(readFileSync(path))
    assert.equal(file.record.phase, "prepared")
    file.record.phase = "start_issued"
    file.record.start_issued = true
    file.digest = createHash("sha256").update(JSON.stringify(file.record)).digest("hex")
    writeFileSync(path, JSON.stringify(file))
    const args = ["resume", cmd.run, "api", "--input", "api"]
    assert.match(cli(args, 2).stderr, /cannot confirm an unstarted retirement/)
    absent(cmd.container)
    assert.match(cli(args, 2).stderr, /cannot confirm an unstarted retirement/)
    assert.equal(budget().free, 0)
    assert.equal(status(cmd.run).jobs[0].attempt, cmd.attempt)
    cli(["cancel", cmd.run])
    cli(["drain", cmd.run])
    assert.equal(budget().free, 1)
    assert.equal(status(cmd.run).conclusion, "cancelled")
  }
  for (const before of [true, false]) {
    const cmd = await interrupt(submit, "cleanup", before)
    absent(cmd.container)
    const original = status(cmd.run)
    assert.equal(original.conclusion, "succeeded")
    assert.equal(original.jobs[0].attempt, cmd.attempt)
    await stop(controller)
    await serve()
    assert.equal(health().capacity.free, 1)
    assert.equal(budget().free, before ? 0 : 1)
    const waiting = held()
    assert.equal(waiting.length, before ? 1 : 0)
    if (before) {
      const { recorded } = JSON.parse(cli(["timings", cmd.run]).stdout)
      const [slot] = waiting
      assert.equal(slot.phase, "cleanup")
      assert.equal(slot.attempt, cmd.attempt)
      assert.equal(slot.job, "api")
      assert.equal(slot.assigned, recorded[1])
      assert.equal(slot.bound, recorded[2])
      assert.equal(slot.cleanup, recorded[3])
      assert.equal(slot.clock_regressed, false)
      assert.ok(slot.phase_ms > 0)
    }
    assert.equal(health().available, !before)
    assert.deepEqual(JSON.parse(cli(["queue"]).stdout).ready, [])
    cli(["supervise", "--once"])
    assert.equal(budget().free, before ? 0 : 1)
    const fixed = JSON.parse(cli(["workers", "reconcile", cmd.run]).stdout)
    assert.equal(fixed.free, 1)
    assert.deepEqual(fixed.held, [])
    assert.deepEqual(held(), [])
    assert.deepEqual(status(cmd.run), original)
    assert.deepEqual(JSON.parse(cli(["workers", "reconcile", cmd.run]).stdout), fixed)
  }
  // A separate resume can lose the last report reply without ever
  // writing a supervisor marker. The reservation alone must suffice.
  const queue = () => JSON.parse(cli(["queue"]).stdout).ready
  const once = ["supervise", "--once"]
  const cursor = join(cwd, "locks", `turn-${pin}-${image}`)
  const marker = join(cwd, "locks", `current-${pin}`)
  for (const interrupted of [false, true]) {
    const run = JSON.parse(cli([...submit, "--enqueue"]).stdout).run
    const cmd = await interrupt(interrupted ? once : ["resume", run], "report", false)
    const { container } = JSON.parse(readFileSync(journal(cmd)))
    owned.add(container)
    assert.equal(native.state(container), "exited")
    assert.equal(cmd.run, run)
    const original = status(run)
    assert.equal(original.conclusion, "succeeded")
    assert.equal(original.jobs[0].attempt, cmd.attempt)
    assert.equal(health().budget.free, 0)
    assert.equal(health().capacity.free, 0)
    assert.equal(JSON.parse(cli(["doctor"]).stdout).controller.active, 0)
    await stop(controller)
    await serve()
    assert.deepEqual(
      queue().map(({ run, state }) => [run, state]),
      [[run, "cleanup"]],
    )
    assert.equal(readdirSync(join(cwd, "locks")).includes(`current-${pin}`), interrupted)
    if (interrupted) assert.equal(readFileSync(marker, "utf8"), run)
    writeFileSync(cursor, '{"registration":"previous"}')
    const next = JSON.parse(cli([...submit, "--enqueue"]).stdout).run
    assert.equal(queue()[1].state, "capacity")
    const path = join(cwd, "objects", original.source)
    const bytes = readFileSync(path)
    rmSync(path)
    const outcome = cli(once)
    assert.match(outcome.stderr, new RegExp(`Reconciled: ${run}`))
    assert.equal(JSON.parse(readFileSync(cursor)).registration, interrupted ? "" : "previous")
    assert.equal(readdirSync(join(cwd, "locks")).includes(`current-${pin}`), false)
    writeFileSync(path, bytes, { mode: 0o600 })
    absent(container)
    assert.equal(budget().free, 1)
    assert.equal(health().capacity.free, 1)
    assert.deepEqual(status(run), original)
    assert.equal(status(next).revision, 1)
    assert.deepEqual(
      queue().map(({ run, state }) => [run, state]),
      [[next, "ready"]],
    )
    cli(["cancel", next])
  }
  // Only an affirmative journal record made before start can authorize
  // replacement. Both sides of the retirement commit are recoverable.
  for (const before of [true, false]) {
    const cmd = await interrupt(submit, "bind", false)
    const args = ["resume", cmd.run, "api", "--input", "api"]
    const record = JSON.parse(readFileSync(journal(cmd)))
    assert.equal(record.before_start, true)
    writeFileSync(journal(cmd), JSON.stringify({ ...record, before_start: false }))
    assert.match(cli(args, 2).stderr, /refusing to repeat/)
    created(cmd.container)
    writeFileSync(journal(cmd), JSON.stringify(record))
    const replace = await interrupt(args, "replace_unstarted", before)
    assert.equal(replace.container, cmd.container)
    absent(cmd.container)
    await stop(controller)
    await serve()
    if (before) {
      const intent = JSON.parse(readFileSync(journal(cmd)))
      assert.equal(intent.retiring, true)
      writeFileSync(journal(cmd), JSON.stringify(record))
      assert.match(cli(args, 2).stderr, /without retirement intent/)
      writeFileSync(journal(cmd), JSON.stringify(intent))
    } else {
      assert.equal(status(cmd.run).jobs[0].state, "queued")
    }
    cli(args)
    const finished = status(cmd.run)
    assert.equal(budget().free, 1)
    assert.equal(finished.conclusion, "succeeded")
    assert.equal(finished.revision, 7)
    assert.equal(finished.jobs[0].interrupted_attempt, cmd.attempt)
    assert.notEqual(finished.jobs[0].attempt, cmd.attempt)
    const { port, viewer } = JSON.parse(readFileSync(connection))
    const response = await fetch(`http://127.0.0.1:${port}/dev/runs/${cmd.run}`, {
      headers: { authorization: `Bearer ${viewer}` },
    })
    const view = runView.parse(await response.json())
    validate(view, { kind: "run", org: "local", run: cmd.run }, { organizations: [{ id: "local" }] })
    const attempts = view.entities.filter((e) => e.kind === "attempt")
    assert.deepEqual(
      attempts.map((a) => [a.number, a.outcome]),
      [
        [1, "lost"],
        [2, "succeeded"],
      ],
    )
    assert.equal(attempts[0].inspection.readLogs, false)
    assert.equal(attempts[0].reason.exitCode, undefined)
    assert.equal(attempts[0].reason.code, "interrupted_preparation")
    cli(args)
    assert.deepEqual(status(cmd.run), finished)
  }
  for (const before of [true, false]) {
    const cmd = await interrupt(submit, "bind", false)
    created(cmd.container)
    cli(["cancel", cmd.run])
    const args = ["drain", cmd.run]
    const retired = await interrupt(args, "retire", before)
    assert.equal(retired.container, cmd.container)
    absent(cmd.container)
    await stop(controller)
    await serve()
    const intent = JSON.parse(readFileSync(journal(cmd)))
    assert.ok(intent.retiring)
    if (before) {
      writeFileSync(journal(cmd), JSON.stringify({ ...intent, retiring: false }))
      assert.match(cli(args, 2).stderr, /without retirement intent/)
      writeFileSync(journal(cmd), JSON.stringify({ ...intent, engine: "0".repeat(64) }))
      assert.match(cli(args, 2).stderr, /identity mismatch/)
      writeFileSync(journal(cmd), JSON.stringify(intent))
      const impostor = native.orphan(health().enrollment, image, cmd.run, cmd.attempt)
      owned.add(impostor)
      assert.match(cli(args, 2).stderr, /inventory mismatch/)
      created(impostor)
      native.erase(impostor)
    }
    cli(args)
    const final = status(cmd.run)
    assert.equal(budget().free, 1)
    assert.equal(final.conclusion, "cancelled")
    assert.equal(final.jobs[0].logs, false)
    assert.equal(final.jobs[0].attempt, cmd.attempt)
    cli(args)
    assert.deepEqual(status(cmd.run), final)
  }
  assert.ok(!readdirSync(join(cwd, "locks")).some((name) => name.startsWith("cleanup-")))
  await stop(controller)
  execFileSync(server, ["audit"], { cwd, env })
  console.log(
    "Passed: unbound preparation recovery, verified pre-start replacement, crash before and after retirement, ambiguous starts and substitution refused",
  )
} finally {
  await stop(controller)
  for (const id of owned) native.erase(id)
  rmSync(cwd, { recursive: true, force: true })
}
