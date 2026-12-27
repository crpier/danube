import * as native from "./native.mjs"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { runView } from "../../web/src/contracts.ts"
import { validate } from "../../web/src/feed.ts"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const home = mkdtempSync(join(tmpdir(), "danube-services-"))
const state = join(home, "state")
const cwd = join(home, "checkout")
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
const cli = (args, code = 0) => {
  const p = spawnSync(bin, args, { cwd, env, timeout: 60000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr)
  return p.stdout
}
let run, child, controller
const status = () => JSON.parse(cli(["status", run]))
const inventory = () => native.byRun(run)
const logs = (attempt, ...args) => cli(["logs", attempt, ...args])
async function stop(proc) {
  if (proc && proc.signalCode === null && proc.exitCode === null) {
    proc.kill("SIGKILL")
    await once(proc, "exit")
  }
}
try {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  const flags = ["check", "--pipeline", "services", "--input", "src/message.txt"]
  const path = join(cwd, "danube/pipelines/services.blood")
  const original = readFileSync(path, "utf8")
  const fixture = readFileSync(join(cwd, "src/message.txt"), "utf8")
  writeFileSync(path, original.replace("probes: 2", "probes: 6"))
  cli([...flags, "--plan"], 2)
  writeFileSync(path, original)
  run = JSON.parse(cli([...flags, "--enqueue"])).run
  rmSync(join(cwd, "danube"), { recursive: true })
  child = spawn(bin, ["supervise", "--once"], { cwd, env })
  const lines = createInterface({ input: child.stderr, signal: AbortSignal.timeout(20000) })
  const seen = []
  for await (const line of lines) {
    seen.push(line)
    if (line === "sibling: exit 0") break
  }
  await stop(child)
  const before = status()
  assert.equal(before.jobs[1].outcome, "succeeded", JSON.stringify({ seen, before }))
  const attempt = before.jobs[0].attempt
  assert.ok(
    inventory().some((key) => native.request(key).assignment.attempt === attempt && native.started(key)),
  )
  cli(["supervise", "--once"])
  const after = status()
  const [client, sibling, bad, waiting, exits, consumer] = after.jobs
  assert.equal(client.attempt, attempt)
  assert.equal(client.outcome, "succeeded", JSON.stringify(after))
  assert.equal(client.tests.cases[0].result, "passed")
  const tests = JSON.parse(cli(["tests", run, "client"]))
  assert.equal(tests.current.attempts[0].service, "ready")
  assert.doesNotMatch(JSON.stringify(tests), /seeded|listening/)
  assert.deepEqual(client.service, { name: "fixture", state: "ready", command_exit: 0 })
  assert.equal(sibling.service.state, "ready")
  assert.equal(logs(attempt, "--service"), "seeded\nlistening\n")
  const search = ["logs", "--search", run, "listening", "--job", "client", "--stream", "service"]
  const found = JSON.parse(cli(search))
  assert.deepEqual(found.hits, [{ job: "client", attempt, stream: "service", line: 2, text: "listening" }])
  assert.deepEqual(JSON.parse(cli([...search.slice(0, -1), "stdout"])).hits, [])
  assert.equal(logs(attempt).trim(), "verified")
  assert.equal(cli(["artifact", run, "client"]), fixture)
  assert.equal(consumer.outcome, "succeeded")
  assert.equal(bad.service.state, "setup_failed")
  assert.equal(bad.service.command_exit, null)
  assert.equal(logs(bad.attempt, "--service"), "setup\n")
  assert.equal(exits.service.state, "exited")
  assert.equal(exits.outcome, "failed")
  assert.doesNotMatch(logs(exits.attempt), /unexpected/)
  assert.equal(waiting.state, "awaiting_retry")
  assert.equal(waiting.failure.service.state, "not_ready")
  const readiness = JSON.parse(cli(["diagnose", run, "waiting"]))
  assert.equal(readiness.attempts[0].reason, "service_failed")
  assert.equal(readiness.attempts[0].service, "not_ready")
  assert.equal(readiness.attempts[0].lines.service, 1)
  assert.equal(readiness.attempts[0].exit_code, undefined)
  assert.doesNotMatch(JSON.stringify(readiness), /starting|private/)
  assert.equal(logs(waiting.failure.attempt, "--service"), "starting\n")
  assert.deepEqual(inventory(), [])
  cli(["retry", run, "waiting", waiting.failure.attempt, String(waiting.failure.decision)])
  cli(["supervise", "--once"])
  const final = status()
  assert.equal(final.conclusion, "failed")
  assert.equal(final.jobs[3].service.state, "not_ready")
  assert.notEqual(final.jobs[3].attempt, waiting.failure.attempt)
  assert.deepEqual(inventory(), [])
  controller = spawn(join(root, "danube-controller"), ["serve"], {
    cwd: state,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  })
  const [base] = await once(createInterface({ input: controller.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  const { viewer } = JSON.parse(readFileSync(join(state, ".connection.json")))
  env.DANUBE_PORT = "auto"
  assert.deepEqual(JSON.parse(cli(search)), found)
  const view = runView.parse(
    await (await fetch(`${base}/runs/${run}`, { headers: { authorization: `Bearer ${viewer}` } })).json(),
  )
  validate(view, { kind: "run", org: "local", run }, { organizations: [{ id: "local" }] })
  assert.deepEqual(view.entities.find((e) => e.id === attempt).inspection.services, ["fixture"])
  assert.equal(view.entities.find((e) => e.id === bad.attempt).reason.code, "service_failed")
  async function output(change, status = 200) {
    const r = await fetch(`${base}/log-pages`, {
      method: "POST",
      headers: { authorization: `Bearer ${viewer}`, "content-type": "application/json" },
      body: JSON.stringify({ run, job: "client", attempt, position: { kind: "tail" }, ...change }),
    })
    assert.equal(r.status, status)
    if (status === 200) return (await r.json()).records
    await r.body.cancel()
  }
  assert.deepEqual(await output({}), [{ id: "stdout-1", stream: "stdout", text: "verified" }])
  assert.deepEqual(await output({ service: "fixture", text: "listen" }), [
    { id: "service-2", stream: "service", text: "listening" },
  ])
  assert.deepEqual(await output({ service: "fixture", text: "verified" }), [])
  const servicePage = ["logs", "--page", run, "client", attempt, "--service", "fixture"]
  assert.deepEqual(
    JSON.parse(cli([...servicePage, "--text", "listen"])).records,
    await output({ service: "fixture", text: "listen" }),
  )
  assert.deepEqual(await output({ text: "seeded" }), [])
  await output({ service: "db" }, 404)
  await output({ service: "fixture", stream: "stdout" }, 400)
  for (const id of [waiting.failure.attempt, final.jobs[3].attempt]) {
    assert.deepEqual(await output({ job: "waiting", attempt: id, service: "api" }), [
      { id: "service-1", stream: "service", text: "starting" },
    ])
  }
  assert.equal(logs(attempt, "--service"), "seeded\nlistening\n")
  console.log(
    "Passed: private parallel services on the same port, setup, readiness, early exit, retry isolation, service logs, reports, artifacts and restart",
  )
} finally {
  await stop(child)
  await stop(controller)
  if (run) for (const id of inventory()) native.erase(id)
  rmSync(home, { recursive: true, force: true })
}
