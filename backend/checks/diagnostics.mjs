import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import * as native from "./native.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const cwd = mkdtempSync(join(tmpdir(), "danube-diagnostics-"))
const state = join(cwd, "state")
const env = {
  HOME: cwd,
  PATH: "/usr/bin",
  TMPDIR: cwd,
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  DANUBE_LOCAL_BUDGET: "build",
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
function call(exe, dir, args, code = 0) {
  const proc = spawnSync(exe, args, { cwd: dir, env, timeout: 60000, encoding: "utf8" })
  if (proc.error) throw proc.error
  assert.equal(proc.status, code, `${args.join(" ")}: ${proc.stderr}`)
  return code ? proc.stderr : proc.stdout
}
const cli = (...args) => call(bin, cwd, args)
let server, run
async function stop() {
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill("SIGKILL")
    await once(server, "exit")
  }
  delete env.DANUBE_PORT
}
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  const script = `awk 'BEGIN { for (i=1;i<=2048;i++) printf "line-%04d %053d\\n",i,i }' >&2`
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"verify",label:"Check",script:r#"echo hello
${script}
exit 9"# }
    let wide = ci.Task { id:"wide",label:"Long line",script:r#"awk 'BEGIN {printf "%02049d",1}' >&2"# }
    let overflow = ci.Task { id:"overflow",label:"Overflow",script:r#"${script}
echo x >&2"# }
    plan.stages.push(ci.Stage { label:"Check",tasks:[task,wide,overflow] })
}`,
  )
  run = JSON.parse(cli("check", "--enqueue")).run
  cli("supervise", "--once")
  const status = JSON.parse(cli("status", run))
  const [job, wide, overflow] = status.jobs
  const attempt = job.attempt
  const diagnosis = () => JSON.parse(cli("diagnose", run, "verify"))
  const initial = diagnosis()
  const summary = JSON.parse(cli("diagnose", run))
  assert.deepEqual(
    summary.failures.map((entry) => entry.job),
    ["verify", "wide", "overflow"],
  )
  assert.deepEqual(summary.recovered, [])
  assert.equal(initial.status.run, run)
  assert.equal(initial.status.job, "verify")
  assert.equal(initial.status.outcome, "failed")
  assert.equal(initial.archived, false)
  assert.deepEqual(initial.actions, [])
  assert.equal(initial.attempts[0].reason, "nonzero_exit")
  assert.equal(initial.attempts[0].exit_code, 9)
  assert.equal(initial.attempts[0].log_record, "stderr-1")
  assert.deepEqual(initial.attempts[0].lines, { stdout: 1, stderr: 2048 })
  assert.doesNotMatch(JSON.stringify(initial), /line-0001|hello|DANUBE|awk/)
  call(bin, cwd, ["diagnose", run, "unknown"], 2)
  call(bin, cwd, ["diagnose", run, "../verify"], 2)
  assert.equal(status.conclusion, "failed")
  assert.deepEqual(native.byRun(run), [])
  const line = (i) => `line-${String(i).padStart(4, "0")} ${String(i).padStart(53, "0")}\n`
  const text = Array.from({ length: 2048 }, (_, i) => line(i + 1)).join("")
  assert.equal(text.length, 131072)
  const foreground = call(bin, cwd, ["check", "verify"], 1)
  assert.ok(foreground.includes(text))
  assert.equal(foreground.match(/line-0001 /g)?.length, 1)
  assert.doesNotMatch(foreground, /danube-stderr-v1/)
  const object = `danube-stderr-v1 ${run} verify ${attempt}\n${text}`
  const file = join(state, "objects", createHash("sha256").update(object).digest("hex"))
  assert.equal(cli("logs", attempt, "--tail", "1"), line(2048))
  assert.equal(cli("logs", attempt, "--tail", "2048"), text)
  assert.equal(cli("logs", attempt, "--tail", "9999"), `hello\n${text}`)
  for (const n of ["-1", "0", "x"]) call(bin, cwd, ["logs", attempt, "--tail", n], 2)
  assert.equal(readFileSync(file, "utf8"), object)
  assert.match(cli("logs", wide.attempt), /Invalid command stderr/)
  assert.match(cli("logs", overflow.attempt), /exceeded 131072 bytes/)
  const search = ["logs", "--search", run, "line-20", "--job", "verify", "--stream", "stderr"]
  const first = JSON.parse(cli(...search))
  assert.equal(first.hits[0].line, 2000)
  const secondSearch = JSON.parse(cli(...search, "--after", first.after))
  assert.equal(secondSearch.hits[0].line, 2016)
  const searchQuery = { run, text: "line-20", job: "verify", stream: "stderr" }
  const searchInputs = JSON.stringify([{ job: "verify", attempt, stream: "stderr", text }])
  const oldSearch = (reader = "operator") => {
    const data = `danube-log-search-v1:${reader}:16:${JSON.stringify(searchQuery)}:${searchInputs}`
    return `16.${createHash("sha256").update(data).digest("hex")}`
  }
  assert.notEqual(oldSearch(), first.after)
  assert.deepEqual(JSON.parse(cli(...search, "--after", oldSearch())), secondSearch)
  const args = ["logs", "--page", run, "verify", attempt]
  const window = (...flags) => JSON.parse(cli(...args, ...flags))
  const head = window("--head")
  assert.equal(head.records.length, 50)
  assert.equal(head.records[0].id, "stdout-1")
  assert.equal(head.records.at(-1).id, "stderr-49")
  assert.equal(head.more, true)
  const second = window("--after", head.next)
  assert.equal(second.records[0].id, "stderr-50")
  // Match a reader that stopped after page one on the previous controller.
  const query = JSON.stringify({
    run,
    job: "verify",
    attempt,
    position: { kind: "tail" },
    service: "",
    text: "",
    stream: null,
  })
  const parts = JSON.stringify([
    { job: "verify", attempt, stream: "stdout", text: "hello\n" },
    { job: "verify", attempt, stream: "stderr", text },
  ])
  const legacy = (reader = "") => {
    const domain = reader ? `danube-job-output-v1:${reader}` : "danube-local-output-v1"
    return `50.${createHash("sha256").update(`${domain}:50:${query}:${parts}`).digest("hex")}`
  }
  assert.notEqual(legacy(), head.next)
  assert.deepEqual(window("--after", legacy()), { ...second, after: legacy() })
  call(bin, cwd, [...args, "--after", legacy(), "--stream", "stderr"], 2)
  assert.deepEqual(window("--before", "stderr-50"), head)
  const filtered = window("--stream", "stderr", "--text", "line-20")
  assert.equal(filtered.records[0].id, "stderr-2000")
  assert.equal(filtered.records.length, 49)
  const around = window("--around", "stderr-2000")
  assert.equal(around.records[24].id, "stderr-2000")
  for (const flags of [
    ["--stream", "stderr", "--after", head.next],
    ["--after", head.next, "--text", "line"],
    ["--head", "--before", "stderr-1"],
    ["--stream", "stderr", "--service", "db"],
    ["--after", "malformed"],
  ])
    call(bin, cwd, [...args, ...flags], 2)
  assert.doesNotMatch(JSON.stringify(status), /line-2048/)
  const fault = new DatabaseSync(join(state, "danube.db"))
  fault.exec(`CREATE TRIGGER refuse_read BEFORE INSERT ON access_events
    WHEN NEW.body LIKE '%"action":"diagnosis"%' AND NEW.body LIKE '%"client":"blocked"%'
    BEGIN SELECT RAISE(ABORT,'full'); END;`)
  fault.close()
  server = spawn(controller, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  const [base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  const { viewer, worker } = JSON.parse(readFileSync(join(state, ".connection.json")))
  env.DANUBE_PORT = "auto"
  assert.equal(cli("logs", attempt), `hello\n${text}`)
  const grant = JSON.parse(cli("access", "issue", "reader", run, "verify", "60", "--logs"))
  assert.deepEqual(diagnosis(), initial)
  assert.deepEqual(JSON.parse(cli("diagnose", run)), summary)
  for (const [route, expected] of [
    ["diagnose/verify", initial],
    ["diagnosis", summary],
  ]) {
    for (const secret of [viewer, grant.secret, worker]) {
      const res = await fetch(`${base}/runs/${run}/${route}`, {
        headers: { authorization: `Bearer ${secret}` },
      })
      assert.equal(res.headers.get("cache-control"), "no-store")
      assert.equal(res.status, secret === worker ? 200 : 401)
      if (secret === worker) assert.deepEqual(await res.json(), expected)
      else await res.body.cancel()
    }
  }
  assert.equal(cli("logs", attempt, "--tail", "2"), line(2047) + line(2048))
  const suffix = async (count, code, secret = worker) => {
    const r = await fetch(`${base}/logs/${attempt}/tail/${count}`, {
      headers: { authorization: `Bearer ${secret}` },
    })
    assert.equal(r.status, code)
    if (code !== 200) return r.body.cancel()
    assert.equal(r.headers.get("cache-control"), "no-store")
    return r.json()
  }
  assert.deepEqual(await suffix(1, 200), { attempt, lines: [line(2048).trimEnd()] })
  for (const count of ["00", "0", "01", "32769", "a"]) await suffix(count, 400)
  for (const secret of [viewer, grant.secret]) await suffix(1, 401, secret)
  const get = async (id, code, secret = grant.secret) => {
    const r = await fetch(`${base}/job/logs/${id}`, {
      headers: { authorization: `Bearer ${secret}` },
    })
    assert.equal(r.status, code)
    if (code === 200) return r.json()
    await r.body.cancel()
  }
  const record = await get(attempt, 200)
  assert.equal(record.stderr, text)
  assert.equal(record.stderr_log, undefined)
  await get(wide.attempt, 404)
  const page = async (fields, code = 200) => {
    const r = await fetch(`${base}/log-pages`, {
      method: "POST",
      headers: { authorization: `Bearer ${viewer}`, "content-type": "application/json" },
      body: JSON.stringify({ run, job: "verify", attempt, position: { kind: "tail" }, ...fields }),
    })
    assert.equal(r.status, code)
    if (code === 200) return r.json()
    await r.body.cancel()
  }
  const tail = await page({})
  assert.deepEqual(window(), tail)
  assert.deepEqual(window("--after", head.next), second)
  assert.deepEqual(window("--around", "stderr-2000"), around)
  assert.deepEqual(window("--stream", "stderr", "--text", "line-20"), filtered)
  assert.match(call(bin, cwd, [...args, "--after", tail.next], 2), /position unavailable/)
  assert.equal(tail.records.length, 50)
  assert.equal(tail.records.at(-1).id, "stderr-2048")
  const prior = await page({ position: { kind: "before", record: tail.records[0].id } })
  assert.deepEqual((await page({ position: { kind: "after", cursor: prior.next } })).records, tail.records)
  // Compare every continuation with its original stream address. The
  // unfiltered walk crosses from inline stdout to maximum sealed stderr.
  const expected = [
    { id: "stdout-1", stream: "stdout", text: "hello" },
    ...Array.from({ length: 2048 }, (_, i) => ({
      id: `stderr-${i + 1}`,
      stream: "stderr",
      text: line(i + 1).slice(0, -1),
    })),
  ]
  for (const text of ["", "line-0", "hello", "absent"]) {
    const records = expected.filter((r) => r.text.includes(text))
    let position = { kind: "head" }
    let offset = 0
    do {
      const current = await page({ text, position })
      assert.deepEqual(current.records, records.slice(offset, offset + 50))
      assert.equal(current.earlier, offset > 0)
      offset += current.records.length
      assert.equal(current.more, offset < records.length)
      position = { kind: "after", cursor: current.next }
    } while (offset < records.length)
    await page({ text, position }, 410)
  }
  await page({ text: "absent", position: { kind: "around", record: "stdout-1" } }, 410)
  const delegated = async (token, fields, code) => {
    const r = await fetch(`${base}/job/log-pages/${attempt}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ run, job: "verify", attempt, ...fields }),
    })
    assert.equal(r.status, code)
    assert.equal(r.headers.get("cache-control"), "no-store")
    if (code === 200) return r.json()
    await r.body.cancel()
  }
  const other = JSON.parse(cli("access", "issue", "second", run, "verify", "60", "--logs"))
  const grantedSearch = async (token, after, code) => {
    const res = await fetch(`${base}/job/search`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ ...searchQuery, after }),
    })
    assert.equal(res.status, code)
    if (code === 200) return res.json()
    await res.body.cancel()
  }
  const earlierSearch = oldSearch(grant.grants[0].id)
  const scopedSearch = await grantedSearch(grant.secret, undefined, 200)
  assert.notEqual(scopedSearch.after, earlierSearch)
  for (const cursor of [scopedSearch.after, earlierSearch]) {
    await grantedSearch(other.secret, cursor, 409)
    assert.deepEqual((await grantedSearch(grant.secret, cursor, 200)).hits, secondSearch.hits)
  }
  for (const cursor of [oldSearch(), first.after]) await grantedSearch(grant.secret, cursor, 409)
  const start = await delegated(grant.secret, { position: { kind: "head" } }, 200)
  assert.deepEqual(start.records, head.records)
  assert.notEqual(start.next, head.next)
  const more = { position: { kind: "after", cursor: start.next } }
  await delegated(other.secret, more, 410)
  await page(more, 410)
  await delegated(grant.secret, { position: { kind: "after", cursor: head.next } }, 410)
  const earlier = { position: { kind: "after", cursor: legacy(grant.grants[0].id) } }
  await delegated(other.secret, earlier, 410)
  await page(earlier, 410)
  await delegated(grant.secret, { position: { kind: "after", cursor: legacy() } }, 410)
  assert.deepEqual((await delegated(grant.secret, earlier, 200)).records, second.records)
  assert.deepEqual((await delegated(grant.secret, more, 200)).records, second.records)
  cli("access", "revoke", grant.grants[0].id)
  await delegated(grant.secret, more, 401)
  await grantedSearch(grant.secret, earlierSearch, 401)
  const triage = (...extra) => {
    const { secret } = JSON.parse(
      cli("access", "issue", "agent", run, "verify", "60", "--diagnosis", ...extra),
    )
    return async () => {
      const response = await fetch(`${base}/job/diagnosis`, {
        headers: { authorization: `Bearer ${secret}` },
      })
      assert.equal(response.status, 200)
      return response.json()
    }
  }
  const summaryOnly = triage()
  const withLogs = triage("--logs")
  const blocked = JSON.parse(cli("access", "issue", "blocked", run, "verify", "60", "--diagnosis"))
  const before = JSON.parse(cli("access", "history", run))
  const refused = await fetch(`${base}/job/diagnosis`, {
    headers: { authorization: `Bearer ${blocked.secret}` },
  })
  assert.equal(refused.status, 503)
  assert.equal(await refused.text(), "Service Unavailable\n")
  assert.deepEqual(JSON.parse(cli("access", "history", run)), before)
  const stripped = await summaryOnly()
  assert.equal(stripped.attempts[0].lines, undefined)
  assert.equal(stripped.attempts[0].log_record, undefined)
  assert.deepEqual((await withLogs()).attempts, initial.attempts)
  writeFileSync(file, object.replace("line-2048", "line-2049"))
  const damaged = diagnosis()
  assert.deepEqual(await summaryOnly(), stripped)
  assert.deepEqual((await withLogs()).attempts, damaged.attempts)
  assert.deepEqual(JSON.parse(cli("diagnose", run)), summary)
  assert.deepEqual(damaged.attempts[0].lines, { stdout: 1, stderr: null })
  assert.equal(damaged.attempts[0].log_record, undefined)
  assert.equal(damaged.attempts[0].reason, "nonzero_exit")
  await suffix(1, 503)
  await page({}, 503)
  for (const cursor of [head.next, legacy()]) await page({ position: { kind: "after", cursor } }, 503)
  await get(attempt, 503, other.secret)
  await delegated(other.secret, { position: { kind: "head" } }, 503)
  call(bin, cwd, args, 2)
  assert.equal(window("--stream", "stdout").records[0].text, "hello")
  assert.equal((await page({ stream: "stdout" })).records[0].text, "hello")
  assert.equal(JSON.parse(cli("status", run)).conclusion, "failed")
  await stop()
  const cleaned = new DatabaseSync(join(state, "danube.db"))
  cleaned.exec("DROP TRIGGER refuse_read")
  cleaned.close()
  rmSync(file)
  assert.deepEqual(diagnosis(), damaged)
  const archive = join(cwd, "archive")
  assert.match(call(controller, state, ["backup", archive], 1), /invalid diagnostic/)
  call(bin, cwd, ["logs", attempt], 2)
  writeFileSync(file, object)
  const digest = call(controller, state, ["backup", archive]).trim()
  const restored = join(cwd, "restored")
  mkdirSync(restored, { mode: 0o700 })
  call(controller, restored, ["restore", archive, digest])
  env.DANUBE_STATE = restored
  assert.deepEqual(diagnosis(), { ...initial, archived: true })
  assert.deepEqual(JSON.parse(cli("diagnose", run)), { ...summary, archived: true })
  assert.equal(cli("logs", attempt), `hello\n${text}`)
  assert.deepEqual(window("--after", head.next), second)
  for (const cursor of [oldSearch(), first.after])
    assert.deepEqual(JSON.parse(cli(...search, "--after", cursor)), secondSearch)
  console.log(
    "Passed: 128 KiB diagnostics, CLI and browser page parity, scoped continuation, revocation, integrity and restore",
  )
} finally {
  await stop()
  if (run) native.erase(...native.byRun(run))
  rmSync(cwd, { recursive: true, force: true })
}
