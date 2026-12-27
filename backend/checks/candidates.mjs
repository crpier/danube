import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { reviews, acceptanceReview } from "./reviews.mjs"
import { organizationReviews } from "./organization-reviews.mjs"
import { publication } from "./publication.mjs"
import { releaseHistory } from "./release-history.mjs"
import { provenance } from "./provenance.mjs"
import { executable } from "./scratch.mjs"
import { projectOwners } from "./owner-vm.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const home = mkdtempSync(join(tmpdir(), "danube-candidates-"))
const state = join(home, "state")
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
const json = (...args) => JSON.parse(cli(args).stdout)
const status = (id) => json("status", id)
const idOf = (p) => /^Run: ([0-9a-f-]+)/m.exec(p.stderr)[1]
const create = (...grants) => json("candidate", "create", ...grants)
// Leave the materialized graph, receipt bytes and revision count intact.
// The release reader must check the actual command before using the result.
function damage(run, check) {
  const db = new DatabaseSync(join(state, "danube.db"))
  const row = db
    .prepare("SELECT rowid,command FROM transitions WHERE run=? ORDER BY revision DESC LIMIT 1")
    .get(run)
  const change = db.prepare("UPDATE transitions SET command=? WHERE rowid=?")
  try {
    change.run("{}", row.rowid)
    assert.equal(status(run).conclusion, "succeeded")
    check()
  } finally {
    change.run(row.command, row.rowid)
    db.close()
  }
}
const build = (name) => {
  const cwd = join(home, name)
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  const project = name === "web" && process.argv.includes("--project")
  if (project) {
    const root = join(cwd, "assets", "a".repeat(90), "b".repeat(86))
    mkdirSync(root, { recursive: true })
    for (let n = 0; n < 1021; n++) writeFileSync(join(root, String(n)), `${n}\n`)
    const path = join(cwd, "danube/pipelines/package.blood")
    writeFileSync(path, readFileSync(path, "utf8").replace('id: "pack",', 'id: "pack", trees:["assets"],'))
    env.DANUBE_LOCAL_BUDGET = "build"
  }
  if (name === "binary" || name === "stable") {
    const app = executable(cwd, name === "stable" ? "checked" : "ok").toString("base64")
    writeFileSync(join(cwd, "src/message.txt"), app)
    const extend = name === "binary" && process.argv.includes("--bulk-image")
      ? `head -c ${32 * 1024 * 1024 - Buffer.from(app, "base64").length} /dev/zero >> "$DANUBE_ARTIFACT"\n`
      : ""
    writeFileSync(join(cwd, "tools/pack.sh"), `base64 -d src/message.txt > "$DANUBE_ARTIFACT"\n${extend}`)
    writeFileSync(join(cwd, "tests/expected.txt"), app)
    writeFileSync(
      join(cwd, "danube/pipelines/package.blood"),
      `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"pack",label:"Build",artifact:"payload",
        files:["src/message.txt","tools/pack.sh","tests/expected.txt"],
        script:"cmp src/message.txt tests/expected.txt && sh tools/pack.sh" }
    plan.stages.push(ci.Stage { label:"Build",tasks:[task] })
}`,
    )
  }
  const git = (...args) =>
    execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
      cwd,
      env,
      encoding: "utf8",
    }).trim()
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-qm", name)
  const sha = git("rev-parse", "HEAD")
  const activate = [
    "activate",
    name,
    sha,
    "main",
    "--pipeline",
    "package",
    "--fixed",
    "tools/pack.sh",
    "--input",
    "src/message.txt",
    "--fixed",
    "tests/expected.txt",
  ]
  if (project) {
    activate.push("--project-tree", "assets")
    const plan = JSON.parse(cli([...activate, "--plan"], 0, cwd).stdout)
    activate.push("--expect", plan.after.activation)
  }
  cli(activate, 0, cwd)
  const run = JSON.parse(cli(["poll", name], 0, cwd).stdout).receipt.run
  cli(["supervise", "--once"])
  assert.equal(status(run).conclusion, "succeeded")
  const digest = status(run).jobs[0].artifact.digest
  if (project) delete env.DANUBE_LOCAL_BUDGET
  rmSync(cwd, { recursive: true })
  return ["--import", name, run, "pack", digest]
}
function checkedImage(joint, name) {
  const bulk = name === "binary" && process.argv.includes("--bulk-image")
  if (bulk) env.DANUBE_LOCAL_BUDGET = "bulk-build"
  const grant = build(name)
  if (bulk) assert.equal(status(grant[2]).jobs[0].artifact.bytes, 32 * 1024 * 1024)
  const { candidate } = create(...grant)
  const { manifest, index } = JSON.parse(cli(["pack", ...grant.slice(2), "image"], 0, joint).stdout)
  const pipeline = (name, task) => {
    writeFileSync(
      join(joint, `danube/pipelines/${name}.blood`),
      `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Test",tasks:[${task}] })
}`,
    )
  }
  pipeline(
    "format",
    `ci.Task { id:"format",label:"Validate",testing:ci.json_tests(.Required),
    mounts:[ci.materialize(ci.imported("${name}"),"app")],
    script:r#"printf '\\177ELF' | cmp -n 4 - app
    echo '[{"name":"format","result":"passed"}]' > "$DANUBE_REPORT""# }`,
  )
  const test = idOf(cli(["check", "--pipeline", "format", "--candidate", candidate], 0, joint))
  const evidence = json("candidate", "evidence", candidate, test, "format")
  const args = ["smoke", ...grant.slice(1), "image"]
  const plan = JSON.parse(cli([...args, "--plan"], 0, joint).stdout)
  assert.deepEqual(plan.images, [{ manifest, index }])
  assert.deepEqual(plan.imports, json("candidate", "show", candidate).components)
  const run = idOf(cli([...args, "--expect", plan.source], 0, joint))
  rmSync(join(joint, "image"), { recursive: true })
  const receipt = ["candidate", "smoke", candidate, run, "probe"]
  const inspected = json(...receipt)
  assert.equal(inspected.stdout_sha256, undefined)
  const pin = (text) => createHash("sha256").update(text).digest("hex")
  const expected = name === "stable" ? "checked\n" : "scratch\n"
  for (const wrong of [expected.trim(), `${expected}\n`, ""]) {
    const mismatch = cli([...receipt, "--expect-stdout", pin(wrong)], 2)
    assert.match(mismatch.stderr, /stdout/)
    assert.equal(mismatch.stdout, "")
  }
  assert.match(cli([...receipt, "--expect-stdout", "invalid"], 2).stderr, /Usage/)
  const scratch = json(...receipt, "--expect-stdout", pin(expected))
  assert.deepEqual(scratch, { ...inspected, stdout_sha256: pin(expected) })
  assert.deepEqual(scratch.image, { manifest, index })
  assert.equal(scratch.attempt, status(run).jobs[0].attempt)
  assert.equal(scratch.cwd, "/tmp")
  assert.match(cli(["candidate", "smoke", candidate, test, "format"], 2).stderr, /scratch check/)
  const rerun = idOf(cli(["rerun", run]))
  assert.match(cli(["candidate", "smoke", candidate, rerun, "probe"], 2).stderr, /scratch check/)
  if (bulk) {
    delete env.DANUBE_LOCAL_BUDGET
    console.log({ candidate, manifest, run, bytes: 32 * 1024 * 1024 })
  }
  return { evidence, scratch, grant }
}
let signer
try {
  const api = build("api")
  const web = build("web")
  assert.equal(api[4], web[4])
  const joint = join(home, "joint")
  cpSync(join(import.meta.dirname, "repository"), joint, { recursive: true })
  const preview = create(...web, ...api, "--plan")
  const id = preview.candidate
  const path = join(state, "objects", id)
  assert.ok(!existsSync(path))
  assert.deepEqual(create(...api, ...web), preview)
  assert.deepEqual(create(...web, ...api), preview)
  assert.deepEqual(json("candidate", "show", id), preview)
  const sources = json("candidate", "sources", id)
  assert.deepEqual(
    sources.map((p) => p.alias),
    ["api", "web"],
  )
  for (const pin of sources) {
    const { registration, activation, commit } = pin.validation.subject
    assert.equal(registration, pin.alias)
    assert.equal(pin.job, "pack")
    assert.deepEqual(pin.validation, json("verdict", registration, activation, commit))
  }
  const rerun = idOf(cli(["rerun", api[2]]))
  const fresh = create("--import", "api", rerun, "pack", api[4])
  damage(api[2], () => {
    for (const command of [
      ["candidate", "create", ...api],
      ["candidate", "show", fresh.candidate],
      ["artifact", rerun, "pack"],
      ["rerun", rerun, "--plan"],
      ["pack", rerun, "pack", api[4], "damaged"],
      ["provenance", "statement", id, "api"],
      ["provenance", "export", id, "api", "--out-dir", "damaged"],
    ]) {
      assert.equal(cli(command, 2).stdout, "")
    }
    assert.ok(!existsSync(join(home, "damaged")))
  })
  assert.deepEqual(json("candidate", "show", fresh.candidate), fresh)
  assert.match(cli(["candidate", "sources", fresh.candidate], 2).stderr, /direct Git validation/)
  const active = sources[0].validation.subject.activation
  json("pause", "api", active)
  assert.match(cli(["candidate", "sources", id], 2).stderr, /current successful/)
  assert.match(
    cli(["provenance", "export", id, "api", "--out-dir", "paused"], 2).stderr,
    /current successful/,
  )
  assert.ok(!existsSync(join(home, "paused")))
  json("unpause", "api", active)
  assert.deepEqual(json("candidate", "sources", id), sources)
  const capture = join(state, "objects", sources[0].validation.source)
  const snapshot = readFileSync(capture)
  writeFileSync(capture, "bad")
  assert.match(cli(["candidate", "sources", id], 2).stderr, /digest mismatch/)
  writeFileSync(capture, snapshot)
  const bytes = readFileSync(path)
  assert.equal(createHash("sha256").update(bytes).digest("hex"), id)
  const single = create(...api)
  assert.notEqual(single.candidate, id)
  const switched = create("--import", "web", ...api.slice(2), "--import", "api", ...web.slice(2))
  assert.notEqual(switched.candidate, id)
  assert.match(
    cli(["candidate", "create", ...api, "--import", "web", ...api.slice(2)], 2).stderr,
    /distinct component/,
  )
  const use = ["check", "--pipeline", "joint", "--candidate", id]
  assert.match(cli([...use, ...api], 2, joint).stderr, /Choose/)
  assert.match(cli([...use.slice(0, -1), single.candidate], 2, joint).stderr, /Match each/)
  const plan = JSON.parse(cli([...use, "--plan"], 0, joint).stdout)
  assert.equal(plan.candidate, id)
  const run = JSON.parse(cli([...use, "--enqueue"], 0, joint).stdout).run
  rmSync(joint, { recursive: true })
  const proof = ["candidate", "evidence", id, run, "pair"]
  assert.match(cli(proof, 2).stderr, /successful candidate run/)
  writeFileSync(path, "bad")
  assert.equal(status(run).source_issue, "candidate")
  assert.match(cli(["supervise", "--once"], 2).stderr, /Retained source unavailable/)
  assert.equal(status(run).revision, 1)
  writeFileSync(path, bytes)
  cli(["supervise", "--once"])
  const done = status(run)
  assert.equal(done.conclusion, "succeeded")
  assert.equal(done.source, plan.source)
  assert.equal(done.candidate, id)
  assert.deepEqual(done.imports, plan.imports)
  const receipt = json(...proof)
  damage(run, () => assert.equal(cli(proof, 2).stdout, ""))
  assert.deepEqual(json(...proof), receipt)
  assert.equal(receipt.attempt, done.jobs[0].attempt)
  assert.equal(receipt.candidate, id)
  assert.equal(receipt.passed, 1)
  assert.equal(receipt.skipped, 0)
  assert.equal(receipt.retried, false)
  assert.match(receipt.evidence, /^[a-f0-9]{64}$/)
  assert.match(cli(["candidate", "evidence", id, run, "prefix"], 2).stderr, /every component/)
  assert.match(
    cli(["candidate", "evidence", switched.candidate, run, "pair"], 2).stderr,
    /successful candidate run/,
  )
  const child = idOf(cli(["rerun", run, "--job", "prefix"]))
  assert.equal(status(child).jobs[0].reused_attempt, receipt.attempt)
  assert.match(cli(["candidate", "evidence", id, child, "pair"], 2).stderr, /fresh required test/)
  if (process.env.DANUBE_TEST_SIGNER_VM === "1") signer = await projectOwners(home, bin, "provenance")
  const checkRestored = await reviews(home, cli, receipt, signer?.key)
  // Rewrite an entire head and content-addressed object consistently.
  // Only replaying the recorded decisions can detect a substituted ballot.
  const server = join(root, "danube-controller")
  const audit = () => execFileSync(server, ["audit"], { cwd: state, env, stdio: "pipe" })
  const pointer = join(state, "reviews", "recent")
  const head = readFileSync(pointer, "utf8")
  const original = JSON.parse(readFileSync(join(state, "objects", JSON.parse(head).revision)))
  const historical = json("review", "show", "recent", JSON.parse(head).revision)
  const commerce = json("review", "show", "commerce")
  const trace = releaseHistory(home, env)
  trace.capture("voted")
  trace.rewrite(
    pointer,
    (p) => (p.revision = original.events[0].revision),
    /History divergence: review decision missing/,
  )
  trace.rewrite(pointer, null, /History divergence: review decision missing/)
  // Exercise the real chain bound without 1023 separate CLI invocations.
  const replacement = join(home, "replacement.json")
  const roster = json("roster", "show").revision
  writeFileSync(replacement, JSON.stringify({ ...original.policy, roster, roster_max_age: 300 }))
  const replace = (prev, code) => cli(["review", "open", "recent", prev, replacement, id, run, "pair"], code)
  const temporary = []
  const link = (prior) => {
    const raw = JSON.stringify(prior)
    const revision = createHash("sha256").update(raw).digest("hex")
    const file = join(state, "objects", revision)
    writeFileSync(file, raw, { flag: "wx" })
    temporary.push(file)
    return revision
  }
  try {
    const future = link({ ...original, opened: "2099-01-01T00:00:00Z", events: [] })
    writeFileSync(pointer, JSON.stringify({ revision: future, closed: false }))
    assert.match(replace(future, 2).stderr, /replacement time/)
    let previous = "new"
    for (let i = 0; i < 1023; i++) {
      previous = link({ ...original, nonce: `r${i}`, previous, events: [] })
    }
    writeFileSync(pointer, JSON.stringify({ revision: previous, closed: false }))
    const last = replace(previous, 0).stdout.trim()
    temporary.push(join(state, "objects", last))
    assert.match(replace(last, 2).stderr, /history limit reached/)
    assert.equal(json("review", "show", "recent").revision, last)
    assert.equal(
      JSON.parse(cli(["review", "ballot", "recent", last, "ana", "api", "approve"]).stdout).revision,
      last,
    )
  } finally {
    writeFileSync(pointer, head)
    for (const file of temporary) rmSync(file)
  }
  const refuseReview = (alter, error) => {
    const changed = structuredClone(original)
    alter(changed)
    const raw = JSON.stringify(changed)
    const revision = createHash("sha256").update(raw).digest("hex")
    const file = join(state, "objects", revision)
    writeFileSync(file, raw, { flag: "wx" })
    try {
      writeFileSync(pointer, JSON.stringify({ revision, closed: false }))
      assert.throws(audit, error)
    } finally {
      writeFileSync(pointer, head)
      rmSync(file)
    }
  }
  audit()
  refuseReview((r) => {
    r.events[0].change.vote[0].signature = commerce.events[0].change.vote[0].signature
  }, /Invalid reviewer signature/)
  refuseReview((r) => {
    r.events[0].revision = "f".repeat(64)
  }, /Invalid review history/)
  refuseReview((r) => {
    r.evidence.passed += 1
  }, /Review test evidence changed/)
  refuseReview((r) => {
    r.expires = r.opened
  }, /Review expiry changed/)
  refuseReview((r) => {
    r.events[0].recorded = historical.roster_expires
  }, /Approval after roster observation expired/)
  for (const id of [original.events[0].revision, commerce.previous]) {
    const file = join(state, "objects", id)
    const saved = readFileSync(file)
    try {
      writeFileSync(file, "{}")
      assert.throws(audit, new RegExp(`Object digest mismatch: ${id}`))
    } finally {
      writeFileSync(file, saved)
    }
  }
  audit()
  console.log("Passed: offline ballot, revision chain, membership deadline, test evidence and expiry checks")
  const attestationsForPair = await provenance(home, cli, id, signer)
  assert.notEqual(attestationsForPair[0].digest, attestationsForPair[1].digest)
  await organizationReviews({
    home,
    bin,
    env,
    cli,
    server,
    receipt,
    sources,
    attestations: attestationsForPair,
  })
  cpSync(join(import.meta.dirname, "repository"), joint, { recursive: true })
  const checkAcceptance = acceptanceReview(home, joint, cli, receipt, damage)
  // The target has already advanced. A rehashed acceptance record with
  // the original session ID still has to match each individual test run.
  const gatedPath = join(state, "reviews", "gated")
  const gatedHead = readFileSync(gatedPath)
  const gated = JSON.parse(readFileSync(join(state, "objects", JSON.parse(gatedHead).revision)))
  const record = JSON.parse(readFileSync(join(state, "objects", gated.policy.acceptance.revision)))
  const insert = (data) => {
    const raw = JSON.stringify(data)
    const id = createHash("sha256").update(raw).digest("hex")
    writeFileSync(join(state, "objects", id), raw, { flag: "wx" })
    return id
  }
  record.results[0].passed += 1
  gated.events = []
  const refuseSubstitution = (error) => {
    gated.policy.acceptance.revision = insert(record)
    const substituted = insert(gated)
    try {
      writeFileSync(gatedPath, JSON.stringify({ revision: substituted, closed: false }))
      assert.throws(audit, error)
    } finally {
      writeFileSync(gatedPath, gatedHead)
      for (const id of [substituted, gated.policy.acceptance.revision]) rmSync(join(state, "objects", id))
    }
  }
  refuseSubstitution(/Invalid acceptance target release/)
  // Even a mistaken observer signing the altered counts cannot replace
  // the controller's independent reconstruction of the shard reports.
  const { claim, results, session, suite } = record
  const completion = createHash("sha256")
    .update(JSON.stringify({ claim, results, run: "" }))
    .digest("hex")
  record.release.signature = execFileSync(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-suite-target-v1", "-f", join(home, "target-observer")],
    { input: JSON.stringify({ action: "confirm", session, suite, completion }) + "\n", encoding: "utf8" },
  )
  refuseSubstitution(/Invalid shard evidence/)
  audit()
  const archive = join(home, "archive")
  const restore = () => {
    const before = trace.capture("before-restore")
    const capture = execFileSync(server, ["backup", archive, "--history", ...before.args], {
      cwd: state,
      env,
    })
    const { manifest: digest, history } = JSON.parse(capture)
    assert.equal(history, before.args[1])
    const evidence = join(home, "release-backup.json")
    writeFileSync(evidence, capture, { mode: 0o600 })
    const trusted = createHash("sha256").update(capture).digest("hex")
    cli(["review", "close", "recent", historical.revision])
    const closed = trace.capture("closed")
    trace.rewrite(pointer, (p) => (p.closed = false), /History divergence: closed review reopened/)
    const rollback = join(home, "rollback")
    mkdirSync(rollback, { mode: 0o700 })
    assert.throws(
      () =>
        execFileSync(server, ["restore", archive, digest, "--history", ...closed.args], {
          cwd: rollback,
          env,
          stdio: "pipe",
        }),
      /History divergence: closed review reopened/,
    )
    assert.ok(existsSync(join(rollback, ".restoring")))
    rmSync(state, { recursive: true })
    mkdirSync(state, { mode: 0o700 })
    const receipt = JSON.parse(
      execFileSync(server, ["restore", archive, "--receipt", evidence, trusted], { cwd: state, env }),
    )
    assert.equal(receipt.history, before.args[1])
    const recovered = trace.capture("restored")
    assert.ok(recovered.data.releases.reviews.every((review) => review.closed))
    assert.deepEqual(recovered.data.releases.publications, before.data.releases.publications)
  }
  if (process.env.DANUBE_CRANE) {
    const contract = create(...build("contract"))
    const test = idOf(cli(["check", "--pipeline", "contract", "--candidate", contract.candidate], 0, joint))
    const prerequisite = json("candidate", "evidence", contract.candidate, test, "contract")
    const image = checkedImage(joint, "binary")
    const stable = checkedImage(joint, "stable")
    assert.notEqual(stable.scratch.image.manifest, image.scratch.image.manifest)
    const attestations = new Map([
      [id, attestationsForPair],
      [contract.candidate, await provenance(home, cli, contract.candidate, signer)],
      [image.evidence.candidate, await provenance(home, cli, image.evidence.candidate, signer)],
      [stable.evidence.candidate, await provenance(home, cli, stable.evidence.candidate, signer)],
    ])
    await publication(home, bin, env, cli, receipt, restore, prerequisite, attestations, image, stable, trace)
  } else restore()
  assert.deepEqual(json(...proof), receipt)
  assert.match(cli(["candidate", "sources", id], 2).stderr, /current successful/)
  const { generation } = json("doctor").controller.recovery
  for (const { validation } of sources) {
    const { registration, activation, commit } = validation.subject
    json("unpause", registration, activation, "--recovery", generation)
    const archived = cli(["verdict", registration, activation, commit], 3)
    assert.deepEqual(JSON.parse(archived.stdout), { archived: generation, verdict: validation })
    const statement = cli(["provenance", "statement", id, registration], 2)
    assert.equal(statement.stdout, "")
    assert.match(statement.stderr, /current successful Git validation/)
  }
  assert.match(cli(["candidate", "sources", id], 2).stderr, /current successful/)
  assert.deepEqual(json("candidate", "show", id), preview)
  checkRestored()
  checkAcceptance()
  if (signer) {
    assert.ok(!existsSync(join(home, "service")))
    assert.deepEqual(
      signer.signed.map((s) => s.alias),
      process.env.DANUBE_CRANE ? ["api", "web", "contract", "binary", "stable"] : ["api", "web"],
    )
    console.log(JSON.stringify({ exercise: "offline-provenance", boot: signer.boot, signed: signer.signed }))
  }
  console.log(
    "Passed: canonical multi-repository candidates, exact origins, fresh joint evidence, corruption and reuse refusal, offline restore",
  )
} finally {
  await signer?.stop()
  rmSync(home, { recursive: true, force: true })
}
