// Real isolated evaluations, with no controller test hooks. The generated
// command comes from an independent standalone admission of the same tip.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { meter } from "./metrics.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-polls-"))
const state = join(home, "state")
const cwd = join(home, "checkout")
const scratch = mkdtempSync(join(home, "scratch-"))
const metrics = meter(home)
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"])
  env[name] = process.env[name]
const run = (exe, args, dir = cwd, settings = env) =>
  execFileSync(exe, args, { cwd: dir, env: settings, timeout: 60000, encoding: "utf8" }).trim()
const git = (...args) =>
  run("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args])
const cli = (...args) => JSON.parse(run(bin, args))
let server, base, access
async function start(threads = "4") {
  server = spawn(controller, ["serve"], {
    cwd: state,
    env: { ...env, TMPDIR: scratch, DANUBE_METRICS_FILE: metrics.file, BLOOD_THREADS: threads },
    stdio: ["ignore", "pipe", "inherit"],
  })
  ;[base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  access = JSON.parse(readFileSync(join(state, ".connection.json")))
  env.DANUBE_PORT = "auto"
}
async function stop() {
  if (server && server.exitCode === null && !server.signalCode) {
    const exited = once(server, "exit")
    server.kill("SIGKILL")
    await exited
  }
  delete env.DANUBE_PORT
}
function post(cmd, headers = {}, signal = AbortSignal.timeout(10000)) {
  return fetch(`${base}/polls`, {
    method: "POST",
    headers: { authorization: `Bearer ${access.worker}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(cmd),
    signal,
  })
}

// A new private staging directory proves that the worker has read the
// module and that registration preflight has finished on the writer.
async function during(cmd, change) {
  const watcher = watch(scratch)
  const ready = once(watcher, "change", { signal: AbortSignal.timeout(5000) })
  const pending = post(cmd).catch((error) => error)
  try {
    const [, name] = await ready
    assert.match(name, /^danube-pass-/)
    assert.ok(server.kill("SIGSTOP"))
    assert.ok(existsSync(join(scratch, name)))
    change()
  } finally {
    watcher.close()
    server.kill("SIGCONT")
  }
  assert.equal((await pending).status, 409)
}

try {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  git("init", "-q", "-b", "main")
  writeFileSync(join(cwd, "version"), "1.0.0\n")
  git("add", ".")
  git("commit", "-qm", "Reviewed")
  const initial = git("rev-parse", "HEAD")
  const { activation } = cli("activate", "check", initial, "main", "--input", "version")
  writeFileSync(join(cwd, "version"), "2.0.0\n")
  git("commit", "-qam", "Branch input")
  const tip = git("rev-parse", "HEAD")
  const other = join(home, "standalone")
  cpSync(state, other, { recursive: true })
  const { source } = JSON.parse(run(bin, ["poll", "check"], cwd, { ...env, DANUBE_STATE: other }))
  // Obtain the canonical resumed pointer before stopping the test
  // controller; a live unpause itself needs an HTTP recovery check.
  for (const action of ["pause", "unpause"])
    run(bin, [action, "check", activation], cwd, { ...env, DANUBE_STATE: other })
  const resumed = readFileSync(join(other, "registrations/check"))
  assert.equal(JSON.parse(resumed).resumes, 1)
  const db = new DatabaseSync(join(other, "danube.db"), { readOnly: true })
  const cmd = JSON.parse(db.prepare("SELECT command FROM transitions WHERE revision=1").get().command)
  db.close()
  git("update-ref", "refs/heads/main", initial, tip)
  const second = JSON.parse(run(bin, ["poll", "check"], cwd, { ...env, DANUBE_STATE: other }))
  const extra = new DatabaseSync(join(other, "danube.db"), { readOnly: true })
  const lost = JSON.parse(
    extra.prepare("SELECT command FROM transitions WHERE run=?").get(second.receipt.run).command,
  )
  extra.close()
  cpSync(join(other, "objects", second.source), join(state, "objects", second.source))
  git("update-ref", "refs/heads/main", tip, initial)
  const file = join(state, "objects", source)
  cpSync(join(other, "objects", source), file)
  const module = join(state, "objects", JSON.parse(readFileSync(file)).module)
  run(controller, ["bootstrap"], state)
  await start()
  assert.equal((await post(cmd, { authorization: "" })).status, 401)
  assert.equal((await post(cmd, { authorization: `Bearer ${access.viewer}` })).status, 401)
  assert.equal((await post(cmd, { origin: new URL(base).origin })).status, 403)
  assert.equal((await post(cmd, { "sec-fetch-site": "none" })).status, 403)
  assert.equal((await post(cmd, { "content-type": "text/plain" })).status, 415)
  assert.equal((await post("x".repeat(32768))).status, 413)
  assert.equal((await post({ ...cmd, key: "another" })).status, 409)
  assert.equal((await post({ kind: "cancel", run: "x", key: "stop" })).status, 400)
  await during(cmd, () => {
    cli("pause", "check", activation)
    writeFileSync(join(state, "registrations/check"), resumed)
  })
  await during(cmd, () => git("update-ref", "refs/heads/main", initial, tip))
  git("update-ref", "refs/heads/main", tip, initial)
  for (const path of [file, module]) {
    const held = join(home, "held")
    await during(cmd, () => renameSync(path, held))
    renameSync(held, path)
  }
  assert.equal((await metrics.get(base)).danube_active_runs, 0)
  const batch = await Promise.all(Array.from({ length: 16 }, () => post(cmd)))
  const busy = batch.filter((r) => r.status === 503)
  assert.equal(busy.length, 8)
  for (const response of busy) assert.equal(response.headers.get("retry-after"), "1")
  const accepted = batch.filter((r) => r.status === 201)
  assert.equal(accepted.length, 1)
  const receipt = await accepted[0].json()
  const replays = batch.filter((r) => r.status === 200)
  assert.equal(replays.length, 7)
  for (const response of replays) assert.deepEqual(await response.json(), receipt)
  const stats = await metrics.get(base)
  const count = (phase) => stats[`danube_controller_phase_seconds_count{phase="${phase}"}`]
  assert.equal(count("poll_wait"), 12)
  assert.equal(count("evaluate"), 12)
  assert.equal(count("writer"), 1)
  assert.equal(stats.danube_active_runs, 1)
  assert.deepEqual(cli("poll", "check").receipt, { ...receipt, attempt: null })
  run(bin, ["cancel", receipt.run])
  await stop()
  await start("1")
  renameSync(file, `${file}.held`)
  assert.deepEqual(await (await post(cmd)).json(), receipt)
  assert.equal((await post({ ...cmd, source: "a".repeat(64) })).status, 409)
  renameSync(`${file}.held`, file)
  // Drop the socket after dispatch. The original decision must be
  // recoverable without a second evaluation or a second run.
  git("update-ref", "refs/heads/main", initial, tip)
  const abort = new AbortController()
  const watcher = watch(scratch)
  try {
    const ready = once(watcher, "change", { signal: AbortSignal.timeout(5000) })
    const pending = post(lost, {}, abort.signal)
    await ready
    abort.abort()
    await assert.rejects(pending, { name: "AbortError" })
  } finally {
    watcher.close()
  }
  const deadline = performance.now() + 5000
  while (!(await metrics.get(base)).danube_active_runs) assert.ok(performance.now() < deadline)
  const replay = await post(lost)
  assert.equal(replay.status, 200)
  const recovered = await replay.json()
  assert.notEqual(recovered.run, receipt.run)
  assert.equal((await metrics.get(base))['danube_controller_phase_seconds_count{phase="evaluate"}'], 1)
  run(bin, ["cancel", recovered.run])
  await stop()
  run(controller, ["audit"], state)
  console.log(
    JSON.stringify({
      exercise: "poll-lane",
      run: receipt.run,
      refused: busy.length,
      replays: replays.length,
    }),
  )
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
