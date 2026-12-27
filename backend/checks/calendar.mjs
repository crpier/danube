import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { pinHistory } from "./history-pin.mjs"
import { sourceLimits } from "./source-limits.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-calendar-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
const connection = join(state, ".connection.json")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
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
function cli(args, error) {
  const p = spawnSync(bin, args, { env, cwd, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, error ? 2 : 0, p.stderr)
  if (error) assert.match(p.stderr, error)
  return p.stdout
}
const json = (...args) => JSON.parse(cli(args))
const date = (ms) => new Date(ms).toISOString().replace(".000Z", "Z")
const cron = (ms) => `${new Date(ms).getUTCMinutes()} ${new Date(ms).getUTCHours()} * * *`
const minute = 60000,
  day = 1440 * minute
const now = Math.floor(Date.now() / minute) * minute
const intended = now - 5 * minute
const flags = ["--input", "version"]
// Simulate missed timer invocations by moving only the new fixture's
// enable time into the past. Neither the system nor Blood clock changes.
function earlier(name) {
  const file = join(state, "registrations", name)
  const head = JSON.parse(readFileSync(file))
  writeFileSync(file, JSON.stringify({ ...head, since: date(intended - 2 * day - minute) }))
}
let server, access
async function serve() {
  server = spawn(controller, ["serve"], {
    env,
    cwd: env.DANUBE_STATE,
    stdio: ["ignore", "pipe", "inherit"],
  })
  await once(createInterface({ input: server.stdout }), "line", { signal: AbortSignal.timeout(5000) })
  access = JSON.parse(readFileSync(join(env.DANUBE_STATE, ".connection.json")))
  env.DANUBE_PORT = "auto"
  return `http://127.0.0.1:${access.port}/dev`
}
async function stop(proc) {
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    const exited = once(proc, "exit")
    proc.kill("SIGKILL")
    await exited
  }
}
const post = (path, body, token = access.worker) =>
  fetch(`http://127.0.0.1:${access.port}/dev/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  })
async function lose(args) {
  const gate = Promise.withResolvers()
  const relay = createServer(async (req, res) => {
    try {
      let raw = ""
      for await (const chunk of req) raw += chunk
      assert.equal(req.url, "/dev/ticks")
      const request = JSON.parse(raw)
      if (request.admission) {
        assert.equal(request.admission.graph.queue_seconds, 120)
        const unbounded = structuredClone(request)
        delete unbounded.admission.graph.queue_seconds
        assert.equal((await post("ticks", unbounded)).status, 409)
        const missing = structuredClone(request)
        missing.admission.source = "f".repeat(64)
        assert.equal((await post("ticks", missing)).status, 409)
        const altered = structuredClone(request)
        const snapshot = JSON.parse(readFileSync(join(state, "objects", request.admission.source)))
        snapshot.files[0].text = "different\n"
        const rawSource = JSON.stringify(snapshot)
        altered.admission.source = createHash("sha256").update(rawSource).digest("hex")
        writeFileSync(join(state, "objects", altered.admission.source), rawSource, { mode: 0o600 })
        assert.equal((await post("ticks", altered)).status, 409)
        const ref = "refs/heads/main"
        git("update-ref", "-d", ref, snapshot.base)
        assert.equal((await post("ticks", request)).status, 409)
        git("update-ref", ref, snapshot.base)
      }
      const response = await post("ticks", request)
      const data = await response.text()
      assert.equal(response.status, 200, data)
      if (request.admission) {
        gate.resolve({ request, view: JSON.parse(data) })
        return
      }
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(data) })
      res.end(data)
    } catch (error) {
      gate.reject(error)
    }
  })
  relay.listen(0, "127.0.0.1")
  await once(relay, "listening")
  writeFileSync(connection, JSON.stringify({ ...access, port: relay.address().port }))
  const child = spawn(bin, args, { cwd, env })
  let errors = ""
  child.stderr.on("data", (chunk) => (errors += chunk))
  try {
    return await Promise.race([
      gate.promise,
      once(child, "exit", { signal: AbortSignal.timeout(10000) }).then(() => {
        throw Error(errors)
      }),
    ])
  } finally {
    await stop(child)
    writeFileSync(connection, JSON.stringify(access))
    relay.closeAllConnections()
    relay.close()
  }
}
try {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-qm", "Approved")
  const base = git("rev-parse", "HEAD")
  const activate = ["activate", "nightly", base, "main", ...flags]
  for (const expr of ["* *", "0 0 30 2 *", "*/0 * * * *", "@bad"])
    cli([...activate, "--cron", expr], /cron/)
  const { activation } = json(...activate, "--cron", cron(intended), "--queue-timeout", "120")
  const inspect = () => json("schedule", "nightly")
  const tick = ["tick", "nightly", activation]
  assert.equal(inspect().due, null)
  assert.equal(inspect().next[0], date(intended + day))
  assert.equal(inspect().next.length, 5)
  earlier("nightly")
  assert.equal(inspect().due, date(intended))
  const old = json("activate", "late", base, "main", ...flags, "--cron", cron(now - 60 * minute))
  earlier("late")
  const skipped = json("tick", "late", old.activation)
  assert.equal(skipped.latest.decision, "missed")
  assert.equal(skipped.latest.run, null)
  assert.deepEqual(json("tick", "late", old.activation).latest, skipped.latest)
  const offline = (...args) =>
    execFileSync(controller, args, { cwd: env.DANUBE_STATE, env, stdio: "pipe", encoding: "utf8" })
  await sourceLimits({
    home,
    state,
    env,
    cli,
    json,
    offline,
    base,
    activation,
    skipped: skipped.latest,
    date,
    serve,
    stop: () => stop(server),
    post,
  })
  const firstPin = pinHistory(home, "missed", offline)
  assert.equal(firstPin.data.runs, 0)
  assert.equal(firstPin.data.sources.occurrences.seq, 1)
  assert.deepEqual(firstPin.data.sources.activations, [activation, old.activation].sort())
  // No occurrence or run refers to nightly yet. Its object still exists
  // on disk when the pointer is removed.
  const file = join(state, "registrations/nightly")
  const pointer = readFileSync(file)
  rmSync(file)
  offline("audit")
  assert.throws(() => offline("audit", "--history", ...firstPin.args), /History divergence: registration/)
  writeFileSync(file, pointer)
  const late = join(state, "registrations/late")
  const active = readFileSync(late)
  json("pause", "late", old.activation)
  const paused = pinHistory(home, "paused", offline, firstPin.args)
  const index = paused.data.sources.activations.indexOf(old.activation)
  assert.equal(paused.data.sources.periods[index], "1")
  const stopped = readFileSync(late)
  writeFileSync(late, active)
  offline("audit")
  assert.throws(
    () => offline("audit", "--history", ...paused.args),
    /History divergence: registration pause/,
  )
  writeFileSync(late, stopped)
  assert.equal(json("schedule", "late").paused, true)
  cli(["tick", "late", old.activation], /paused/)
  earlier("late")
  const resumed = json("unpause", "late", old.activation)
  assert.deepEqual(json("unpause", "late", old.activation), resumed)
  assert.equal(json("schedule", "late").due, null)
  const resumedPin = pinHistory(home, "resumed", offline, paused.args)
  assert.equal(resumedPin.data.sources.periods[index], "2")
  const enabled = readFileSync(late)
  writeFileSync(late, stopped)
  assert.throws(
    () => offline("audit", "--history", ...resumedPin.args),
    /History divergence: registration pause/,
  )
  writeFileSync(late, enabled)
  await serve()
  const { request, view } = await lose(tick)
  const { latest } = view
  assert.equal(latest.first_due, date(intended - 2 * day))
  assert.equal(latest.intended, date(intended))
  assert.equal(latest.decision, "enqueued")
  assert.ok(latest.run)
  assert.equal(Date.parse(json("status", latest.run).queue_deadline), Date.parse(latest.decided) + 120000)
  await stop(server)
  writeFileSync(join(cwd, "version"), "4.5.6\n")
  git("commit", "-qam", "Moved after admission")
  await serve()
  assert.deepEqual(json(...tick).latest, latest)
  const verdict = await post("verdict", { registration: "nightly", activation, commit: base })
  assert.equal(verdict.status, 200)
  assert.equal((await verdict.json()).state, "missing")
  assert.deepEqual((await (await post("ticks", request)).json()).latest, latest)
  const source = join(state, "objects", request.admission.source)
  const savedSnapshot = readFileSync(source)
  rmSync(source)
  assert.deepEqual((await (await post("ticks", request)).json()).latest, latest)
  writeFileSync(source, savedSnapshot, { mode: 0o600 })
  assert.equal((await post("ticks", request, access.viewer)).status, 401)
  assert.equal((await post("occurrences", { name: "nightly" }, access.viewer)).status, 401)
  assert.equal((await post("commands", request.admission)).status, 409)
  assert.equal((await post("ticks", { ...request, intended: date(intended + day) })).status, 400)
  const changed = structuredClone(request)
  changed.admission.source = "f".repeat(64)
  assert.equal((await post("ticks", changed)).status, 409)
  const replacement = json(
    "replace",
    "nightly",
    activation,
    base,
    "main",
    ...flags,
    "--cron",
    cron(now - 2 * minute),
  )
  cli(tick, /Stale activation/)
  assert.equal((await post("ticks", request)).status, 409)
  earlier("nightly")
  const overlap = json("tick", "nightly", replacement.activation)
  assert.equal(overlap.latest.decision, "overlap")
  assert.equal(overlap.latest.blocking, latest.run)
  const history = json("occurrences", "nightly")
  assert.deepEqual(history, { items: [overlap.latest, latest], before: null })
  assert.deepEqual(json("occurrences", "nightly", overlap.latest.intended).items, [latest])
  cli(["occurrences", "nightly", "2026-01-01T00:00:01Z"], /UTC minute/)
  cli(["supervise", "--once"])
  const done = json("status", latest.run)
  assert.equal(done.conclusion, "succeeded")
  assert.equal(done.checkout.intended, latest.intended)
  assert.equal(done.checkout.subject, base)
  assert.equal(cli(["logs", done.jobs[0].attempt]), "1.2.3\n")
  assert.deepEqual(json("tick", "nightly", replacement.activation).latest, overlap.latest)
  await stop(server)
  delete env.DANUBE_PORT
  const archive = join(home, "archive")
  const secondPin = pinHistory(home, "overlap", offline, resumedPin.args)
  assert.deepEqual(secondPin.data.sources.activations, [replacement.activation, old.activation].sort())
  assert.equal(secondPin.data.sources.occurrences.seq, 3)
  const digest = execFileSync(controller, ["backup", archive], { cwd: state, env, encoding: "utf8" }).trim()
  // The missed occurrence has no run. Its activation object alone is
  // insufficient after losing the pointer to the retained history.
  const previous = readFileSync(late)
  rmSync(late)
  assert.equal(spawnSync(controller, ["audit"], { cwd: state, env }).status, 1)
  writeFileSync(late, previous)
  execFileSync(controller, ["audit"], { cwd: state, env })
  const db = new DatabaseSync(join(state, "danube.db"))
  assert.equal(db.prepare("SELECT count(*) n FROM occurrences").get().n, 3)
  assert.equal(db.prepare("SELECT count(*) n FROM runs").get().n, 1)
  db.exec("DELETE FROM occurrences WHERE run IS NULL AND registration='nightly'")
  offline("audit")
  assert.throws(() => offline("audit", "--history", ...secondPin.args), /History divergence: source/)
  db.exec("UPDATE occurrences SET record='{}' WHERE registration='nightly'")
  db.close()
  cli(["schedule", "nightly"], /Database error/)
  rmSync(state, { recursive: true })
  mkdirSync(state, { mode: 0o700 })
  offline("restore", archive, digest, "--history", ...secondPin.args)
  assert.deepEqual(pinHistory(home, "recovered", offline, secondPin.args).data.sources, {
    ...secondPin.data.sources,
    periods: secondPin.data.sources.periods.map((p) => String(Number(p) + 1)),
  })
  assert.equal(inspect().paused, true)
  assert.deepEqual(inspect().latest, overlap.latest)
  assert.deepEqual(json("occurrences", "nightly"), history)
  cli(["tick", "nightly", replacement.activation], /paused/)
  cli(["unpause", "nightly", replacement.activation], /recovery/)
  json(
    "unpause",
    "nightly",
    replacement.activation,
    "--recovery",
    json("doctor").controller.recovery.generation,
  )
  assert.equal(inspect().due, null)
  const watcher = spawn(bin, ["tick", "nightly", replacement.activation, "--watch"], { cwd, env })
  try {
    const [line] = await once(createInterface({ input: watcher.stdout }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    assert.deepEqual(JSON.parse(line).latest, overlap.latest)
    assert.equal(json("pause", "nightly", replacement.activation).paused, true)
  } finally {
    await stop(watcher)
  }
  console.log(
    "Passed: scheduled Git checks, missed and overlapping occurrences, lost admission reply, exact source, replacement, pause, corrupt history refusal and isolated restore",
  )
} finally {
  await stop(server)
  rmSync(home, { recursive: true, force: true })
}
