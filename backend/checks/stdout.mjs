import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import * as native from "./native.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const cwd = mkdtempSync(join(tmpdir(), "danube-stdout-"))
const state = join(cwd, "state")
const controller = join(root, "danube-controller")
const env = {
  HOME: cwd,
  TMPDIR: cwd,
  PATH: "/usr/bin",
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  DANUBE_LOCAL_BUDGET: "build",
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"))
  env[name] = process.env[name]
}
const call = (exe, args, dir) =>
  execFileSync(exe, args, { cwd: dir, env, timeout: 60000, encoding: "utf8", stdio: "pipe" })
const cli = (...args) => call(join(root, "danube"), args, cwd)
const json = (...args) => JSON.parse(cli(...args))
const ctl = (...args) => call(controller, args, env.DANUBE_STATE)
const hash = (s) => createHash("sha256").update(s).digest("hex")
const emit = (n) => `awk 'BEGIN { for (i=1;i<=${n};i++) printf "line-%04d %053d\\n",i,i }'`
const text = Array.from(
  { length: 2048 },
  (_, i) => `line-${String(i + 1).padStart(4, "0")} ${String(i + 1).padStart(53, "0")}\n`,
).join("")
const pipeline = join(cwd, "danube/pipelines/check.blood")
const plan = (body) =>
  writeFileSync(
    pipeline,
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"verbose", label:"Verbose", stdout:ci.log_only(), script:r#"${emit(2048)}"# }
    plan.stages.push(ci.Stage { label:"Build",tasks:[task.clone()] })
    ${body}
}`,
  )
let run, server
async function stop() {
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill("SIGKILL")
    await once(server, "exit")
  }
  delete env.DANUBE_PORT
}
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  for (const body of [
    "let _ = ci.value(mut plan,ci.stdout(task))?",
    `let child = ci.Task { id:"read",label:"Read",dependencies:["verbose"],script:"true" }
    plan.stages.push(ci.Stage { label:"Read",tasks:[child] })`,
  ]) {
    plan(body)
    assert.throws(() => cli("check", "--enqueue"), /plan|proposal|evaluat/i)
    assert.ok(!existsSync(join(state, "danube.db")))
  }
  plan("")
  assert.equal(cli("check"), text)
  delete env.DANUBE_LOCAL_BUDGET
  run = json("check", "--enqueue").run
  cli("supervise", "--once")
  const limited = json("status", run)
  assert.equal(limited.conclusion, "failed")
  assert.match(cli("logs", limited.jobs[0].attempt), /exceeded 2048 bytes/)
  env.DANUBE_LOCAL_BUDGET = "build"
  plan(`let mixed = ci.Task { id:"mixed",label:"Both",stdout:ci.log_only(),script:r#"${emit(1024)}
${emit(1056)} >&2"# }
    let typed = ci.Task { id:"typed",label:"Value",script:r#"${emit(33)}"# }
    let long = ci.Task { id:"long",label:"Long",stdout:ci.log_only(),script:r#"awk 'BEGIN {printf "%02049d",1}'"# }
    let over = ci.Task { id:"over",label:"Over",stdout:ci.log_only(),script:r#"${emit(2048)}
echo x"# }
    let total = ci.Task { id:"total",label:"Total",stdout:ci.log_only(),script:r#"${emit(1024)}
${emit(1056)} >&2
printf x >&2"# }
    let binary = ci.Task { id:"binary",label:"Binary",stdout:ci.log_only(),artifact:"file",
        script:r#"echo artifact > "$DANUBE_ARTIFACT"
printf '\\000'"# }
    let invalid = ci.Task { id:"invalid",label:"Invalid UTF-8",stdout:ci.log_only(),
        script:r#"${emit(32)}
printf '\\377'"# }
    let lines = ci.Task { id:"lines",label:"Lines",stdout:ci.log_only(),
        script:r#"awk 'BEGIN { for (i=1;i<=2049;i++) print "x" }'"# }
    plan.stages.push(ci.Stage { label:"Limits",tasks:[mixed,typed,long,over,total,binary,invalid,lines] })`)
  run = json("check", "--enqueue").run
  cli("supervise", "--once")
  const status = json("status", run)
  assert.equal(status.conclusion, "failed")
  assert.doesNotMatch(JSON.stringify(status), /line-2048/)
  const [verbose, mixed, typed, long, over, total, binary, invalid, lines] = status.jobs
  const attempt = verbose.attempt
  const logs = (job) => cli("logs", job.attempt)
  assert.equal(logs(verbose), text)
  assert.equal(logs(mixed), text.slice(0, 65536) + text.slice(0, 67584))
  assert.match(logs(typed), /exceeded 2048 bytes/)
  assert.match(logs(long), /Invalid command stdout/)
  assert.match(logs(over), /stdout exceeded 131072 bytes/)
  assert.match(logs(total), /Combined command output exceeded 133120 bytes/)
  assert.match(logs(lines), /at most 2048 lines/)
  for (const job of [binary, invalid]) {
    assert.equal(job.artifact, undefined)
    assert.equal(logs(job), "Invalid command output: expected UTF-8 without NUL\n")
  }
  const stored = `danube-stdout-v1 ${run} verbose ${attempt}\n${text}`
  const file = join(state, "objects", hash(stored))
  assert.equal(readFileSync(file, "utf8"), stored)
  const db = new DatabaseSync(join(state, "danube.db"))
  try {
    const graph = db.prepare("SELECT graph FROM runs WHERE id=?").get(run).graph
    const [{ report }] = JSON.parse(graph).stages[0].jobs
    assert.equal(report.stdout, "")
    assert.equal(report.stdout_log, hash(stored))
    assert.ok(!graph.includes("line-2048"))
    const page = (...flags) => json("logs", "--page", run, "mixed", mixed.attempt, ...flags)
    const mixedReport = JSON.parse(graph).stages[1].jobs[0].report
    const replace = db.prepare("UPDATE runs SET graph=? WHERE id=?")
    for (const wrong of [report.stdout_log, mixedReport.stderr_log]) {
      replace.run(graph.replace(mixedReport.stdout_log, wrong), run)
      try {
        assert.throws(() => page("--stream", "stdout"))
        assert.throws(() => page("--stream", "stderr"))
      } finally {
        replace.run(graph, run)
      }
    }
    const mixedFile = join(state, "objects", mixedReport.stdout_log)
    const original = readFileSync(mixedFile)
    writeFileSync(mixedFile, original.subarray(1))
    try {
      assert.throws(() => page("--stream", "stdout"))
      assert.equal(page("--stream", "stderr").records.at(-1).id, "stderr-1056")
    } finally {
      writeFileSync(mixedFile, original)
    }
    const around = page("--around", "stdout-1024")
    assert.equal(around.records[24].id, "stdout-1024")
    assert.equal(around.records[25].id, "stderr-1")
  } finally {
    db.close()
  }
  server = spawn(controller, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  const [base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  const grant = json("access", "issue", "reader", run, "verbose", "60", "--logs")
  const get = async (id, code) => {
    const r = await fetch(`${base}/job/logs/${id}`, {
      headers: { authorization: `Bearer ${grant.secret}` },
    })
    assert.equal(r.status, code)
    if (code === 200) return r.json()
    await r.body.cancel()
  }
  const data = await get(attempt, 200)
  assert.equal(data.stdout, text)
  assert.equal(data.stdout_log, undefined)
  await get(mixed.attempt, 404)
  const edit = new DatabaseSync(join(state, "danube.db"))
  try {
    const original = edit.prepare("SELECT graph FROM runs WHERE id=?").get(run).graph
    const replacement = stored.slice(0, -2) + "x\n"
    writeFileSync(join(state, "objects", hash(replacement)), replacement)
    const update = edit.prepare("UPDATE runs SET graph=? WHERE id=?")
    update.run(original.replace(hash(stored), hash(replacement)), run)
    try {
      await get(attempt, 503)
      assert.throws(() => cli("logs", attempt))
    } finally {
      update.run(original, run)
    }
    assert.equal((await get(attempt, 200)).stdout, text)
  } finally {
    edit.close()
  }
  const args = ["logs", "--search", run, "line-20", "--job", "verbose", "--stream", "stdout"]
  const first = json(...args)
  assert.equal(first.hits[0].line, 2000)
  assert.equal(json(...args, "--after", first.after).hits[0].line, 2016)
  assert.equal(cli("logs", attempt, "--tail", "2"), text.slice(-128))
  writeFileSync(file, stored.slice(0, -1))
  await get(attempt, 503)
  assert.throws(() => json(...args))
  assert.throws(() => cli("logs", attempt, "--tail", "1"))
  assert.equal(json("status", run).conclusion, "failed")
  await stop()
  const archive = join(cwd, "backup")
  assert.throws(() => ctl("backup", archive), /invalid diagnostic/)
  writeFileSync(file, stored)
  const digest = ctl("backup", archive).trim()
  env.DANUBE_STATE = join(cwd, "restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  ctl("restore", archive, digest)
  ctl("audit")
  assert.equal(logs(verbose), text)
  assert.deepEqual(json(...args), first)
  console.log(
    "Passed: opt-in 128 KiB stdout, shared limits, value refusal, scoped logs, stream integrity and restore",
  )
} finally {
  await stop()
  if (run) native.erase(...native.byRun(run))
  rmSync(cwd, { recursive: true, force: true })
}
