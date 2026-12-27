import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import * as native from "./native.mjs"

const mib = 1024 * 1024
const hash = (data) => createHash("sha256").update(data).digest("hex")
const line = (n) => `line-${String(n).padStart(5, "0")} ${String(n).padStart(52, "0")}\n`
const text = Array.from({ length: 16384 }, (_, i) => line(i + 1)).join("")
const controls = `${"\x01".repeat(63)}\n`.repeat(16384)
const emit = String.raw`awk 'BEGIN { for (i=1;i<=16384;i++) printf "line-%05d %052d\n",i,i }'`
const noisy = String.raw`awk 'BEGIN { for (i=1;i<=16384;i++) printf "%063d\n",i }' | tr '0-9' '\001'`
const lines = (n) => `awk 'BEGIN { for (i=1;i<=${n};i++) print "x" }'`
const pipeline = `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let verbose = ci.Task { id:"verbose",label:"Verbose",stdout:ci.log_only(),script:r#"${emit}"# }
    let pack = ci.Task { id:"pack",label:"Pack",artifact:"data",stdout:ci.log_only(),script:r#"${noisy}
head -c 1048576 /dev/zero > "$DANUBE_ARTIFACT""# }
    let warnings = ci.Task { id:"warnings",label:"Warnings",script:r#"${emit} >&2
printf '%02047d\\n' 0"# }
    let short = ci.Task { id:"short",label:"Short lines",stdout:ci.log_only(),script:r#"${lines(2049)}"# }
    let over = ci.Task { id:"over",label:"Over",stdout:ci.log_only(),script:r#"${emit}
printf x"# }
    let combined = ci.Task { id:"combined",label:"Combined",stdout:ci.log_only(),script:r#"${emit}
${lines(1025)} >&2"# }
    let excess = ci.Task { id:"excess",label:"Too many lines",stdout:ci.log_only(),artifact:"file",
        script:r#"${lines(16385)}
echo hidden > "$DANUBE_ARTIFACT""# }
    let typed = ci.Task { id:"typed",label:"Value",script:r#"${lines(1025)}"# }
    plan.stages.push(ci.Stage { label:"Build",tasks:[verbose,pack,warnings,short,over,combined,excess,typed] })
}`

// Use the same pipeline on a direct worker and a signed worker-initiated link.
// The product pushes an escaped collection response past seven MiB.
export async function bulkLogs(home, driver, remember) {
  const cwd = join(home, "verbose")
  const env = { ...driver }
  const backend = env.DANUBE_BACKEND
  const controller = join(backend, "danube-controller")
  const state = env.DANUBE_STATE
  const linked = Boolean(env.DANUBE_LINK_DIR)
  const options = { env, timeout: 90000, maxBuffer: 16 * mib, stdio: "pipe", encoding: "utf8" }
  const cli = (...args) => execFileSync(join(backend, "danube"), args, { ...options, cwd })
  const json = (...args) => JSON.parse(cli(...args))
  const ctl = (...args) => execFileSync(controller, args, { ...options, cwd: env.DANUBE_STATE })
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  writeFileSync(join(cwd, "danube/pipelines/check.blood"), pipeline)
  const { run } = json("check", "--enqueue")
  remember(run)
  cli("supervise", "--once")
  const status = json("status", run)
  const [verbose, pack, warnings, short, over, combined, excess, typed] = status.jobs
  const attempt = verbose.attempt
  const log = (job, ...flags) => cli("logs", job.attempt, ...flags)
  assert.equal(log(verbose, "--tail", "1"), line(16384))
  assert.equal(log(verbose), text)
  assert.equal(log(pack), controls)
  assert.deepEqual(pack.artifact, { bytes: mib, digest: hash(Buffer.alloc(mib)) })
  assert.equal(log(warnings), `${"0".repeat(2047)}\n${text}`)
  assert.equal(log(short), "x\n".repeat(2049))
  assert.match(log(over), /stdout exceeded 1048576 bytes/)
  assert.match(log(combined), /Combined command output exceeded 1050624 bytes/)
  assert.match(log(excess), /at most 16384 lines/)
  assert.equal(excess.artifact, undefined)
  assert.match(log(typed), /exceeded 2048 bytes/)
  assert.deepEqual(native.byRun(run), [])
  const db = new DatabaseSync(join(state, "danube.db"))
  const graph = JSON.parse(db.prepare("SELECT graph FROM runs WHERE id=?").get(run).graph)
  db.close()
  for (const [i, job] of graph.stages[0].jobs.entries()) {
    assert.equal(job.report.bulk_logs, i < 4 ? true : undefined)
    if (linked) assert.match(job.report.signature, /BEGIN SSH SIGNATURE/)
  }
  const stored = `danube-stdout-v1 ${run} verbose ${attempt}\n${text}`
  const file = join(state, "objects", hash(stored))
  assert.equal(readFileSync(file, "utf8"), stored)
  const page = (...flags) => json("logs", "--page", run, "verbose", attempt, ...flags)
  const search = (...flags) => json("logs", "--search", run, "line-163", "--job", "verbose", ...flags)
  const around = page("--around", "stdout-16000")
  assert.equal(around.records[24].text, line(16000).trimEnd())
  assert.equal(page("--after", around.next).records[0].id, "stdout-16026")
  const first = search()
  assert.equal(first.hits[0].line, 16300)
  assert.equal(search("--after", first.after).hits[0].line, 16316)
  const serve = ["serve"]
  if (process.env.DANUBE_TEST_VIEWER === "1") {
    serve.push(process.env.DANUBE_TEST_BUNDLE ? join(backend, "web") : resolve(backend, "../web/dist/local"))
  }
  const server = spawn(controller, serve, { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  try {
    await once(createInterface({ input: server.stdout }), "line", { signal: AbortSignal.timeout(10000) })
    env.DANUBE_PORT = "auto"
    assert.equal(log(pack), controls)
    assert.equal(log(pack, "--tail", "16384"), controls)
    assert.deepEqual(page("--around", "stdout-16000").records, around.records)
    assert.deepEqual(search(), first)
    assert.deepEqual(json("diagnose", run, "warnings").attempts[0].lines, { stdout: 1, stderr: 16384 })
    const records = log(verbose, "--follow", "--cursors").trim().split("\n")
    const cursor = JSON.parse(records[16382]).cursor
    const resumed = log(verbose, "--follow", "--after", cursor).trim().split("\n")
    assert.deepEqual(resumed, records.slice(16383))
    assert.equal(JSON.parse(resumed[0]).record.id, "stdout-16384")
    assert.equal(JSON.parse(resumed[1]).state, "committed")
    if (serve.length > 1) {
      const { inspectBulkLogs } = await import("../../web/checks/bulk-logs.mjs")
      await inspectBulkLogs(cli("view", run).trim(), attempt)
    }
    writeFileSync(file, `X${stored.slice(1)}`)
    assert.throws(() => log(verbose, "--tail", "1"))
    assert.throws(() => page("--around", "stdout-16000"))
    assert.throws(() => search())
  } finally {
    delete env.DANUBE_PORT
    if (server.kill("SIGKILL")) await once(server, "exit")
  }
  assert.throws(() => ctl("audit"), /invalid diagnostic/)
  writeFileSync(file, stored)
  const archive = join(home, "backup")
  const digest = ctl("backup", archive).trim()
  env.DANUBE_STATE = join(home, "restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  ctl("restore", archive, digest)
  ctl("audit")
  assert.equal(log(verbose), text)
  assert.equal(log(pack), controls)
  assert.deepEqual(search(), first)
  assert.deepEqual(page("--around", "stdout-16000"), around)
  console.log({ run, linked, bytes: text.length, lines: 16384, restored: true })
}

if (import.meta.main) {
  const home = mkdtempSync(join(tmpdir(), "danube-bulk-logs-"))
  const backend = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
  const env = {
    HOME: home,
    TMPDIR: home,
    PATH: "/usr/bin",
    DANUBE_STATE: join(home, "state"),
    DANUBE_BACKEND: backend,
    DANUBE_EVALUATOR: join(backend, "danube-evaluate"),
    DANUBE_LOCAL_BUDGET: "bulk-build",
  }
  for (const key of ["DANUBE_BLOOD_DIR", "DANUBE_NATIVE_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB"]) {
    env[key] = process.env[key]
  }
  let run
  try {
    await bulkLogs(home, env, (id) => (run = id))
  } finally {
    if (run) for (const id of native.byRun(run)) native.erase(id)
    rmSync(home, { recursive: true, force: true })
  }
}
