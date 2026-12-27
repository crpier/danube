import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const server = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-manual-"))
const state = join(home, "state")
const cwd = join(home, "checkout")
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
  assert.ok(process.env[name]?.startsWith("/"), name)
  env[name] = process.env[name]
}
const opts = { cwd, env, encoding: "utf8", timeout: 60000 }
const sha = (x) => createHash("sha256").update(x).digest("hex")
const git = (...args) =>
  execFileSync(
    "/usr/bin/git",
    ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args],
    opts,
  )
function cli(args, error) {
  const p = spawnSync(bin, args, opts)
  if (p.error) throw p.error
  assert.equal(p.status, error ? 2 : 0, p.stderr || p.stdout)
  if (error) {
    assert.match(p.stderr, error)
    assert.equal(p.stdout, "")
    return
  }
  return p.stdout
}
const json = (...args) => JSON.parse(cli(args))
const admin = (...args) => execFileSync(server, args, { ...opts, cwd: env.DANUBE_STATE }).trim()
const object = (digest) => join(state, "objects", digest)
const trial = ["trial", "catalog", "soak", "--ref", "main"]
const params = '{"duration":30,"backend":"sqlite"}'
const request = [...trial, "--parameters", params]
try {
  const dir = join(cwd, "danube/pipelines")
  mkdirSync(dir, { recursive: true })
  git("init", "-q", "-b", "main")
  writeFileSync(
    join(dir, "soak.blood"),
    `namespace pipeline
@derive(std.Json)
@std.Json(rename_all:"snake_case")
pub enum Backend { All, Sqlite }
@derive(std.Json)
@std.Json(deny_unknown_fields)
pub struct Input { pub duration: u64, pub backend: Backend }

pub fn describe() -> ci.Definition<Input> {
    ci.Definition<Input> { defaults:Input { duration:1800,backend:.All },triggers:ci.on_push("main"),fields:[
        ci.integer("duration","Duration in seconds",1,3600),
        ci.one_of("backend","Database",["all","sqlite"])
    ] }
}

pub fn run(mut plan: ci.Plan) needs { ci.Manual, ci.Results } fails { ci.ReadError } {
    let input = ci.read_form(mut plan,describe())?
    let base = ci.Task { id:"discover",label:"Discover",script:"printf ready" }
    plan.stages.push(ci.Stage { label:"First",tasks:[base.clone()] })
    let result = ci.value(mut plan,ci.stdout(base))?
    if result != "ready" { fail ci.ReadError.InvalidOutput }
    let name = match input.backend { .All => "full", .Sqlite => "sqlite" }
    let job = ci.Task { id:name.clone(),label:"Run $name",dependencies:ci.inputs([ci.stdout(base)]),
        script:"printf '$name:\${input.duration}'" }
    plan.stages.push(ci.Stage { label:"Selected",tasks:[job] })
}`,
  )
  writeFileSync(
    join(dir, "plain.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"First",tasks:[ci.Task { id:"plain",label:"Plain",script:"true" }] })
}`,
  )
  const entry = join(dir, "soak.blood")
  const source = readFileSync(entry, "utf8")
  const pure = source.slice(0, source.indexOf("pub fn run"))
  mkdirSync(join(cwd, "danube/lib"))
  writeFileSync(
    join(cwd, "danube/lib/limits.blood"),
    `namespace helpers
pub fn maximum() -> u64 { 3600 }`,
  )
  writeFileSync(join(dir, "formonly.blood"), pure.replace("3600", "helpers.maximum()"))
  writeFileSync(join(dir, "broken.blood"), pure.replace("3600", "10"))
  writeFileSync(
    join(dir, "effect.blood"),
    pure.replace(
      "Definition<Input> {",
      "Definition<Input> needs { ci.Manual } {\n    let _ = ci.Manual.supplied()",
    ),
  )
  git("add", ".")
  git("commit", "-qm", "Manual pipeline")
  const connect = ["connect", "--repository", "catalog", "main"]
  json(...connect, "--expect", json(...connect, "--plan").id)
  const describe = [...trial, "--describe"]
  const info = json(...describe)
  const form = {
    defaults: '{"duration":1800,"backend":"all"}',
    fields: [
      {
        name: "duration",
        help: "Duration in seconds",
        control: { kind: "integer", minimum: 1, maximum: 3600 },
      },
      { name: "backend", help: "Database", control: { kind: "choice", options: ["all", "sqlite"] } },
    ],
    triggers: { branch: "main" },
  }
  assert.deepEqual(info.form, form)
  assert.equal(info.trial.commit, git("rev-parse", "HEAD").trim())
  assert.equal(info.source, undefined)
  assert.equal(info.entry_digest, sha("danube/pipelines/soak.blood\0" + source))
  writeFileSync(entry, "uncommitted")
  assert.deepEqual(json(...describe), info)
  const only = [...trial.with(2, "formonly"), "--library", "limits"]
  const noRun = json(...only, "--describe")
  assert.deepEqual(noRun.form, form)
  assert.equal(noRun.libraries[0].name, "limits")
  cli([...only, "--plan"], /Compilation failed/)
  cli(describe.with(2, "plain"), /Compilation failed/)
  cli(describe.with(2, "effect"), /Compilation failed/)
  cli(describe.with(2, "broken"), /Invalid manual form/)
  for (const flags of [
    ["--parameters", params],
    ["--plan"],
    ["--expect", "a".repeat(64)],
    ["--input", "text"],
    ["--key", "key"],
    ["--queue-timeout", "30"],
  ]) {
    cli([...describe, ...flags], /--describe/)
  }
  assert.ok(!existsSync(join(state, "danube.db")))
  assert.ok(!existsSync(join(state, "objects", info.description_module)))
  const defaults = json(...trial, "--plan")
  assert.deepEqual(defaults.form, form)
  assert.notEqual(defaults.module, info.description_module)
  assert.deepEqual(defaults.evaluator, info.evaluator)
  assert.deepEqual(defaults.trial, info.trial)
  assert.equal(defaults.trial.parameters, undefined)
  const preview = json(...request, "--plan")
  assert.deepEqual(preview.form, form)
  assert.equal(preview.waiting, "discover")
  assert.equal(preview.trial.parameters, sha(params))
  assert.notEqual(preview.source, defaults.source)
  assert.equal(preview.module, defaults.module)
  const shorter = request.with(-1, params.replace("30", "15"))
  assert.notEqual(json(...shorter, "--plan").source, preview.source)
  cli([...shorter, "--expect", preview.source], /differs from preview/)
  cli([...trial, "--expect", preview.source], /differs from preview/)
  cli([...request, "--parameters", params, "--plan"], /flags|parameters/)
  cli(["check", "--parameters", params, "--plan"], /flags|parameters/)
  cli([...request.with(2, "plain"), "--plan"], /parameters/)
  for (const bad of [
    "",
    "false",
    "{}",
    "{",
    "{" + " ".repeat(1024) + "}",
    params.replace("30", "0"),
    params.replace("30", "3601"),
    params.replace("30", '"30"'),
    params.replace("sqlite", "unknown"),
    params.replace("{", '{"extra":true,'),
    params.replace("{", '{"duration":30,'),
    params.replace(",", ", "),
  ]) {
    cli([...trial, "--parameters", bad, "--plan"], /parameters/)
  }
  assert.ok(!existsSync(join(state, "danube.db")))
  const receipt = json(...request, "--expect", preview.source)
  assert.deepEqual(json(...request, "--expect", preview.source), receipt)
  const snapshot = JSON.parse(readFileSync(object(preview.source)))
  assert.equal(snapshot.plan.parameters, params)
  assert.deepEqual(snapshot.plan.form, form)
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const cmd = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(receipt.run).command,
  )
  db.close()
  const send = (command) =>
    JSON.parse(
      execFileSync(server, ["stdio"], {
        ...opts,
        cwd: state,
        input: JSON.stringify({ Commit: { 0: command } }),
      }),
    )
  assert.ok(send(cmd).Replayed)
  for (const value of [params.replace("30", "31"), params.replace("30", "0"), "help", "triggers"]) {
    const changed = structuredClone(snapshot)
    if (value.startsWith("{")) changed.plan.parameters = value
    // A changed override with the original digest must be rejected. A
    // matching digest still cannot authorize a value outside the range.
    if (value.includes(":0,")) changed.trial.parameters = sha(value)
    if (value === "help") changed.plan.form.fields[0].help = "Rewritten metadata"
    if (value === "triggers") changed.plan.form.triggers.daily = { hour: 12, minute: 5 }
    const raw = JSON.stringify(changed)
    const source = sha(raw)
    writeFileSync(object(source), raw, { mode: 0o600 })
    const command = { ...cmd, source, graph: { ...cmd.graph, trial: changed.trial }, key: "trial-altered" }
    assert.equal(send(command), "Conflict")
    rmSync(object(source))
  }
  assert.equal(json("doctor").controller.runs, 1)
  cli(
    ["activate", "manual", "--connection", "catalog", "--from-trial", receipt.run, "--plan"],
    /default parameters/,
  )
  const activate = ["activate", "required", "--connection", "catalog", "--pipeline", "soak"]
  cli([...activate, "--parameters", params, "--plan"], /connection/)
  const approved = json(...activate, "--plan").after
  assert.deepEqual(approved.form, form)
  json(...activate, "--expect", approved.activation)
  const required = json("poll", "required")
  writeFileSync(entry, source.replace("3600", "2400"))
  git("commit", "-qam", "Narrow manual bounds")
  const replace = ["replace", "required", approved.activation, ...activate.slice(2)]
  const diff = json(...replace, "--plan")
  assert.ok(diff.changes.includes("form"))
  assert.ok(!diff.changes.includes("triggers"))
  assert.deepEqual(diff.before.form, form)
  assert.equal(diff.after.form.fields[0].control.maximum, 2400)
  assert.deepEqual(json(...describe).form, diff.after.form)
  cli([...trial, "--parameters", params.replace("30", "2500"), "--plan"], /parameters/)
  cli([...request, "--expect", preview.source], /differs from preview/)
  rmSync(join(cwd, ".git"), { recursive: true })
  for (let i = 0; i < 5; i++) {
    if ([receipt.run, required.receipt.run].every((run) => json("status", run).conclusion)) break
    cli(["supervise", "--once"])
  }
  for (const [run, name, value] of [
    [receipt.run, "sqlite", "sqlite:30"],
    [required.receipt.run, "full", "full:1800"],
  ]) {
    const work = json("status", run)
    assert.equal(work.conclusion, "succeeded")
    assert.equal(cli(["logs", work.jobs.find((job) => job.id === name).attempt]), `${value}\n`)
  }
  const history = json("registration", "required", "--trials", approved.activation)
  assert.equal(history.items.length, 1)
  assert.equal(history.items[0].trial.parameters, sha(params))
  assert.equal(history.items[0].comparison.same_initial_plan, false)
  assert.doesNotMatch(JSON.stringify(history), /duration|sqlite/)
  const archive = join(home, "archive")
  const digest = admin("backup", archive)
  env.DANUBE_STATE = join(home, "restore")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  admin("restore", archive, digest)
  assert.deepEqual(json("trial", "catalog", "soak", "--history").items[0].trial, preview.trial)
  admin("audit")
  console.log(
    "Passed: isolated form description, typed manual trial, independent evaluation, replay, mandatory defaults, activation diff and restore",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
