// Real activated validator, typed JSON in Wasm and durable replay failure.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { frame, runView } from "../../web/src/contracts.ts"
import { apply, validate } from "../../web/src/feed.ts"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-matrix-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
const controller = join(root, "danube-controller")
const marker = join(state, "locks/current-local")
const env = {
  HOME: home,
  PATH: "/usr/bin",
  TMPDIR: home,
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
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
function commit(data) {
  writeFileSync(join(cwd, "matrix"), data)
  git("add", ".")
  git("commit", "-qm", "Matrix")
  return git("rev-parse", "HEAD")
}
function cli(args, code = 0, extra = {}) {
  const p = spawnSync(join(root, "danube"), args, {
    cwd,
    env: { ...env, ...extra },
    encoding: "utf8",
    timeout: 60000,
  })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr)
  return p
}
const json = (...args) => JSON.parse(cli(args).stdout)
const status = (id) => json("status", id)
const messages = (id) => json("logs", "--pipeline", id).records
const onceArgs = ["supervise", "--once"]
const commitPass = (command, config = env) =>
  JSON.parse(
    execFileSync(controller, ["stdio"], {
      input: JSON.stringify({ Commit: { 0: command } }),
      cwd: state,
      env: config,
      encoding: "utf8",
    }),
  )

// Both commands match the observed job, wait, source, revision and graph
// prefix. Only an independent pass distinguishes them from the real result.
function alternatives(id, run) {
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const { graph } = db.prepare("SELECT graph FROM runs WHERE id=?").get(id)
  const { command } = db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(id)
  db.close()
  const job = JSON.parse(graph).stages[0].jobs[0]
  const evidence = createHash("sha256").update(JSON.stringify(job)).digest("hex")
  const pass = { key: `expand-${id}-${run.revision}`, run: id, source: run.source, revision: run.revision }
  const proposal = {
    stages: JSON.parse(command).graph.stages,
    supervised: false,
    retained: false,
    cancelled: false,
  }
  const batch = { proposal, reads: ["discover"], waiting: null, evidence }
  return [
    { kind: "expand", ...pass, batch },
    { kind: "reject", ...pass, evidence, reason: "trapped" },
  ]
}
const supervise = (id, code) => {
  assert.ok(cli(onceArgs).stderr.includes(`Released: ${id} (exit ${code})`))
  assert.ok(!existsSync(marker))
}
let server
try {
  cpSync(join(import.meta.dirname, "matrix"), cwd, { recursive: true })
  git("init", "-q", "-b", "main")
  const base = commit("not JSON")
  const { activation } = json("activate", "verify", base, "main", "--input", "matrix")
  const first = json("poll", "verify").receipt.run
  // An evaluator mismatch is recoverable. Resume must use
  // the existing attempt even when the checkout has moved on.
  assert.match(cli(onceArgs, 2, { DANUBE_EVALUATOR: "/usr/bin/false" }).stderr, /Evaluator changed/)
  const waiting = status(first)
  assert.equal(waiting.waiting, "discover")
  assert.equal(waiting.revision, 4)
  assert.equal(readFileSync(marker, "utf8"), first)
  const [premature, wrong] = alternatives(first, waiting)
  const correct = { ...wrong, reason: "invalid_output" }
  assert.equal(commitPass(premature), "Conflict")
  assert.equal(commitPass(wrong), "Conflict")
  assert.equal(commitPass(correct, {}), "Conflict")
  assert.equal(commitPass(correct, { ...env, DANUBE_EVALUATOR: "/usr/bin/false" }), "Conflict")
  const stored = join(state, "objects", waiting.source)
  const snapshot = readFileSync(stored)
  const module = join(state, "objects", JSON.parse(snapshot).module)
  const wasm = readFileSync(module)
  for (const [path, original] of [
    [stored, snapshot],
    [module, wasm],
  ]) {
    writeFileSync(path, "damaged")
    assert.equal(commitPass(correct), "Conflict")
    writeFileSync(path, original)
  }
  assert.deepEqual(status(first), waiting)
  const cases = [
    [{ names: [], full: false }, "invalid_output"],
    [{ names: ["a"], full: "no" }, "invalid_output"],
    [{ names: ["a"], full: true, extra: true }, "invalid_output"],
    [{ names: Array(9).fill("a"), full: true }, "invalid_output"],
    [{ names: ["a", "a"], full: false }, "invalid_proposal"],
    [{ names: ["a", "../b"], full: false }, "invalid_proposal"],
    [{ names: ["api", "web"], full: true }, null],
  ].map(([data, reason]) => {
    const tip = commit(JSON.stringify(data))
    return [json("poll", "verify").receipt.run, tip, reason]
  })
  rmSync(join(cwd, "danube"), { recursive: true })
  rmSync(join(cwd, "matrix"))
  supervise(first, 1)
  const failed = status(first)
  assert.deepEqual(failed.jobs, waiting.jobs)
  assert.equal(failed.jobs[0].outcome, "succeeded")
  assert.equal(failed.conclusion, "failed")
  assert.deepEqual(failed.rejection, { after: "discover", reason: "invalid_output", input_revision: 4 })
  const diagnosis = json("diagnose", first)
  assert.equal(diagnosis.conclusion, "failed")
  assert.deepEqual(diagnosis.failures, [
    { job: "discover", attempt: failed.jobs[0].attempt, rejection: "invalid_output" },
  ])
  assert.deepEqual(diagnosis.decisions, [])
  assert.equal(json("diagnose", first, "discover").attempts[0].reason, undefined)
  assert.equal(failed.revision, 5)
  assert.equal(failed.waiting, null)
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const changes = db
    .prepare("SELECT command,payload FROM transitions WHERE run=? ORDER BY revision")
    .all(first)
  db.close()
  const command = JSON.parse(changes[4].command)
  assert.deepEqual(command, correct)
  assert.equal(commitPass(command, {}).Replayed[0].revision, 5)
  const delta = frame.parse(JSON.parse(changes[4].payload))
  const prior = frame.parse(JSON.parse(changes[3].payload))
  server = spawn(controller, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  const [url] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  const { worker } = JSON.parse(readFileSync(join(state, ".connection.json")))
  const headers = {
    authorization: `Bearer ${worker}`,
    "content-type": "application/json",
    connection: "close",
  }
  const view = runView.parse(await (await fetch(`${url}/runs/${first}`, { headers })).json())
  validate(view, { kind: "run", org: "local", run: first }, { organizations: [{ id: "local" }] })
  assert.equal(view.rejectedExpansion.operation, "discover")
  assert.equal(view.entities[0].conclusion, "failed")
  const before = { ...view, entities: prior.upsert, revision: prior.revision, cursor: prior.cursor }
  delete before.rejectedExpansion
  assert.deepEqual(apply(before, delta), view)
  for (const [body, expected] of [
    [command, 200],
    [{ ...command, reason: "trapped" }, 409],
    [{ ...command, key: "late" }, 409],
  ]) {
    const reply = await fetch(`${url}/commands`, { method: "POST", headers, body: JSON.stringify(body) })
    assert.equal(reply.status, expected)
    if (reply.ok) assert.equal((await reply.json()).revision, 5)
  }
  assert.deepEqual(status(first), failed)
  for (const [id, tip, reason] of cases) {
    if (!reason) {
      assert.match(cli(onceArgs, 2, { DANUBE_EVALUATOR: "/usr/bin/false" }).stderr, /Evaluator changed/)
      const before = status(id)
      assert.equal(before.revision, 4)
      for (const body of alternatives(id, before)) {
        const reply = await fetch(`${url}/commands`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        })
        assert.equal(reply.status, 409)
      }
      assert.deepEqual(status(id), before)
    }
    supervise(id, reason ? 1 : 0)
    const state = status(id)
    assert.equal(state.conclusion, reason ? "failed" : "succeeded")
    assert.equal(state.rejection?.reason, reason ?? undefined)
    assert.equal(state.jobs.length, reason ? 1 : 3)
    assert.ok(state.jobs.every((job) => job.outcome === "succeeded"))
    assert.equal(messages(id).length, reason ? 0 : 1)
    const verdict = JSON.parse(cli(["verdict", "verify", activation, tip], reason ? 1 : 0).stdout)
    assert.equal(verdict.state, state.conclusion)
    assert.equal(verdict.run, id)
  }
  const summaries = json("inbox").items
  assert.equal(summaries.length, cases.length)
  assert.deepEqual(summaries.at(-1).causes, [
    { job: "discover", attempt: waiting.jobs[0].attempt, rejection: "invalid_output" },
  ])
  const repeated = json("rerun", first, "--enqueue").run
  assert.equal(status(repeated).rejection, undefined)
  supervise(repeated, 1)
  assert.notEqual(status(repeated).jobs[0].attempt, waiting.jobs[0].attempt)
  assert.deepEqual(status(first), failed)
  // A later rejection can coexist with an earlier accepted expansion.
  // Keep the bound sibling and the first pass's messages across recovery.
  cpSync(join(import.meta.dirname, "matrix"), cwd, { recursive: true })
  const file = join(cwd, "danube/pipelines/check.blood")
  writeFileSync(
    file,
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results, ci.Logging } fails { ci.ReadError } {
    let task=ci.Task { id:"discover",label:"Discover",input:"matrix",script:r#"printf '%s' "$1""# }
    plan.stages.push(ci.Stage { label:"First",tasks:[task.clone()] })
    let mode=ci.value(mut plan,ci.stdout(task))?
    ci.log(mut plan,.Info,"test","Accepted",[])
    let child=ci.Task { id:"child",label:"Child",script:"echo ready" }
    let jobs: Vec<ci.Task>=[child.clone()]
    if mode=="trap" { jobs.push(ci.Task { id:"sibling",label:"Sibling",script:"sleep 2; echo done" }) }
    plan.stages.push(ci.Stage { label:"Next",tasks:jobs })
    let _=ci.value(mut plan,ci.stdout(child))?
    ci.log(mut plan,.Info,"test","Discarded",[])
    let late=ci.Task { id:"late",label:"Late",script:"exit 1" }
    if mode=="trap" { assert false }
    if mode=="file" { late.files=["private"] }
    if mode=="runtime" { late.runtime=.Some(.Python313Uv) }
    if mode=="changed" { plan.stages[0].tasks[0].script="exit 2" }
    plan.stages.push(ci.Stage { label:"Last",tasks:[late] })
}`,
  )
  const more = commit("file")
  json("activate", "changes", more, "main", "--input", "matrix")
  for (const [mode, reason] of [
    ["file", "input_denied"],
    ["runtime", "runtime_denied"],
    ["changed", "invalid_proposal"],
    ["trap", "trapped"],
  ]) {
    if (mode !== "file") commit(mode)
    const id = json("poll", "changes").receipt.run
    supervise(id, 1)
    const observed = status(id)
    assert.equal(observed.rejection.reason, reason)
    assert.equal(observed.rejection.after, "child")
    assert.deepEqual(
      observed.jobs.map((j) => j.outcome),
      mode === "trap" ? ["succeeded", "succeeded", "succeeded"] : ["succeeded", "succeeded"],
    )
    assert.deepEqual(
      messages(id).map((r) => r.message.text),
      ["Accepted"],
    )
    const snapshot = runView.parse(await (await fetch(`${url}/runs/${id}`, { headers })).json())
    assert.equal(snapshot.rejectedExpansion.inputRevision, observed.rejection.input_revision)
    if (mode === "trap") assert.ok(observed.revision > observed.rejection.input_revision + 1)
  }
  server.kill("SIGKILL")
  await once(server, "exit")
  delete env.DANUBE_PORT
  execFileSync(controller, ["audit"], { cwd: state, env })
  assert.deepEqual(status(first), failed)
  if (process.env.DANUBE_TEST_BUNDLE)
    console.log(JSON.stringify({ exercise: "matrix", activation, first, cases }))
  console.log(
    "Passed: typed matrix, independent controller replay, premature closure and false rejection refusal, evaluator recovery, browser convergence, exact Git verdicts and fresh rerun",
  )
} finally {
  if (server && server.exitCode === null && server.signalCode === null) server.kill("SIGKILL")
  rmSync(home, { recursive: true, force: true })
}
