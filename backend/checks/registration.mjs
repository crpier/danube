import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const home = mkdtempSync(join(tmpdir(), "danube-registration-"))
const cwd = join(home, "checkout")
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
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    env,
    cwd,
    encoding: "utf8",
  }).trim()
function cli(args, refusal, opts = {}) {
  const p = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: 60000, ...opts })
  if (p.error) throw p.error
  assert.equal(p.status, refusal ? 2 : 0, p.stderr)
  if (refusal) {
    assert.match(p.stderr, refusal)
    assert.equal(p.stdout, "")
  }
  return p.stdout
}
const json = (...args) => JSON.parse(cli(args))
const write = (file, data) => writeFileSync(join(cwd, file), data)
const commit = (name) => {
  git("add", ".")
  git("commit", "-qm", name)
  return git("rev-parse", "HEAD")
}
const sha = (s) => createHash("sha256").update(s).digest("hex")
const lib = "danube/lib/version.blood"
const pipeline = "danube/pipelines/shared.blood"
const script = "tools/read.sh"
const helper = `namespace helpers
pub fn version(id: str) -> ci.Task {
    ci.Task { id: id.clone(), label:"Read version", files:["version","tools/read.sh"],
      script: "printf 'approved:'; sh tools/read.sh" }
}`
const options = [
  "--pipeline",
  "shared",
  "--library",
  `version@${sha(helper)}`,
  "--fixed",
  script,
  "--input",
  "version",
]
try {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  git("init", "-q", "-b", "main")
  write(lib, helper)
  write(script, "cat version\n")
  const approved = commit("Reviewed")
  git("switch", "-qc", "feature/test")
  write(lib, helper.replace("approved:", "proposal:"))
  write(pipeline, readFileSync(join(cwd, pipeline), "utf8").replace('"read"', '"branch"'))
  write(script, "echo branch-script\n")
  write("version", "2.0.0\n")
  const tip = commit("Branch")
  write(lib, "invalid worktree source")
  write("version", "uncommitted")
  const index = readFileSync(join(cwd, ".git/index"))
  const trial = [
    "check",
    "--commit",
    tip,
    "--pipeline",
    "shared",
    "--library",
    "version",
    "--input",
    script,
    "--input",
    "version",
  ]
  cli([...trial, "--plan", "--staged"], /conflicting/)
  cli(["check", "--commit", "HEAD", "--plan"], /complete Git commit/)
  const preview = json(...trial, "--plan")
  assert.equal(preview.base, tip)
  assert.equal(preview.scope, "commit")
  assert.ok(!existsSync(state))
  const activate = ["activate", "test", approved, "feature/test", ...options]
  const proposal = json(...activate, "--plan")
  assert.equal(proposal.preview, true)
  assert.equal(proposal.paused, false)
  assert.equal(proposal.before, null)
  assert.equal(proposal.after.pipeline, "shared")
  assert.deepEqual(proposal.after.evaluator, {
    executable: sha(readFileSync(env.DANUBE_EVALUATOR)),
    wasmtime: sha(readFileSync(join(env.DANUBE_WASMTIME_LIB, "libwasmtime.so"))),
  })
  assert.deepEqual(proposal.after.files, [
    { path: script, fixed: true, digest: sha("cat version\n") },
    { path: "version", fixed: false },
  ])
  assert.equal(proposal.after.libraries[0].digest, sha(helper))
  assert.equal(proposal.after.stages[0].jobs[0].id, "read")
  assert.doesNotMatch(JSON.stringify(proposal), /approved:|cat version|\.git|uncommitted/)
  assert.ok(!existsSync(state))
  cli([...activate, "--expect", "0".repeat(64)], /differs from preview/)
  assert.ok(!existsSync(join(state, "objects")))
  const active = json(...activate, "--expect", proposal.after.activation)
  assert.equal(active.activation, proposal.after.activation)
  assert.equal(active.paused, false)
  assert.match(active.activation, /^[0-9a-f]{64}$/)
  assert.deepEqual(json("registration", "test"), active)
  cli(activate, /already registered/)
  cli(["activate", "other", tip, "feature/test", ...options], /digest mismatch/)
  const plan = json("poll", "test", "--plan")
  assert.equal(plan.receipt, null)
  const missing = spawnSync(bin, ["verdict", "test", active.activation, tip], {
    cwd,
    env,
    encoding: "utf8",
  })
  assert.equal(missing.status, 3, missing.stderr)
  assert.equal(JSON.parse(missing.stdout).state, "missing")
  assert.deepEqual(plan.fixed, [script])
  assert.deepEqual(plan.inputs, ["version"])
  assert.equal(plan.checkout.definition, approved)
  assert.equal(plan.checkout.subject, tip)
  assert.ok(!existsSync(join(state, "danube.db")))
  const push = ["deliver", "test", "push-1", active.activation, tip]
  const original = json(...push)
  assert.deepEqual(json("delivery", "test", "push-1"), original)
  assert.equal(original.observed, tip)
  const first = json("poll", "test")
  const run = first.receipt.run
  assert.equal(original.run, run)
  assert.equal(json("deliver", "test", "push-2", active.activation, tip).run, run)
  cli(["deliver", "test", "push-1", active.activation, approved], /conflict/)
  const stale = json("deliver", "test", "older", active.activation, approved)
  assert.equal(stale.run, null)
  assert.equal(stale.observed, tip)
  cli(["delivery", "test", "missing"], /Unknown Git delivery/)
  assert.equal(first.source, plan.source)
  assert.deepEqual(json("poll", "test"), first)
  const other = join(home, "other")
  cpSync(cwd, other, { recursive: true })
  cli(["poll", "test"], /another repository/, { cwd: other })
  cli(["pause", "test", "0".repeat(64)], /Stale activation/)
  assert.equal(json("pause", "test", active.activation).paused, true)
  assert.deepEqual(json(...push), original)
  cli(["deliver", "test", "refused", active.activation, tip], /paused/)
  cli(["poll", "test"], /paused/)
  const resumed = json("unpause", "test", active.activation)
  assert.deepEqual(resumed, { ...active, resumes: 1 })
  assert.deepEqual(json("unpause", "test", active.activation), resumed)
  assert.deepEqual(json("poll", "test"), first)
  assert.match(cli(trial), /proposal:branch-script/)
  assert.equal(readFileSync(join(cwd, "version"), "utf8"), "uncommitted")
  assert.deepEqual(readFileSync(join(cwd, ".git/index")), index)
  write("version", "3.0.0\n")
  const later = commit("New tip, invalid proposal")
  assert.deepEqual(json(...push), original)
  const delayed = json("deliver", "test", "late", active.activation, tip)
  assert.equal(delayed.run, run)
  assert.equal(delayed.observed, later)
  const pollEnv = {
    ...env,
    DANUBE_BLOOD_DIR: "",
    DANUBE_RUST_LIB: "",
    DANUBE_NATIVE_DIR: "",
  }
  const offline = { env: { ...pollEnv, DANUBE_EVALUATOR: "" } }
  cli(["poll", "test"], /409/, offline)
  cli(["deliver", "test", "unavailable", active.activation, later], /conflict/, offline)
  cli(["delivery", "test", "unavailable"], /Unknown Git delivery/)
  const second = JSON.parse(cli(["poll", "test"], null, { env: pollEnv }))
  assert.deepEqual(JSON.parse(cli(["poll", "test"], null, offline)), second)
  assert.notEqual(second.receipt.run, run)
  assert.equal(second.checkout.subject, later)
  // No delivery, schedule or placement record references this activation.
  const soloArgs = ["activate", "solo", approved, "feature/test", ...options]
  for (const bad of ["0", "03", "-1", "86401"]) {
    cli([...soloArgs, "--queue-timeout", bad, "--plan"], /queue-timeout/)
  }
  const bounded = [...soloArgs, "--queue-timeout", "2"]
  cli([...bounded, "--queue-timeout", "3"], /one --queue-timeout/)
  const timed = json(...bounded, "--plan").after
  assert.equal(timed.queue_seconds, 2)
  cli([...soloArgs, "--expect", timed.activation], /differs from preview/)
  const solo = json(...bounded, "--expect", timed.activation)
  const unbounded = json("replace", "solo", solo.activation, ...soloArgs.slice(2), "--plan")
  assert.deepEqual(unbounded.changes, ["queue_timeout"])
  assert.equal(unbounded.after.queue_seconds, undefined)
  assert.equal(json("poll", "solo", "--plan").queue_seconds, 2)
  const only = json("poll", "solo").receipt
  const until = Date.parse(json("status", only.run).queue_deadline)
  await delay(Math.max(0, until + 10 - Date.now()))
  assert.deepEqual(json("poll", "solo").receipt, only)
  const cancelled = json("status", only.run)
  assert.equal(cancelled.conclusion, "cancelled")
  assert.equal(cancelled.jobs[0].attempt, null)
  assert.ok(Date.parse(cancelled.queue_expired) >= until)
  const stopped = json("diagnose", only.run)
  assert.equal(stopped.conclusion, "cancelled")
  assert.equal(stopped.queue_expired, cancelled.queue_expired)
  assert.deepEqual(stopped.failures, [])
  assert.deepEqual(stopped.decisions, [])
  const expired = spawnSync(bin, ["verdict", "solo", solo.activation, later], {
    cwd,
    env,
    encoding: "utf8",
  })
  assert.equal(expired.status, 1, expired.stderr)
  assert.equal(JSON.parse(expired.stdout).state, "cancelled")
  rmSync(join(cwd, "version"))
  symlinkSync("tools/read.sh", join(cwd, "version"))
  commit("Invalid input")
  cli(["poll", "test"], /regular staged file/)
  cli(["replace", "test", active.activation, later, "feature/test", ...options], /digest mismatch/)
  assert.deepEqual(json("registration", "test"), resumed)
  const replace = ["replace", "test", active.activation, approved, "main", ...options]
  const updated = join(home, "evaluator")
  cpSync(env.DANUBE_EVALUATOR, updated)
  appendFileSync(updated, "new build")
  const alternative = { env: { ...env, DANUBE_EVALUATOR: updated } }
  const upgrade = JSON.parse(cli([...replace, "--plan"], null, alternative))
  assert.deepEqual(upgrade.changes, ["branch", "evaluator"])
  assert.equal(upgrade.after.evaluator.executable, sha(readFileSync(updated)))
  cli([...replace, "--expect", upgrade.after.activation], /differs from preview/)
  const names = () => readdirSync(join(state, "objects")).sort()
  const inventory = names()
  const edited = [
    "replace",
    "test",
    active.activation,
    tip,
    "main",
    ...trial.slice(3),
    "--cron",
    "0 1 * * *",
  ]
  const edits = json(...edited, "--plan")
  assert.equal(edits.after.prior_period, "2")
  assert.deepEqual(edits.before, proposal.after)
  assert.deepEqual(edits.changes, [
    "definition",
    "entry",
    "branch",
    "schedule",
    "module",
    "libraries",
    "files",
    "graph",
  ])
  assert.equal(edits.after.stages[0].jobs[0].id, "branch")
  assert.deepEqual(edits.after.files[0], { path: script, fixed: false })
  assert.doesNotMatch(JSON.stringify(edits), /proposal:|branch-script|2\.0\.0|\.git/)
  cli([...replace, "--expect", edits.after.activation], /differs from preview/)
  cli([...replace, "--expect", edits.after.activation, "--plan"], /without --plan/)
  assert.deepEqual(names(), inventory)
  assert.deepEqual(json("registration", "test"), resumed)
  json("pause", "test", active.activation)
  cli([...edited, "--expect", edits.after.activation], /differs from preview/)
  const checked = json(...replace, "--plan")
  assert.equal(checked.after.prior_period, "3")
  assert.equal(checked.paused, true)
  assert.deepEqual(checked.changes, ["branch"])
  const next = json(...replace, "--expect", checked.after.activation)
  assert.equal(next.activation, checked.after.activation)
  assert.equal(next.paused, true)
  assert.equal(next.resumes, undefined)
  cli(["poll", "test"], /paused/)
  json("unpause", "test", next.activation)
  cli(["verdict", "test", active.activation, tip], /Stale activation/)
  assert.notEqual(next.activation, active.activation)
  assert.deepEqual(json(...push), original)
  cli(["deliver", "test", "new", active.activation, later], /Stale activation/)
  cli(["pause", "test", active.activation], /Stale activation/)
  assert.equal(json("poll", "test", "--plan").checkout.subject, approved)
  rmSync(cwd, { recursive: true, force: true })
  assert.deepEqual(JSON.parse(cli(push, null, { cwd: home })), original)
  const why = ["delivery", "test", "push-1", "--explain"]
  const historical = JSON.parse(cli(why, null, { cwd: home, env: pollEnv }))
  assert.equal(historical.reference, "refs/heads/feature/test")
  assert.equal(historical.receipt.event.activation, active.activation)
  assert.equal(historical.current.activation, next.activation)
  assert.equal(historical.definition, approved)
  assert.equal(historical.result.source, first.source)
  const registration = ["registration", "test"]
  const inspect = (...args) =>
    JSON.parse(cli([...registration, ...args], null, { cwd: home, env: pollEnv }))
  assert.deepEqual(inspect("--diff", next.activation), {
    name: "test",
    preview: false,
    changes: ["branch"],
    before: proposal.after,
    after: checked.after,
  })
  assert.deepEqual(inspect("--diff", active.activation).after, proposal.after)
  assert.deepEqual(
    inspect("--history").items.map((x) => x.activation),
    [next.activation, active.activation],
  )
  assert.deepEqual(inspect("--history", active.activation).items, [])
  cli([...registration, "--diff", edits.after.activation], /outside registration history/, { cwd: home })
  cli([...registration, "--history", next.activation.slice(1)], /Usage/, { cwd: home })
  const path = join(state, "objects", active.activation)
  const stored = readFileSync(path)
  writeFileSync(path, "bad")
  cli(why, /explanation unavailable/, { cwd: home })
  cli([...registration, "--history"], /digest mismatch/, { cwd: home })
  cli([...registration, "--diff", next.activation], /digest mismatch/, { cwd: home })
  writeFileSync(path, stored)
  // Extend the isolated chain without rebuilding the same validator 16 times.
  const chain = [next.activation, active.activation]
  for (let i = 0; i < 16; i++) {
    const data = JSON.stringify({ ...JSON.parse(stored), previous: chain[0] })
    chain.unshift(sha(data))
    writeFileSync(join(state, "objects", chain[0]), data)
  }
  writeFileSync(join(state, "registrations/test"), JSON.stringify({ activation: chain[0], paused: true }))
  const page = inspect("--history")
  assert.equal(page.before, chain[15])
  const last = inspect("--history", page.before)
  assert.equal(last.before, null)
  assert.deepEqual(
    [...page.items, ...last.items].map((x) => x.activation),
    chain,
  )
  for (const [item, version] of [
    [first, "2.0.0"],
    [second, "3.0.0"],
  ]) {
    cli(["supervise", "--once"], null, { cwd: home })
    const status = JSON.parse(cli(["status", item.receipt.run], null, { cwd: home }))
    assert.equal(status.conclusion, "succeeded")
    assert.equal(status.jobs[0].id, "read")
    assert.deepEqual(status.checkout, item.checkout)
    assert.equal(cli(["logs", status.jobs[0].attempt], null, { cwd: home }), `approved:${version}\n`)
  }
  const audit = (refusal) => {
    const result = spawnSync(join(root, "danube-controller"), ["audit"], {
      cwd: state,
      env,
      encoding: "utf8",
    })
    assert.equal(result.status, refusal ? 1 : 0, result.stderr)
    if (refusal) assert.match(result.stderr, refusal)
  }
  audit()
  const soloPath = join(state, "registrations/solo")
  const soloBytes = readFileSync(soloPath)
  rmSync(soloPath)
  audit(/Run outside retained registration history/)
  const soloRecord = JSON.parse(readFileSync(join(state, "objects", solo.activation)))
  const replaceHead = (record) => {
    const bytes = JSON.stringify(record)
    const id = sha(bytes)
    writeFileSync(join(state, "objects", id), bytes)
    writeFileSync(soloPath, JSON.stringify({ activation: id, paused: true }))
    return id
  }
  // A valid but disconnected replacement leaves the original bytes intact.
  replaceHead({ ...soloRecord, branch: "main" })
  audit(/Run outside retained registration history/)
  const replacement = { ...soloRecord, previous: solo.activation }
  replaceHead({ ...replacement, repository: "/different/repo" })
  audit(/Registration repository changed/)
  replaceHead({ ...replacement, branch: "main", extra: true })
  audit(/Invalid activation record/)
  for (const edit of [
    { validator: "1".repeat(64) },
    { definition: later },
    { fixed: [script, script] },
    { fixed: ["unknown"] },
  ]) {
    const bad = replaceHead({ ...replacement, ...edit })
    replaceHead({ ...replacement, previous: bad })
    audit(/Invalid activated template/)
  }
  writeFileSync(soloPath, soloBytes)
  audit()
  console.log(
    "Passed: preview-pinned activation, validator changes, paged history, independent trial, frozen scripts and helpers, paused replacement, idempotent polling, checkout-free execution and detached history refusal",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
