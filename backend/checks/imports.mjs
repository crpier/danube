import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import * as native from "./native.mjs"

const root = resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const home = mkdtempSync(join(tmpdir(), "danube-imports-"))
const state = join(home, "state")
const provider = join(home, "provider")
const consumer = join(home, "consumer")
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
const cli = (args, code = 0, cwd = home) => {
  const p = spawnSync(bin, args, { cwd, env, timeout: 60000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, code, p.stderr)
  return p
}
const status = (id) => JSON.parse(cli(["status", id]).stdout)
const idOf = (p) => /^Run: ([0-9a-f-]+)/m.exec(p.stderr)[1]
const controller = join(root, "danube-controller")
const commit = (cmd) =>
  JSON.parse(
    execFileSync(controller, ["stdio"], {
      cwd: state,
      env,
      input: JSON.stringify({ Commit: { 0: cmd } }),
    }),
  )

// Remove the object once the worker has built an in-memory workspace
// and the controller has granted the assignment, before Prepare.
async function loseAfterAssignment(run, path, expected = /Artifact input transfer unavailable/) {
  const server = spawn(controller, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  const closed = once(server, "exit")
  let proxy, driver, failure, attempt
  const connection = join(state, ".connection.json")
  try {
    await once(createInterface({ input: server.stdout }), "line", { signal: AbortSignal.timeout(5000) })
    const access = JSON.parse(readFileSync(connection))
    proxy = createServer(async (req, res) => {
      try {
        let body = ""
        for await (const chunk of req) body += chunk
        const command = body && JSON.parse(body)
        assert.notEqual(command?.kind, "bind")
        const response = await fetch(`http://127.0.0.1:${access.port}${req.url}`, {
          method: req.method,
          headers: { authorization: req.headers.authorization, "content-type": "application/json" },
          body: body || undefined,
        })
        const result = await response.text()
        if (command?.kind === "assign") {
          assert.equal(response.status, 201)
          assert.equal(command.run, run)
          attempt = JSON.parse(result).attempt
          rmSync(path)
        }
        res.writeHead(response.status, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(result),
        })
        res.end(result)
      } catch (error) {
        failure = error
        res.destroy()
      }
    })
    proxy.listen(0, "127.0.0.1")
    await once(proxy, "listening")
    writeFileSync(connection, JSON.stringify({ ...access, port: proxy.address().port }))
    driver = spawn(bin, ["supervise", "--once"], {
      cwd: home,
      env: { ...env, DANUBE_PORT: "auto" },
      timeout: 30000,
    })
    let errors = ""
    driver.stderr.on("data", (chunk) => (errors += chunk))
    const [exit] = await once(driver, "close")
    if (failure) throw failure
    assert.equal(exit, 2, errors)
    assert.match(errors, expected)
    assert.deepEqual(native.byRun(run), [])
    const intent = JSON.parse(readFileSync(join(state, "locks", `cleanup-${attempt}`)))
    assert.equal(intent.container, "")
    return attempt
  } finally {
    if (driver && driver.exitCode === null && !driver.signalCode) driver.kill("SIGKILL")
    proxy?.closeAllConnections()
    proxy?.close()
    server.kill("SIGKILL")
    await closed
  }
}
try {
  for (const path of [provider, consumer]) {
    cpSync(join(root, "checks/repository"), path, { recursive: true })
    execFileSync("/usr/bin/git", ["init", "-q"], { cwd: path, env })
  }
  const build = [
    "check",
    "--pipeline",
    "package",
    "--input",
    "tools/pack.sh",
    "--input",
    "src/message.txt",
    "--input",
    "tests/expected.txt",
  ]
  const first = idOf(cli(build, 0, provider))
  const origin = status(first)
  const file = origin.jobs[0].artifact
  const path = join(state, "objects/artifacts", file.digest)
  const bytes = readFileSync(path)
  writeFileSync(join(provider, "tests/expected.txt"), "wrong")
  const failed = idOf(cli(build, 1, provider))
  assert.deepEqual(status(failed).jobs[0].artifact, file)
  rmSync(provider, { recursive: true, force: true })
  const use = ["check", "--pipeline", "consume", "--input", "tests/expected.txt"]
  const grant = ["--import", "upstream", first, "pack", file.digest]
  assert.match(cli([...use, "--plan"], 2, consumer).stderr, /--import/)
  assert.match(cli([...use, ...grant, ...grant], 2, consumer).stderr, /Duplicate/)
  assert.match(
    cli([...use, ...grant.slice(0, -1), "0".repeat(64)], 2, consumer).stderr,
    /Unexpected import digest/,
  )
  assert.match(
    cli([...use, "--import", "upstream", failed, "pack", file.digest], 2, consumer).stderr,
    /successful run/,
  )
  const plan = JSON.parse(cli([...use, ...grant, "--plan"], 0, consumer).stdout)
  assert.deepEqual(plan.imports, [
    {
      alias: "upstream",
      run: first,
      source: origin.source,
      job: "pack",
      attempt: origin.jobs[0].attempt,
      slot: "payload",
      artifact: file,
    },
  ])
  const run = JSON.parse(cli([...use, ...grant, "--enqueue"], 0, consumer).stdout).run
  const unrelated = JSON.parse(cli(["check", "--input", "version", "--enqueue"], 0, consumer).stdout).run
  const transfer = JSON.parse(cli(["check", "--input", "version", "--enqueue"], 0, consumer).stdout).run
  rmSync(consumer, { recursive: true, force: true })
  const before = status(run)
  assert.equal(before.source, plan.source)
  assert.deepEqual(before.imports, plan.imports)
  assert.deepEqual(before.jobs[0].imports, ["upstream"])
  const db = new DatabaseSync(join(state, "danube.db"))
  const original = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(run).command,
  )
  const fresh = { ...original, key: "second-consumer" }
  const foreground = { ...fresh, graph: { ...fresh.graph, supervised: false } }
  writeFileSync(path, "wrong bytes")
  assert.equal(commit(original).Replayed[0].run, run)
  assert.equal(commit(fresh), "Conflict")
  assert.equal(commit(foreground), "Conflict")
  assert.equal(commit({ kind: "assign", key: "try", run, job: "check", revision: 1 }), "Conflict")
  const queue = () => JSON.parse(cli(["queue"]).stdout).ready.map(({ run, state }) => [run, state])
  assert.deepEqual(queue(), [
    [run, "imports_blocked"],
    [unrelated, "ready"],
    [transfer, "ready"],
  ])
  assert.equal(status(run).jobs[0].state, "imports_blocked")
  // Recover a driver that died between choosing the first run and assigning
  // a job. A bad input must not keep this marker ahead of eligible work.
  const marker = join(state, "locks/current-local")
  writeFileSync(marker, run)
  cli(["supervise", "--once"])
  assert.equal(status(unrelated).conclusion, "succeeded")
  assert.equal(status(run).revision, 1)
  assert.equal(existsSync(marker), false)
  const captured = join(state, "objects", status(transfer).source)
  const originalBytes = readFileSync(captured)
  const interrupted = await loseAfterAssignment(
    transfer,
    captured,
    /Retained source unavailable before workspace transfer/,
  )
  assert.deepEqual(queue(), [
    [run, "imports_blocked"],
    [transfer, "source_blocked"],
  ])
  writeFileSync(captured, originalBytes, { mode: 0o600 })
  cli(["supervise", "--once"])
  assert.equal(status(transfer).jobs[0].attempt, interrupted)
  assert.equal(status(transfer).conclusion, "succeeded")
  assert.match(cli(["supervise", "--once"], 2).stderr, /imports unavailable/)
  assert.equal(existsSync(marker), false)
  writeFileSync(path, bytes)
  assert.deepEqual(status(run), before)
  assert.deepEqual(queue(), [[run, "ready"]])
  const other = commit(foreground).Accepted[0].run
  const assign = { kind: "assign", key: "try", run: other, job: "check", revision: 1 }
  const { attempt } = commit(assign).Accepted[0]
  const bind = { kind: "bind", key: "bind-other", run: other, attempt, container: "a".repeat(64) }
  rmSync(path)
  assert.equal(commit(assign).Replayed[0].attempt, attempt)
  assert.equal(commit(bind), "Conflict")
  assert.equal(status(other).revision, 2)
  cli(["cancel", other])
  writeFileSync(path, bytes)
  // The terminal projection and receipt still agree. The originating
  // command history must also reconstruct that same projection.
  const command = db
    .prepare("SELECT command FROM transitions WHERE run=? AND revision=2")
    .get(first).command
  const replace = db.prepare("UPDATE transitions SET command=? WHERE run=? AND revision=2")
  replace.run(JSON.stringify({ ...JSON.parse(command), job: "unrelated" }), first)
  assert.equal(status(first).conclusion, "succeeded")
  assert.match(cli(["supervise", "--once"], 2).stderr, /Database error/)
  assert.match(cli(["queue"], 2).stderr, /Database error/)
  replace.run(command, first)
  assert.equal(status(run).revision, 1)
  db.close()
  const assigned = await loseAfterAssignment(run, path)
  assert.equal(status(run).jobs[0].state, "imports_blocked")
  assert.equal(status(run).jobs[0].attempt, assigned)
  assert.deepEqual(queue(), [[run, "imports_blocked"]])
  assert.equal(readFileSync(marker, "utf8"), run)
  assert.match(cli(["supervise", "--once"], 2).stderr, /imports unavailable/)
  assert.equal(existsSync(marker), false)
  assert.equal(existsSync(join(state, "locks", `cleanup-${assigned}`)), false)
  assert.equal(status(run).revision, 2)
  writeFileSync(path, bytes, { mode: 0o600 })
  assert.deepEqual(queue(), [[run, "assigned"]])
  cli(["supervise", "--once"])
  const after = status(run)
  assert.equal(after.jobs[0].attempt, assigned)
  assert.equal(after.conclusion, "succeeded")
  assert.deepEqual(after.jobs[0].artifact, file)
  assert.deepEqual(JSON.parse(cli(["rerun", run, "--plan"]).stdout).imports, plan.imports)
  const rebuilt = idOf(cli(["rerun", run]))
  assert.deepEqual(status(rebuilt).imports, plan.imports)
  assert.deepEqual(execFileSync(bin, ["artifact", rebuilt, "check"], { cwd: home, env }), bytes)
  const downstream = [...use, "--import", "upstream", rebuilt, "check", file.digest]
  cpSync(join(root, "checks/repository"), consumer, { recursive: true })
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: consumer, env })
  const source = join(state, "objects", after.source)
  const saved = readFileSync(source)
  rmSync(source)
  assert.match(cli(downstream, 2, consumer).stderr, /conflict \(409\)/)
  writeFileSync(source, saved)
  const next = idOf(cli(downstream, 0, consumer))
  assert.equal(status(next).imports[0].run, rebuilt)
  // Both attempts already received the input. Recovery must collect those
  // exact attempts before trying to materialize the remaining queued job.
  writeFileSync(
    join(consumer, "danube/pipelines/recover.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let tasks: Vec<ci.Task> = []
    for name in ["left","right","later"] {
        tasks.push(ci.Task { id:name.clone(),label:name.clone(),
            mounts:[ci.materialize(ci.imported("upstream"),"pkg")],
            script:"sleep 2; sha256sum pkg" })
    }
    plan.stages.push(ci.Stage { label:"Read",tasks })
}`,
  )
  const recovering = JSON.parse(
    cli(["check", "--pipeline", "recover", ...grant, "--enqueue"], 0, consumer).stdout,
  ).run
  const recoverSource = status(recovering).source
  rmSync(consumer, { recursive: true, force: true })
  const driver = spawn(bin, ["supervise", "--once"], { cwd: home, env })
  const stopped = once(driver, "exit")
  try {
    const ids = await native.wait(() => {
      const active = native.byRun(recovering).filter(native.started)
      return active.length === 2 && active
    })
    driver.kill("SIGKILL")
    assert.equal((await stopped)[1], "SIGKILL")
    const attempts = ids.map((id) => native.request(id).assignment.attempt).sort()
    const snapshot = join(state, "objects", status(recovering).source)
    const capture = readFileSync(snapshot)
    rmSync(snapshot)
    rmSync(path)
    assert.deepEqual(queue(), [[recovering, "bound"]])
    const turn = cli(["supervise", "--once"], 2)
    assert.match(turn.stderr, /Collection only:/)
    assert.match(turn.stderr, /imports unavailable/)
    const partial = status(recovering)
    assert.equal(partial.revision, 7)
    assert.deepEqual(
      partial.jobs
        .slice(0, 2)
        .map((j) => j.attempt)
        .sort(),
      attempts,
    )
    for (const id of attempts) assert.equal(cli(["logs", id]).stdout.trim(), `${file.digest}  pkg`)
    assert.equal(partial.jobs[2].state, "imports_blocked")
    assert.equal(partial.jobs[2].attempt, null)
    assert.deepEqual(native.byRun(recovering), [])
    writeFileSync(path, bytes, { mode: 0o600 })
    assert.deepEqual(queue(), [[recovering, "source_blocked"]])
    assert.equal(status(recovering).source_issue, "snapshot")
    assert.match(cli(["supervise", "--once"], 2).stderr, /Retained source unavailable/)
    assert.equal(status(recovering).revision, 7)
    writeFileSync(snapshot, capture, { mode: 0o600 })
    cli(["supervise", "--once"])
    const complete = status(recovering)
    assert.equal(complete.conclusion, "succeeded")
    assert.deepEqual(complete.jobs.slice(0, 2), partial.jobs.slice(0, 2))
  } finally {
    if (driver.exitCode === null && driver.signalCode === null) driver.kill("SIGKILL")
    await stopped
    native.erase(...native.byRun(recovering))
  }
  // Repeat without a driver crash. Losing the import while both slots
  // are busy must defer the refill and still collect both siblings.
  const live = JSON.parse(cli(["rerun", recovering, "--enqueue"]).stdout).run
  assert.equal(status(live).source, recoverSource)
  const supervising = spawn(bin, ["supervise", "--once"], { cwd: home, env })
  const closed = once(supervising, "close")
  let diagnostics = ""
  supervising.stderr.on("data", (chunk) => (diagnostics += chunk))
  try {
    await native.wait(() => native.byRun(live).filter(native.started).length === 2)
    rmSync(path)
    assert.equal((await closed)[0], 2, diagnostics)
    assert.match(diagnostics, /imports unavailable/)
    const deferred = status(live)
    assert.equal(deferred.revision, 7)
    assert.equal(deferred.jobs[2].attempt, null)
    assert.equal(deferred.jobs[2].state, "imports_blocked")
    assert.deepEqual(native.byRun(live), [])
    assert.equal(existsSync(marker), false)
    writeFileSync(path, bytes, { mode: 0o600 })
    cli(["supervise", "--once"])
    assert.deepEqual(status(live).jobs.slice(0, 2), deferred.jobs.slice(0, 2))
    assert.equal(status(live).conclusion, "succeeded")
  } finally {
    if (supervising.exitCode === null && supervising.signalCode === null) supervising.kill("SIGKILL")
    await closed
    native.erase(...native.byRun(live))
  }
  execFileSync(controller, ["audit"], { cwd: state, env: {} })
  console.log(
    "Passed: cross-repository receipts, direct producer replay, blocked import scheduling, stale marker recovery, two bound attempts recovered without source bytes, retained imports and linked producers",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
