import * as native from "./native.mjs"
import { smoke } from "./scratch.mjs"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { largeProduct } from "./large-product.mjs"
import { once } from "node:events"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { sshWorker } from "./ssh-worker.mjs"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"

// An isolated non-root OpenSSH server with test-only keys. Never open
// the system SSH configuration, the user's keyring or their authorized_keys.
const backend = resolve(import.meta.dirname, "..")
const bin = join(backend, "danube")
// sshd StrictModes checks every parent up to the account's home.
const home = mkdtempSync(join(homedir(), ".danube-ssh-test-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
const dir = join(home, "client")
const supervisor = join(home, "worker")
const runtime = process.env.DANUBE_NATIVE_DIR
const env = {
  PATH: "/usr/bin",
  HOME: home,
  TMPDIR: home,
  DANUBE_WORKER_DIR: dir,
  DANUBE_BACKEND: backend,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(backend, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
let diagnostics = ""
const cli = (args, code = 0, extra = {}) => {
  const p = spawnSync(bin, args, { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 90000 })
  if (p.error) throw p.error
  if (p.status !== code) {
    const admission = /^Run: ([a-f0-9-]+)/m.exec(p.stderr)
    if (admission) run = admission[1]
  }
  assert.equal(p.status, code, `${p.stderr}\n${diagnostics.slice(-2500)}`)
  return p
}
const status = (id) => JSON.parse(cli(["status", id]).stdout)
const inventory = native.byRun
let sshd, client, run
try {
  assert.notEqual(process.getuid(), 0)
  for (const path of [bin, home, runtime]) assert.match(path, /^\/[a-zA-Z0-9_./-]+$/)
  mkdirSync(dir, { mode: 0o700 })
  mkdirSync(supervisor, { mode: 0o700 })
  const admin = (...args) => ["worker-admin", supervisor, ...args]
  cpSync(join(backend, "checks/repository"), cwd, { recursive: true })
  const refused = join(home, "refused")
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", refused])
  const init = JSON.parse(cli(admin("init", runtime)).stdout)
  assert.equal(init.state, "ready")
  assert.equal(init.slots, 2)
  assert.equal(init.revision, 1)
  assert.equal(init.budget, undefined)
  assert.deepEqual(JSON.parse(cli(admin("status")).stdout), init)
  assert.match(cli(admin("init", runtime), 2).stderr, /already enrolled/)
  sshd = await sshWorker({
    bin,
    runtime,
    supervisor,
    home,
    dir,
    worker: init.id,
    log: (chunk) => (diagnostics += chunk),
  })
  const { pin, endpoint, authorize, key, host } = sshd
  const submit = ["check", "--input", "api", "--input", "web", "--retain"]
  const slow = { DANUBE_PIPELINE: join(backend, "slow.wasm") }
  for (const name of ["api", "web"]) writeFileSync(join(cwd, name), "1.2.3\n")
  assert.match(cli(submit, 2, { ...slow, DANUBE_NATIVE_DIR: runtime }).stderr, /Choose/)
  pin(refused)
  assert.match(cli(submit, 2, slow).stderr, /SSH worker/)
  pin(host)
  authorize(refused)
  assert.match(cli(submit, 2, slow).stderr, /SSH worker/)
  assert.ok(!existsSync(state))
  authorize(key)
  endpoint("0".repeat(64))
  assert.match(cli(submit, 2, slow).stderr, /SSH worker/)
  endpoint(init.id)
  const record = join(supervisor, "enrollment.json")
  const python = "62ac3f2f48ceaee3c4216d5d73b805ec647abdc5de07afbf0f7bca0f7369a71d"
  assert.match(cli(submit, 2, { ...slow, DANUBE_IMAGE: python }).stderr, /SSH worker preflight failed/)
  writeFileSync(record, JSON.stringify({ ...init, engine: "0".repeat(64) }))
  assert.match(cli(submit, 2, slow).stderr, /SSH worker/)
  writeFileSync(record, JSON.stringify(init))
  const draining = JSON.parse(cli(admin("drain", init.id, "1")).stdout)
  assert.equal(draining.state, "draining")
  assert.match(cli(admin("enable", init.id, "1"), 2).stderr, /current worker/)
  assert.match(cli(submit, 2, slow).stderr, /unavailable for new work/)
  assert.ok(!existsSync(state))
  assert.equal(JSON.parse(cli(admin("enable", init.id, "2")).stdout).state, "ready")
  const occupied = []
  try {
    for (let i = 0; i < 2; i++) {
      occupied.push(native.orphan(init.id, init.image))
    }
    const refused = cli(["run", "api", "--input", "api", "--retain"], 2, slow)
    assert.match(refused.stderr, /capacity exhausted/)
    assert.doesNotMatch(refused.stderr, /^Run:/m)
    const waiting = JSON.parse(cli(["run", "api", "--input", "api", "--enqueue"], 0, slow).stdout).run
    const health = JSON.parse(cli(["doctor", "--worker"]).stdout)
    assert.equal(health.worker.transport, "ssh")
    assert.equal(health.worker.capacity.free, 0)
    assert.equal(health.worker.available, false)
    assert.match(cli(["resume", waiting], 2).stderr, /capacity exhausted/)
    assert.equal(status(waiting).revision, 1)
    assert.deepEqual(inventory(waiting), [])
    cli(["cancel", waiting])
    cli(["drain", waiting])
    const timed = JSON.parse(
      cli(["run", "api", "--input", "api", "--enqueue", "--queue-timeout", "1"], 0, slow).stdout,
    ).run
    const deadline = Date.parse(status(timed).queue_deadline)
    await delay(Math.max(0, deadline + 10 - Date.now()))
    const stopped = status(timed)
    assert.equal(stopped.conclusion, "cancelled")
    assert.ok(Date.parse(stopped.queue_expired) >= deadline)
    assert.equal(stopped.jobs[0].attempt, null)
    assert.deepEqual(inventory(timed), [])
  } finally {
    if (occupied.length) native.erase(...occupied)
  }
  const plan = JSON.parse(cli([...submit.slice(0, -1), "--plan"], 0, slow).stdout)
  assert.match(plan.worker, /^[a-f0-9]{64}$/)
  const policy = JSON.parse(cli(["workers", "restrict"]).stdout)
  const probe = () => JSON.parse(cli(["doctor", "--worker"]).stdout).worker
  assert.equal(probe().authorized, false)
  assert.match(cli(["run", "api", "--input", "api", "--enqueue"], 2, slow).stderr, /409/)
  const grant = ["workers", "allow", policy.generation, "0", plan.worker, plan.image]
  pin(refused)
  assert.match(cli(grant, 2).stderr, /pin/)
  pin(host)
  const fleet = JSON.parse(cli(grant).stdout)
  const { daemon } = probe().capacity
  assert.match(daemon, /^[a-f0-9]{64}$/)
  assert.deepEqual(fleet.allowed, [
    { pin: plan.worker, image: plan.image, slots: 2, enrollment: init.id, daemon },
  ])
  assert.equal(probe().authorized, true)
  const pending = JSON.parse(cli(["run", "api", "--input", "api", "--enqueue"], 0, slow).stdout)
  const cancelled = JSON.parse(
    execFileSync(join(backend, "danube-controller"), ["stdio"], {
      env,
      cwd: state,
      input: JSON.stringify({
        Commit: { 0: { kind: "assign", key: "undelivered", run: pending.run, job: "api", revision: 1 } },
      }),
    }),
  ).Accepted[0]
  cli(["cancel", pending.run])
  assert.equal(probe().budget.free, 1)
  cli(["workers", "reconcile", pending.run])
  assert.equal(JSON.parse(cli(admin("attempt", cancelled.attempt)).stdout).phase, "closed")
  assert.equal(probe().budget.free, 2)
  // The same enrollment is reachable via SSH and locally. Changing
  // transports must not give it a second budget or broader permissions.
  const local = {
    DANUBE_WORKER_DIR: undefined,
    DANUBE_ENROLLMENT: supervisor,
    DANUBE_NATIVE_DIR: runtime,
  }
  const alias = JSON.parse(cli(["doctor", "--worker"], 0, local).stdout).worker
  assert.notEqual(alias.pin, plan.worker)
  assert.equal(alias.enrollment, init.id)
  assert.equal(alias.capacity.daemon, daemon)
  assert.equal(alias.authorized, false)
  const duplicate = ["workers", "allow", policy.generation, "1", alias.pin, alias.image]
  assert.match(cli(duplicate, 2, local).stderr, /conflict/)
  assert.deepEqual(JSON.parse(cli(["workers", "show"]).stdout), fleet)
  client = spawn(bin, submit, { cwd, env: { ...env, ...slow } })
  const closed = once(client, "close")
  const lines = createInterface({ input: client.stderr })
  const [start] = await once(lines, "line", { signal: AbortSignal.timeout(15000) })
  assert.match(start, /^Run: /, `${start}\n${diagnostics}`)
  run = start.slice(5)
  const [complete] = await once(lines, "line", { signal: AbortSignal.timeout(30000) })
  assert.match(complete, /^(api|web): exit 0$/, `${complete}\n${diagnostics}`)
  client.kill("SIGKILL")
  await closed
  const before = status(run)
  assert.equal(before.worker, plan.worker)
  assert.equal(before.source, plan.source)
  assert.equal(before.state, "active")
  pin(refused)
  assert.match(cli(["resume", run], 2).stderr, /Worker identity changed/)
  pin(host)
  assert.deepEqual(status(run), before)
  assert.equal(JSON.parse(cli(admin("drain", init.id, "3")).stdout).state, "draining")
  assert.match(cli(["resume", run], 2).stderr, /Worker draining/)
  const paused = status(run)
  assert.equal(paused.jobs[2].state, "queued")
  assert.ok(paused.jobs.slice(0, 2).every((j) => j.outcome === "succeeded"))
  assert.deepEqual(inventory(run), [])
  cli(admin("enable", init.id, "4"))
  const resumed = cli(["resume", run])
  assert.match(resumed.stdout, /Release 1.2.3/)
  const after = status(run)
  assert.equal(after.conclusion, "succeeded")
  assert.deepEqual(
    after.jobs.slice(0, 2).map((j) => j.attempt),
    before.jobs.slice(0, 2).map((j) => j.attempt),
  )
  assert.deepEqual(inventory(run), [])
  // Keep the SSH server's diagnostic pipe flowing during parallel jobs.
  const pack = spawn(
    bin,
    [
      "check",
      "--pipeline",
      "package",
      "--input",
      "src/message.txt",
      "--input",
      "tests/expected.txt",
      "--input",
      "tools/pack.sh",
    ],
    { cwd, env },
  )
  let output = "",
    errors = ""
  pack.stdout.on("data", (chunk) => (output += chunk))
  pack.stderr.on("data", (chunk) => (errors += chunk))
  const [code] = await once(pack, "close", { signal: AbortSignal.timeout(90000) })
  run = /^Run: ([a-f0-9-]+)/m.exec(errors)?.[1]
  assert.equal(code, 0, errors + diagnostics.slice(-2000))
  assert.match(output, /verified/)
  assert.match(output, /inspected/)
  assert.deepEqual(inventory(run), [])
  assert.equal(status(run).jobs[0].artifact.bytes, readFileSync(join(cwd, "src/message.txt")).length + 2)
  const diagnostic = cli(["run", "advisory", "--pipeline", "reports"])
  run = /^Run: ([a-f0-9-]+)/m.exec(diagnostic.stderr)[1]
  assert.equal(status(run).jobs[0].tests.cases[0].result, "failed")
  assert.equal(status(run).conclusion, "succeeded")
  assert.deepEqual(inventory(run), [])
  const incomplete = cli(["run", "partial", "--pipeline", "inventory"], 1)
  run = /^Run: ([a-f0-9-]+)/m.exec(incomplete.stderr)[1]
  assert.equal(status(run).jobs[0].tests.coverage, "partial")
  assert.equal(status(run).jobs[0].artifact, undefined)
  assert.deepEqual(inventory(run), [])
  const service = cli(["run", "sibling", "--pipeline", "services", "--input", "src/message.txt"])
  run = /^Run: ([a-f0-9-]+)/m.exec(service.stderr)[1]
  const fixture = status(run).jobs[0]
  assert.equal(fixture.service.state, "ready")
  assert.equal(service.stdout, "independent\n")
  assert.equal(cli(["logs", fixture.attempt, "--service"]).stdout, "seeded\nlistening\n")
  assert.deepEqual(inventory(run), [])
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd, env })
  for (let i = 0; i < 20; i++) writeFileSync(join(cwd, `src/item${i}`), `${i}`)
  writeFileSync(
    join(cwd, "danube/pipelines/directory.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Files",tasks:[ci.Task {
        id:"read",label:"Read",trees:["src"],script:"test ! -e tests; cat src/item19"
    }] })
}`,
  )
  const command = ["check", "--pipeline", "directory", "--tree", "src"]
  const preview = JSON.parse(cli([...command, "--plan"]).stdout)
  const directory = cli([...command, "--expect", preview.source])
  assert.equal(directory.stdout, "19\n")
  const imageJob = smoke(cwd, cli, runtime)
  assert.equal(JSON.parse(cli(admin("attempt", imageJob.attempt)).stdout).phase, "retired")
  const stopped = spawn(bin, ["check", "--pipeline", "stop"], { cwd, env })
  let stopping = ""
  stopped.stderr.on("data", (chunk) => (stopping += chunk))
  const [failed] = await once(stopped, "close", { signal: AbortSignal.timeout(90000) })
  run = /^Run: ([a-f0-9-]+)/m.exec(stopping)?.[1]
  assert.equal(failed, 1, stopping + diagnostics.slice(-2000))
  const [bad, slowJob] = status(run).jobs
  assert.equal(bad.exit_code, 9)
  assert.equal(slowJob.outcome, "cancelled")
  assert.ok(slowJob.exit_code > 0)
  assert.equal(slowJob.tests.coverage, "missing")
  assert.equal(slowJob.failure, undefined)
  assert.equal(slowJob.artifact, undefined)
  assert.match(cli(["artifact", run, "slow"], 2).stderr, /No accepted artifact/)
  assert.deepEqual(inventory(run), [])
  assert.ok(!existsSync(join(supervisor, "danube.db")))
  assert.equal(JSON.parse(cli(admin("revoke", init.id, "5")).stdout).state, "revoked")
  assert.match(cli(admin("enable", init.id, "6"), 2).stderr, /closed/)
  assert.match(cli(submit, 2, slow).stderr, /SSH worker/)
  renameSync(supervisor, join(home, "revoked"))
  mkdirSync(supervisor, { mode: 0o700 })
  for (const flags of [
    ["--budget", "unlimited"],
    ["--controller-key", `${key}.pub`, "--budget", "unlimited"],
    ["--controller-key", `${key}.pub`, "--budget", "build_artifacts"],
  ]) {
    assert.match(cli(admin("init", runtime, ...flags), 2).stderr, /Usage/)
  }
  const single = JSON.parse(cli(admin("init", runtime, "--slots", "1", "--budget", "build")).stdout)
  assert.equal(single.budget, "build")
  assert.equal(single.slots, 1)
  assert.notEqual(single.id, init.id)
  assert.match(cli(submit, 2, slow).stderr, /SSH worker/)
  endpoint(single.id)
  const replacement = probe()
  assert.equal(replacement.capacity.budget, "build")
  assert.equal(replacement.local_limits.command_seconds, 120)
  assert.equal(replacement.local_limits.memory_mib, 512)
  assert.equal(replacement.local_limits.stderr_bytes, 131072)
  assert.equal(replacement.local_limits.artifact_bytes, 32768)
  assert.deepEqual(
    JSON.parse(cli(["doctor", "--worker"], 0, local).stdout).worker.local_limits,
    replacement.local_limits,
  )
  assert.match(cli(["doctor", "--worker"], 2, { DANUBE_LOCAL_BUDGET: "build" }).stderr, /direct local/)
  assert.notEqual(replacement.pin, plan.worker)
  assert.equal(replacement.available, false)
  assert.match(cli(["check", "--pipeline", "stop", "--enqueue"], 2).stderr, /409/)
  cli(["workers", "withdraw", policy.generation, "1", plan.worker])
  cli(["workers", "allow", policy.generation, "2", replacement.pin, replacement.image])
  const serial = cli(["check", "--pipeline", "stop"], 1)
  run = /^Run: ([a-f0-9-]+)/m.exec(serial.stderr)[1]
  const sequential = status(run)
  assert.equal(sequential.jobs[0].exit_code, 9)
  assert.equal(sequential.jobs[1].state, "cancelled")
  assert.equal(sequential.jobs[1].attempt, null)
  assert.deepEqual(inventory(run), [])
  // Recover the original SSH attempt, with a collection that outlives
  // both the default sandbox deadline and the old SSH transport deadline.
  writeFileSync(
    join(cwd, "danube/pipelines/build.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Build",tasks:[ci.Task {
        id:"pack",label:"Build",artifact:"part",script:r#"set -e
head -c 8388608 /dev/zero > tmpfile
sleep 52
head -c 32768 tmpfile > "$DANUBE_ARTIFACT"
awk 'BEGIN { for (i=1;i<=2048;i++) printf "line-%04d %053d\\n",i,i }' >&2"#
    }] })
}`,
  )
  run = JSON.parse(cli(["check", "--pipeline", "build", "--enqueue"]).stdout).run
  client = spawn(bin, ["supervise", "--once"], { cwd, env })
  const interrupted = once(client, "exit")
  const sandbox = await native.wait(() => inventory(run).find(native.started))
  const submitted = native.request(sandbox)
  assert.equal(submitted.budget, "enrolled_build")
  assert.equal(submitted.worker, single.id)
  client.kill("SIGKILL")
  await interrupted
  cli(["supervise", "--once"])
  const completed = status(run)
  assert.equal(completed.conclusion, "succeeded", JSON.stringify(completed))
  const [buildJob] = completed.jobs
  assert.equal(buildJob.attempt, submitted.assignment.attempt)
  assert.equal(buildJob.artifact.bytes, 32768)
  const text = cli(["logs", buildJob.attempt]).stdout
  assert.equal(text.length, 131072)
  assert.ok(text.endsWith(`line-2048 ${"2048".padStart(53, "0")}\n`))
  assert.equal(JSON.parse(cli(admin("attempt", buildJob.attempt)).stdout).phase, "retired")
  assert.equal(probe().capacity.free, 1)
  assert.deepEqual(inventory(run), [])
  // Large inputs are an independent opt-in. Move a binary through a real
  // SSH collection and back to the same worker via a new preparation.
  const { data, digest, useImport } = largeProduct(cwd)
  const largeCheck = ["check", "--pipeline", "large", "--enqueue"]
  run = JSON.parse(cli(largeCheck).stdout).run
  cli(["supervise", "--once"])
  assert.equal(status(run).conclusion, "failed")
  assert.equal(status(run).jobs[0].artifact, undefined)
  cli(admin("revoke", single.id, "1"))
  renameSync(supervisor, join(home, "ordinary-build"))
  mkdirSync(supervisor, { mode: 0o700 })
  const expanded = JSON.parse(
    cli(admin("init", runtime, "--slots", "1", "--budget", "build-artifacts")).stdout,
  )
  assert.equal(expanded.budget, "build_artifacts")
  endpoint(expanded.id)
  const transfer = probe()
  assert.equal(transfer.local_limits.artifact_bytes, data.length)
  cli(["workers", "withdraw", policy.generation, "3", replacement.pin])
  cli(["workers", "allow", policy.generation, "4", transfer.pin, transfer.image])
  run = JSON.parse(cli(largeCheck).stdout).run
  cli(["supervise", "--once"])
  const binary = status(run)
  assert.equal(binary.conclusion, "succeeded", JSON.stringify(binary))
  assert.deepEqual(binary.jobs[0].artifact, { digest, bytes: data.length })
  assert.equal(cli(["logs", binary.jobs[0].attempt]).stdout, ("\x03".repeat(63) + "\n").repeat(1024))
  assert.deepEqual(readFileSync(join(state, "objects/artifacts", digest)), data)
  for (const job of binary.jobs)
    assert.equal(JSON.parse(cli(admin("attempt", job.attempt)).stdout).phase, "retired")
  assert.deepEqual(inventory(run), [])
  const producer = run
  useImport()
  const localRoute = JSON.parse(cli(["doctor", "--worker"], 0, local).stdout).worker
  cli(["workers", "withdraw", policy.generation, "5", transfer.pin])
  cli(["workers", "allow", policy.generation, "6", localRoute.pin, localRoute.image], 0, local)
  run = JSON.parse(
    cli([...largeCheck, "--import", "source", producer, "build", digest], 0, local).stdout,
  ).run
  cli(["supervise", "--once"], 0, local)
  assert.equal(status(run).conclusion, "succeeded")
  assert.equal(probe().capacity.free, 1)
  assert.deepEqual(inventory(run), [])
  execFileSync(join(backend, "danube-controller"), ["audit"], { cwd: state, env })
  console.log(
    "Passed: pinned OpenSSH worker, drain, revocation, restart, 52-second enrolled build, 128 KiB diagnostics, 1 MiB SSH artifacts and enrolled local import, test reports, sibling stop and cleanup",
  )
} finally {
  if (client && client.exitCode === null && client.signalCode === null) client.kill("SIGKILL")
  await sshd?.stop()
  if (run) {
    const remaining = inventory(run)
    if (remaining.length) native.erase(...remaining)
  }
  rmSync(home, { recursive: true, force: true })
}
