import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { runView } from "../../web/src/contracts.ts"
import { validate } from "../../web/src/feed.ts"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const cwd = mkdtempSync(join(tmpdir(), "danube-reports-"))
const state = join(cwd, "state")
const env = {
  PATH: "/usr/bin",
  HOME: cwd,
  TMPDIR: cwd,
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
function cli(args, code = 0, overrides = {}) {
  const p = spawnSync(join(root, "danube"), args, {
    cwd,
    env: { ...env, ...overrides },
    timeout: 60000,
    encoding: "utf8",
  })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr)
  return p
}
const status = (id) => JSON.parse(cli(["status", id]).stdout)
const idOf = (p) => /^Run: ([0-9a-f-]+)/m.exec(p.stderr)[1]
const cases = [
  ["missing", "true", "failed", "missing"],
  ["invalid", `echo '<bad/>' > "$DANUBE_REPORT"`, "failed", "invalid"],
  ["symlink", `ln -s /etc/passwd "$DANUBE_REPORT"`, "failed", "invalid"],
  ["large", `head -c 16385 /dev/zero > "$DANUBE_REPORT"`, "failed", "invalid"],
  ["empty", `echo '[]' > "$DANUBE_REPORT"`, "failed", "invalid"],
  ["skipped", `echo '[{"name":"a","result":"skipped"}]' > "$DANUBE_REPORT"`, "failed", "complete"],
  ["exited", `echo '[{"name":"a","result":"passed"}]' > "$DANUBE_REPORT"; exit 7`, "failed", "complete"],
  ["good", `echo '[{"name":"a","result":"passed"}]' > "$DANUBE_REPORT"`, "succeeded", "complete"],
]
let server
try {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  const first = cli(["check", "--pipeline", "reports", "--retain"], 3)
  const id = idOf(first)
  assert.equal(first.stdout, "ordinary output\n")
  assert.match(first.stderr, /required tests did not pass/)
  const pending = status(id)
  const [suite, advisory, consumer] = pending.jobs
  assert.equal(suite.state, "awaiting_retry")
  assert.equal(suite.failure.code, 0)
  assert.equal(suite.failure.tests.policy.role, "required")
  assert.deepEqual(
    suite.failure.tests.cases.map((c) => c.result),
    ["passed", "failed", "skipped"],
  )
  assert.equal(consumer.state, "waiting")
  assert.equal(advisory.outcome, "succeeded")
  assert.equal(advisory.tests.policy.role, "diagnostic")
  assert.equal(advisory.tests.cases[0].result, "failed")
  const history = (run, job) => JSON.parse(cli(["tests", run, job]).stdout)
  const firstView = history(id, "suite")
  assert.equal(firstView.policy.role, "required")
  assert.equal(firstView.current.attempts.length, 1)
  assert.equal(firstView.current.attempts[0].attempt, suite.failure.attempt)
  assert.deepEqual(firstView.current.attempts[0].cases, suite.failure.tests.cases)
  assert.equal(firstView.current.attempts[0].passed, false)
  const failure = JSON.parse(cli(["diagnose", id, "suite"]).stdout)
  assert.equal(failure.attempts[0].reason, "required_tests")
  assert.equal(failure.attempts[0].coverage, "complete")
  assert.deepEqual(failure.attempts[0].failed_cases, [`case-${suite.failure.attempt}-1`])
  assert.doesNotMatch(JSON.stringify(failure), /ordinary output|Version.formats|Expected 2|src[/]version/)
  const advisoryDiagnosis = JSON.parse(cli(["diagnose", id, "advisory"]).stdout)
  assert.equal(advisoryDiagnosis.attempts[0].reason, undefined)
  assert.deepEqual(advisoryDiagnosis.attempts[0].failed_cases, [`case-${advisory.attempt}-0`])
  assert.deepEqual(firstView.previous, [])
  const diagnostic = history(id, "advisory")
  assert.equal(diagnostic.current.attempts[0].passed, true)
  assert.equal(diagnostic.current.attempts[0].cases[0].result, "failed")
  cli(["tests", id, "consumer"], 2)
  cli(["tests", id, "../suite"], 2)
  assert.ok(!existsSync(join(state, "objects/artifacts")))
  server = spawn(join(root, "danube-controller"), ["serve"], {
    cwd: state,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  })
  const [base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  // Synchronous compilation can outlive an idle keep-alive connection.
  const credentials = JSON.parse(readFileSync(join(state, ".connection.json")))
  const headers = {
    authorization: `Bearer ${credentials.viewer}`,
    connection: "close",
  }
  assert.deepEqual(status(id), pending)
  const url = `${base}/runs/${id}/tests/suite`
  const operator = { headers: { ...headers, authorization: `Bearer ${credentials.worker}` } }
  assert.equal((await fetch(url, { headers })).status, 401)
  assert.equal((await fetch(url.replace("/suite", "/consumer"), operator)).status, 404)
  const selected = await fetch(url, operator)
  assert.equal(selected.status, 200)
  assert.equal(selected.headers.get("cache-control"), "no-store")
  assert.deepEqual(await selected.json(), firstView)
  cli(["retry", id, "suite", suite.failure.attempt, String(suite.failure.decision)])
  cli(["resume", id], 1)
  const final = status(id)
  assert.equal(final.conclusion, "failed")
  assert.equal(final.jobs[2].state, "blocked")
  assert.equal(final.jobs[0].exit_code, 0)
  assert.deepEqual(final.jobs[0].tests, suite.failure.tests)
  const attemptsView = history(id, "suite")
  assert.deepEqual(
    attemptsView.current.attempts.map((a) => a.attempt),
    [suite.failure.attempt, final.jobs[0].attempt],
  )
  assert.equal(attemptsView.current.attempts[0].choice, "retry")
  assert.doesNotMatch(
    JSON.stringify(attemptsView),
    /ordinary output|private stack trace|unverified|DANUBE_REPORT/,
  )
  assert.equal(cli(["logs", suite.failure.attempt]).stdout, "ordinary output\n")
  cli(["artifact", id, "suite"], 2)
  const view = runView.parse(await (await fetch(`${base}/runs/${id}`, { headers })).json())
  validate(view, { kind: "run", org: "local", run: id }, { organizations: [{ id: "local" }] })
  const attempts = view.entities.filter((e) => e.kind === "attempt" && e.inspection.jobId === "suite")
  assert.equal(attempts.length, 2)
  assert.notEqual(attempts[0].inspection.tests[1].id, attempts[1].inspection.tests[1].id)
  for (const a of attempts) {
    assert.equal(a.reason.code, "required_tests")
    assert.equal(a.inspection.reportRole, "required")
    const row = a.inspection.tests[1]
    assert.equal(row.name, "Version.formats")
    assert.equal(row.file, "src/version.blood")
    assert.equal(row.line, 42)
    assert.equal(row.message, "Expected 2 & got 1")
    assert.ok(!JSON.stringify(a).includes("private stack trace"))
  }
  writeFileSync(
    join(cwd, "danube/pipelines/bounds.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label: "Check", tasks: [
    ${cases.map(([id, script]) => `ci.Task { id:"${id}", label:"${id}", testing:ci.json_tests(.Required), script:r#"${script}"# },`).join("\n")}
    ] })
}`,
  )
  const bound = idOf(cli(["check", "--pipeline", "bounds"], 1))
  const finished = status(bound)
  for (const [name, , outcome, coverage] of cases) {
    const job = finished.jobs.find((j) => j.id === name)
    assert.equal(job.outcome, outcome, name)
    assert.equal(job.tests.coverage, coverage, name)
    assert.equal(job.exit_code, name === "exited" ? 7 : 0)
    const [sample] = history(bound, name).current.attempts
    assert.equal(sample.coverage, coverage)
    assert.equal(sample.passed, outcome === "succeeded")
    assert.equal(sample.code, job.exit_code)
  }
  const queued = JSON.parse(cli(["run", "advisory", "--pipeline", "reports", "--enqueue"]).stdout).run
  assert.match(cli(["supervise", "--once"], 2, { DANUBE_BACKEND: cwd }).stderr, /report parser/)
  const interrupted = status(queued)
  assert.equal(interrupted.jobs[0].state, "running")
  cli(["supervise", "--once"])
  assert.equal(status(queued).jobs[0].attempt, interrupted.jobs[0].attempt)
  assert.equal(status(queued).conclusion, "succeeded")
  const inventory = idOf(cli(["check", "--pipeline", "inventory", "--retain"], 1))
  const checks = status(inventory)
  const declared = ["encode", "decode"]
  for (const job of checks.jobs) {
    assert.equal(job.exit_code, 0)
    const complete = ["exact", "xml", "skipped"].includes(job.id)
    assert.equal(job.tests.coverage, complete ? "complete" : "partial")
    assert.equal(job.outcome, ["exact", "xml"].includes(job.id) ? "succeeded" : "failed")
    assert.deepEqual(
      job.tests.policy.inventory,
      job.id === "xml" ? declared.map((n) => `Codec.${n}`) : declared,
    )
  }
  assert.equal(checks.jobs[1].artifact, undefined)
  for (const job of ["exact", "xml", "skipped"]) {
    assert.equal(history(inventory, job).current.attempts[0].inventory_diff, undefined)
  }
  for (const [job, duplicates, unexpected] of [
    ["partial", [], []],
    ["duplicate", [1], []],
    ["unexpected", [], [1]],
  ]) {
    assert.deepEqual(history(inventory, job).current.attempts[0].inventory_diff, {
      unreported: ["decode"],
      duplicates,
      unexpected,
    })
  }
  cli(["artifact", inventory, "partial"], 2)
  const inspected = runView.parse(await (await fetch(`${base}/runs/${inventory}`, { headers })).json())
  validate(inspected, { kind: "run", org: "local", run: inventory }, { organizations: [{ id: "local" }] })
  const missing = inspected.entities.find((e) => e.kind === "attempt" && e.inspection.jobId === "partial")
  assert.equal(missing.inspection.coverage, "partial")
  assert.equal(missing.inspection.tests.length, 1)
  assert.match(missing.reason.message, /inventory/)
  const invalid = join(cwd, "danube/pipelines/invalid.blood")
  const definition = readFileSync(join(cwd, "danube/pipelines/inventory.blood"), "utf8")
  writeFileSync(invalid, definition.replace('["encode", "decode"]', '["encode", "encode"]'))
  cli(["check", "--pipeline", "invalid", "--plan"], 2)
  const linked = idOf(cli(["rerun", inventory], 1))
  assert.deepEqual(status(linked).jobs[1].tests, checks.jobs[1].tests)
  const recent = history(linked, "partial")
  assert.equal(recent.current.parent, inventory)
  assert.equal(recent.current.attempts[0].coverage, "partial")
  assert.deepEqual(recent.previous, [history(inventory, "partial").current])
  assert.equal(recent.truncated, false)
  assert.equal(recent.archived, false)
  server.kill("SIGKILL")
  await once(server, "exit")
  delete env.DANUBE_PORT
  assert.deepEqual(history(linked, "partial"), recent)
  const db = new DatabaseSync(join(state, "danube.db"))
  try {
    const { command } = db
      .prepare("SELECT command FROM transitions WHERE run=? AND revision=2")
      .get(inventory)
    const update = db.prepare("UPDATE transitions SET command=? WHERE run=? AND revision=2")
    update.run("{}", inventory)
    cli(["tests", linked, "partial"], 2)
    cli(["diagnose", inventory, "partial"], 2)
    update.run(command, inventory)
  } finally {
    db.close()
  }
  const admin = (...args) => {
    const result = spawnSync(join(root, "danube-controller"), args, {
      cwd: env.DANUBE_STATE,
      env,
      encoding: "utf8",
      timeout: 60000,
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const archive = join(cwd, "backup")
  const manifest = admin("backup", archive)
  env.DANUBE_STATE = join(cwd, "restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  admin("restore", archive, manifest)
  assert.deepEqual(history(linked, "partial"), { ...recent, archived: true, previous: [] })
  console.log(
    "Passed: JUnit and JSON, exact inventory, required and diagnostic outcomes, retry and rerun history, operator HTTP scope, corrupted prior evidence, parser recovery and restore",
  )
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill("SIGKILL")
    await once(server, "exit")
  }
  rmSync(cwd, { recursive: true, force: true })
}
