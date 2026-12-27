import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"

const root = resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-placement-"))
const state = join(home, "state")
const worker = join(home, "worker")
const cwd = join(home, "checkout")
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
const cli = (args, refusal) => {
  const p = spawnSync(bin, args, { env, cwd, encoding: "utf8", timeout: 60000 })
  assert.equal(p.status, refusal ? 2 : 0, `${args.join(" ")}: ${p.stderr}`)
  if (refusal) {
    assert.match(p.stderr, refusal)
    assert.equal(p.stdout, "")
  }
  return p.stdout
}
const json = (...args) => JSON.parse(cli(args))
let child
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const closed = once(child, "exit")
  child.kill("SIGKILL")
  await closed
  delete env.DANUBE_PORT
}
try {
  for (const dir of [state, worker, cwd]) mkdirSync(dir, { mode: 0o700 })
  execFileSync(controller, ["bootstrap"], { cwd: state, env })
  json("worker-admin", worker, "init", env.DANUBE_NATIVE_DIR, "--slots", "1")
  const { generation } = json("workers", "restrict")
  const { pin, image } = json("doctor", "--worker").worker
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
  const first = git("rev-parse", "HEAD")
  const flags = [first, "main", "--input", "version", "--cron", "* * * * *", "--queue-timeout", "120"]
  const { activation } = json("activate", "main", ...flags)
  const other = json("activate", "second", ...flags)
  delete env.DANUBE_ENROLLMENT
  const direct = json("activate", "direct", ...flags)
  env.DANUBE_ENROLLMENT = worker
  const grant = ["workers", "allow", generation, "0", pin, image, "--validation", "main"]
  cli([...grant.slice(0, -1), "direct", direct.activation], /conflict/)
  cli([...grant, other.activation], /conflict/)
  json("pause", "main", activation)
  cli([...grant, activation], /conflict/)
  json("unpause", "main", activation)
  const fleet = json(...grant, activation)
  assert.deepEqual(fleet.allowed[0].validation, { registration: "main", activation })
  const health = () => json("doctor", "--worker").worker
  assert.equal(health().budget.active, true)
  assert.deepEqual(health().budget.validation, fleet.allowed[0].validation)
  const path = join(state, "registrations/main")
  const head = JSON.parse(readFileSync(path))
  // The controller requires canonical UTC without trailing fractional zeros.
  head.since = new Date(Date.now() - 120000).toISOString().replace(/\.\d{3}Z$/, "Z")
  writeFileSync(path, JSON.stringify(head))
  assert.equal(json("schedule", "main").needs_source, true)
  cli(["tick", "main", activation], /Schedule changed/)
  assert.equal(json("schedule", "main").latest, null)
  cli(["check", "--commit", first, "--input", "version", "--enqueue"], /409/)
  cli(["poll", "second"], /409/)
  git("update-ref", "refs/danube/merge/combined", first)
  cli(["deliver", "main", "group", activation, first, "--merge-group", "combined"], /conflict/)
  const { run } = json("poll", "main").receipt
  assert.ok(Date.parse(json("status", run).queue_deadline) > Date.now())
  json("pause", "main", activation)
  assert.equal(health().budget.active, false)
  assert.equal(health().authorized, false)
  cli(["resume", run], /withdrawn|409/)
  assert.equal(json("status", run).revision, 1)
  // Reopening this pin to general work cannot bypass the original pause.
  json("workers", "withdraw", generation, "1", pin)
  json("workers", "allow", generation, "2", pin, image)
  assert.equal(health().available, true)
  cli(["resume", run], /withdrawn/)
  assert.equal(json("status", run).revision, 1)
  assert.equal(json("queue").ready[0].state, "worker_blocked")
  const unrelated = json("poll", "second").receipt.run
  cli(["supervise", "--once"])
  assert.equal(json("status", unrelated).conclusion, "succeeded")
  assert.equal(json("status", run).revision, 1)
  json("workers", "withdraw", generation, "3", pin)
  json("unpause", "main", activation)
  json("workers", "allow", generation, "4", pin, image, "--validation", "main", activation)
  cli(["supervise", "--once"])
  assert.equal(json("status", run).conclusion, "succeeded")
  cli(["rerun", run, "--enqueue"], /409/)

  child = spawn(controller, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  const [base] = await once(createInterface({ input: child.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  const access = JSON.parse(readFileSync(join(state, ".connection.json")))
  const command = async (q, status) => {
    const response = await fetch(`${base}/commands`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${access.worker}`,
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify(q),
    })
    assert.equal(response.status, status)
    if (response.ok) return response.json()
  }
  writeFileSync(join(cwd, "version"), "two")
  git("commit", "-qam", "Second")
  const next = json("deliver", "main", "push", activation, git("rev-parse", "HEAD")).run
  const assign = { kind: "assign", run: next, revision: 1, job: "check", key: "attempt" }
  json("pause", "main", activation)
  await command(assign, 409)
  json("unpause", "main", activation)
  const receipt = await command(assign, 201)
  json("pause", "main", activation)
  assert.deepEqual(await command(assign, 200), receipt)
  const bind = {
    kind: "bind",
    run: next,
    key: "binding",
    attempt: receipt.attempt,
    container: "a".repeat(64),
  }
  await command(bind, 409)
  cli(["resume", next], /withdrawn/)
  const replacement = json("replace", "main", activation, ...flags)
  json("unpause", "main", replacement.activation)
  assert.equal(health().available, false)
  await command(bind, 409)
  cli(["poll", "main"], /409/)
  cli(["cancel", next])
  cli(["drain", next])
  json("workers", "withdraw", generation, "5", pin)
  json("workers", "allow", generation, "6", pin, image, "--validation", "main", replacement.activation)
  const final = json("poll", "main").receipt.run
  cli(["supervise", "--once"])
  assert.equal(json("status", final).conclusion, "succeeded")
  json("workers", "withdraw", generation, "7", pin)
  const firstScope = ["--validation", "main", replacement.activation]
  const secondScope = ["--validation", "second", other.activation]
  const shared = ["workers", "allow", generation, "8", pin, image]
  cli([...shared, ...firstScope, ...firstScope], /Duplicate/)
  cli([...shared, ...firstScope, "--validation", "direct", direct.activation], /conflict/)
  cli([...shared, ...secondScope, "--validation", "main", activation], /conflict/)
  json("pause", "second", other.activation)
  cli([...shared, ...firstScope, ...secondScope], /conflict/)
  assert.equal(json("workers", "show").revision, 8)
  json("unpause", "second", other.activation)
  const group = json(...shared, ...secondScope, ...firstScope)
  const validators = [
    { registration: "main", activation: replacement.activation },
    { registration: "second", activation: other.activation },
  ]
  assert.deepEqual(group.allowed[0].validators, validators)
  assert.equal(group.allowed[0].validation, undefined)
  assert.equal(health().budget.slots, 1)
  cli(["check", "--input", "version", "--enqueue"], /409/)
  cli(["rerun", final, "--enqueue"], /409/)
  const unlisted = json("activate", "third", ...flags)
  assert.ok(unlisted.activation)
  cli(["poll", "third"], /409/)
  git("commit", "--allow-empty", "-qm", "Shared")
  const held = json("poll", "main").receipt.run
  const ready = json("poll", "second").receipt.run
  json("pause", "main", replacement.activation)
  assert.equal(health().authorized, true)
  assert.deepEqual(health().budget.validators, [
    { validation: validators[0], active: false },
    { validation: validators[1], active: true },
  ])
  assert.deepEqual(
    json("queue").ready.map(({ run, state }) => [run, state]),
    [
      [held, "worker_blocked"],
      [ready, "ready"],
    ],
  )
  const heldCommand = { ...assign, run: held, key: "shared" }
  await command(heldCommand, 409)
  json("pause", "second", other.activation)
  assert.equal(health().authorized, false)
  json("unpause", "second", other.activation)
  cli(["supervise", "--once"])
  assert.equal(json("status", ready).conclusion, "succeeded")
  assert.equal(json("status", held).revision, 1)
  json("unpause", "main", replacement.activation)
  const boundRun = json("poll", "second").receipt.run
  assert.equal(boundRun, ready)
  const assigned = await command(heldCommand, 201)
  json("pause", "main", replacement.activation)
  await command({ ...bind, run: held, attempt: assigned.attempt, key: "shared-bind" }, 409)
  assert.equal(health().budget.free, 0)
  assert.equal(health().budget.active, true)
  json("unpause", "main", replacement.activation)
  cli(["supervise", "--once"])
  assert.equal(json("status", held).jobs[0].attempt, assigned.attempt)
  assert.equal(json("status", held).conclusion, "succeeded")
  git("commit", "--allow-empty", "-qm", "Narrowed")
  const kept = json("poll", "main").receipt.run
  const dropped = json("poll", "second").receipt.run
  json("workers", "withdraw", generation, "9", pin)
  json("workers", "allow", generation, "10", pin, image, ...firstScope)
  await command({ ...heldCommand, key: "dropped", run: dropped }, 409)
  cli(["supervise", "--once"])
  assert.equal(json("status", kept).conclusion, "succeeded")
  assert.equal(json("status", dropped).revision, 1)
  cli(["cancel", dropped])
  // An unused, later withdrawn approval is still part of the fleet history.
  json("workers", "withdraw", generation, "11", pin)
  json("workers", "allow", generation, "12", pin, image, "--validation", "third", unlisted.activation)
  json("workers", "withdraw", generation, "13", pin)
  await stop()
  execFileSync(controller, ["audit"], { cwd: state, env })
  const unused = join(state, "registrations/third")
  const saved = readFileSync(unused)
  rmSync(unused)
  assert.equal(spawnSync(controller, ["audit"], { cwd: state, env }).status, 1)
  writeFileSync(unused, saved)
  execFileSync(controller, ["audit"], { cwd: state, env })
  const db = new DatabaseSync(join(state, "danube.db"))
  const { body } = db.prepare("SELECT body FROM fleet WHERE generation=?").get(generation)
  const changed = JSON.parse(body)
  changed.history[0].change.target.validation = { registration: "second", activation: other.activation }
  db.prepare("UPDATE fleet SET body=? WHERE generation=?").run(JSON.stringify(changed), generation)
  db.close()
  assert.equal(spawnSync(controller, ["audit"], { cwd: state, env }).status, 1)
  console.log(
    "Passed: validation-only placement, exact activation, trial and merge exclusion, pause before assignment and binding, replacement and recovery",
  )
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
