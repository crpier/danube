import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { pinHistory } from "./history-pin.mjs"
import { protect } from "./protection.mjs"
import { meter } from "./metrics.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const server = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-pools-"))
const state = join(home, "state")
const metrics = meter(home)
let address
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB"])
  env[name] = process.env[name]
const cli = (args, code = 0) => {
  const p = spawnSync(join(root, "danube"), args, { env, cwd: home, timeout: 60000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, code, `${args.join(" ")}: ${p.stderr}`)
  return p
}
const json = (...args) => JSON.parse(cli(args).stdout)
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    env,
    cwd: home,
    encoding: "utf8",
  }).trim()
const select = ({ name, runtime, enrollment = name }) => {
  env.DANUBE_ENROLLMENT = join(home, enrollment)
  env.DANUBE_NATIVE_DIR = runtime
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
  const routes = [
    { name: "east", runtime: process.env.DANUBE_NATIVE_DIR },
    { name: "west", runtime: process.env.DANUBE_TEST_CONSUMER },
  ]
  for (const route of routes)
    assert.ok(
      route.runtime?.startsWith("/"),
      "Set DANUBE_NATIVE_DIR and DANUBE_TEST_CONSUMER to separate native installations",
    )
  mkdirSync(state, { mode: 0o700 })
  execFileSync(server, ["bootstrap"], { cwd: state, env })
  const { generation } = json("workers", "restrict")
  const offlineAudit = (...args) =>
    execFileSync(server, args, { env, cwd: state, stdio: "pipe", encoding: "utf8" })
  const restricted = pinHistory(home, "restricted", offlineAudit)
  assert.equal(restricted.data.fleet.seq, 2)
  assert.equal(restricted.data.runs, 0)
  git("init", "-q", "-b", "main")
  mkdirSync(join(home, "danube/pipelines"), { recursive: true })
  writeFileSync(
    join(home, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Build",tasks:[ci.Task { id:"build",label:"Build",script:"echo ok" }] })
}`,
  )
  git("add", "danube")
  git("commit", "-qm", "Check")
  const definition = git("rev-parse", "HEAD")
  const grant = (route, revision, limit) => [
    "workers",
    "allow",
    generation,
    String(revision),
    route.pin,
    route.image,
    "--validation",
    route.name,
    route.activation,
    "--pool",
    "shared",
    String(limit),
  ]
  for (const [i, route] of routes.entries()) {
    select(route)
    mkdirSync(env.DANUBE_ENROLLMENT, { mode: 0o700 })
    json("worker-admin", env.DANUBE_ENROLLMENT, "init", route.runtime, "--slots", "2")
    const { pin, image } = json("doctor", "--worker").worker
    const { activation } = json("activate", route.name, definition, "main")
    Object.assign(route, { pin, image, activation })
    for (const limit of ["01", "0", "129"]) cli(grant(route, i, limit), 2)
    cli([...grant(route, i, 1).slice(0, 6), "--pool", "shared", "1"], 2)
    if (i === 1) assert.match(cli(grant(route, i, 2), 2).stderr, /conflict/)
    const fleet = json(...grant(route, i, 1))
    assert.deepEqual(fleet.allowed[i].pool, { name: "shared", limit: 1 })
    route.run = json("poll", route.name).receipt.run
  }
  async function start() {
    child = spawn(server, ["serve"], {
      env: { ...env, DANUBE_METRICS_FILE: metrics.file },
      cwd: state,
      stdio: ["ignore", "pipe", "inherit"],
    })
    const [base] = await once(createInterface({ input: child.stdout }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    env.DANUBE_PORT = "auto"
    address = base
    const { worker, viewer } = JSON.parse(readFileSync(join(state, ".connection.json")))
    const lookup = (key, name) =>
      fetch(`${base}/pools/${name}`, { headers: { authorization: `Bearer ${key}`, connection: "close" } })
    assert.equal((await lookup(viewer, "shared")).status, 401)
    assert.equal((await lookup(worker, "absent")).status, 404)
    assert.equal((await lookup(worker, "a".repeat(33))).status, 400)
    assert.equal((await lookup(worker, "shared")).headers.get("cache-control"), "no-store")
    return ({ run, turn }) =>
      fetch(`${base}/commands`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${worker}`,
          "content-type": "application/json",
          connection: "close",
        },
        body: JSON.stringify({ kind: "assign", job: "build", key: `claim-${run}`, run, revision: 1, turn }),
      })
  }
  const reserve = await start()
  await metrics.capacity(address, { fits: 2 })
  const race = await Promise.all(routes.map(reserve))
  assert.deepEqual(race.map((r) => r.status).sort(), [201, 409])
  const first = routes[race.findIndex((r) => r.status === 201)]
  const second = routes.find((r) => r !== first)
  const budget = (route) => json("workers", "budget", route.pin)
  const slots = (route) => json("workers", "reservations", route.pin)
  const totals = async (assigned, bound, cleanup, withdrawn) => {
    const sample = await metrics.get(address)
    assert.equal(sample.danube_reservations, assigned + bound + cleanup)
    assert.equal(sample.danube_assigned_reservations, assigned)
    assert.equal(sample.danube_bound_reservations, bound)
    assert.equal(sample.danube_cleanup_reservations, cleanup)
    assert.equal(sample.danube_withdrawn_reservations, withdrawn)
    assert.ok(sample.danube_oldest_reservation_seconds > 0)
  }
  const pool = (name = "shared") => json("workers", "pool", name)
  assert.match(cli(["workers", "pool", "missing"], 2).stderr, /Unknown worker pool/)
  const holder = {
    pin: first.pin,
    run: first.run,
    attempt: budget(first).held[0].attempt,
    units: 1,
    phase: "assigned",
    withdrawn: false,
    validation: { registration: first.name, activation: first.activation },
  }
  assert.deepEqual(pool(), {
    generation,
    revision: 2,
    name: "shared",
    limit: 1,
    reserved: 1,
    remaining: 0,
    holders: [holder],
  })
  const reserved = slots(first)
  assert.equal(reserved.generation, generation)
  assert.equal(reserved.pin, first.pin)
  assert.equal(reserved.approved, true)
  assert.equal(reserved.revision, 2)
  assert.equal(reserved.held.length, 1)
  const [slot] = reserved.held
  assert.equal(slot.attempt, holder.attempt)
  assert.equal(slot.phase, "assigned")
  assert.equal(slot.revision, 2)
  assert.equal(slot.bound, undefined)
  assert.equal(slot.cleanup, undefined)
  assert.equal(slot.job, "build")
  assert.ok(slot.phase_ms > 0)
  assert.deepEqual(slots(second).held, [])
  await totals(1, 0, 0, 0)
  await metrics.capacity(address, { pool: 1 })
  const entryOf = ({ run }) => json("queue").ready.find((r) => r.run === run)
  const stateOf = (item) => entryOf(item).state
  const blockedBy = (item, pool, scope, limit, reserved, units, project) => {
    const entry = entryOf(item)
    assert.equal(entry.state, "pool_limit")
    assert.deepEqual(entry.pool_issue, {
      pool,
      scope,
      limit,
      reserved,
      units,
      ...(project ? { project } : {}),
    })
  }
  select(second)
  const checkBlocked = () => {
    const b = budget(second)
    assert.equal(b.free, 2)
    assert.deepEqual(b.held, [])
    assert.deepEqual(b.pool, { name: "shared", limit: 1, reserved: 1 })
    blockedBy(second, "shared", "pool", 1, 1, 1)
    assert.equal(entryOf(first).pool_issue, undefined)
    const { authorized, available } = json("doctor", "--worker").worker
    assert.equal(authorized, true)
    assert.equal(available, false)
  }
  checkBlocked()
  json("workers", "withdraw", generation, "2", first.pin)
  assert.equal(slots(first).approved, false)
  await totals(1, 0, 0, 1)
  assert.deepEqual(pool().holders, [{ ...holder, withdrawn: true }])
  cli(["cancel", first.run])
  const awaiting = pool()
  const pending = slots(first)
  assert.equal(pending.held[0].phase, "cleanup")
  assert.equal(pending.held[0].assigned, slot.assigned)
  assert.equal(pending.held[0].bound, undefined)
  assert.equal(pending.held[0].cleanup, json("timings", first.run).recorded[2])
  await totals(0, 0, 1, 1)
  await metrics.capacity(address, { pool: 1 })
  assert.deepEqual(awaiting.holders, [{ ...holder, withdrawn: true, phase: "cleanup" }])
  assert.equal(stateOf(first), "cleanup")
  checkBlocked()
  assert.equal((await reserve(second)).status, 409)
  await stop()
  assert.deepEqual(pool(), awaiting)
  const afterStop = slots(first)
  assert.equal(afterStop.held[0].cleanup, pending.held[0].cleanup)
  assert.ok(afterStop.held[0].phase_ms >= pending.held[0].phase_ms)
  const preflight = () =>
    JSON.parse(execFileSync(server, ["upgrade", "--check-runtime"], { cwd: state, env, encoding: "utf8" }))
  const preview = preflight()
  assert.equal(preview.reservations, 1)
  assert.equal(preview.worker_holds.length, 1)
  const [cleanup] = preview.worker_holds
  assert.equal(cleanup.pin, first.pin)
  assert.equal(cleanup.approved, false)
  assert.equal(cleanup.slot.phase, "cleanup")
  assert.equal(cleanup.slot.cleanup, afterStop.held[0].cleanup)
  assert.equal(cleanup.slot.attempt, slot.attempt)
  assert.equal(cleanup.lease_not_after, undefined)
  assert.equal(cleanup.max_remaining_ms, undefined)
  console.log(JSON.stringify({ exercise: "upgrade-withdrawn", cleanup }))
  const ledger = new DatabaseSync(join(state, "danube.db"))
  const stamp = ledger.prepare("UPDATE transitions SET recorded=? WHERE run=? AND revision=3")
  const graph = ledger.prepare("SELECT graph FROM runs WHERE id=?").get(first.run).graph
  const projection = ledger.prepare("UPDATE runs SET graph=? WHERE id=?")
  const earlier = "2025-01-01T00:00:00Z"
  stamp.run(earlier, first.run)
  // Cancellation also records the finish on the job. A disagreement is
  // damaged evidence; only a consistent regression can be displayed.
  assert.match(cli(["workers", "reservations", first.pin], 2).stderr, /Database error/)
  const changed = JSON.parse(graph)
  const build = changed.stages.flatMap((stage) => stage.jobs).find((job) => job.id === "build")
  assert.equal(build.finished, pending.held[0].cleanup)
  build.finished = earlier
  projection.run(JSON.stringify(changed), first.run)
  const [regressed] = slots(first).held
  assert.equal(regressed.clock_regressed, true)
  assert.equal(regressed.phase_ms, null)
  const [backward] = preflight().worker_holds
  assert.deepEqual(backward.slot, regressed)
  stamp.run(pending.held[0].cleanup, first.run)
  projection.run(graph, first.run)
  ledger.close()
  checkBlocked()
  const marker = join(state, `locks/current-${second.pin}`)
  writeFileSync(marker, second.run)
  cli(["supervise", "--once"])
  assert.equal(existsSync(marker), false)
  assert.equal(json("status", second.run).revision, 1)
  select(first)
  assert.match(cli(["supervise", "--once"]).stderr, /Reconciled:/)
  assert.deepEqual(slots(first).held, [])
  assert.equal(preflight().worker_holds, undefined)
  assert.equal(budget(second).pool.reserved, 0)
  assert.equal(stateOf(second), "ready")
  select(second)
  cli(["supervise", "--once"])
  assert.equal(json("status", second.run).conclusion, "succeeded")
  assert.equal(budget(second).pool.reserved, 0)
  const refuseOverlap = (earlier, later) => {
    execFileSync(server, ["audit"], { env, cwd: state })
    const db = new DatabaseSync(join(state, "danube.db"))
    const row = db.prepare("SELECT reserved,released FROM reservations WHERE run=?")
    const ended = row.get(earlier.run).released
    const began = row.get(later.run).reserved
    assert.ok(ended > 0 && ended < began)
    const change = db.prepare("UPDATE reservations SET released=? WHERE run=?")
    change.run(began, earlier.run)
    try {
      assert.equal(spawnSync(server, ["audit"], { env, cwd: state }).status, 1)
    } finally {
      change.run(ended, earlier.run)
      db.close()
    }
    execFileSync(server, ["audit"], { env, cwd: state })
  }
  refuseOverlap(first, second)

  // Two lighter attempts can coexist. The heavier route needs three
  // units together, even though its own worker still has both slots.
  json("workers", "withdraw", generation, "3", second.pin)
  assert.deepEqual(pool(), {
    generation,
    revision: 4,
    name: "shared",
    limit: 1,
    reserved: 0,
    remaining: 1,
    holders: [],
  })
  const [light, heavy] = routes
  for (const [i, route] of routes.entries()) {
    select(route)
    const grantArgs = grant(route, 4 + i, 5).with(-2, "compute")
    for (const weight of ["0", "1", "02", "6", "-1"]) cli([...grantArgs, "--weight", weight], 2)
    cli([...grantArgs.slice(0, -3), "--weight", "2"], 2)
    const fleet = json(...grantArgs, "--weight", String(2 + i))
    assert.deepEqual(fleet.allowed[i].pool, { name: "compute", limit: 5, weight: 2 + i })
  }
  const queue = (route, label, registration = route.name) => {
    select(route)
    git("commit", "--allow-empty", "-qm", label)
    return { run: json("poll", registration).receipt.run }
  }
  const a = queue(light, "First light")
  const b = queue(light, "Second light")
  const c = queue(heavy, "Heavy")
  const claim = await start()
  assert.equal((await claim(a)).status, 201)
  assert.equal((await claim(a)).status, 200)
  assert.deepEqual(budget(heavy).pool, { name: "compute", limit: 5, weight: 3, reserved: 2 })
  assert.equal(stateOf(c), "ready")
  await metrics.capacity(address, { fits: 2 })
  assert.equal((await claim(b)).status, 201)
  assert.deepEqual(
    slots(light).held.map((x) => x.run),
    [a.run, b.run],
  )
  await totals(2, 0, 0, 0)
  assert.equal(budget(heavy).pool.reserved, 4)
  assert.equal(pool("compute").remaining, 1)
  assert.deepEqual(
    pool("compute").holders.map((h) => h.run),
    [a.run, b.run],
  )
  blockedBy(c, "compute", "pool", 5, 4, 3)
  await metrics.capacity(address, { pool: 1 })
  assert.equal((await claim(c)).status, 409)
  cli(["cancel", a.run])
  assert.deepEqual(
    slots(light).held.map((x) => x.phase),
    ["cleanup", "assigned"],
  )
  await totals(1, 0, 1, 0)
  assert.equal((await claim(c)).status, 409)
  select(light)
  cli(["workers", "reconcile", a.run])
  await metrics.capacity(address, { fits: 1 })
  assert.equal((await claim(c)).status, 201)
  assert.deepEqual(budget(light).pool, { name: "compute", limit: 5, weight: 2, reserved: 5 })
  assert.equal(budget(light).free, 1)
  json("workers", "withdraw", generation, "6", heavy.pin)
  cli(["cancel", c.run])
  await stop()
  assert.equal(budget(light).pool.reserved, 5)
  assert.deepEqual(
    pool("compute").holders.map((h) => [h.run, h.units, h.phase, h.withdrawn]),
    [
      [b.run, 2, "assigned", false],
      [c.run, 3, "cleanup", true],
    ],
  )
  select(heavy)
  cli(["workers", "reconcile", c.run])
  assert.equal(budget(light).pool.reserved, 2)
  select(light)
  cli(["supervise", "--once"])
  assert.equal(json("status", b.run).conclusion, "succeeded")
  assert.equal(budget(light).pool.reserved, 0)
  assert.equal(pool("compute").remaining, 5)
  refuseOverlap(a, c)

  // Move the same registration to another worker while the old route
  // holds a cancelled assignment. Spare pool units are available only
  // to a different registration until the original worker reconciles.
  json("workers", "withdraw", generation, "7", light.pin)
  const cap = ["--weight", "2", "--per-registration", "3"]
  const capped = grant(light, 8, 7).with(-2, "limited")
  for (const invalid of ["0", "1", "03", "7", "8"]) cli([...capped, ...cap.with(-1, invalid)], 2)
  cli([...capped.slice(0, -3), ...cap.slice(-2)], 2)
  json(...capped, ...cap)
  const old = queue(light, "Original activation")
  const same = queue(light, "Same registration")
  const assign = await start()
  assert.equal((await assign(old)).status, 201)
  assert.equal((await assign(same)).status, 409)
  assert.equal(stateOf(same), "pool_limit")
  assert.equal(budget(light).free, 1)
  assert.equal(json("doctor", "--worker").worker.available, false)
  await metrics.capacity(address, { registration: 1 })
  json("workers", "withdraw", generation, "9", light.pin)
  await metrics.capacity(address, { placement: 1 })
  cli(["cancel", same.run])
  cli(["cancel", old.run])
  json("pause", light.name, light.activation)
  select(heavy)
  const moved = json("replace", light.name, light.activation, definition, "main")
  json("unpause", light.name, moved.activation)
  const both = [
    ...grant(heavy, 10, 7).slice(0, -3),
    "--validation",
    light.name,
    moved.activation,
    "--pool",
    "limited",
    "7",
  ]
  assert.match(cli(both, 2).stderr, /conflict/)
  assert.match(cli([...both, ...cap.with(-1, "4")], 2).stderr, /conflict/)
  json(...both, ...cap)
  const migrated = queue(heavy, "Replacement activation", light.name)
  const unrelated = queue(heavy, "Unrelated registration")
  const held = [{ registration: light.name, reserved: 2 }]
  assert.deepEqual(budget(heavy).pool.registrations, held)
  assert.equal(pool("limited").per_registration, 3)
  assert.deepEqual(pool("limited").registrations, held)
  assert.equal(pool("limited").remaining, 5)
  blockedBy(migrated, "limited", "registration", 3, 2, 2)
  await metrics.capacity(address, { registration: 1, fits: 1 })
  assert.equal((await assign(migrated)).status, 409)
  assert.equal(json("doctor", "--worker").worker.available, true)
  assert.equal((await assign(unrelated)).status, 201)
  assert.deepEqual(pool("limited").registrations, [...held, { registration: heavy.name, reserved: 2 }])
  assert.equal(json("doctor", "--worker").worker.available, false)
  await stop()
  assert.equal(stateOf(migrated), "pool_limit")
  cli(["supervise", "--once"])
  assert.equal(json("status", unrelated.run).conclusion, "succeeded")
  assert.equal(json("status", migrated.run).revision, 1)
  select(light)
  cli(["workers", "reconcile", old.run])
  assert.equal(stateOf(migrated), "ready")
  select(heavy)
  cli(["supervise", "--once"])
  assert.equal(json("status", migrated.run).conclusion, "succeeded")
  assert.equal(pool("limited").reserved, 0)
  refuseOverlap(old, migrated)

  // Two independent registrations on different workers share one
  // project allowance. The pool and registration limits alone allow both.
  json("workers", "withdraw", generation, "11", heavy.pin)
  select(light)
  const register = (name) => ({
    ...light,
    enrollment: light.name,
    name,
    activation: json("activate", name, definition, "main").activation,
  })
  const api = register("api")
  const tools = register("tools")
  const project = (route, rev, name) => [
    ...grant(route, rev, 8).with(-2, "projects"),
    "--weight",
    "2",
    "--per-registration",
    "2",
    "--project",
    name,
    "3",
  ]
  const approved = project(api, 12, "store")
  for (const n of ["0", "1", "03", "8"]) cli(approved.with(-1, n), 2)
  cli(approved.with(-2, "bad/name"), 2)
  cli(approved.with(-4, "4"), 2)
  json(...approved)
  select(heavy)
  const web = project(heavy, 13, "store")
  assert.match(cli(web.slice(0, -3), 2).stderr, /conflict/)
  assert.match(cli(web.with(-1, "4"), 2).stderr, /conflict/)
  json(...web)
  const left = queue(api, "Project API")
  const right = queue(heavy, "Project web")
  const acquire = await start()
  assert.equal((await acquire(left)).status, 409)
  left.turn = entryOf(left).turn
  assert.deepEqual(left.turn, { pool: "projects", project: "store", previous: "", sequence: 0 })
  assert.deepEqual(left.turn, budget(api).turn)
  assert.equal((await acquire({ ...left, turn: { ...left.turn, project: "other" } })).status, 409)
  assert.equal((await acquire({ ...left, turn: { ...left.turn, pool: "other" } })).status, 409)
  assert.equal((await acquire({ ...left, turn: { ...left.turn, sequence: -1 } })).status, 400)
  // The newer job's supervisor must yield to the older job even though
  // both workers serve the same project and have free local slots.
  assert.equal(entryOf(left).oldest.job, "build")
  assert.ok(entryOf(left).oldest.sequence < entryOf(right).oldest.sequence)
  async function raceTurn(route, delayed, message, claim) {
    select(route)
    const driver = spawn(join(root, "danube"), ["supervise", "--once"], {
      env,
      cwd: home,
      stdio: ["ignore", "ignore", "pipe"],
    })
    const finished = once(driver, "exit", { signal: AbortSignal.timeout(30000) })
    const output = createInterface({ input: driver.stderr })
    let observed = false
    let yielded = false
    try {
      for await (const line of output) {
        if (line === message) {
          observed = true
          driver.kill("SIGSTOP")
          assert.equal((await claim()).status, 201)
          driver.kill("SIGCONT")
        }
        if (line === `Yielded: ${delayed.run}`) yielded = true
      }
      assert.deepEqual(await finished, [0, null])
      assert.ok(observed && yielded)
    } finally {
      if (driver.exitCode === null) driver.kill("SIGKILL")
    }
    assert.equal(json("status", delayed.run).revision, 1)
  }
  await raceTurn(heavy, right, `Waiting for older job ${left.run}/build in project store`, () =>
    acquire(left),
  )
  right.turn = entryOf(right).turn
  assert.equal(right.turn.previous, "store")
  assert.ok(right.turn.sequence > 0)
  assert.equal((await acquire(right)).status, 409)
  blockedBy(right, "projects", "project", 3, 2, 2, "store")
  await metrics.capacity(address, { project: 1 })
  assert.equal(budget(heavy).free, 2)
  assert.equal(json("doctor", "--worker").worker.available, false)
  const occupied = [{ project: "store", reserved: 2 }]
  assert.deepEqual(budget(heavy).pool.projects, occupied)
  assert.equal(pool("projects").remaining, 6)
  assert.equal(pool("projects").per_project, 3)
  assert.equal(pool("projects").holders[0].project, "store")
  json("workers", "withdraw", generation, "14", api.pin)
  cli(["cancel", left.run])
  await stop()
  assert.equal(stateOf(right), "pool_limit")
  assert.equal(pool("projects").holders[0].phase, "cleanup")
  assert.deepEqual(pool("projects").projects, occupied)
  select(light)
  cli(["workers", "reconcile", left.run])
  assert.equal(stateOf(right), "ready")
  assert.match(cli(project(api, 15, "other"), 2).stderr, /conflict/)
  json(...project(tools, 15, "other"))
  const separate = queue(tools, "Other project")
  const retry = await start()
  assert.deepEqual(entryOf(right).turn, right.turn)
  separate.turn = entryOf(separate).turn
  assert.equal((await retry(right)).status, 201)
  assert.equal((await retry(separate)).status, 409)
  assert.equal(stateOf(separate), "ready")
  const priorSequence = separate.turn.sequence
  separate.turn = entryOf(separate).turn
  assert.ok(separate.turn.sequence > priorSequence)
  assert.equal((await retry(separate)).status, 201)
  assert.equal((await retry(right)).status, 200)
  const charged = pool("projects")
  assert.deepEqual(charged.projects, [...occupied, { project: "other", reserved: 2 }])
  assert.equal(charged.remaining, 4)
  await stop()
  assert.deepEqual(pool("projects"), charged)
  for (const [route, work] of [
    [tools, separate],
    [heavy, right],
  ]) {
    select(route)
    cli(["supervise", "--once"])
    assert.equal(json("status", work.run).conclusion, "succeeded")
  }
  assert.equal(pool("projects").reserved, 0)
  refuseOverlap(left, right)

  // The last assignment was for "other". Its supervisor starts first
  // but must give "store" a chance even though both charges would fit.
  const waiting = queue(tools, "Wait for store")
  const preferred = queue(heavy, "Store next")
  const take = await start()
  const before = entryOf(waiting).turn
  assert.equal(before.previous, "other")
  preferred.turn = entryOf(preferred).turn
  await raceTurn(
    tools,
    waiting,
    `Waiting for project store in pool projects after assignment ${before.sequence}`,
    () => take(preferred),
  )
  const next = entryOf(waiting).turn
  assert.equal(next.previous, "store")
  assert.ok(next.sequence > before.sequence)
  await stop()
  assert.deepEqual(budget(tools).turn, next)
  select(heavy)
  cli(["supervise", "--once"])
  select(tools)
  assert.doesNotMatch(cli(["supervise", "--once"]).stderr, /Waiting for project/)
  assert.equal(json("status", waiting.run).conclusion, "succeeded")

  // A missing supervisor cannot stall another project indefinitely.
  const offline = queue(heavy, "No supervisor")
  const fallback = queue(tools, "Available supervisor")
  assert.match(cli(["supervise", "--once"]).stderr, /Waiting for project store/)
  assert.equal(json("status", fallback.run).conclusion, "succeeded")
  assert.equal(json("status", offline.run).revision, 1)
  cli(["cancel", offline.run])
  execFileSync(server, ["audit"], { env, cwd: state })
  const db = new DatabaseSync(join(state, "danube.db"))
  const command = db.prepare("SELECT command FROM transitions WHERE run=? AND revision=2").get(waiting.run)
  const assigned = JSON.parse(command.command)
  assert.deepEqual(assigned.turn, next)
  const rewrite = db.prepare("UPDATE transitions SET command=? WHERE run=? AND revision=2")
  try {
    rewrite.run(JSON.stringify({ ...assigned, turn: before }), waiting.run)
    assert.equal(spawnSync(server, ["audit"], { env, cwd: state }).status, 1)
  } finally {
    rewrite.run(command.command, waiting.run)
    db.close()
  }
  execFileSync(server, ["audit"], { env, cwd: state })

  // Two independent pools can both have room while the project does not.
  json("workers", "withdraw", generation, "16", tools.pin)
  json("workers", "withdraw", generation, "17", heavy.pin)
  select(light)
  const lib = register("library")
  const across = (route, rev, poolName, units, cap) => [
    ...grant(route, rev, 8).with(-2, poolName),
    "--weight",
    units,
    "--project",
    "delivery",
    cap,
    "--fleet-project",
    "4",
  ]
  const library = across(lib, 18, "linux", "2", "3")
  for (const n of ["0", "2", "04", "129"]) cli(library.with(-1, n), 2)
  cli([...library.slice(0, -5), "--fleet-project", "4"], 2)
  assert.match(cli(across(api, 18, "linux", "2", "3"), 2).stderr, /conflict/)
  json(...library)
  select(heavy)
  const app = {
    ...heavy,
    enrollment: heavy.name,
    name: "application",
    activation: json("activate", "application", definition, "main").activation,
  }
  const application = across(app, 19, "build", "3", "4")
  assert.match(cli(application.slice(0, -2), 2).stderr, /conflict/)
  assert.match(cli(application.with(-1, "5"), 2).stderr, /conflict/)
  json(...application)
  const libRun = queue(lib, "Shared library")
  const appRun = queue(app, "Application")
  const allocate = await start()
  libRun.turn = entryOf(libRun).turn
  appRun.turn = entryOf(appRun).turn
  assert.equal(libRun.turn.sequence, 0)
  assert.equal(appRun.turn.sequence, 0)
  assert.equal((await allocate(libRun)).status, 201)
  assert.equal((await allocate(appRun)).status, 409)
  blockedBy(appRun, "build", "fleet_project", 4, 2, 3, "delivery")
  assert.equal(pool("build").reserved, 0)
  await metrics.capacity(address, { fleet_project: 1 })
  assert.deepEqual(budget(app).pool.fleet_project, { limit: 4, reserved: 2 })
  assert.equal(json("doctor", "--worker").worker.available, false)
  json("workers", "withdraw", generation, "20", lib.pin)
  cli(["cancel", libRun.run])
  await metrics.capacity(address, { fleet_project: 1 })
  await stop()
  assert.deepEqual(budget(app).pool.fleet_project, { limit: 4, reserved: 2 })
  blockedBy(appRun, "build", "fleet_project", 4, 2, 3, "delivery")
  select(lib)
  cli(["workers", "reconcile", libRun.run])
  assert.equal(stateOf(appRun), "ready")
  assert.equal(entryOf(appRun).pool_issue, undefined)
  assert.match(cli(grant(lib, 21, 8).slice(0, -3), 2).stderr, /conflict/)
  assert.match(cli(grant(lib, 21, 8).slice(0, -6), 2).stderr, /conflict/)
  assert.match(cli(library.with(3, "21").with(-4, "renamed"), 2).stderr, /conflict/)
  const resume = await start()
  await metrics.capacity(address, { fits: 1 })
  assert.equal((await resume(appRun)).status, 201)
  json(...library.with(3, "21"))
  assert.deepEqual(budget(lib).pool.fleet_project, { limit: 4, reserved: 3 })
  await stop()
  select(app)
  cli(["supervise", "--once"])
  assert.equal(json("status", appRun.run).conclusion, "succeeded")
  assert.deepEqual(budget(lib).pool.fleet_project, { limit: 4, reserved: 0 })
  refuseOverlap(libRun, appRun)
  const approvals = pinHistory(home, "approvals", offlineAudit, restricted.args)
  assert.equal(approvals.data.fleet.seq, 24)
  assert.match(approvals.data.retirements, /^[a-f0-9]{64}$/)
  const saved = new DatabaseSync(join(state, "danube.db"))
  const getPolicy = saved.prepare("SELECT body FROM fleet WHERE generation=?")
  const setPolicy = saved.prepare("UPDATE fleet SET body=? WHERE generation=?")
  const oldPolicy = getPolicy.get(generation).body
  json("workers", "withdraw", generation, "22", lib.pin)
  const withdrawn = pinHistory(home, "withdrawn", offlineAudit, approvals.args)
  assert.equal(withdrawn.data.fleet.seq, 25)
  assert.equal(withdrawn.data.retirements, approvals.data.retirements)
  const currentPolicy = getPolicy.get(generation).body
  try {
    // Both policies and both cleanup orders are internally consistent.
    // Only the separately retained record establishes which one we saw.
    setPolicy.run(oldPolicy, generation)
    offlineAudit("audit")
    assert.throws(() => offlineAudit("audit", "--history", ...withdrawn.args), /divergence: worker policy/)
    setPolicy.run(currentPolicy, generation)
    const shift = saved.prepare("UPDATE reservations SET released=released+? WHERE run=?")
    shift.run(1, waiting.run)
    offlineAudit("audit")
    assert.throws(() => offlineAudit("audit", "--history", ...withdrawn.args), /worker retirement/)
    shift.run(-1, waiting.run)
    offlineAudit("audit", "--history", ...withdrawn.args)
  } finally {
    saved.close()
  }
  await protect({
    root,
    home,
    state,
    env,
    generation,
    light: api,
    heavy,
    lib,
    app,
    across,
    select,
    grant,
    queue,
    start,
    stop,
    entryOf,
    json,
    cli,
    pool,
  })
  offlineAudit("audit", "--history", ...withdrawn.args)
  if (process.env.DANUBE_TEST_BUNDLE) {
    console.log(
      JSON.stringify({
        exercise: "pools",
        left: left.run,
        right: right.run,
        separate: separate.run,
        turns: { before, next, waiting: waiting.run, preferred: preferred.run, fallback: fallback.run },
        charged,
      }),
    )
  }
  console.log(
    "Passed: weighted pool race, project turns, offline fallback, limits across workers and pools, restart, pinned withdrawal and cleanup history",
  )
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
