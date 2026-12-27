// An activated tag checks exactly one local Git binding. Exercise the
// CLI and a separate controller that has never accepted the submission.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const ctl = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-tags-"))
const state = join(home, "state")
const copy = join(home, "copy")
const app = join(home, "app")
const defs = join(home, "defs")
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
  assert.ok(process.env[name]?.startsWith("/"))
  env[name] = process.env[name]
}
const git = (cwd, ...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim()
function commit(cwd) {
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "fixture")
  return git(cwd, "rev-parse", "HEAD")
}
function cli(args, error) {
  const p = spawnSync(bin, args, { cwd: app, env, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, error ? 2 : 0, `${args.join(" ")}: ${p.stderr}`)
  if (error) {
    assert.match(p.stderr, error)
    assert.equal(p.stdout, "")
  } else return p.stdout
}
const json = (...args) => JSON.parse(cli(args))
const submit = (command) =>
  JSON.parse(
    execFileSync(ctl, ["stdio"], {
      cwd: copy,
      env: { ...env, DANUBE_STATE: copy },
      input: JSON.stringify({ Commit: { 0: command } }),
    }),
  )
try {
  for (const [cwd, format] of [
    [app, "sha256"],
    [defs, "sha1"],
  ]) {
    mkdirSync(cwd)
    git(cwd, "init", "-q", "-b", "main", `--object-format=${format}`)
  }
  mkdirSync(join(defs, "danube/pipelines"), { recursive: true })
  writeFileSync(
    join(defs, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"inspect",label:"Read version",files:["version"],script:"cat version" }
    plan.stages.push(ci.Stage { label:"Check",tasks:[task] })
}`,
  )
  const definition = commit(defs)
  writeFileSync(join(app, "version"), "pinned\n")
  const subject = commit(app)
  writeFileSync(join(app, "version"), "other\n")
  const other = commit(app)
  const name = "releases/v1.0"
  const reference = `refs/tags/${name}`
  git(app, "branch", name, other)
  const annotate = (message) => git(app, "tag", "-f", "-a", name, "-m", message, subject)
  annotate("one")
  const tag = { reference, object: git(app, "rev-parse", reference), commit: subject }
  assert.notEqual(tag.object, subject)
  const activate = [
    "activate",
    "release",
    definition,
    "--tag",
    reference,
    "--definitions",
    defs,
    "--input",
    "version",
  ]
  const poll = ["poll", "release"]
  cli(activate, /--expect/)
  for (const extra of [
    ["--branch-queue", "latest"],
    ["--cron", "0 * * * *"],
    ["--github", "465", "example/project"],
  ]) {
    cli([...activate, ...extra, "--plan"], /tag/i)
  }
  for (const invalid of ["refs/heads/main", name, "refs/tags/../main", `${reference}^{}`]) {
    cli([...activate.with(4, invalid), "--plan"], /tag/i)
  }
  git(app, "update-ref", "refs/tags/blob", git(app, "rev-parse", `${subject}:version`))
  cli([...activate.with(4, "refs/tags/blob"), "--plan"], /commit|rev-parse/)
  const plan = json(...activate, "--plan").after
  assert.deepEqual(plan.tag, tag)
  assert.equal(plan.branch, "")
  const install = [...activate, "--expect", plan.activation]
  annotate("two")
  cli(install, /differs from preview/)
  git(app, "update-ref", reference, tag.object)
  const { activation } = json(...install)
  assert.equal(activation, plan.activation)
  assert.deepEqual(json(...poll, "--plan").checkout.tag, tag)
  cpSync(state, copy, { recursive: true })
  const first = json(...poll)
  assert.deepEqual(first.checkout.tag, tag)
  assert.equal(first.checkout.subject, subject)
  assert.equal(json(...poll).receipt.run, first.receipt.run)
  cli(["deliver", "release", "push", activation, subject], /tag/i)
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const cmd = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(first.receipt.run).command,
  )
  db.close()
  const capture = readFileSync(join(state, "objects", first.source))
  writeFileSync(join(copy, "objects", first.source), capture)
  // Only the annotated object changed. The previous command, retained
  // bytes and local commit are otherwise exactly those of a valid check.
  annotate("three")
  cli(poll, /tag/i)
  assert.equal(submit(cmd), "Conflict")
  git(app, "update-ref", reference, tag.object)
  const changed = structuredClone(cmd)
  const snap = JSON.parse(capture)
  changed.graph.checkout.tag.object = subject
  snap.checkout.tag.object = subject
  const raw = JSON.stringify(snap)
  changed.source = createHash("sha256").update(raw).digest("hex")
  writeFileSync(join(copy, "objects", changed.source), raw)
  assert.equal(submit(changed), "Conflict")
  assert.ok(submit(cmd).Accepted)
  git(app, "update-ref", "-d", reference)
  cli(poll, /tag/i)
  git(app, "symbolic-ref", reference, `refs/heads/${name}`)
  cli(poll, /tag/i)
  git(app, "symbolic-ref", "--delete", reference)
  git(app, "tag", name, other)
  cli(poll, /tag/i)
  cli(["supervise", "--once"])
  const status = json("status", first.receipt.run)
  assert.equal(cli(["logs", status.jobs[0].attempt]), "pinned\n")
  assert.deepEqual(json("verdict", "release", activation, subject).run, first.receipt.run)
  const replace = ["replace", "release", activation, ...activate.slice(2)]
  const next = json(...replace, "--plan")
  assert.deepEqual(next.changes, ["tag"])
  assert.deepEqual(next.after.tag, { reference, object: other, commit: other })
  json(...replace, "--expect", next.after.activation)
  const second = json(...poll)
  assert.notEqual(second.receipt.run, first.receipt.run)
  git(app, "tag", "-d", name)
  git(app, "tag", name, other)
  assert.equal(json(...poll).receipt.run, second.receipt.run)
  const history = json("registration", "release", "--history")
  assert.deepEqual(
    history.items.map((item) => item.tag),
    [next.after.tag, tag],
  )
  for (const dir of [app, defs]) rmSync(dir, { recursive: true })
  mkdirSync(app)
  cli(["supervise", "--once"])
  assert.equal(json("status", second.receipt.run).conclusion, "succeeded")
  const archive = join(home, "archive")
  const digest = execFileSync(ctl, ["backup", archive], { cwd: state, env, encoding: "utf8" }).trim()
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  execFileSync(ctl, ["restore", archive, digest], { cwd: restored, env })
  env.DANUBE_STATE = restored
  assert.deepEqual(json("status", first.receipt.run), status)
  assert.equal(json("registration", "release").paused, true)
  console.log(
    "Passed: pinned annotated and lightweight tags, controller recheck, replacement, mixed object formats and checkout-free restore",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
