import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { newPublicKey, enroll } from "./login-keys.mjs"
import { jobServices, restoredService } from "./job-services.mjs"
import { serviceOwners } from "./service-owners.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-access-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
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
let server, base
async function serve() {
  server = spawn(join(root, "danube-controller"), ["serve"], {
    cwd: state,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  })
  ;[base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  return JSON.parse(readFileSync(join(state, ".connection.json")))
}
async function stop() {
  if (server && server.signalCode === null && server.exitCode === null) {
    server.kill("SIGKILL")
    await once(server, "exit")
  }
}
function cli(args, code = 0) {
  const proc = spawnSync(join(root, "danube"), args, { cwd, env, encoding: "utf8", timeout: 60000 })
  if (proc.error) throw proc.error
  assert.equal(proc.status, code, proc.stderr)
  return proc.stdout
}
const access = (...args) => JSON.parse(cli(["access", ...args]))
async function duringChange(name, check) {
  const child = spawn("/usr/bin/flock", ["-x", join(state, "locks", name), "/usr/bin/cat"])
  const exit = once(child, "exit")
  try {
    const ready = once(child.stdout, "data", { signal: AbortSignal.timeout(5000) })
    child.stdin.write("locked\n")
    assert.equal(String((await ready)[0]), "locked\n")
    await check()
  } finally {
    child.stdin.end()
    assert.equal((await exit)[0], 0)
  }
}
async function get(path, secret, status = 200, extra = {}) {
  const res = await fetch(base + path, {
    // Synchronous compilation can block Node past the server's idle timeout.
    headers: { connection: "close", authorization: `Bearer ${secret}`, ...extra },
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(res.status, status, path)
  if (status === 200) {
    assert.equal(res.headers.get("cache-control"), "no-store")
    return res.json()
  }
  await res.body?.cancel()
}
async function post(path, secret, body, status) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { connection: "close", authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  assert.equal(res.status, status)
  if (status === 200 || status === 201) {
    assert.equal(res.headers.get("cache-control"), "no-store")
    return res.json()
  }
  await res.body?.cancel()
}
try {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  const run = JSON.parse(cli(["check", "--pipeline", "reports", "--enqueue"])).run
  cli(["access", "list"], 2)
  const { viewer, worker } = await serve()
  await post(
    "/access",
    worker,
    {
      kind: "issue",
      scope: { client: "ci", run, job: "suite", seconds: 60, organization: { name: "north" } },
    },
    403,
  )
  assert.deepEqual(access("history", run), { events: [], before: null })
  const issue = (client, ...args) => access("issue", client, run, "suite", "300", ...args)
  cli(["access", "issue", "bot", run, "suite", "3601"], 2)
  cli(["access", "issue", "bot", run, "absent", "300"], 2)
  cli(["access", "issue", "bot", run, "suite", "300", "--logs", "--logs"], 2)
  assert.deepEqual(access("list"), { grants: [] })
  const status = issue("ci")
  const logs = issue("logs", "--logs")
  const tests = issue("reporter", "--tests")
  assert.deepEqual(access("list").grants, [...status.grants, ...logs.grants, ...tests.grants])
  assert.equal(access("list").secret, undefined)
  assert.equal(new Set([status.secret, logs.secret, tests.secret]).size, 3)
  assert.match(status.secret, /^[a-f0-9]{64}$/)
  const read = () => get("/job", status.secret)
  assert.deepEqual(await read(), {
    run,
    job: "suite",
    state: "queued",
    attempt: null,
    previous: null,
    outcome: null,
  })
  for (const key of [status.grants[0].id, viewer, worker]) await get("/job", key, 401)
  await get("/job", status.secret, 403, { origin: new URL(base).origin })
  for (const route of [
    "/activity",
    "/activity/events",
    "/recent/0",
    "/queue/0",
    "/active/0",
    `/runs/${run}`,
    `/runs/${run}/events`,
    `/runs/${run}/work`,
    `/runs/${run}/messages`,
  ]) {
    await get(route, status.secret, 401)
  }
  for (const key of [viewer, status.secret]) await post("/access", key, { kind: "list" }, 401)
  for (const key of [viewer, status.secret])
    await post("/access", key, { kind: "history", run, before: 0 }, 401)
  await get(`/runs/${run}/messages`, viewer, 401)
  await post("/commands", logs.secret, { kind: "cancel", run, key: "observer" }, 401)
  cli(["supervise", "--once"])
  const parent = JSON.parse(cli(["status", run]))
  const [suite, sibling] = parent.jobs
  const first = suite.failure.attempt
  const originalDecision = { attempt: first, decision: suite.failure.decision }
  const diagnosis = "/job/diagnosis"
  for (const grant of [status, tests, logs]) await get(diagnosis, grant.secret, 403)
  for (const secret of [viewer, worker]) await get(diagnosis, secret, 401)
  const briefDiagnosis = issue("triage", "--diagnosis")
  cli(["access", "issue", "triage", run, "suite", "60", "--diagnosis", "--diagnosis"], 2)
  const review = await get(diagnosis, briefDiagnosis.secret)
  assert.deepEqual(review.status, await read())
  assert.deepEqual(review.attempts, [
    { attempt: first, reason: "required_tests", exit_code: 0, memory: "no_kill", failed_cases: [] },
  ])
  assert.deepEqual(Object.keys(review).sort(), ["attempts", "status"])
  await get(`/job/tests/${first}`, briefDiagnosis.secret, 403)
  await get(`/job/logs/${first}`, briefDiagnosis.secret, 403)
  await get(`/runs/${run}/diagnose/suite`, briefDiagnosis.secret, 401)
  await post("/job/retry", briefDiagnosis.secret, originalDecision, 403)
  await get(diagnosis, briefDiagnosis.secret, 412, { "danube-grant": "0".repeat(64) })
  await duringChange("source-policy", () => get(diagnosis, briefDiagnosis.secret, 409))
  await post("/job/retry", status.secret, originalDecision, 403)
  await post(
    "/access",
    worker,
    {
      kind: "issue",
      scope: { client: "ci", run, job: "suite", seconds: 60, retry: originalDecision },
    },
    403,
  )
  assert.deepEqual(await read(), {
    run,
    job: "suite",
    state: "awaiting_retry",
    attempt: null,
    previous: first,
    outcome: null,
  })
  await get(`/logs/${first}`, logs.secret, 401)
  const window = { run, job: "suite", attempt: first, position: { kind: "tail" } }
  for (const token of [status.secret, logs.secret, tests.secret])
    await post("/log-pages", token, window, 401)
  const lines = await post("/log-pages", viewer, window, 200)
  assert.deepEqual(lines.records, [{ id: "stdout-1", stream: "stdout", text: "ordinary output" }])
  assert.equal(lines.attemptId, first)
  assert.equal(lines.service, null)
  const scopedPages = `/job/log-pages/${first}`
  for (const token of [worker, viewer]) await post(scopedPages, token, window, 401)
  for (const token of [status.secret, tests.secret]) await post(scopedPages, token, window, 403)
  for (const change of [{ run: "other" }, { job: "advisory" }, { attempt: sibling.attempt }])
    await post(scopedPages, logs.secret, { ...window, ...change }, 403)
  await post(`/job/log-pages/${sibling.attempt}`, logs.secret, { ...window, attempt: sibling.attempt }, 404)
  assert.deepEqual((await post(scopedPages, logs.secret, window, 200)).records, lines.records)
  for (const change of [{ job: "advisory" }, { attempt: sibling.attempt }, { service: "api" }])
    await post("/log-pages", viewer, { ...window, ...change }, 404)
  for (const change of [{ stream: "service" }, { text: "\n" }, { text: "ø".repeat(129) }, { extra: 1 }])
    await post("/log-pages", viewer, { ...window, ...change }, 400)
  for (const position of [
    { kind: "around", record: "stdout-2" },
    { kind: "before", record: "stdout-1" },
    { kind: "after", cursor: lines.next },
  ])
    await post("/log-pages", viewer, { ...window, position }, 410)
  await get(`/job/logs/${first}`, status.secret, 403)
  await get(`/job/tests/${first}`, status.secret, 403)
  await get(`/job/logs/${first}`, tests.secret, 403)
  await get(`/job/tests/${first}`, logs.secret, 403)
  for (const id of [sibling.attempt, "bogus"]) {
    await get(`/job/logs/${id}`, logs.secret, 404)
    await get(`/job/tests/${id}`, tests.secret, 404)
  }
  assert.equal((await get(`/job/logs/${first}`, logs.secret)).stdout, "ordinary output\n")
  const search = { run, job: "suite", text: "ordinary" }
  for (const token of [viewer, logs.secret]) await post("/search", token, search, 401)
  for (const token of [tests.secret, status.secret]) await post("/job/search", token, search, 403)
  for (const change of [{ job: undefined }, { job: "advisory" }, { run: "other" }]) {
    await post("/job/search", logs.secret, { ...search, ...change }, 403)
  }
  await post("/job/search", logs.secret, { ...search, text: "" }, 400)
  await post("/job/search", logs.secret, { ...search, after: "bad" }, 400)
  const page = await post("/job/search", logs.secret, search, 200)
  assert.deepEqual(page, {
    run,
    hits: [{ job: "suite", attempt: first, stream: "stdout", line: 1, text: "ordinary output" }],
    after: null,
  })
  assert.deepEqual(JSON.parse(cli(["logs", "--search", run, "ordinary"])), page)
  assert.deepEqual(JSON.parse(cli(["logs", "--search", run, "private stack trace"])).hits, [])
  cli(["logs", "--search", run, "ordinary", "--job", "absent"], 2)
  assert.deepEqual(await get(`/job/tests/${first}`, tests.secret), suite.failure.tests)
  cli(["retry", run, "suite", first, String(suite.failure.decision)])
  cli(["supervise", "--once"])
  const final = await read()
  assert.equal(final.outcome, "failed")
  assert.equal(final.previous, first)
  assert.notEqual(final.attempt, first)
  const retried = await get(diagnosis, briefDiagnosis.secret)
  assert.deepEqual(retried.status, final)
  assert.deepEqual(retried.attempts, [
    review.attempts[0],
    { ...review.attempts[0], attempt: final.attempt },
  ])
  access("revoke", briefDiagnosis.grants[0].id)
  await get(diagnosis, briefDiagnosis.secret, 401)
  const repeated = await post("/job/search", logs.secret, search, 200)
  assert.deepEqual(
    repeated.hits.map((hit) => hit.attempt),
    [first, final.attempt],
  )
  assert.deepEqual(await get(`/job/tests/${final.attempt}`, tests.secret), suite.failure.tests)
  assert.equal((await get(`/job/logs/${first}`, logs.secret)).attempt, first)
  const id = logs.grants[0].id
  const remaining = access("revoke", id)
  assert.deepEqual(access("revoke", id), remaining)
  assert.equal(remaining.grants.length, 2)
  await get(`/job/logs/${first}`, logs.secret, 401)
  await post(scopedPages, logs.secret, window, 401)
  await post("/job/search", logs.secret, search, 401)
  const brief = access("issue", "brief", run, "suite", "1", "--tests", "--logs")
  await get("/job", brief.secret)
  await delay(1050)
  await get("/job", brief.secret, 401)
  assert.deepEqual(access("list"), remaining)
  const build = [
    "check",
    "--pipeline",
    "package",
    "--enqueue",
    "--input",
    "tools/pack.sh",
    "--input",
    "src/message.txt",
    "--input",
    "tests/expected.txt",
  ]
  const origin = JSON.parse(cli(build)).run
  const grant = (id, attempt, digest) => [
    "access",
    "issue",
    "downloader",
    id,
    "pack",
    "300",
    "--artifact",
    attempt,
    digest,
  ]
  cli(grant(origin, first, "0".repeat(64)), 2)
  cli(["supervise", "--once"])
  const [pack, verify] = JSON.parse(cli(["status", origin])).jobs
  const digest = pack.artifact.digest
  cli(grant(origin, verify.attempt, digest), 2)
  cli(grant(origin, pack.attempt, "0".repeat(64)), 2)
  const request = grant(origin, pack.attempt, digest)
  const download = JSON.parse(cli(request))
  assert.deepEqual(download.grants[0].scope.artifact, { attempt: pack.attempt, digest })
  const endpoint = `/job/artifact/${pack.attempt}`
  for (const token of [viewer, worker]) await get(endpoint, token, 401)
  await get(endpoint, status.secret, 403)
  await get(`/job/logs/${pack.attempt}`, download.secret, 403)
  await get(`/job/tests/${pack.attempt}`, download.secret, 403)
  for (const id of [first, verify.attempt, "unknown"])
    await get(`/job/artifact/${id}`, download.secret, 404)
  const file = join(state, "objects/artifacts", digest)
  const bytes = readFileSync(file)
  const fetchBytes = async () => {
    const response = await fetch(base + endpoint, {
      headers: { connection: "close", authorization: `Bearer ${download.secret}` },
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("cache-control"), "no-store")
    assert.equal(response.headers.get("content-type"), "application/octet-stream")
    assert.equal(response.headers.get("content-disposition"), "attachment")
    assert.equal(response.headers.get("x-content-type-options"), "nosniff")
    const copy = Buffer.from(await response.arrayBuffer())
    assert.deepEqual(copy, bytes)
    assert.equal(createHash("sha256").update(copy).digest("hex"), digest)
  }
  await fetchBytes()
  writeFileSync(file, Buffer.alloc(bytes.length))
  await get(endpoint, download.secret, 503)
  cli(request, 2)
  rmSync(file)
  const other = join(home, "same-bytes")
  writeFileSync(other, bytes)
  symlinkSync(other, file)
  await get(endpoint, download.secret, 503)
  rmSync(file)
  writeFileSync(file, bytes)
  await fetchBytes()
  const child = JSON.parse(cli(["rerun", origin, "--job", "verify", "--enqueue"])).run
  cli(["supervise", "--once"])
  assert.equal(JSON.parse(cli(["status", child])).jobs[0].reused_attempt, pack.attempt)
  const reusedGrant = access("issue", "reuse", child, "pack", "60", "--diagnosis", "--logs", "--tests")
  const reusedSummary = await get(diagnosis, reusedGrant.secret)
  assert.equal(reusedSummary.status.state, "reused")
  assert.deepEqual(reusedSummary.attempts, [])
  assert.ok(!JSON.stringify(reusedSummary).includes(pack.attempt))
  access("revoke", reusedGrant.grants[0].id)
  assert.equal(JSON.parse(cli(["logs", "--search", origin, "packed"])).hits.length, 1)
  assert.deepEqual(JSON.parse(cli(["logs", "--search", child, "packed"])).hits, [])
  cli(["logs", "--page", child, "pack", pack.attempt], 2)
  cli(grant(child, pack.attempt, digest), 2)
  writeFileSync(join(cwd, "tests/expected.txt"), "wrong")
  const failed = JSON.parse(cli(build)).run
  cli(["supervise", "--once"])
  const bad = JSON.parse(cli(["status", failed]))
  assert.equal(bad.conclusion, "failed")
  assert.equal(bad.jobs[0].artifact.digest, digest)
  cli(grant(failed, bad.jobs[0].attempt, digest), 2)
  assert.deepEqual(access("revoke", download.grants[0].id), remaining)
  await get(endpoint, download.secret, 401)
  assert.deepEqual(await read(), final)
  const definition = join(cwd, "danube/pipelines/reports.blood")
  writeFileSync(
    join(cwd, "danube/pipelines/lines.blood"),
    readFileSync(definition, "utf8").replace(
      "echo 'ordinary output'",
      `for i in $(seq 1 17); do echo "literal.* $i"; done; echo "literal.* warning" >&2`,
    ),
  )
  const noisy = JSON.parse(cli(["run", "suite", "--pipeline", "lines", "--enqueue"])).run
  cli(["supervise", "--once"])
  const grantLogs = () => access("issue", "reader", noisy, "suite", "300", "--logs")
  const reader = grantLogs()
  const secondReader = grantLogs()
  const query = { ...search, run: noisy, text: "literal.*" }
  const firstPage = await post("/job/search", reader.secret, query, 200)
  assert.equal(firstPage.hits.length, 16)
  const next = { ...query, after: firstPage.after }
  await post("/job/search", secondReader.secret, next, 409)
  await post("/job/search", reader.secret, { ...next, text: "literal" }, 409)
  const tail = await post("/job/search", reader.secret, next, 200)
  assert.deepEqual(
    tail.hits.map((h) => [h.stream, h.line]),
    [
      ["stdout", 17],
      ["stderr", 1],
    ],
  )
  assert.equal(tail.after, null)
  const args = ["logs", "--search", noisy, query.text, "--job", "suite"]
  const cursor = JSON.parse(cli(args)).after
  assert.deepEqual(JSON.parse(cli([...args, "--after", cursor])), tail)
  const retry = JSON.parse(cli(["status", noisy])).jobs[0].failure
  cli(["retry", noisy, "suite", retry.attempt, String(retry.decision)])
  cli(["supervise", "--once"])
  await post("/job/search", reader.secret, next, 409)
  cli([...args, "--after", cursor], 2)
  // From the first roster installation the operator must name an active
  // recipient, who signs the exact invitation outside the operator state.
  const keys = {}
  const members = ["reviewer", "reporter", "inactive"].map((id) => {
    keys[id] = join(home, id)
    execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", keys[id]])
    return {
      id,
      key: readFileSync(`${keys[id]}.pub`, "utf8").split(" ")[1],
      kind: id === "reporter" ? "service" : "person",
      active: id !== "inactive",
    }
  })
  keys.login = join(home, "reviewer-login")
  newPublicKey(keys.login)
  const git = (...args) =>
    execFileSync(
      "/usr/bin/git",
      ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args],
      { cwd, env, encoding: "utf8" },
    ).trim()
  git("init", "-q", "-b", "main")
  writeFileSync(
    join(cwd, "danube/pipelines/branch.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let clean=r#"test -z "\${TEST_READER_CREDENTIAL+x}\${DANUBE_STATE+x}\${DANUBE_PORT+x}\${SSH_AUTH_SOCK+x}" || exit 91
"#
    let task=ci.Task { id:"suite",label:"Suite",script:"$clean echo ready" }
    plan.stages.push(ci.Stage { label:"First",tasks:[task.clone()] })
    let _=ci.value(mut plan,ci.stdout(task))?
    plan.stages.push(ci.Stage { label:"Second",tasks:[ci.Task { id:"later",label:"Later",script:"$clean echo later" }] })
}`,
  )
  git("add", ".")
  git("commit", "-qm", "branch")
  const commit = git("rev-parse", "HEAD")
  const activate = ["activate", "branch", commit, "main", "--pipeline", "branch"]
  const { activation } = JSON.parse(cli(activate))
  const recipe = JSON.parse(cli(["registration", "branch", "--diff", activation])).after.stages[0].jobs[0]
    .recipe
  const branch = JSON.parse(cli(["poll", "branch"])).receipt.run
  cli(["supervise", "--once"])
  const later = (await get(`/runs/${branch}/work`, worker)).graph.stages[1].jobs[0]
  const linked = JSON.parse(cli(["rerun", branch, "--enqueue"])).run
  cli(["supervise", "--once"])
  git("update-ref", "refs/danube/merge/group", commit)
  const group = JSON.parse(
    cli(["deliver", "branch", "event", activation, commit, "--merge-group", "group"]),
  ).run
  cli(["supervise", "--once"])
  const trial = JSON.parse(cli(["check", "--pipeline", "branch", "--commit", commit, "--enqueue"])).run
  cli(["supervise", "--once"])
  members[0].teams = ["analysis"]
  const direct = { kind: "member", id: "reporter" }
  const team = { kind: "team", id: "analysis" }
  const basic = {
    id: "test-report",
    subject: direct,
    resource: { kind: "run", run },
    job: "suite",
    client: "ci",
    seconds: 300,
    tests: true,
  }
  const validation = { kind: "validation", registration: "branch", activation, recipe }
  const observers = [
    basic,
    { ...basic, id: "triage", diagnosis: true },
    { ...basic, id: "analysis", subject: team },
    { ...basic, id: "logs", tests: false, logs: true },
    {
      ...basic,
      id: "noisy",
      client: "reader",
      resource: { kind: "run", run: noisy },
      tests: false,
      logs: true,
    },
    { ...basic, id: "branch-tests", resource: validation },
    { ...basic, id: "late", job: "later", resource: { ...validation, recipe: later.recipe } },
    {
      ...basic,
      id: "download",
      client: "downloader",
      resource: { kind: "run", run: origin },
      job: "pack",
      tests: false,
      artifact: { attempt: pack.attempt, digest },
    },
  ]
  const fileName = join(home, "members.json")
  const install = (previous, offset, rules = observers) => {
    writeFileSync(
      fileName,
      JSON.stringify({ observed: new Date(Date.now() + offset).toISOString(), members, observers: rules }),
    )
    return JSON.parse(cli(["roster", "set", previous, fileName])).revision
  }
  await duringChange("roster", async () => {
    await get("/job", status.secret, 409)
    cli(["access", "issue", "ci", run, "suite", "300"], 2)
  })
  assert.deepEqual(await read(), final)
  install("new", -90000, [])
  let version = enroll((...args) => JSON.parse(cli(args)), members[0], keys.login).revision
  await get("/job", status.secret, 401)
  assert.deepEqual(access("list"), { grants: [] })
  cli(["access", "issue", "ci", run, "suite", "300"], 2)
  const invite = (who = "reporter", seconds = "300") => [
    "access",
    "invite",
    who,
    version,
    "ci",
    run,
    "suite",
    seconds,
    "--tests",
  ]
  const explain = (args, state, rule) => {
    const result = JSON.parse(cli(["access", "explain", ...args.slice(2)], rule ? 0 : 1))
    assert.deepEqual(result, rule ? { state, rule } : { state })
  }
  explain(invite(), "no_binding")
  cli(invite(), 2)
  const proposed = { observed: new Date(Date.now() - 60000).toISOString(), members, observers }
  writeFileSync(fileName, JSON.stringify(proposed))
  const setRoster = ["roster", "set", version, fileName]
  const preview = JSON.parse(cli([...setRoster, "--plan"]))
  assert.deepEqual(preview.impact.added.observers.find((r) => r.rule.id === "analysis").members, [
    "reviewer",
  ])
  assert.deepEqual(preview.impact.added.observers.find((r) => r.rule.id === "logs").members, ["reporter"])
  explain(invite(), "no_binding")
  const edited = structuredClone(proposed)
  edited.observers[0].logs = true
  writeFileSync(fileName, JSON.stringify(edited))
  cli([...setRoster, "--expect", preview.digest], 2)
  cli([...setRoster, "--plan", "--expect", preview.digest], 2)
  explain(invite(), "no_binding")
  writeFileSync(fileName, JSON.stringify(proposed))
  version = JSON.parse(cli([...setRoster, "--expect", preview.digest])).revision
  explain(invite(), "allowed", "test-report")
  explain(invite("reviewer"), "allowed", "analysis")
  explain(invite("inactive"), "inactive")
  explain(invite("reporter", "301"), "lifetime")
  explain([...invite(), "--logs"], "insufficient_scope")
  explain([...invite(), "--diagnosis"], "allowed", "triage")
  explain([...invite("reviewer"), "--diagnosis"], "insufficient_scope")
  explain([...invite(), "--logs", "--diagnosis"], "insufficient_scope")
  cli([...invite(), "--logs"], 2)
  const branchInvite = (id) => invite().map((s) => (s === run ? id : s))
  for (const id of [group, trial, linked, noisy]) {
    explain(branchInvite(id), "no_binding")
    cli(branchInvite(id), 2)
  }
  explain(
    invite().map((s) => (s === "ci" ? "other" : s)),
    "no_binding",
  )
  explain(branchInvite(branch), "allowed", "branch-tests")
  explain(
    branchInvite(branch).map((s) => (s === "suite" ? "later" : s)),
    "no_binding",
  )
  assert.deepEqual(access("list"), { grants: [] })
  cli(invite("inactive"), 2)
  cli(invite("missing"), 2)
  const sign = (args, signer = "reporter", purpose = "danube-observation-v1", edit) => {
    const raw = cli(args)
    const invitation = JSON.parse(raw)
    const { permission } = invitation
    assert.equal(permission.pending, true)
    assert.ok(permission.rule)
    assert.equal(permission.recipient.member, args[2])
    assert.equal(permission.recipient.roster, version)
    assert.equal(permission.recipient.kind, members.find((member) => member.id === args[2]).kind)
    assert.equal(invitation.secret, undefined)
    const file = join(home, permission.id)
    if (edit) edit(invitation)
    writeFileSync(file, edit ? JSON.stringify(invitation) + "\n" : raw)
    execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", purpose, "-f", keys[signer], file])
    return { invitation, file, signature: `${file}.sig` }
  }
  const port = new URL(base).port
  const claim = ({ file, signature }, code = 0, endpoint = new URL(base).port) => {
    const p = spawnSync(join(root, "danube"), ["access", "claim", endpoint, file, signature], {
      env: { PATH: "/usr/bin", HOME: "/nonexistent", DANUBE_PORT: "auto", DANUBE_STATE: "/nonexistent" },
      cwd: home,
      encoding: "utf8",
      timeout: 10000,
    })
    assert.equal(p.status, code, p.stderr)
    if (code) {
      assert.equal(p.stdout, "")
      return p.stderr
    }
    return JSON.parse(p.stdout)
  }
  const offered = sign(invite())
  function readGrant({ file }, receipt, args, denial, endpoint = port) {
    const p = spawnSync(join(root, "danube"), ["access", "read", endpoint, file, ...args], {
      input: JSON.stringify(receipt),
      env: { PATH: "/usr/bin", HOME: "/nonexistent", DANUBE_PORT: "auto", DANUBE_STATE: "/nonexistent" },
      cwd: home,
      timeout: 10000,
    })
    // Argument and local scope errors may close stdin before Node writes
    // the claim. Still require the specific refusal and empty stdout.
    if (p.error && !(denial && p.error.code === "EPIPE")) throw p.error
    assert.equal(p.status, denial ? 2 : 0, String(p.stderr))
    assert.ok(!String(p.stderr).includes(receipt.secret))
    if (denial) {
      assert.equal(p.stdout.length, 0)
      assert.match(String(p.stderr), denial)
      return
    }
    assert.equal(p.stderr.length, 0)
    return args[0] === "artifact" ? p.stdout : JSON.parse(p.stdout)
  }
  const { challenge, permission } = offered.invitation
  assert.deepEqual(access("list"), { grants: [permission] })
  await get("/job", challenge, 401)
  await get("/job", permission.id, 401)
  assert.match(claim(offered, 2, "1"), /port/)
  for (const lock of ["roster", "source-policy"]) {
    await duringChange(lock, async () => {
      cli(invite(), 2)
      assert.match(claim(offered, 2), /409/)
    })
  }
  const accepted = claim(offered)
  await duringChange("roster", () => get(`/job/tests/${first}`, accepted.secret, 409))
  assert.deepEqual(accepted.grants, [{ ...permission, pending: false }])
  assert.match(claim(offered, 2), /401/)
  assert.deepEqual(await get("/job", accepted.secret), final)
  assert.deepEqual(await get(`/job/tests/${first}`, accepted.secret), suite.failure.tests)
  assert.deepEqual(readGrant(offered, accepted, ["status"]), final)
  assert.deepEqual(readGrant(offered, accepted, ["tests", first]), suite.failure.tests)
  readGrant(offered, accepted, ["diagnose"], /permission/)
  const scopedDiagnosis = sign([...invite(), "--diagnosis"])
  const diagnosisClaim = claim(scopedDiagnosis)
  const evidence = readGrant(scopedDiagnosis, diagnosisClaim, ["diagnose"])
  assert.deepEqual(evidence.status, final)
  assert.deepEqual(
    evidence.attempts.map((a) => a.failed_cases),
    [[`case-${first}-1`], [`case-${final.attempt}-1`]],
  )
  assert.ok(evidence.attempts.every((a) => a.coverage === "complete" && a.role === "required" && !a.lines))
  assert.doesNotMatch(
    JSON.stringify(evidence),
    /revision|window|stack trace|ordinary output|advisory|decision|actions|source|worker/,
  )
  readGrant(scopedDiagnosis, diagnosisClaim, ["diagnose", sibling.attempt], /Usage/)
  readGrant(scopedDiagnosis, diagnosisClaim, ["logs", first], /permission/)
  access("revoke", diagnosisClaim.grants[0].id)
  readGrant(scopedDiagnosis, diagnosisClaim, ["diagnose"], /401/)
  // Keep the same challenge, ID and credential while varying the
  // expected job in both local files. The live permission must match.
  const changed = structuredClone(offered.invitation)
  changed.permission.scope.job = "other"
  const wrong = { file: join(home, "other-job.json") }
  writeFileSync(wrong.file, JSON.stringify(changed) + "\n")
  readGrant(
    wrong,
    { ...accepted, grants: [{ ...changed.permission, pending: false }] },
    ["tests", first],
    /412/,
  )
  readGrant(offered, accepted, ["tests", sibling.attempt], /404/)
  readGrant(offered, accepted, ["tests", "../job"], /Usage/)
  readGrant(offered, accepted, ["status"], /port/, "1")
  readGrant(offered, accepted, ["logs", first], /permission/)
  readGrant(offered, accepted, ["artifact"], /permission/)
  readGrant(offered, { ...accepted, grants: [permission] }, ["status"], /Claim differs/)
  await get(`/job/logs/${first}`, accepted.secret, 403)
  await get(`/job/tests/${sibling.attempt}`, accepted.secret, 404)
  await post("/access", accepted.secret, { kind: "list" }, 401)
  for (const other of [
    sign(invite(), "reviewer"),
    sign(invite(), "reporter", "danube-review-v1"),
    sign(invite(), "reporter", undefined, (v) => {
      v.permission.scope.logs = true
    }),
    sign([...invite(), "--diagnosis"], "reporter", undefined, (v) => {
      delete v.permission.scope.diagnosis
    }),
    sign(invite(), "reporter", undefined, (v) => {
      v.permission.rule = "analysis"
    }),
  ]) {
    assert.match(claim(other, 2), /401/)
  }
  assert.deepEqual(access("list").grants, accepted.grants)
  const downloadInvite = ["access", "invite", "reporter", version, ...request.slice(2)]
  explain(downloadInvite, "allowed", "download")
  explain([...downloadInvite.slice(0, -1), "0".repeat(64)], "insufficient_scope")
  const signedDownload = sign(downloadInvite)
  const scoped = claim(signedDownload)
  readGrant(signedDownload, accepted, ["artifact"], /Claim differs/)
  readGrant(signedDownload, { ...scoped, secret: accepted.secret }, ["artifact"], /412/)
  assert.deepEqual(readGrant(signedDownload, scoped, ["artifact"]), bytes)
  const scratch = mkdtempSync(join(home, "receipt-"))
  const resume = ["artifact", "--resume", scratch]
  assert.deepEqual(readGrant(signedDownload, scoped, resume), bytes)
  const payload = await fetch(base + endpoint, {
    headers: { connection: "close", authorization: `Bearer ${scoped.secret}` },
  })
  assert.equal(payload.status, 200)
  assert.deepEqual(Buffer.from(await payload.arrayBuffer()), bytes)
  access("revoke", scoped.grants[0].id)
  readGrant(signedDownload, scoped, ["artifact"], /401/)
  readGrant(signedDownload, scoped, resume, /401/)
  const logInvite = () => sign([...branchInvite(noisy).slice(0, -1).with(4, "reader"), "--logs"])
  const logOffer = logInvite()
  const logReceipt = claim(logOffer)
  const readLog = (...args) => readGrant(logOffer, logReceipt, args)
  assert.equal(readLog("status").previous, retry.attempt)
  const found = readLog("search", query.text)
  assert.equal(found.hits.length, 16)
  assert.equal(readLog("search", query.text, "--after", found.after).hits[0].line, 17)
  const output = readLog("logs", retry.attempt, "--around", "stdout-17", "--stream", "stdout")
  assert.equal(output.records.at(-1).text, "literal.* 17")
  assert.equal(readLog("logs", retry.attempt, "--head", "--text", "warning").records.length, 1)
  readGrant(logOffer, logReceipt, ["tests", retry.attempt], /permission/)
  readGrant(logOffer, logReceipt, ["search", query.text, "--job", "suite"], /Usage/)
  readGrant(logOffer, logReceipt, ["logs", first], /404/)
  const alternate = logInvite()
  const otherLogs = claim(alternate)
  readGrant(alternate, otherLogs, ["search", query.text, "--after", found.after], /409/)
  readGrant(logOffer, { ...logReceipt, secret: otherLogs.secret }, ["status"], /412/)
  access("revoke", logReceipt.grants[0].id)
  access("revoke", otherLogs.grants[0].id)
  const branchGrant = claim(sign(branchInvite(branch)))
  const pendingBranch = sign(branchInvite(branch))
  await duringChange("source-policy", () => get("/job", branchGrant.secret, 409))
  assert.equal((await get("/job", branchGrant.secret)).outcome, "succeeded")
  cli(["pause", "branch", activation])
  explain(branchInvite(branch), "no_binding")
  cli(branchInvite(branch), 2)
  await get("/job", branchGrant.secret, 401)
  assert.match(claim(pendingBranch, 2), /401/)
  cli(["unpause", "branch", activation])
  await get("/job", branchGrant.secret, 401)
  explain(branchInvite(branch), "allowed", "branch-tests")
  // No read or claim while paused: missing that transition must not
  // revive either credential. An exact-run grant is independent.
  const idle = claim(sign(branchInvite(branch)))
  const unused = sign(branchInvite(branch))
  const listed = sign(branchInvite(branch))
  cli(["pause", "branch", activation])
  cli(["unpause", "branch", activation])
  await get("/job", idle.secret, 401)
  assert.match(claim(unused, 2), /401/)
  assert.deepEqual(access("list").grants, accepted.grants)
  assert.match(claim(listed, 2), /401/)
  const fresh = claim(sign(branchInvite(branch)))
  assert.equal((await get("/job", fresh.secret)).outcome, "succeeded")
  const replacement = JSON.parse(cli(["replace", "branch", activation, ...activate.slice(2)]))
  await get("/job", fresh.secret, 401)
  explain(branchInvite(branch), "no_binding")
  const pointer = join(state, "roster.json")
  const current = readFileSync(pointer)
  rmSync(pointer)
  await get("/job", accepted.secret, 401)
  cli(["access", "issue", "ci", run, "suite", "300"], 2)
  cli(["roster", "set", "new", fileName], 2)
  writeFileSync(pointer, current)
  assert.deepEqual(access("list"), { grants: [] })
  await get("/job", accepted.secret, 401)
  const withdrawn = sign(invite())
  await duringChange("roster", async () => access("revoke", withdrawn.invitation.permission.id))
  assert.match(claim(withdrawn, 2), /401/)
  assert.match(claim(sign(invite("reviewer"), "login"), 2), /401/)
  const person = sign(invite("reviewer"), "reviewer")
  const personal = claim(person)
  assert.deepEqual(await get("/job", personal.secret), final)
  access("revoke", person.invitation.permission.id)
  await get("/job", personal.secret, 401)
  const stale = sign(invite())
  const live = claim(sign(invite()))
  assert.deepEqual(await get("/job", live.secret), final)
  const old = version
  members[1].active = false
  members[0].teams = []
  version = install(version, -30000)
  explain(invite("reviewer"), "no_binding")
  cli(invite("reviewer"), 2)
  assert.match(claim(stale, 2), /401/)
  await get("/job", live.secret, 401)
  await get("/job", accepted.secret, 401)
  cli(invite(), 2)
  members[1].active = true
  version = install(version, -20000)
  await get("/job", live.secret, 401)
  await get("/job", accepted.secret, 401)
  const outdated = invite()
  outdated[3] = old
  explain(outdated, "stale_roster")
  cli(outdated, 2)
  const expired = sign(invite("reporter", "1"))
  await delay(1050)
  assert.match(claim(expired, 2), /401/)
  const delegated = JSON.parse(cli(["check", "--pipeline", "reports", "--enqueue"])).run
  cli(["supervise", "--once"])
  const pendingRun = JSON.parse(cli(["status", delegated]))
  const { attempt, decision } = pendingRun.jobs[0].failure
  const retryBody = { attempt, decision }
  const retryRule = {
    ...basic,
    id: "retry",
    resource: { kind: "run", run: delegated },
    tests: false,
    retry: retryBody,
  }
  const retryInvite = () => [
    "access",
    "invite",
    "reporter",
    version,
    "ci",
    delegated,
    "suite",
    "120",
    "--retry",
    attempt,
    String(decision),
  ]
  explain(retryInvite(), "no_binding")
  version = install(version, -15000, [...observers, retryRule])
  explain(retryInvite(), "allowed", "retry")
  explain(retryInvite().slice(0, -3), "insufficient_scope")
  cli([...retryInvite(), "--logs"], 2)
  cli([...retryInvite(), "--diagnosis"], 2)
  cli([...retryInvite().slice(0, -1), String(decision + 1)], 2)
  assert.match(claim(sign(retryInvite()), 2), /401/)
  const delegate = () => sign(retryInvite(), "reporter", "danube-job-retry-v1")
  const removed = claim(delegate())
  version = install(version, -10000, [...observers, retryRule])
  await post("/job/retry", removed.secret, retryBody, 401)
  const revoked = claim(delegate())
  access("revoke", revoked.grants[0].id)
  await post("/job/retry", revoked.secret, retryBody, 401)
  const pendingRetry = delegate()
  const competing = claim(delegate())
  const signedRetry = delegate()
  const agent = claim(signedRetry)
  readGrant(signedRetry, agent, ["status"], /retry/)
  const agentRetry = (input, code = 0) => {
    const proc = spawnSync(join(root, "danube"), ["access", "retry", port, signedRetry.file], {
      env: { PATH: "/usr/bin", HOME: "/nonexistent", DANUBE_PORT: "auto", DANUBE_STATE: "/nonexistent" },
      cwd: home,
      encoding: "utf8",
      timeout: 10000,
      input: JSON.stringify(input),
    })
    assert.equal(proc.status, code, proc.stderr)
    assert.ok(!proc.stderr.includes(input.secret) && !proc.stdout.includes(input.secret))
    if (!code) return JSON.parse(proc.stdout)
    assert.equal(proc.stdout, "")
  }
  agentRetry(competing, 2)
  agentRetry({ ...agent, secret: competing.secret }, 2)
  const retryId = agent.grants[0].id
  assert.deepEqual(agent.grants[0].scope.retry, retryBody)
  await get("/job", agent.secret, 403)
  await get(diagnosis, agent.secret, 403)
  await get(`/job/logs/${attempt}`, agent.secret, 403)
  await post("/job/retry", agent.secret, { ...retryBody, choice: "finish" }, 400)
  await post("/job/retry", agent.secret, { ...retryBody, attempt: first }, 403)
  await post("/job/retry", agent.secret, { ...retryBody, decision: decision + 1 }, 403)
  const command = {
    kind: "decide",
    key: `retry-grant-${retryId}`,
    run: delegated,
    job: "suite",
    ...retryBody,
    choice: "retry",
    delegation: retryId,
  }
  await post("/commands", agent.secret, command, 401)
  await post("/commands", worker, command, 409)
  const authorize = (status) => post("/job/retry", agent.secret, retryBody, status)
  await duringChange("roster", () => authorize(409))
  await authorize(201)
  const receipt = await authorize(200)
  assert.deepEqual(receipt, { run: delegated, revision: pendingRun.revision + 1, attempt })
  assert.deepEqual(agentRetry(agent), receipt)
  await post("/job/retry", competing.secret, retryBody, 409)
  assert.match(claim(pendingRetry, 2), /401/)
  explain(retryInvite(), "unavailable")
  cli(["supervise", "--once"])
  const second = JSON.parse(cli(["status", delegated]))
  assert.equal(second.conclusion, "failed")
  assert.equal(second.jobs[0].failure.attempt, attempt)
  assert.notEqual(second.jobs[0].attempt, attempt)
  assert.deepEqual(await authorize(200), receipt)
  access("revoke", retryId)
  await authorize(401)
  agentRetry(agent, 2)
  const last = sign(invite())
  const lastGrant = claim(last)
  assert.deepEqual(await get("/job", lastGrant.secret), final)
  const pending = sign(invite())
  const history = (id) => {
    const records = []
    let cursor
    do {
      const page = access("history", id, ...(cursor ? [String(cursor)] : []))
      assert.ok(page.events.length <= 16)
      if (page.before) {
        assert.equal(page.events.length, 16)
        assert.ok(!cursor || page.before < cursor)
      }
      for (const event of page.events) assert.equal(event.permission.scope.run, id)
      records.push(...page.events)
      cursor = page.before
    } while (cursor)
    return records.reverse()
  }
  const events = history(run)
  assert.ok(events.length > 16)
  const actions = (records, id) => records.filter((e) => e.permission.id === id).map((e) => e.action)
  const decisions = history(delegated)
  assert.deepEqual(actions(events, briefDiagnosis.grants[0].id), [
    "issue",
    "diagnosis",
    "diagnosis",
    "revoke",
  ])
  assert.deepEqual(actions(events, diagnosisClaim.grants[0].id), ["invite", "claim", "diagnosis", "revoke"])
  assert.deepEqual(actions(decisions, retryId), ["invite", "claim", "retry", "revoke"])
  assert.equal(decisions.filter((e) => e.action === "retry").length, 1)
  assert.equal(decisions.find((e) => e.action === "retry").revision, receipt.revision)
  assert.deepEqual(actions(events, permission.id), [
    "invite",
    "claim",
    "status",
    "tests",
    "status",
    "tests",
  ])
  assert.deepEqual(actions(history(noisy), logReceipt.grants[0].id), [
    "invite",
    "claim",
    "status",
    "search",
    "search",
    "logs",
    "logs",
    "revoke",
  ])
  assert.deepEqual(actions(history(noisy), otherLogs.grants[0].id), ["invite", "claim", "revoke"])
  assert.deepEqual(actions(events, logs.grants[0].id), [
    "issue",
    "logs",
    "logs",
    "search",
    "search",
    "logs",
    "revoke",
  ])
  assert.deepEqual(actions(events, pending.invitation.permission.id), ["invite"])
  assert.deepEqual(actions(history(origin), scoped.grants[0].id), [
    "invite",
    "claim",
    "artifact",
    "artifact",
    "artifact",
    "revoke",
  ])
  assert.deepEqual(actions(history(branch), branchGrant.grants[0].id), ["invite", "claim", "status"])
  assert.deepEqual(actions(history(branch), idle.grants[0].id), ["invite", "claim"])
  assert.deepEqual(actions(history(branch), unused.invitation.permission.id), ["invite"])
  assert.doesNotMatch(JSON.stringify(events), /secret|signature|challenge|ordinary output|stack trace/)
  assert.equal(events.find((e) => e.action === "logs").attempt, first)
  assert.equal(events[0].revision, 1)
  assert.equal(events.at(-1).revision, JSON.parse(cli(["status", run])).revision)
  cli(["access", "history", run, "0"], 2)
  cli(["access", "history", "missing"], 2)
  await stop()
  const currentServer = await serve()
  assert.deepEqual(history(run), events)
  assert.deepEqual(history(delegated), decisions)
  await post("/job/retry", competing.secret, retryBody, 401)
  await get("/job", status.secret, 401)
  await get("/job", lastGrant.secret, 401)
  await post(
    "/access/claim",
    "",
    {
      challenge: pending.invitation.challenge,
      signature: readFileSync(pending.signature, "utf8"),
    },
    401,
  )
  assert.deepEqual(access("list"), { grants: [] })
  for (const key of [
    status.secret,
    tests.secret,
    logs.secret,
    download.secret,
    challenge,
    accepted.secret,
    lastGrant.secret,
    agent.secret,
  ]) {
    assert.equal(readFileSync(join(state, "danube.db")).includes(key), false)
  }
  // The exact run, its rerun and a new activation all retain the same
  // registration owner. Local trials do not inherit that owner.
  cli(["unpause", "branch", replacement.activation])
  const latest = JSON.parse(cli(["poll", "branch"])).receipt.run
  const north = { name: "north" }
  const entry = { person: { name: "reviewer" }, active: true, period: 1 }
  const check_organizations = [
    { id: north, registrations: ["branch"], members: [entry] },
    { id: { name: "south" }, registrations: ["other"], members: [{ ...entry, teams: ["analysis"] }] },
  ]
  members[0].teams = ["analysis"]
  const teamRule = { ...basic, subject: team, organization: north }
  const rules = [
    { ...basic, id: "global", subject: team, resource: { kind: "run", run: branch } },
    { ...teamRule, id: "original", resource: { kind: "run", run: branch } },
    { ...teamRule, id: "rerun", resource: { kind: "run", run: linked } },
    { ...teamRule, id: "trial", resource: { kind: "run", run: trial } },
    { ...teamRule, id: "standing", resource: { ...validation, activation: replacement.activation } },
  ]
  const apply = (observed = new Date().toISOString()) => {
    const roster = { members, observed, observers: rules, check_organizations }
    writeFileSync(fileName, JSON.stringify(roster))
    const command = ["roster", "set", version, fileName]
    const { digest, impact } = JSON.parse(cli([...command, "--plan"]))
    version = JSON.parse(cli([...command, "--expect", digest])).revision
    return impact
  }
  const ask = (id, org = "north") => [
    "access",
    "invite",
    "reviewer",
    version,
    "ci",
    id,
    "suite",
    "60",
    "--tests",
    ...(org ? ["--organization", org] : []),
  ]
  apply()
  for (const org of ["north", "south", ""]) explain(ask(branch, org), "no_binding")
  entry.teams = ["analysis"]
  const additions = apply().added.observers
  assert.equal(additions.length, 4)
  for (const row of additions) assert.deepEqual(row.members, ["reviewer"])
  explain(ask(trial), "no_binding")
  explain(ask(branch, ""), "no_binding")
  explain(ask(branch, "south"), "no_binding")
  explain(ask(branch), "allowed", "original")
  explain(ask(linked), "allowed", "rerun")
  explain(ask(latest), "allowed", "standing")
  // Withdraw a team grant between enqueue and the first assignment.
  // Restoring the rule cannot revive either a claim or an invitation.
  const queued = claim(sign(ask(latest), "reviewer"))
  const offeredWhileQueued = sign(ask(latest), "reviewer")
  assert.equal((await get("/job", queued.secret)).state, "queued")
  const standingRule = rules.pop()
  assert.equal(standingRule.id, "standing")
  assert.deepEqual(
    apply().removed.observers.map((r) => r.rule.id),
    ["standing"],
  )
  await get("/job", queued.secret, 401)
  explain(ask(latest), "no_binding")
  rules.push(standingRule)
  apply()
  assert.match(claim(offeredWhileQueued, 2), /401/)
  const activeReader = claim(sign(ask(latest), "reviewer"))
  assert.equal((await get("/job", activeReader.secret)).state, "queued")
  env.TEST_READER_CREDENTIAL = activeReader.secret
  try {
    cli(["supervise", "--once"])
  } finally {
    delete env.TEST_READER_CREDENTIAL
  }
  assert.equal(JSON.parse(cli(["status", latest])).conclusion, "succeeded")
  await get("/job", queued.secret, 401)
  assert.equal((await get("/job", activeReader.secret)).outcome, "succeeded")
  assert.deepEqual(actions(history(latest), queued.grants[0].id), ["invite", "claim", "status"])
  console.log(JSON.stringify({ exercise: "queued-grant", run: latest, activation: replacement.activation }))
  const modified = sign(ask(branch), "reviewer", undefined, (packet) => {
    packet.permission.scope.organization.name = "south"
  })
  assert.match(claim(modified, 2), /401/)
  const original = claim(sign(ask(branch), "reviewer"))
  assert.deepEqual(original.grants[0].scope.organization, north)
  const standing = claim(sign(ask(latest), "reviewer"))
  assert.equal((await get("/job", standing.secret)).outcome, "succeeded")
  cli(["pause", "branch", replacement.activation])
  await get("/job", standing.secret, 401)
  assert.equal((await get("/job", original.secret)).outcome, "succeeded")
  const pendingScoped = sign(ask(linked), "reviewer")
  delete entry.teams
  entry.active = false
  assert.equal(apply().removed.observers.length, 4)
  entry.active = true
  entry.period++
  entry.teams = ["analysis"]
  apply()
  await get("/job", original.secret, 401)
  assert.match(claim(pendingScoped, 2), /401/)
  const scopedId = original.grants[0].id
  assert.deepEqual(actions(history(branch), scopedId), ["invite", "claim", "status"])
  // Retry authority for registered work must follow the exact live
  // validation, including a pause that no reader happened to observe.
  const repairArgs = [commit, "main", "--pipeline", "reports"]
  const repair = JSON.parse(cli(["activate", "repair", ...repairArgs]))
  const repairRun = JSON.parse(cli(["poll", "repair"])).receipt.run
  cli(["supervise", "--once"])
  const awaitingCheck = JSON.parse(cli(["status", repairRun]))
  const failure = awaitingCheck.jobs[0].failure
  const retryCheck = { attempt: failure.attempt, decision: failure.decision }
  const repairRule = {
    ...teamRule,
    id: "retry-check",
    logs: false,
    tests: false,
    resource: {
      kind: "validation_retry",
      registration: "repair",
      activation: repair.activation,
      run: repairRun,
    },
    retry: retryCheck,
  }
  const retryArgs = (org = "north") => [
    ...ask(repairRun, org).filter((s) => s !== "--tests"),
    "--retry",
    retryCheck.attempt,
    String(retryCheck.decision),
  ]
  const delegateCheck = () => sign(retryArgs(), "reviewer", "danube-job-retry-v1")
  rules.push(repairRule)
  assert.throws(apply, /Invalid, stale/)
  check_organizations[0].registrations.push("repair")
  repairRule.resource.activation = activation
  apply()
  explain(retryArgs(), "no_binding")
  repairRule.resource.activation = repair.activation
  const added = apply().added.observers
  assert.deepEqual(added, [{ rule: repairRule, members: ["reviewer"] }])
  explain(retryArgs(), "allowed", repairRule.id)
  explain(retryArgs("south"), "no_binding")
  explain(retryArgs(""), "unavailable")
  explain(retryArgs().with(2, "reporter"), "no_binding")
  cli([...retryArgs(), "--logs"], 2)
  const revokedCheck = claim(delegateCheck())
  entry.teams = []
  apply()
  explain(retryArgs(), "no_binding")
  entry.teams = ["analysis"]
  apply()
  await post("/job/retry", revokedCheck.secret, retryCheck, 401)
  const pausedCheck = claim(delegateCheck())
  const pendingCheck = delegateCheck()
  cli(["pause", "repair", repair.activation])
  cli(["unpause", "repair", repair.activation])
  assert.match(claim(pendingCheck, 2), /401/)
  await post("/job/retry", pausedCheck.secret, retryCheck, 401)
  const currentCheck = claim(delegateCheck())
  const competitor = claim(delegateCheck())
  await get("/job", currentCheck.secret, 403)
  const submitRetry = (code) => post("/job/retry", currentCheck.secret, retryCheck, code)
  for (const lock of ["source-policy", "roster"]) await duringChange(lock, () => submitRetry(409))
  const committed = await submitRetry(201)
  assert.deepEqual(committed, {
    run: repairRun,
    revision: awaitingCheck.revision + 1,
    attempt: failure.attempt,
  })
  await post("/job/retry", competitor.secret, retryCheck, 409)
  cli(["supervise", "--once"])
  assert.equal(JSON.parse(cli(["status", repairRun])).conclusion, "failed")
  assert.deepEqual(await submitRetry(200), committed)
  const retryCheckId = currentCheck.grants[0].id
  assert.deepEqual(actions(history(repairRun), retryCheckId), ["invite", "claim", "retry"])
  cli(["replace", "repair", repair.activation, ...repairArgs])
  await submitRetry(401)
  rules.pop()
  apply()
  await serviceOwners({
    root,
    home,
    state,
    keys,
    members,
    rules,
    check_organizations,
    apply,
    ask,
    explain,
    sign,
    claim,
    get,
    cli,
    branch,
  })
  const credentials = await jobServices({
    viewer: currentServer.viewer,
    duringChange,
    home,
    keys,
    members,
    entry,
    rules,
    apply,
    ask,
    explain,
    sign,
    claim,
    get,
    cli,
    branch,
    history,
  })
  await stop()
  const controller = join(root, "danube-controller")
  const archive = join(home, "archive")
  const manifest = execFileSync(controller, ["backup", archive], {
    cwd: state,
    env,
    encoding: "utf8",
  }).trim()
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  execFileSync(controller, ["restore", archive, manifest], { cwd: restored, env })
  delete env.DANUBE_PORT
  env.DANUBE_STATE = restored
  const json = (...args) => JSON.parse(cli(args))
  restoredService({ json, home, credentials })
  execFileSync(controller, ["audit"], { cwd: restored, env })
  let db = new DatabaseSync(join(restored, "danube.db"))
  const changeOwner =
    "UPDATE access_events SET body=json_set(body,'$.permission.scope.organization.name',?) WHERE grant_id=?"
  db.prepare(changeOwner).run("south", retryCheckId)
  db.close()
  cli(["access", "service", "collector"], 2)
  assert.match(
    spawnSync(controller, ["audit"], { cwd: restored, env, encoding: "utf8" }).stderr,
    /Inconsistent historical observer permission/,
  )
  db = new DatabaseSync(join(restored, "danube.db"))
  db.prepare(changeOwner).run("north", retryCheckId)
  db.prepare(changeOwner).run("south", scopedId)
  db.close()
  assert.match(
    spawnSync(controller, ["audit"], { cwd: restored, env, encoding: "utf8" }).stderr,
    /Inconsistent historical observer permission/,
  )
  db = new DatabaseSync(join(restored, "danube.db"))
  db.prepare(changeOwner).run("north", scopedId)
  // Neither grant has expired at this time, but the first roster
  // installation or a subsequent replacement ended its authority.
  const afterReplacement = events.find(
    (e) => e.permission.id === lastGrant.grants[0].id && e.action === "status",
  ).at
  for (const grant of [status, live]) {
    const id = grant.grants[0].id
    const row = db
      .prepare("SELECT seq,body FROM access_events WHERE grant_id=? ORDER BY seq DESC LIMIT 1")
      .get(id)
    const event = JSON.parse(row.body)
    assert.equal(event.action, "status")
    assert.ok(Date.parse(event.permission.expires) > Date.parse(afterReplacement))
    event.at = afterReplacement
    db.prepare("UPDATE access_events SET body=? WHERE seq=?").run(JSON.stringify(event), row.seq)
    db.close()
    assert.equal(spawnSync(controller, ["audit"], { cwd: restored, env }).status, 1)
    db = new DatabaseSync(join(restored, "danube.db"))
    db.prepare("UPDATE access_events SET body=? WHERE seq=?").run(row.body, row.seq)
  }
  const decisionEvent = db
    .prepare("SELECT * FROM access_events WHERE grant_id=? AND revision=?")
    .get(retryId, receipt.revision)
  db.prepare("DELETE FROM access_events WHERE seq=?").run(decisionEvent.seq)
  db.close()
  cli(["access", "service", "collector"], 2)
  assert.equal(spawnSync(controller, ["audit"], { cwd: restored, env }).status, 1)
  db = new DatabaseSync(join(restored, "danube.db"))
  db.prepare("INSERT INTO access_events(seq,run,grant_id,revision,body) VALUES(?,?,?,?,?)").run(
    decisionEvent.seq,
    delegated,
    retryId,
    receipt.revision,
    decisionEvent.body,
  )
  db.close()
  assert.equal(spawnSync(controller, ["audit"], { cwd: restored, env }).status, 0)
  db = new DatabaseSync(join(restored, "danube.db"))
  assert.deepEqual(
    db
      .prepare("SELECT body FROM access_events WHERE run=? ORDER BY seq")
      .all(run)
      .map((r) => JSON.parse(r.body)),
    events,
  )
  const early = db
    .prepare(
      "SELECT seq,revision,body FROM access_events WHERE grant_id=? AND json_extract(body,'$.action')='logs' ORDER BY seq LIMIT 1",
    )
    .get(logs.grants[0].id)
  db.prepare("UPDATE access_events SET revision=1,body=json_set(body,'$.revision',1) WHERE seq=?").run(
    early.seq,
  )
  db.close()
  assert.equal(spawnSync(controller, ["audit"], { cwd: restored, env }).status, 1)
  db = new DatabaseSync(join(restored, "danube.db"))
  db.prepare("UPDATE access_events SET revision=?,body=? WHERE seq=?").run(
    early.revision,
    early.body,
    early.seq,
  )
  db.prepare(
    "UPDATE access_events SET body=json_set(body,'$.permission.rule','substitution') WHERE grant_id=?",
  ).run(permission.id)
  db.close()
  assert.equal(spawnSync(controller, ["audit"], { cwd: restored, env }).status, 1)
  console.log(
    "Passed: scoped reads, team-owned service rotation, signed local and organization validation retries, claim and roster revocation, pause, activation, audit, restart, backup and tampered history refusal",
  )
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
