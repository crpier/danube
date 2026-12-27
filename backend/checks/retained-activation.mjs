import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"

// Keep the same subject and the same enrolled worker. The recovery
// decision alone must be sufficient to distinguish the two admissions.
const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const server = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-reactivate-"))
const cwd = join(home, "checkout")
const worker = join(home, "worker")
const state = join(home, "state")
const archive = join(home, "archive")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_ENROLLMENT: worker,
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
function cli(args, code = 0) {
  const proc = spawnSync(join(root, "danube"), args, { cwd, env, timeout: 60000, encoding: "utf8" })
  if (proc.error) throw proc.error
  assert.equal(proc.status, code, `${args.join(" ")}: ${proc.stderr}`)
  if (code === 2) {
    assert.equal(proc.stdout, "")
    return proc.stderr
  }
  return proc.stdout.trim()
}
const json = (...args) => JSON.parse(cli(args))
const offline = (...args) =>
  execFileSync(server, args, { cwd: env.DANUBE_STATE, env, encoding: "utf8" }).trim()
let child
async function stop() {
  if (child && child.exitCode === null && !child.signalCode) {
    const closed = once(child, "exit")
    child.kill("SIGKILL")
    await closed
  }
  delete env.DANUBE_PORT
}
try {
  for (const dir of [state, worker, cwd]) mkdirSync(dir, { mode: 0o700 })
  offline("bootstrap")
  json("worker-admin", worker, "init", env.DANUBE_NATIVE_DIR, "--slots", "1")
  const policy = json("workers", "restrict")
  const { pin, image } = json("doctor", "--worker").worker
  git("init", "-q", "-b", "main")
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  const entry = join(cwd, "danube/pipelines/check.blood")
  writeFileSync(
    entry,
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Read", tasks:[
        ci.Task { id:"verify",label:"Verify",input:"version",script:"test \\"$1\\" = reviewed" },
    ] })
}`,
  )
  writeFileSync(join(cwd, "version"), "reviewed")
  git("add", ".")
  git("commit", "-qm", "Subject")
  const commit = git("rev-parse", "HEAD")
  git("tag", "-a", "candidate", "-m", "Approved", commit)
  const tag = "refs/tags/candidate"
  const tagObject = git("rev-parse", tag)
  const tagArgs = ["activate", "candidate", commit, "--tag", tag, "--input", "version"]
  const tagPlan = json(...tagArgs, "--plan")
  const tagged = json(...tagArgs, "--expect", tagPlan.after.activation)
  const { activation } = json(
    "activate",
    "checks",
    commit,
    "main",
    "--input",
    "version",
    "--cron",
    "* * * * *",
  )
  const grant = (generation, id) => [
    "workers",
    "allow",
    generation,
    "0",
    pin,
    image,
    "--validation",
    "checks",
    id,
  ]
  json(...grant(policy.generation, activation))
  const original = json("poll", "checks").receipt.run
  cli(["supervise", "--once"])
  const verdict = (id) => ["verdict", "checks", id, commit]
  const prior = json(...verdict(activation))
  assert.equal(prior.run, original)
  const replace = (generation) => ["replace", "checks", activation, "--retained", "--recovery", generation]
  assert.match(cli([...replace(policy.generation), "--plan"], 2), /restor/i)
  const digest = offline("backup", archive)
  const newCheck = ["activate", "added", commit, "main", "--input", "version"]
  const before = json(...newCheck, "--plan").after
  assert.equal(before.approval_generation, undefined)
  const restore = (name) => {
    env.DANUBE_STATE = join(home, name)
    mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
    return JSON.parse(offline("restore", archive, digest)).generation
  }
  const other = restore("other")
  const sibling = json(...newCheck, "--plan").after
  assert.equal(sibling.approval_generation, other)
  const stale = json(...replace(other), "--plan").after.activation
  const generation = restore("restored")
  const current = json(...newCheck, "--plan").after
  assert.equal(current.approval_generation, generation)
  assert.equal(current.snapshot, sibling.snapshot)
  for (const old of [before, sibling]) {
    assert.match(cli([...newCheck, "--expect", old.activation], 2), /differs from preview/)
  }
  const added = json(...newCheck, "--expect", current.activation)
  const addedPath = join(env.DANUBE_STATE, "registrations/added")
  const object = (id) => join(env.DANUBE_STATE, "objects", id)
  const raw = JSON.parse(readFileSync(object(added.activation)))
  const borrowed = JSON.stringify({ ...raw, approval_generation: other })
  assert.equal(createHash("sha256").update(borrowed).digest("hex"), sibling.activation)
  writeFileSync(object(sibling.activation), borrowed)
  writeFileSync(addedPath, JSON.stringify({ ...added, activation: sibling.activation }))
  assert.throws(() => offline("audit"), /generation for activation approval/)
  assert.match(cli(["verdict", "added", sibling.activation, commit], 2), /Cannot establish/)
  writeFileSync(addedPath, JSON.stringify(added))
  assert.deepEqual(json("registration", "added", "--diff", added.activation).after, current)
  assert.equal(json("registration", "added", "--history").items[0].approval_generation, generation)
  // Retained renewals still need neither compiler nor working copy.
  delete env.DANUBE_BLOOD_DIR
  delete env.DANUBE_RUST_LIB
  writeFileSync(entry, "This must never be compiled")
  const renewTag = ["replace", "candidate", tagged.activation, "--retained", "--recovery", generation]
  const tagPreview = json(...renewTag, "--plan")
  assert.deepEqual(tagPreview.changes, ["renewal"])
  assert.equal(tagPreview.after.tag.object, tagObject)
  git("tag", "-fa", "candidate", "-m", "Different annotation", commit)
  assert.match(cli([...renewTag, "--expect", tagPreview.after.activation], 2), /tag changed/)
  assert.match(cli([...renewTag, "--plan"], 2), /tag changed/)
  git("update-ref", tag, tagObject)
  const renewedTag = json(...renewTag, "--expect", tagPreview.after.activation)
  assert.ok(renewedTag.paused)
  assert.match(cli([...renewTag.with(2, renewedTag.activation), "--plan"], 2), /Cannot renew/)
  const args = replace(generation)
  const plan = () => json(...args, "--plan")
  const apply = (id) => [...args, "--expect", id]
  assert.match(cli(args, 2), /Usage/)
  assert.match(cli([...replace(other), "--plan"], 2), /generation/i)
  const first = plan()
  assert.notEqual(first.after.activation, stale)
  assert.match(cli(apply(stale), 2), /preview/)
  const path = (id) => join(env.DANUBE_STATE, "objects", id)
  assert.ok(!existsSync(path(first.after.activation)))
  json("unpause", "checks", activation, "--recovery", generation)
  assert.match(cli(apply(first.after.activation), 2), /paused/)
  assert.deepEqual(JSON.parse(cli(verdict(activation), 3)), { archived: generation, verdict: prior })
  json("pause", "checks", activation)
  assert.match(cli(apply(first.after.activation), 2), /preview/)
  child = spawn(server, ["serve"], { env, cwd: env.DANUBE_STATE, stdio: ["ignore", "pipe", "inherit"] })
  await once(createInterface({ input: child.stdout }), "line", { signal: AbortSignal.timeout(5000) })
  env.DANUBE_PORT = "auto"
  const proposal = plan()
  const id = proposal.after.activation
  assert.deepEqual(proposal.changes, ["renewal"])
  assert.deepEqual(proposal.after, {
    ...proposal.before,
    previous: activation,
    activation: id,
    renewal: { generation, resumes: 1 },
  })
  assert.equal(proposal.paused, true)
  const bytes = readFileSync(path(proposal.after.module))
  writeFileSync(path(proposal.after.module), "bad")
  cli(apply(id), 2)
  writeFileSync(path(proposal.after.module), bytes)
  env.DANUBE_REPLAY_EVALUATOR = env.DANUBE_EVALUATOR
  env.DANUBE_EVALUATOR = "/usr/bin/false"
  assert.match(cli(apply(id), 2), /evaluator/i)
  env.DANUBE_EVALUATOR = env.DANUBE_REPLAY_EVALUATOR
  delete env.DANUBE_REPLAY_EVALUATOR
  assert.deepEqual(plan(), proposal)
  const installed = json(...apply(id))
  assert.equal(installed.activation, id)
  assert.equal(installed.paused, true)
  assert.match(cli(apply(id), 2), /Stale activation/)
  assert.match(cli(["poll", "checks"], 2), /paused/)
  assert.equal(json("registration", "checks", "--history").items[0].renewal.generation, generation)
  json("unpause", "checks", id, "--recovery", generation)
  assert.equal(JSON.parse(cli(verdict(id), 3)).state, "missing")
  assert.match(cli(["poll", "checks"], 2), /409/)
  assert.match(cli(grant(generation, activation), 2), /conflict/)
  json(...grant(generation, id))
  const fresh = json("poll", "checks").receipt.run
  assert.notEqual(fresh, original)
  cli(["supervise", "--once"])
  assert.equal(json(...verdict(id)).run, fresh)
  assert.equal(json("status", original).conclusion, "succeeded")
  await stop()
  offline("audit")
  // Neither changing the schedule nor borrowing an unrelated recovery
  // decision can produce a valid renewal, even with a matching digest.
  const record = JSON.parse(readFileSync(path(id)))
  const pointer = join(env.DANUBE_STATE, "registrations/checks")
  const head = json("registration", "checks")
  for (const edit of [{ cron: "0 * * * *" }, { renewal: { ...record.renewal, generation: other } }]) {
    const text = JSON.stringify({ ...record, ...edit })
    const bad = createHash("sha256").update(text).digest("hex")
    writeFileSync(path(bad), text)
    writeFileSync(pointer, JSON.stringify({ ...head, activation: bad }))
    assert.match(cli(verdict(bad), 2), /Cannot establish/)
    assert.throws(() => offline("audit"), /renewal/)
  }
  writeFileSync(pointer, JSON.stringify(head))
  const second = join(home, "second")
  const manifest = offline("backup", second)
  env.DANUBE_STATE = join(home, "next")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  const next = JSON.parse(offline("restore", second, manifest)).generation
  const later = json(...replace(next).with(2, id), "--plan")
  assert.notEqual(later.after.activation, id)
  assert.equal(later.after.snapshot, proposal.after.snapshot)
  json("unpause", "checks", id, "--recovery", next)
  assert.equal(JSON.parse(cli(verdict(id), 3)).verdict.run, fresh)
  offline("audit")
  console.log(
    "Passed: generation-bound validator renewal, stale preview refusal and fresh same-commit validation",
  )
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
