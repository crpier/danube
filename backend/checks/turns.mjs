import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { meter } from "./metrics.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const server = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-turns-"))
const metrics = meter(home)
const state = join(home, "state")
const cwd = join(home, "checkout")
const worker = join(home, "worker")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  DANUBE_STATE: state,
  DANUBE_ENROLLMENT: worker,
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    env,
    cwd,
    encoding: "utf8",
  }).trim()
function cli(args, expected = 0) {
  const p = spawnSync(join(root, "danube"), args, { env, cwd, timeout: 60000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, expected, `${args.join(" ")}: ${p.stderr}`)
  return p
}
const json = (...args) => JSON.parse(cli(args).stdout)
const status = (run) => json("status", run)
const poll = (name) => json("poll", name).receipt.run
const step = (run) => {
  const p = cli(["supervise", "--once"])
  assert.match(p.stderr, new RegExp(`Supervising: ${run}\\n`))
  assert.equal(status(run).conclusion, "succeeded")
}
let child
async function stop() {
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, "exit")
    child.kill("SIGKILL")
    await closed
  }
  delete env.DANUBE_PORT
}
try {
  for (const dir of [state, worker, cwd]) mkdirSync(dir, { mode: 0o700 })
  execFileSync(server, ["bootstrap"], { cwd: state, env })
  json("worker-admin", worker, "init", env.DANUBE_NATIVE_DIR, "--slots", "1")
  const { generation } = json("workers", "restrict")
  const { pin, image } = json("doctor", "--worker").worker
  json("workers", "allow", generation, "0", pin, image)
  const marker = join(state, `locks/current-${pin}`)
  const cursor = join(state, `locks/turn-${pin}-${image}`)
  git("init", "-q", "-b", "main")
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label: "Read", tasks: [
        ci.Task { id: "check", label: "Check", input: "version", script: "echo $1" },
    ] })
}`,
  )
  writeFileSync(join(cwd, "version"), "one")
  git("add", ".")
  git("commit", "-qm", "First")
  const definition = git("rev-parse", "HEAD")
  for (const name of ["beta", "alpha", "charlie"])
    json("activate", name, definition, "main", "--input", "version")
  const alpha = [poll("alpha")]
  child = spawn(server, ["serve"], {
    env: { ...env, DANUBE_METRICS_FILE: metrics.file },
    cwd: state,
    stdio: ["ignore", "pipe", "inherit"],
  })
  const [base] = await once(createInterface({ input: child.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  const { worker: secret } = JSON.parse(readFileSync(join(state, ".connection.json")))
  for (let i = 1; i < 34; i++) {
    git("commit", "--allow-empty", "-qm", `Change ${i}`)
    alpha.push(poll("alpha"))
  }
  const charlie = poll("charlie")
  const beta = poll("beta")
  const local = json("check", "--input", "version", "--enqueue").run
  const first = json("queue")
  assert.equal(first.last, 37)
  await metrics.capacity(base, { fits: 37 })
  assert.deepEqual(
    first.ready.map((r) => r.run),
    alpha.slice(0, 32),
  )
  assert.ok(first.ready.every((r) => r.state === "ready" && r.registration === "alpha"))
  const tail = json("queue", String(first.through))
  assert.deepEqual(
    tail.ready.map((r) => r.run),
    [...alpha.slice(32), charlie, beta, local],
  )
  assert.equal(tail.more, false)
  assert.equal(tail.ready.at(-1).registration, undefined)
  for (const arg of ["-1", "01", "abc"]) assert.match(cli(["queue", arg], 2).stderr, /Usage/)
  step(alpha[0])
  assert.equal(JSON.parse(readFileSync(cursor)).registration, "alpha")
  step(beta)
  assert.equal(status(alpha[1]).revision, 1)
  step(charlie)
  step(local)
  step(alpha[1])
  const repeat = json("rerun", beta, "--enqueue").run
  const secondPage = () => json("queue", String(json("queue").through))
  assert.equal(secondPage().ready.at(-1).registration, "beta")
  // Existing work holds the only slot. Recover the exact assignment
  // before spending the next registration turn, even across a restart.
  const prepared = alpha.at(-1)
  const response = await fetch(`${base}/commands`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ kind: "assign", job: "check", key: "interrupted", run: prepared, revision: 1 }),
  })
  assert.equal(response.status, 201)
  const receipt = await response.json()
  const busy = json("queue")
  assert.equal(busy.ready.find((r) => r.run === prepared).state, "assigned")
  assert.equal(secondPage().ready.find((r) => r.run === repeat).state, "capacity")
  await metrics.capacity(base, { worker: 32 })
  await stop()
  step(prepared)
  assert.equal(status(prepared).jobs[0].attempt, receipt.attempt)
  step(repeat)
  assert.equal(status(alpha[2]).revision, 1)
  // Replaying the marker after the cursor was saved must not advance twice.
  writeFileSync(marker, repeat)
  step(repeat)
  assert.equal(existsSync(marker), false)
  assert.equal(JSON.parse(readFileSync(cursor)).registration, "beta")
  writeFileSync(cursor, "broken")
  assert.match(cli(["supervise", "--once"], 2).stderr, /Invalid supervisor cursor/)
  assert.equal(existsSync(marker), false)
  // A damaged scheduling hint must never prevent recovery of a known run.
  writeFileSync(marker, repeat)
  step(repeat)
  assert.equal(JSON.parse(readFileSync(cursor)).registration, "beta")
  step(alpha[2])
  for (const id of alpha.slice(3, -1)) cli(["cancel", id])
  assert.deepEqual(json("queue").ready, [])
  // Discovery commits another batch. Contention may stop the next
  // assignment but never interrupt a running sibling or repeat discovery.
  writeFileSync(
    join(cwd, "danube/pipelines/fan.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let read = ci.Task { id:"read", label:"Read", input:"version", script:"echo $1" }
    plan.stages.push(ci.Stage { label:"Read", tasks:[read.clone()] })
    let value = std.text.trim(ci.value(mut plan,ci.stdout(read))?)
    plan.stages.push(ci.Stage { label:"Check $value", tasks:[
        ci.Task { id:"fast", label:"Fast", script:"echo fast", dependencies:ci.inputs([ci.stdout(read)]) },
        ci.Task { id:"slow", label:"Slow", script:"sleep 1; echo slow", dependencies:ci.inputs([ci.stdout(read)]) },
        ci.Task { id:"last", label:"Last", script:"echo last", dependencies:ci.inputs([ci.stdout(read)]) },
    ] })
}`,
  )
  git("add", ".")
  git("commit", "-qm", "Fan out")
  const fanDefinition = git("rev-parse", "HEAD")
  const batchTurns = (slots, target) => {
    const name = `fan${slots}`
    const quick = `quick${slots}`
    const path = join(state, `locks/current-${target}`)
    const turn = join(state, `locks/turn-${target}-${image}`)
    json("activate", name, fanDefinition, "main", "--pipeline", "fan", "--input", "version")
    json("activate", quick, fanDefinition, "main", "--input", "version")
    const run = poll(name)
    const one = poll(quick)
    const yieldRun = () => {
      assert.match(cli(["supervise", "--once"]).stderr, new RegExp(`Yielded: ${run}\\n`))
      assert.equal(existsSync(path), false)
      assert.equal(JSON.parse(readFileSync(turn)).registration, name)
      assert.equal(json("workers", "budget", target).free, slots)
      assert.deepEqual(json("doctor", "--worker").worker.capacity.free, slots)
      return status(run)
    }
    const discovered = yieldRun()
    assert.deepEqual(
      discovered.jobs.map((j) => j.state),
      ["finished", "queued", "queued", "queued"],
    )
    assert.equal(status(one).revision, 1)
    // Simulate a crash after the cursor was saved, before marker removal.
    writeFileSync(path, run)
    assert.deepEqual(yieldRun(), discovered)
    step(one)
    git("commit", "--allow-empty", "-qm", `Another check ${slots}`)
    const two = poll(quick)
    const later = poll(name)
    const batch = yieldRun()
    assert.deepEqual(batch.jobs[0], discovered.jobs[0])
    assert.deepEqual(
      batch.jobs.map((j) => j.state),
      slots === 1
        ? ["finished", "finished", "queued", "queued"]
        : ["finished", "finished", "finished", "queued"],
    )
    assert.equal(status(later).revision, 1)
    step(two)
    // Only the same registration now remains. It can refill immediately.
    step(run)
    assert.deepEqual(status(run).jobs.slice(0, slots + 1), batch.jobs.slice(0, slots + 1))
    assert.equal(status(later).revision, 1)
    step(later)
    assert.deepEqual(json("queue").ready, [])
  }
  batchTurns(1, pin)
  json("workers", "withdraw", generation, "1", pin)
  env.DANUBE_ENROLLMENT = join(home, "pair")
  mkdirSync(env.DANUBE_ENROLLMENT, { mode: 0o700 })
  json("worker-admin", env.DANUBE_ENROLLMENT, "init", env.DANUBE_NATIVE_DIR, "--slots", "2")
  const pair = json("doctor", "--worker").worker.pin
  json("workers", "allow", generation, "2", pair, image)
  batchTurns(2, pair)
  // Two runs of one validator race for a single share of a two-slot
  // worker. Another validator can still reserve the other slot.
  const fan = json("registration", "fan2").activation
  const quick = json("registration", "quick2").activation
  const scopes = ["--validation", "quick2", quick, "--validation", "fan2", fan]
  json("workers", "withdraw", generation, "3", pair)
  const allow = ["workers", "allow", generation, "4", pair, image]
  for (const limit of ["0", "01", "2"]) {
    assert.match(cli([...allow, ...scopes, "--per-validation", limit], 2).stderr, /Usage/)
  }
  assert.match(cli([...allow, ...scopes.slice(0, 3), "--per-validation", "1"], 2).stderr, /Usage/)
  const limited = json(...allow, ...scopes, "--per-validation", "1")
  assert.equal(limited.allowed[0].per_validation, 1)
  const budget = () => json("workers", "budget", pair)
  const used = () => budget().validators.map((v) => v.reserved)
  assert.deepEqual(used(), [0, 0])
  git("commit", "--allow-empty", "-qm", "Concurrent validation")
  const left = poll("quick2")
  git("commit", "--allow-empty", "-qm", "Competing commit")
  const right = poll("quick2")
  const dynamic = poll("fan2")
  child = spawn(server, ["serve"], {
    env: { ...env, DANUBE_METRICS_FILE: metrics.file },
    cwd: state,
    stdio: ["ignore", "pipe", "inherit"],
  })
  const [url] = await once(createInterface({ input: child.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  const token = JSON.parse(readFileSync(join(state, ".connection.json"))).worker
  const reserve = (run, job = "check") =>
    fetch(`${url}/commands`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify({ kind: "assign", key: `claim-${run}`, run, job, revision: 1 }),
    })
  const race = await Promise.all([reserve(left), reserve(right)])
  assert.deepEqual(race.map((r) => r.status).sort(), [201, 409])
  const winner = await race.find((r) => r.status === 201).json()
  const loser = winner.run === left ? right : left
  assert.deepEqual(used(), [0, 1])
  assert.equal(budget().free, 1)
  assert.deepEqual(await (await reserve(winner.run)).json(), winner)
  const stateOf = (run) => json("queue").ready.find((entry) => entry.run === run).state
  assert.equal(stateOf(loser), "validator_limit")
  await metrics.capacity(url, { validator: 1, fits: 1 })
  assert.equal(stateOf(dynamic), "ready")
  assert.equal(json("doctor", "--worker").worker.available, true)
  json("pause", "fan2", fan)
  // The SQL-only breakdown has no live registration authority.
  await metrics.capacity(url, { validator: 1, fits: 1 })
  assert.equal(json("doctor", "--worker").worker.available, false)
  json("unpause", "fan2", fan)
  cli(["resume", loser], 2)
  assert.equal(status(loser).revision, 1)
  cli(["cancel", winner.run])
  assert.equal(stateOf(winner.run), "cleanup")
  assert.equal((await reserve(loser)).status, 409)
  const other = await reserve(dynamic, "read")
  assert.equal(other.status, 201)
  assert.deepEqual(used(), [1, 1])
  assert.equal(stateOf(loser), "capacity")
  await metrics.capacity(url, { worker: 1 })
  await stop()
  assert.deepEqual(used(), [1, 1])
  // The supervisor died before assignment. Its marker must not pin the
  // queue behind a run waiting for another driver's cleanup.
  const pending = join(state, `locks/current-${pair}`)
  writeFileSync(pending, loser)
  assert.match(cli(["supervise", "--once"]).stderr, /Reconciled:/)
  assert.equal(existsSync(pending), false)
  assert.deepEqual(used(), [1, 0])
  assert.equal(stateOf(loser), "ready")
  assert.equal(stateOf(dynamic), "assigned")
  assert.match(cli(["supervise", "--once"]).stderr, /Yielded:/)
  assert.equal(status(dynamic).jobs[0].attempt, (await other.json()).attempt)
  step(loser)
  step(dynamic)
  assert.deepEqual(used(), [0, 0])
  assert.deepEqual(json("queue").ready, [])
  // Extend the first reservation just far enough to overlap the second
  // quick run. Physical occupancy still fits, so the scoped audit must fail.
  const db = new DatabaseSync(join(state, "danube.db"))
  const row = db.prepare("SELECT reserved,released FROM reservations WHERE run=?")
  const prior = row.get(winner.run)
  const later = row.get(loser)
  assert.ok(prior.released < later.reserved)
  const change = db.prepare("UPDATE reservations SET released=? WHERE run=?")
  change.run(later.reserved, winner.run)
  assert.equal(spawnSync(server, ["audit"], { cwd: state, env }).status, 1)
  change.run(prior.released, winner.run)
  db.close()
  // A later expansion must not inherit the age of its discovery job.
  // Deliberately point the registration cursor at the opposite choice.
  json("workers", "withdraw", generation, "5", pair)
  json(...allow.with(3, "6"), ...scopes, "--pool", "compute", "4", "--project", "river", "3")
  git("commit", "--allow-empty", "-qm", "Project order")
  const discovery = poll("fan2")
  const queued = poll("quick2")
  const queueEntry = (id) => json("queue").ready.find((entry) => entry.run === id)
  const firstReady = queueEntry(discovery).oldest
  const nextReady = queueEntry(queued).oldest
  assert.equal(firstReady.job, "read")
  assert.equal(nextReady.job, "check")
  assert.ok(firstReady.sequence < nextReady.sequence)
  const projectCursor = join(state, `locks/turn-${pair}-${image}`)
  writeFileSync(projectCursor, JSON.stringify({ registration: "fan2" }))
  assert.match(cli(["supervise", "--once"]).stderr, new RegExp(`Yielded: ${discovery}`))
  const expanded = queueEntry(discovery).oldest
  assert.equal(expanded.job, "fast")
  assert.ok(expanded.sequence > nextReady.sequence)
  assert.deepEqual(queueEntry(queued).oldest, nextReady)
  writeFileSync(projectCursor, JSON.stringify({ registration: "quick2" }))
  step(queued)
  assert.deepEqual(queueEntry(discovery).oldest, expanded)
  step(discovery)
  const orders = new DatabaseSync(join(state, "danube.db"))
  const assignments = orders.prepare("SELECT rowid,command FROM transitions WHERE run=? ORDER BY revision")
  const commands = assignments.all(discovery)
  assert.equal(
    commands.find(({ command }) => JSON.parse(command).kind === "expand").rowid,
    expanded.sequence,
  )
  assert.deepEqual(
    commands
      .map(({ command }) => JSON.parse(command))
      .filter((c) => c.kind === "assign")
      .map((c) => c.job),
    ["read", "fast", "last", "slow"],
  )
  orders.close()
  execFileSync(server, ["audit"], { cwd: state, env })
  console.log(
    "Passed: registration turns across pages, project job age after expansion, ties, refill, validator limits, racing reservations, restart, recovery priority and historical occupancy",
  )
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
