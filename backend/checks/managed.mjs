import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const home = mkdtempSync(join(tmpdir(), "danube-managed-"))
const app = join(home, "app")
const defs = join(home, "validators")
const copy = join(home, "other")
const state = join(home, "state")
const env = {
  HOME: home,
  PATH: "/usr/bin",
  TMPDIR: home,
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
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
function cli(cwd, args, error) {
  const p = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, error ? 2 : 0, p.stderr)
  if (error) {
    assert.match(p.stderr, error)
    assert.equal(p.stdout, "")
    return
  }
  return JSON.parse(p.stdout)
}
const write = (base, path, text) => {
  mkdirSync(resolve(base, path, ".."), { recursive: true })
  writeFileSync(join(base, path), text)
}
const programs = "danube/pipelines/"
const rule = programs + "shared.blood"
const lib = "danube/lib/version.blood"
const script = "tools/read.sh"
try {
  for (const [cwd, format] of [
    [app, "sha1"],
    [defs, "sha256"],
  ]) {
    mkdirSync(cwd)
    git(cwd, "init", "-q", "-b", "main", `--object-format=${format}`)
  }
  write(app, "version", "first\n")
  const initial = commit(app)
  assert.deepEqual(cli(app, ["discover"]), { commit: initial, entries: [], excluded: [] })
  write(defs, rule, readFileSync(join(import.meta.dirname, "repository", rule)))
  write(
    defs,
    lib,
    `namespace helpers
pub fn version(id: str) -> ci.Task {
  ci.Task { id: id.clone(), label:"Read version", files:["version","tools/read.sh"],
    script: "sh tools/read.sh" }
}`,
  )
  write(defs, script, "printf 'checked:'; cat version\n")
  write(defs, programs + "broken.blood", "invalid Blood")
  write(defs, programs + "sub/nested.blood", "nested")
  write(defs, programs + "TooBig.blood", "invalid key")
  write(defs, programs + "large.blood", "x".repeat(65537))
  symlinkSync("shared.blood", join(defs, programs + "linked.blood"))
  const approved = commit(defs)
  write(defs, rule, "invalid checkout source")
  write(defs, programs + "unstaged.blood", "uncommitted")
  const list = cli(defs, ["discover", "--commit", approved])
  assert.equal(list.commit, approved)
  assert.deepEqual(
    list.entries.map((e) => e.name),
    ["broken", "shared"],
  )
  assert.equal(list.entries[1].blob, git(defs, "rev-parse", `${approved}:${rule}`))
  assert.deepEqual(
    list.excluded.map((e) => e.reason),
    ["invalid_name", "oversized", "not_regular"],
  )
  assert.deepEqual(cli(defs, ["discover"]), list)
  cli(defs, ["discover", "--commit", "HEAD"], /Usage/)
  assert.ok(!existsSync(state))
  const base = [
    "activate",
    "required",
    approved,
    "main",
    "--pipeline",
    "shared",
    "--library",
    "version",
    "--fixed",
    script,
    "--input",
    "version",
  ]
  const args = [...base, "--definitions", defs]
  cli(app, [...base, "--definitions", "relative", "--plan"], /absolute definition/)
  cli(app, [...base, "--definitions", app, "--plan"], /separate repository/)
  cli(app, [...base, "--definitions", join(defs, "danube"), "--plan"], /repository root/)
  cli(
    app,
    ["activate", "bad", approved, "main", "--definitions", defs, "--pipeline", "broken", "--plan"],
    /Compilation failed/,
  )
  const proposal = cli(app, [...args, "--plan"])
  assert.match(proposal.after.provider, /^[0-9a-f]{64}$/)
  assert.doesNotMatch(JSON.stringify(proposal), /validators|checked:/)
  assert.ok(!existsSync(state))
  cpSync(defs, copy, { recursive: true })
  cli(app, [...base, "--definitions", copy, "--expect", proposal.after.activation], /differs from preview/)
  write(app, rule, "invalid app validator")
  write(app, lib, "invalid app helper")
  write(app, script, "echo substituted")
  write(app, "version", "second\n")
  const subject = commit(app)
  const { activation } = cli(app, [...args, "--expect", proposal.after.activation])
  assert.equal(activation, proposal.after.activation)
  const alt = cli(app, [
    "replace",
    "required",
    activation,
    ...base.slice(2),
    "--definitions",
    copy,
    "--plan",
  ])
  assert.deepEqual(alt.changes, ["provider"])
  // Two independent application roots share one reviewed definition.
  // Preview the same update for both, then approve it only for the peer.
  const peer = join(home, "peer")
  cpSync(app, peer, { recursive: true })
  write(peer, "version", "peer\n")
  const peerTip = commit(peer)
  const peerArgs = args.with(1, "peer")
  const peerPlan = cli(peer, [...peerArgs, "--plan"]).after
  assert.equal(peerPlan.provider, proposal.after.provider)
  assert.equal(peerPlan.snapshot, proposal.after.snapshot)
  assert.notEqual(peerPlan.activation, activation)
  const peerOld = cli(peer, [...peerArgs, "--expect", peerPlan.activation]).activation
  git(defs, "restore", rule)
  write(defs, script, "printf 'revised:'; cat version\n")
  const revised = commit(defs)
  const replacement = (name, prior) => ["replace", name, prior, revised, ...args.slice(3)]
  const appUpdate = replacement("required", activation)
  const peerUpdate = replacement("peer", peerOld)
  const a = cli(app, [...appUpdate, "--plan"])
  const b = cli(peer, [...peerUpdate, "--plan"])
  assert.deepEqual(a.changes, ["definition", "files"])
  assert.deepEqual(a.changes, b.changes)
  assert.equal(a.after.snapshot, b.after.snapshot)
  assert.notEqual(a.after.activation, b.after.activation)
  cli(app, [...appUpdate, "--expect", b.after.activation], /differs from preview/)
  cli(peer, [...peerUpdate, "--expect", a.after.activation], /differs from preview/)
  const peerActive = cli(peer, [...peerUpdate, "--expect", b.after.activation]).activation
  assert.equal(cli(app, ["registration", "required"]).activation, activation)
  assert.equal(cli(peer, ["registration", "peer"]).activation, peerActive)
  assert.deepEqual(
    cli(app, ["registration", "required", "--history"]).items.map((x) => x.definition),
    [approved],
  )
  assert.deepEqual(
    cli(peer, ["registration", "peer", "--history"]).items.map((x) => x.definition),
    [revised, approved],
  )
  const snapshot = JSON.parse(readFileSync(join(state, "objects", proposal.after.snapshot)))
  assert.equal(snapshot.files.find((file) => file.name === "version").text, "")
  const before = git(app, "status", "--porcelain")
  for (const folder of [defs, copy]) rmSync(folder, { recursive: true })
  const peerPoll = cli(peer, ["poll", "peer"])
  assert.equal(peerPoll.checkout.definition, revised)
  assert.equal(peerPoll.checkout.subject, peerTip)
  rmSync(peer, { recursive: true })
  execFileSync(bin, ["supervise", "--once"], { cwd: home, env, stdio: "pipe", timeout: 60000 })
  const peerRun = cli(home, ["status", peerPoll.receipt.run])
  assert.equal(peerRun.conclusion, "succeeded")
  assert.equal(
    execFileSync(bin, ["logs", peerRun.jobs[0].attempt], { cwd: home, env, encoding: "utf8" }),
    "revised:peer\n",
  )
  const plan = cli(app, ["poll", "required", "--plan"])
  assert.equal(plan.checkout.provider, proposal.after.provider)
  assert.equal(plan.checkout.definition, approved)
  assert.equal(plan.checkout.subject, subject)
  assert.deepEqual(plan.inputs, ["version"])
  assert.deepEqual(plan.fixed, [script])
  const event = cli(app, ["deliver", "required", "push-1", activation, subject])
  assert.equal(event.run, cli(app, ["poll", "required"]).receipt.run)
  assert.equal(git(app, "status", "--porcelain"), before)
  rmSync(join(app, "version"))
  commit(app)
  cli(app, ["poll", "required"], /Missing input/)
  rmSync(app, { recursive: true })
  delete env.DANUBE_BLOOD_DIR
  delete env.DANUBE_RUST_LIB
  // Simulate a materialized run pointing at a different, internally
  // hash-consistent capture. A fixed file must match its original template.
  const capture = JSON.parse(readFileSync(join(state, "objects", plan.source)))
  capture.files.find((file) => file.name === script).text = "echo changed\n"
  const raw = JSON.stringify(capture)
  const digestOfCapture = createHash("sha256").update(raw).digest("hex")
  const redirect = (source, command = true) => {
    const db = new DatabaseSync(join(state, "danube.db"))
    db.prepare("UPDATE runs SET source = ? WHERE id = ?").run(source, event.run)
    if (command)
      db.prepare(
        "UPDATE transitions SET command=json_set(command,'$.source',?) WHERE run=? AND revision=1",
      ).run(source, event.run)
    db.close()
  }
  writeFileSync(join(state, "objects", digestOfCapture), raw)
  redirect(digestOfCapture, false)
  cli(home, ["supervise", "--once"], /Database error/)
  redirect(digestOfCapture)
  cli(home, ["resume", event.run], /differs from activated validator/)
  cli(home, ["supervise", "--once"], /Retained source unavailable/)
  assert.equal(cli(home, ["status", event.run]).source_issue, "activation")
  assert.equal(cli(home, ["status", event.run]).revision, 1)
  redirect(plan.source)
  rmSync(join(state, "objects", digestOfCapture))
  execFileSync(bin, ["supervise", "--once"], { cwd: home, env, stdio: "pipe", timeout: 60000 })
  const result = cli(home, ["status", event.run])
  assert.equal(result.conclusion, "succeeded")
  const verdict = ["verdict", "required", activation, subject]
  const confirmed = cli(home, verdict)
  assert.equal(confirmed.run, event.run)
  assert.equal(confirmed.definition, approved)
  assert.equal(confirmed.state, "succeeded")
  assert.deepEqual(result.checkout, plan.checkout)
  assert.equal(
    execFileSync(bin, ["logs", result.jobs[0].attempt], { cwd: home, env, encoding: "utf8" }),
    "checked:second\n",
  )
  const backup = join(home, "backup")
  const controller = join(root, "danube-controller")
  const digest = execFileSync(controller, ["backup", backup], { cwd: state, env, encoding: "utf8" }).trim()
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  execFileSync(controller, ["restore", backup, digest], { cwd: restored, env })
  env.DANUBE_STATE = restored
  assert.equal(cli(home, ["registration", "required"]).paused, true)
  cli(home, verdict, /paused/)
  assert.deepEqual(cli(home, ["registration", "required", "--diff", activation]).after, proposal.after)
  assert.deepEqual(cli(home, ["status", event.run]), result)
  assert.equal(cli(home, ["registration", "peer"]).paused, true)
  assert.deepEqual(cli(home, ["registration", "peer", "--diff", peerActive]).after, b.after)
  assert.deepEqual(cli(home, ["status", peerPoll.receipt.run]), peerRun)
  console.log(
    "Passed: committed discovery, exclusions, distinct validator and application repositories, mixed Git object formats, frozen scripts, provider pinning, delivery, checkout deletion and restore",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
