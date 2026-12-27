import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"

const root = resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const cwd = mkdtempSync(join(tmpdir(), "danube-private-"))
const state = join(cwd, "danube")
const dir = join(state, "objects")
const file = join(cwd, "components")
const pipeline = join(cwd, "input.wasm")
const env = {
  XDG_STATE_HOME: cwd,
  DANUBE_BACKEND: root,
  DANUBE_PIPELINE: pipeline,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  DANUBE_WASMTIME_LIB: process.env.DANUBE_WASMTIME_LIB,
  DANUBE_NATIVE_DIR: process.env.DANUBE_NATIVE_DIR,
}
const args = ["check", "--input", "components"]
function cli(args, refusal, extra = {}) {
  const p = spawnSync(bin, args, { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 30000 })
  if (p.error) throw p.error
  assert.equal(p.status, refusal ? 2 : 0, p.stderr)
  if (refusal) {
    assert.match(p.stderr, refusal)
    assert.equal(p.stdout, "")
  }
  return p.stdout
}
let worker
try {
  copyFileSync(join(root, "fanout.wasm"), pipeline)
  writeFileSync(file, "api\nweb\n")
  const plan = JSON.parse(cli([...args, "--plan"]))
  const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex")
  assert.deepEqual(plan.evaluator, {
    executable: digest(env.DANUBE_EVALUATOR),
    wasmtime: digest(join(env.DANUBE_WASMTIME_LIB, "libwasmtime.so")),
  })
  const replacement = join(cwd, "replacement")
  copyFileSync(env.DANUBE_EVALUATOR, replacement)
  const modified = { DANUBE_EVALUATOR: replacement }
  const both = { ...modified, DANUBE_REPLAY_EVALUATOR: env.DANUBE_EVALUATOR }
  assert.deepEqual(JSON.parse(cli([...args, "--plan"], null, modified)), plan)
  appendFileSync(replacement, "different build")
  const changedPlan = JSON.parse(cli([...args, "--plan"], null, modified))
  assert.equal(changedPlan.module, plan.module)
  assert.notEqual(changedPlan.source, plan.source)
  assert.equal(changedPlan.evaluator.executable, digest(replacement))
  assert.deepEqual(JSON.parse(cli([...args, "--plan"], null, both)), changedPlan)
  cli([...args, "--expect", plan.source], /differs from preview/, modified)
  const changedLib = { DANUBE_WASMTIME_LIB: cwd, TMPDIR: cwd }
  const library = join(cwd, "libwasmtime.so")
  const installed = join(env.DANUBE_WASMTIME_LIB, "libwasmtime.so")
  symlinkSync(installed, library)
  cli([...args, "--plan"], /Cannot read Wasmtime runtime/, changedLib)
  rmSync(library)
  const bytes = readFileSync(installed)
  bytes[bytes.length - 1] ^= 1
  writeFileSync(library, bytes)
  cli([...args, "--plan"], /runtime digest mismatch/, changedLib)
  truncateSync(library, 256 * 1024)
  cli([...args, "--plan"], /runtime digest mismatch/, changedLib)
  truncateSync(library, 32 * 1024 * 1024 + 1)
  cli([...args, "--plan"], /Cannot read Wasmtime runtime/, changedLib)
  writeFileSync(library, "invalid runtime")
  cli([...args, "--plan"], /runtime digest mismatch/, changedLib)
  assert.deepEqual(
    readdirSync(cwd).filter((entry) => entry.startsWith("danube-pass-")),
    [],
  )
  cli([...args, "--plan", "--retain"], /new run/)
  cli([...args, "--retain"], /Missing local state/, { DANUBE_PORT: "1" })
  cli(["status", "missing"], /Missing local state/)
  assert.ok(!existsSync(state))

  worker = spawn(bin, [...args, "--retain"], { cwd, env })
  const closed = once(worker, "close")
  const lines = createInterface({ input: worker.stderr })
  const next = async () => (await once(lines, "line", { signal: AbortSignal.timeout(10000) }))[0]
  const first = await next()
  assert.match(first, /^Run: [a-f0-9-]+$/)
  const id = first.slice(5)
  assert.equal(await next(), "discover: exit 0")
  worker.kill("SIGKILL")
  assert.deepEqual(await closed, [null, "SIGKILL"])
  const status = () => JSON.parse(cli(["status", id]))
  const before = status()
  assert.equal(before.state, "active")
  assert.equal(before.source, plan.source)
  assert.equal(before.jobs[0].outcome, "succeeded")
  assert.equal(statSync(state).mode & 0o777, 0o700)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.deepEqual(readdirSync(dir).sort(), [plan.source, plan.module].sort())
  assert.deepEqual(JSON.parse(readFileSync(join(dir, plan.source))).evaluator, plan.evaluator)
  // Change the private recipe and public graph consistently. Neither
  // digest checking alone nor graph validation can detect this change.
  const history = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const admission = JSON.parse(
    history.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(id).command,
  )
  history.close()
  const submit = (body, config) =>
    JSON.parse(
      execFileSync(join(root, "danube-controller"), ["stdio"], {
        cwd: state,
        env: config,
        input: JSON.stringify({ Commit: { 0: body } }),
      }),
    )
  assert.equal(submit(admission, {}).Replayed[0].run, id)
  const fresh = { ...admission, key: "fresh" }
  assert.equal(submit(fresh, {}), "Conflict")
  assert.equal(submit(fresh, { ...env, ...modified }), "Conflict")
  assert.equal(submit(fresh, { ...env, ...both }), "Conflict")
  const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
  for (const edit of ["recipe", "message", "pin", "module", "label"]) {
    const body = structuredClone(fresh)
    const snapshot = JSON.parse(readFileSync(join(dir, plan.source)))
    if (edit === "recipe") {
      const task = snapshot.plan.stages[0].tasks[0]
      task.script = "true"
      body.graph.stages[0].jobs[0].recipe = hash(task)
    } else if (edit === "message") {
      snapshot.plan.messages[0].text = body.graph.messages[0].text = "Changed"
    } else if (edit === "pin") delete snapshot.evaluator
    else if (edit === "module") snapshot.module = plan.source
    else body.graph.stages[0].label = "Changed"
    body.source = hash(snapshot)
    const path = join(dir, body.source)
    if (body.source !== plan.source) writeFileSync(path, JSON.stringify(snapshot), { flag: "wx" })
    assert.equal(submit(body, env), "Conflict", edit)
    if (body.source !== plan.source) rmSync(path)
  }
  assert.equal(JSON.parse(cli(["doctor"])).controller.runs, 1)
  rmSync(file)
  rmSync(pipeline)
  cli(["resume", id], /Evaluator changed since admission/, modified)
  cli(["resume", id], /runtime digest mismatch/, changedLib)
  assert.deepEqual(status(), before)
  for (const digest of [plan.source, plan.module]) {
    const path = join(dir, digest)
    const bytes = readFileSync(path)
    assert.equal(createHash("sha256").update(bytes).digest("hex"), digest)
    writeFileSync(path, "wrong")
    cli(["resume", id], /digest mismatch/)
    rmSync(path)
    writeFileSync(join(cwd, "copy"), bytes)
    symlinkSync(join(cwd, "copy"), path)
    cli(["resume", id], /Cannot read retained object/)
    rmSync(path)
    cli(["resume", id], /Cannot read retained object/)
    renameSync(join(cwd, "copy"), path)
    assert.deepEqual(status(), before)
  }
  assert.match(cli(["resume", id], null, both), /Verified: api web/)
  const after = status()
  assert.equal(after.conclusion, "succeeded")
  assert.equal(after.jobs.length, 4)
  assert.deepEqual(after.jobs[0], before.jobs[0])
  assert.equal(cli(["resume", id]), "")
  assert.deepEqual(status(), after)
  assert.equal(cli(["logs", after.jobs[0].attempt, "--tail", "1"]), "web\n")
  // The graph is still valid when a past observation is changed. Replay
  // must compare the submitted expansion with the recorded producer.
  const audit = () =>
    spawnSync(join(root, "danube-controller"), ["audit"], { cwd: state, env: {}, encoding: "utf8" })
  const info = audit()
  assert.equal(info.status, 0, info.stderr)
  assert.equal(JSON.parse(info.stdout).transitions, after.revision)
  const db = new DatabaseSync(join(state, "danube.db"))
  const expansion = db
    .prepare(
      "SELECT revision, command FROM transitions WHERE json_extract(command,'$.kind')='expand' LIMIT 1",
    )
    .get()
  const changed = JSON.parse(expansion.command)
  changed.batch.evidence = "0".repeat(64)
  db.prepare("UPDATE transitions SET command=? WHERE revision=?").run(
    JSON.stringify(changed),
    expansion.revision,
  )
  db.close()
  const refused = audit()
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /Database error/)
  assert.equal(refused.stdout, "")
  const repair = new DatabaseSync(join(state, "danube.db"))
  repair
    .prepare("UPDATE transitions SET command=? WHERE revision=?")
    .run(expansion.command, expansion.revision)
  repair.close()
  assert.equal(audit().stdout, info.stdout)
  assert.deepEqual(status(), after)
  // A digest-correct replacement can preserve every command and the
  // final public graph while changing the private recipe it refers to.
  const redirect = (source) => {
    const database = new DatabaseSync(join(state, "danube.db"))
    database.prepare("UPDATE runs SET source=? WHERE id=?").run(source, id)
    database
      .prepare(
        "UPDATE transitions SET command=json_set(command,'$.source',?) WHERE run=? AND json_type(command,'$.source') IS NOT NULL",
      )
      .run(source, id)
    database.close()
  }
  const rerun = {
    kind: "rerun",
    key: "repeat",
    parent: id,
    revision: after.revision,
    selected: "",
    supervised: true,
  }
  assert.equal(submit({ ...rerun, source: plan.source }, { ...env, ...both }), "Conflict")
  for (const edit of [
    (snap) => (snap.plan.stages[0].tasks[0].script = "true"),
    (snap) => (snap.plan.messages[0].text = "Changed"),
    (snap) => (snap.files = []),
    (snap) => {
      // Canonical field order puts the optional worker before evaluator.
      const { evaluator } = snap
      delete snap.evaluator
      snap.worker = "d".repeat(64)
      snap.evaluator = evaluator
    },
  ]) {
    const snap = JSON.parse(readFileSync(join(dir, plan.source)))
    edit(snap)
    const source = hash(snap)
    writeFileSync(join(dir, source), JSON.stringify(snap))
    redirect(source)
    assert.equal(status().source, source)
    assert.match(audit().stderr, /Retained submission differs/, edit.toString())
    assert.equal(submit({ ...rerun, source }, env), "Conflict")
    redirect(plan.source)
    rmSync(join(dir, source))
  }
  assert.equal(audit().stdout, info.stdout)
  // Change the plan and all public projections together. Only executing
  // the retained module again can distinguish this from a genuine message.
  const paired = JSON.parse(readFileSync(join(dir, plan.source)))
  const message = paired.plan.messages[0].text
  paired.plan.messages[0].text = "Changed"
  const pairedSource = hash(paired)
  writeFileSync(join(dir, pairedSource), JSON.stringify(paired))
  const changeMessage = (from, to) => {
    const database = new DatabaseSync(join(state, "danube.db"))
    database.prepare("UPDATE runs SET graph=replace(graph,?,?) WHERE id=?").run(from, to, id)
    database.prepare("UPDATE transitions SET command=replace(command,?,?) WHERE run=?").run(from, to, id)
    database.close()
  }
  redirect(pairedSource)
  changeMessage(message, "Changed")
  assert.equal(audit().status, 0)
  assert.equal(submit({ ...rerun, source: pairedSource }, env), "Conflict")
  changeMessage("Changed", message)
  redirect(plan.source)
  rmSync(join(dir, pairedSource))
  assert.equal(audit().stdout, info.stdout)
  assert.equal(submit({ ...rerun, source: plan.source }, {}), "Conflict")
  chmodSync(state, 0o755)
  cli(["status", id], /private state/)
  chmodSync(state, 0o700)
  symlinkSync(state, join(cwd, "alias"))
  cli(["status", id], /private state/, { DANUBE_STATE: join(cwd, "alias") })
  renameSync(join(state, "danube.db"), join(state, "hidden"))
  copyFileSync(join(root, "fanout.wasm"), pipeline)
  writeFileSync(file, "api\n")
  cli(args, /regular danube.db/)
  assert.ok(!existsSync(join(state, "danube.db")))
  console.log(
    "Passed: private pipes, SIGKILL, retained fan-out, exact attempt recovery, missing and corrupt object refusal",
  )
} finally {
  if (worker && worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL")
  rmSync(cwd, { force: true, recursive: true })
}
