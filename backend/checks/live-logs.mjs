import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import * as native from "./native.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const cwd = mkdtempSync(join(tmpdir(), "danube-live-logs-"))
const state = join(cwd, "state")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const env = {
  HOME: cwd,
  TMPDIR: cwd,
  PATH: "/usr/bin",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  DANUBE_LOCAL_BUDGET: "live-build",
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"))
  env[name] = process.env[name]
}
const cli = (...args) =>
  execFileSync(bin, args, { cwd, env, encoding: "utf8", stdio: "pipe", timeout: 15000 })
const job = (script, options = "") => {
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"verbose", label:"Verbose", stdout:ci.log_only(), ${options} script:r#"${script}"# }
    plan.stages.push(ci.Stage { label:"Build",tasks:[task] })
}`,
  )
  return JSON.parse(cli("check", "--enqueue")).run
}
const children = new Set()
const start = (...args) => {
  const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: 30000 })
  children.add(child)
  let error = ""
  child.stderr.on("data", (chunk) => (error += chunk))
  const rows = [],
    arrivals = []
  const lines = createInterface({ input: child.stdout })
  lines.on("line", (line) => {
    rows.push(line)
    arrivals.push(performance.now())
  })
  const done = once(child, "close").then(([code]) => {
    children.delete(child)
    return { code, error }
  })
  return { rows, done, child, arrivals }
}
const success = async (p) => {
  const { code, error } = await p.done
  assert.equal(code, 0, error)
}
let server, run
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  mkdirSync(state, { mode: 0o700 })
  execFileSync(controller, ["bootstrap"], { cwd: state, env })
  server = spawn(controller, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  const [base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  const { worker, viewer } = JSON.parse(readFileSync(join(state, ".connection.json")))
  const target = async (attempt, secret, code) => {
    const r = await fetch(`${base}/logs/${attempt}/follow`, {
      headers: { authorization: `Bearer ${secret}` },
    })
    assert.equal(r.status, code)
    if (code === 200) {
      assert.equal(r.headers.get("cache-control"), "no-store")
      return r.json()
    }
    await r.body.cancel()
  }
  const launch = async () => {
    const supervisor = start("supervise", "--once")
    const id = await native.wait(() => native.byRun(run).find(native.started))
    const {
      assignment: { attempt },
    } = native.request(id)
    const file = join(env.DANUBE_NATIVE_DIR, "attempts", id, "preview")
    return { id, attempt, supervisor, file }
  }
  run = job(String.raw`printf 'one\r\n\n\316'
printf 'warning\n' >&2
sleep 1
printf '\273\n'
awk 'BEGIN { for (i=1;i<=2000;i++) printf "%063d\n",i }'
sleep 2
printf 'last'`)
  const { id, attempt, supervisor, file } = await launch()
  const active = await target(attempt, worker, 200)
  assert.equal(active.run, run)
  assert.equal(active.committed, false)
  assert.equal(active.container, id)
  await target(attempt, viewer, 401)
  await target("unknown", worker, 404)
  const follow = (...options) => start("logs", attempt, "--follow", ...options)
  const first = follow("--cursors")
  const records = (p) => p.rows.map((line) => JSON.parse(line))
  const resume = (id, cursor) =>
    cli("logs", id, "--follow", "--after", cursor)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
  const refuse = (id, cursor, pattern = /Invalid attempt log cursor/) => {
    assert.throws(
      () => resume(id, cursor),
      (err) => {
        assert.equal(err.status, 2)
        assert.equal(err.stdout, "")
        assert.match(err.stderr, pattern)
        return true
      },
    )
  }
  await native.wait(() => first.rows.length >= 3 || first.child.exitCode !== null)
  assert.equal(native.state(id), "running", "expected output before command completion")
  const initial = records(first)
    .slice(0, 3)
    .sort((a, b) => b.record.stream.localeCompare(a.record.stream))
  assert.deepEqual(
    initial.map((v) => v.record.text),
    ["one", "", "warning"],
  )
  assert.deepEqual(
    initial.map((v) => v.record.id),
    ["stdout-1", "stdout-2", "stderr-1"],
  )
  assert.ok(initial.every((v) => v.state === "provisional" && v.attempt === attempt && v.run === run))
  assert.ok(existsSync(file))
  assert.throws(() => cli("logs", attempt))
  const prefix = records(first).slice(0, 3)
  const cursor = prefix.at(-1).cursor
  assert.ok(prefix.every((row) => row.cursor && row.cursor.length <= 204))
  const continuation = follow("--after", cursor)
  const resumed = follow()
  await native.wait(() => resumed.rows.length >= 2004 || resumed.child.exitCode !== null)
  assert.equal(native.state(id), "running")
  assert.equal(records(resumed).find((v) => v.record?.id === "stdout-3").record.text, "λ")
  await Promise.all([success(supervisor), success(first), success(resumed), success(continuation)])
  assert.deepEqual(native.byRun(run), [])
  const check = (events) => {
    assert.deepEqual(events.at(-1), { run, job: "verbose", attempt, state: "committed" })
    assert.equal(events.length, 2006)
    const output = events.slice(0, -1).map((v) => v.record)
    assert.equal(new Set(output.map((v) => v.id)).size, 2005)
    assert.deepEqual(
      output.filter((v) => v.stream === "stderr").map((v) => v.text),
      ["warning"],
    )
    const lines = output.filter((v) => v.stream === "stdout")
    assert.equal(lines.at(-1).text, "last")
    assert.equal(lines[2002].text, "2000".padStart(63, "0"))
    assert.equal(lines.map((v) => v.text + "\n").join("") + "warning\n", cli("logs", attempt))
  }
  for (const p of [first, resumed]) check(records(p))
  assert.ok(records(resumed).every((e) => !("cursor" in e)))
  const rest = records(continuation)
  check([...prefix, ...rest])
  assert.equal(rest[0].state, "provisional")
  assert.ok(rest.slice(0, -1).every((e) => e.cursor))
  const after = resume(attempt, cursor)
  assert.ok(after.slice(0, -1).every((e) => e.state === "accepted" && e.cursor))
  check([...prefix, ...after])
  assert.deepEqual(resume(attempt, after.at(-2).cursor), [after.at(-1)])
  assert.deepEqual(resume(attempt, after[1750].cursor), after.slice(1751))
  for (const invalid of ["", "0".repeat(205), `${cursor}.`, cursor.slice(1), cursor.replace(".2.", ".1.")])
    refuse(attempt, invalid)
  assert.deepEqual(await target(attempt, worker, 200), { run, job: "verbose", attempt, committed: true })
  check(
    cli("logs", attempt, "--follow")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  )
  run = job(String.raw`printf 'early\n'; sleep 1; printf '\377'`)
  const bad = await launch()
  const invalid = start("logs", bad.attempt, "--follow", "--cursors")
  await Promise.all([success(bad.supervisor), success(invalid)])
  const rejected = records(invalid)
  assert.deepEqual(
    rejected.map((v) => v.state),
    ["provisional", "reset", "accepted", "committed"],
  )
  assert.match(rejected[2].record.text, /Invalid command output/)
  assert.deepEqual(resume(bad.attempt, rejected[0].cursor), rejected.slice(1))
  assert.deepEqual(resume(bad.attempt, rejected[2].cursor), rejected.slice(3))
  refuse(bad.attempt, cursor)
  refuse(attempt, rejected[2].cursor)
  assert.equal(JSON.parse(cli("status", run)).conclusion, "failed")
  run = job('echo payload > "$DANUBE_ARTIFACT"; echo ok; sleep 1', 'artifact:"file",')
  const product = await launch()
  await target(product.attempt, worker, 404)
  await success(product.supervisor)
  assert.equal(cli("logs", product.attempt), "ok\n")
  assert.deepEqual(native.byRun(run), [])
  run = job("echo before; sleep 2; echo after")
  const cancelled = await launch()
  const interrupted = start("logs", cancelled.attempt, "--follow")
  await native.wait(() => interrupted.rows.length)
  cli("cancel", run)
  assert.equal((await interrupted.done).code, 2)
  assert.deepEqual(
    records(interrupted).map((e) => e.record.text),
    ["before"],
  )
  await success(cancelled.supervisor)
  assert.equal(JSON.parse(cli("status", run)).conclusion, "cancelled")
  assert.deepEqual(native.byRun(run), [])
  run = job(String.raw`echo before; sleep 1; awk 'BEGIN { for (i=0;i<2048;i++) printf "%063d\n",i }'`)
  const excess = await launch()
  const overflow = start("logs", excess.attempt, "--follow")
  await Promise.all([success(overflow), success(excess.supervisor)])
  assert.equal(JSON.parse(cli("status", run)).conclusion, "failed")
  const replaced = records(overflow)
  assert.equal(replaced[0].state, "provisional")
  assert.deepEqual(
    replaced.slice(-3).map((e) => e.state),
    ["reset", "accepted", "committed"],
  )
  assert.match(replaced.at(-2).record.text, /exceeded worker limits/)
  assert.deepEqual(native.byRun(run), [])
  // Produce 50 lines per 100 ms delay. A stalled CLI must not block
  // collection or prevent a second reader from keeping up.
  run = job(String.raw`i=0
while [ "$i" -lt 40 ]; do
  awk -v n="$i" 'BEGIN { for (i=1;i<=50;i++) printf "%063d\n", n*50+i }'
  sleep 0.1
  i=$((i+1))
done
sleep 1`)
  const busy = await launch()
  const blocked = start("logs", busy.attempt, "--follow")
  blocked.child.stdout.pause()
  const fast = start("logs", busy.attempt, "--follow")
  await native.wait(() => fast.rows.length >= 2000 || fast.child.exitCode !== null)
  assert.equal(native.state(busy.id), "running")
  await Promise.all([success(fast), success(busy.supervisor)])
  assert.deepEqual(native.byRun(run), [])
  blocked.child.stdout.resume()
  await success(blocked)
  for (const p of [fast, blocked]) {
    const events = records(p)
    assert.equal(events.length, 2001)
    assert.equal(events.at(-1).state, "committed")
    for (let i = 0; i < 2000; i++) {
      assert.equal(events[i].record.id, `stdout-${i + 1}`)
      assert.equal(events[i].record.text, String(i + 1).padStart(63, "0"))
    }
  }
  assert.ok(
    records(fast)
      .slice(0, 2000)
      .every((v) => v.state === "provisional"),
  )
  const gaps = fast.arrivals.slice(1, 2000).map((at, i) => at - fast.arrivals[i])
  console.log(
    JSON.stringify({
      exercise: "live-command",
      lines: 2000,
      firstToLastMs: Math.round(fast.arrivals[1999] - fast.arrivals[0]),
      maxGapMs: Math.ceil(Math.max(...gaps)),
    }),
  )
  // A disconnected collector leaves the original unit running. Corruption
  // of the preview must not interfere with later sealed collection.
  run = job("echo original; sleep 2; echo done")
  const lost = await launch()
  await native.wait(() => existsSync(lost.file))
  const binding = await target(lost.attempt, worker, 200)
  const disconnected = start("logs", lost.attempt, "--follow", "--cursors")
  await native.wait(() => disconnected.rows.length)
  const saved = records(disconnected)[0].cursor
  assert.ok(disconnected.child.kill("SIGKILL"))
  await disconnected.done
  lost.supervisor.child.kill("SIGKILL")
  await lost.supervisor.done
  const exit = once(server, "exit")
  server.kill("SIGKILL")
  await exit
  delete env.DANUBE_PORT
  const original = readFileSync(lost.file, "utf8")
  writeFileSync(lost.file, original.replace("original", "changed"))
  assert.throws(() => cli("logs", lost.attempt, "--follow"), /Invalid provisional output/)
  const changed = original.slice(65).replace("original", "changed")
  const checksum = createHash("sha256")
    .update(`danube-native-preview-v1:${binding.launch}:${changed}`)
    .digest("hex")
  writeFileSync(lost.file, `${checksum}\n${changed}`)
  refuse(lost.attempt, saved, /prefix differs/)
  writeFileSync(lost.file, original)
  delete env.DANUBE_LOCAL_BUDGET
  const restarted = start("logs", lost.attempt, "--follow")
  const continued = start("logs", lost.attempt, "--follow", "--after", saved)
  await native.wait(() => restarted.rows.length || restarted.child.exitCode !== null)
  assert.equal(records(restarted)[0].state, "provisional")
  await Promise.all([success(start("supervise", "--once")), success(restarted), success(continued)])
  assert.deepEqual(
    records(continued).map((e) => e.record?.text),
    ["done", undefined],
  )
  assert.equal(records(continued).at(-1).state, "committed")
  assert.equal(records(restarted).at(-1).state, "committed")
  assert.equal(cli("logs", lost.attempt), "original\ndone\n")
  assert.deepEqual(native.byRun(run), [])
  console.log(
    "Passed: provisional direct build output, split UTF-8, concurrent readers, sealed replay, corruption, replacement and artifact exclusion",
  )
} finally {
  for (const child of children) child.kill("SIGKILL")
  if (server && server.exitCode === null) server.kill("SIGKILL")
  if (run) native.erase(...native.byRun(run))
  rmSync(cwd, { recursive: true, force: true })
}
