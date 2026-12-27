import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { pinHistory } from "./history-pin.mjs"
import { previewHistory } from "./preview-history.mjs"
import { externalCheck } from "./external-check.mjs"
import { mergedTrial } from "./merged-trial.mjs"
import { trialReview } from "./trial-review.mjs"
import { trialTeam } from "./trial-team.mjs"
import { fastForward } from "./fast-forward.mjs"
import { trackedPaths } from "./tracked-paths.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-trials-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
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
  assert.ok(process.env[name]?.startsWith("/"), name)
  env[name] = process.env[name]
}
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    env,
    cwd,
    encoding: "utf8",
  }).trim()
const write = (path, text) => writeFileSync(join(cwd, path), text)
const commit = () => {
  git("add", ".")
  git("commit", "-qm", "fixture")
  return git("rev-parse", "HEAD")
}
const sha = (input) => createHash("sha256").update(input).digest("hex")
function cli(args, error) {
  const p = spawnSync(bin, args, { env, cwd, timeout: 60000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, error instanceof RegExp ? 2 : (error ?? 0), p.stderr || p.stdout)
  if (error instanceof RegExp) {
    assert.match(p.stderr, error)
    assert.equal(p.stdout, "")
    return
  }
  return p.stdout
}
const json = (...args) => JSON.parse(cli(args))
const admin = (...args) =>
  execFileSync(controller, args, { env, cwd: env.DANUBE_STATE, encoding: "utf8", stdio: "pipe" }).trim()
let server, base, credentials
async function serve() {
  server = spawn(controller, ["serve"], {
    env,
    cwd: env.DANUBE_STATE,
    stdio: ["ignore", "pipe", "inherit"],
  })
  ;[base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  credentials = JSON.parse(readFileSync(join(env.DANUBE_STATE, ".connection.json")))
  env.DANUBE_PORT = "auto"
}
async function stop() {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit")
    server.kill("SIGKILL")
    await exited
  }
  delete env.DANUBE_PORT
}
const request = (path, body, token = credentials.worker) =>
  fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  })
function finish(run) {
  for (let i = 0; i < 6; i++) {
    const status = json("status", run)
    if (status.conclusion) return status
    execFileSync(bin, ["supervise", "--once"], { env, cwd: home, timeout: 60000 })
  }
  assert.fail("Trial did not finish")
}
async function exercise() {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  git("init", "-q", "-b", "main", ...(process.argv.includes("--sha256") ? ["--object-format=sha256"] : []))
  const file = "danube/pipelines/check.blood"
  const helper = "danube/lib/version.blood"
  const only = "danube/pipelines/preview.blood"
  write("version", "1.2.3\n")
  const initial = commit()
  if (process.argv.includes("--external")) {
    env.DANUBE_ENROLLMENT = join(home, "worker")
    mkdirSync(env.DANUBE_ENROLLMENT, { mode: 0o700 })
    json("worker-admin", env.DANUBE_ENROLLMENT, "init", env.DANUBE_NATIVE_DIR, "--slots", "1")
  }
  const connect = ["connect", "--repository", "catalog", "main"]
  const { id } = json(...connect, "--plan")
  json(...connect, "--expect", id)
  if (process.argv.includes("--paths")) {
    return trackedPaths({
      home,
      cwd,
      state,
      env,
      cli,
      json,
      admin,
      git,
      write,
      commit,
      sha,
      finish,
      serve,
      stop,
      request,
    })
  }
  if (process.argv.includes("--forward")) {
    return fastForward({
      home,
      state,
      cwd,
      cli,
      json,
      admin,
      git,
      write,
      commit,
      sha,
      finish,
      serve,
      stop,
      env,
      initial,
    })
  }
  if (process.argv.includes("--review") || process.argv.includes("--team")) {
    const check = process.argv.includes("--team") ? trialTeam : trialReview
    return check({
      home,
      state,
      cwd,
      cli,
      json,
      admin,
      git,
      write,
      commit,
      sha,
      finish,
      serve,
      stop,
      env,
    })
  }
  if (process.argv.includes("--merged")) {
    return mergedTrial({ cwd, env, state, cli, json, admin, git, write, commit, sha, finish, serve, stop })
  }
  if (process.argv.includes("--external")) {
    return externalCheck({
      home,
      state,
      cwd,
      env,
      cli,
      json,
      admin,
      write,
      commit,
      initial,
      serve,
      stop,
      request,
      finish,
    })
  }
  if (process.argv.includes("--previews")) {
    return previewHistory({
      home,
      state,
      cwd,
      env,
      cli,
      json,
      admin,
      write,
      commit,
      sha,
      serve,
      stop,
      request,
    })
  }
  git("switch", "-qc", "feature/new")
  cpSync(join(cwd, "danube/pipelines/shared.blood"), join(cwd, only))
  write(
    helper,
    `namespace helpers
pub fn version(id: str) -> ci.Task {
    ci.Task { id:id.clone(),label:"Proposed package",files:["version"],artifact:"payload",
        script:r#"cat version > "$DANUBE_ARTIFACT""# }
}`,
  )
  const proposal = commit()
  git("switch", "-q", "main")
  const args = [
    "trial",
    "catalog",
    "preview",
    "--ref",
    "feature/new",
    "--library",
    "version",
    "--input",
    "version",
  ]
  cli(args, /--plan/)
  for (const flags of [
    ["--commit", initial],
    ["--shared", "other", home],
    ["--candidate", sha("c")],
    ["--pipeline", "check"],
    ["--staged"],
  ])
    cli([...args, ...flags, "--plan"], /Trial requires/)
  cli(["trial", "catalog", "preview", "--ref", "main", "--plan"], /discovered entry/)
  git("symbolic-ref", "refs/heads/alias", "refs/heads/feature/new")
  cli(["trial", "catalog", "preview", "--ref", "alias", "--plan"], /direct branch/)
  const plan = json(...args, "--plan")
  assert.deepEqual(plan.trial, {
    project: "catalog",
    connection: id,
    pipeline: "preview",
    branch: "feature/new",
    commit: proposal,
  })
  assert.equal(plan.base, proposal)
  assert.equal(plan.libraries.length, 1)
  assert.ok(!existsSync(join(state, "danube.db")))
  assert.ok(!existsSync(join(state, "objects")))
  git("update-ref", "refs/heads/feature/new", initial, proposal)
  cli([...args, "--expect", plan.source], /discovered entry/)
  git("update-ref", "refs/heads/feature/new", proposal, initial)
  const submit = [...args, "--expect", plan.source]
  const receipt = json(...submit)
  assert.deepEqual(json(...submit), receipt)
  const status = json("status", receipt.run)
  assert.deepEqual(status.trial, plan.trial)
  assert.ok(!status.checkout && status.supervised && status.retained)
  assert.ok(!existsSync(join(state, "registrations")))
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const cmd = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(receipt.run).command,
  )
  db.close()
  const snapshot = JSON.parse(readFileSync(join(state, "objects", plan.source)))
  const history = ["trial", "catalog", "preview", "--history"]
  const first = json(...history)
  const from = (name, id) => ["activate", name, "--connection", "catalog", "--from-trial", id]
  const start = from("proposed", receipt.run)
  assert.deepEqual(json(...history, "--run", receipt.run), first)
  assert.deepEqual(json(...history, "--key", plan.source), first)
  assert.deepEqual(json(...history, "--key", "missing"), { ...first, items: [] })
  for (const token of ["", "a/b", "k".repeat(91)]) cli([...history, "--key", token], /Usage/)
  assert.deepEqual(json(...history, "--run", "missing").items, [])
  cli([...start, "--plan"], /successful trial/)
  cli([...start, "--input", "version", "--plan"], /--from-trial/)
  cli([...start, "--expect"], /--from-trial/)
  assert.ok(!existsSync(join(state, "registrations/proposed")))
  assert.equal(first.connection, id)
  assert.deepEqual(
    first.items.map((row) => row.run),
    [receipt.run],
  )
  assert.equal(first.items[0].conclusion, null)
  assert.deepEqual(first.items[0].trial, plan.trial)
  assert.equal(first.items[0].archived, false)
  cli([...history, "01"], /cursor/)
  const connection = join(state, "connections", "catalog")
  const data = readFileSync(connection)
  try {
    rmSync(connection)
    cli(history, /history unavailable/)
    assert.equal(json("status", receipt.run).source_issue, "activation")
  } finally {
    writeFileSync(connection, data, { mode: 0o600 })
  }
  await serve()
  const query = { project: "catalog", pipeline: "preview" }
  assert.equal((await request("/trials", query, credentials.viewer)).status, 401)
  assert.equal((await request("/trials", { ...query, before: -1 })).status, 400)
  const exact = { ...query, run: receipt.run }
  const keyed = { ...query, key: plan.source }
  assert.deepEqual(await (await request("/trials", keyed)).json(), first)
  assert.equal((await request("/trials", keyed, credentials.viewer)).status, 401)
  assert.equal((await request("/trials/previews", keyed)).status, 400)
  for (const change of [{ before: 1 }, { run: receipt.run }, { key: "" }, { key: "a/b" }]) {
    assert.equal((await request("/trials", { ...keyed, ...change })).status, 400)
  }
  assert.deepEqual((await (await request("/trials", { ...keyed, pipeline: "check" })).json()).items, [])
  assert.equal((await request("/trials", exact, credentials.viewer)).status, 401)
  assert.equal((await request("/trials", { ...exact, before: 1 })).status, 400)
  assert.equal((await request("/trials/previews", exact)).status, 400)
  assert.deepEqual(await (await request("/trials", exact)).json(), first)
  assert.deepEqual((await (await request("/trials", { ...exact, pipeline: "check" })).json()).items, [])
  const historyResponse = await request("/trials", query)
  assert.equal(historyResponse.headers.get("cache-control"), "no-store")
  assert.deepEqual(await historyResponse.json(), first)
  const about = (await (await request(`/runs/${receipt.run}`)).json()).about
  assert.equal(about.trigger, "Trial: catalog/preview")
  assert.equal(about.ref, "feature/new")
  assert.equal(about.definition, proposal)
  const module = join(state, "objects", snapshot.module)
  const wasm = readFileSync(module)
  try {
    writeFileSync(module, "changed")
    assert.equal((await request("/trials", query)).status, 409)
    assert.equal((await request("/trials", keyed)).status, 409)
  } finally {
    writeFileSync(module, wasm)
  }
  const post = async (command) => (await request("/commands", command)).status
  assert.equal(await post(cmd), 200)
  const fresh = { ...cmd, key: "trial-repeat" }
  for (const mutate of [
    (snap) => (snap.definition = sha("other")),
    (snap) => (snap.libraries[0].digest = sha("other")),
    (snap) => (snap.files[0].text = "substituted"),
    (snap) => (snap.trial.connection = sha("other")),
    (snap) => (snap.trial.branch = "main"),
    (snap) => (snap.trial.pipeline = "check"),
    (snap) => (snap.trial.generation = sha("other")),
  ]) {
    const snap = structuredClone(snapshot)
    mutate(snap)
    const raw = JSON.stringify(snap)
    const source = sha(raw)
    writeFileSync(join(state, "objects", source), raw, { mode: 0o600 })
    try {
      assert.equal(await post({ ...fresh, source, graph: { ...cmd.graph, trial: snap.trial } }), 409)
    } finally {
      rmSync(join(state, "objects", source))
    }
  }
  git("branch", "-D", "feature/new")
  assert.equal(await post(fresh), 409)
  assert.equal(await post(cmd), 200)
  git("branch", "feature/new", proposal)
  assert.equal(await post(fresh), 201)
  const extra = []
  for (let i = 0; i < 3; i++) {
    const response = await request("/commands", { ...cmd, key: `trial-extra-${i}` })
    assert.equal(response.status, 201)
    const { run } = await response.json()
    extra.unshift(run)
    cli(["cancel", run])
  }
  git("branch", "-D", "feature/new")
  const newest = json(...history)
  assert.equal(newest.items.length, 4)
  assert.deepEqual(
    newest.items.slice(0, 3).map((row) => row.run),
    extra,
  )
  assert.ok(newest.items.slice(0, 3).every((row) => row.conclusion === "cancelled"))
  assert.ok(newest.before > 0)
  assert.deepEqual(json(...history, String(newest.before)), first)
  assert.deepEqual(json(...history, "--key", plan.source), first)
  assert.equal(json(...history, "--key", "extra-2").items[0].run, extra[0])
  await stop()
  const journal = new DatabaseSync(join(state, "danube.db"))
  const changeKey = journal.prepare("UPDATE transitions SET request_key=? WHERE run=? AND revision=1")
  try {
    changeKey.run("trial-renamed", receipt.run)
    cli([...history, "--key", "renamed"], /Database error|history unavailable/)
  } finally {
    changeKey.run(cmd.key, receipt.run)
    journal.close()
  }
  const done = finish(receipt.run)
  assert.equal(done.conclusion, "succeeded")
  assert.equal(finish(newest.items[3].run).conclusion, "succeeded")
  try {
    rmSync(connection)
    assert.throws(() => admin("audit"), /connection/)
  } finally {
    writeFileSync(connection, data, { mode: 0o600 })
  }
  assert.equal(json(...history, String(newest.before)).items[0].conclusion, "succeeded")
  cli([...start, "--plan"], /must be integrated/)
  cli([...from("proposed", extra[0]), "--plan"], /successful trial/)
  assert.equal(cli(["artifact", receipt.run, "read"]), "1.2.3\n")
  const component = ["candidate", "create", "--import", "version", receipt.run, "read", sha("1.2.3\n")]
  cli([...component, "--plan"], /Trial products/)
  cli(component, /Trial products/)
  cli(
    [
      "check",
      "--pipeline",
      "consume",
      "--input",
      "tests/expected.txt",
      "--import",
      "upstream",
      receipt.run,
      "read",
      sha("1.2.3\n"),
      "--plan",
    ],
    /Trial products/,
  )
  cli(["rerun", receipt.run, "--plan"], /rerun|eligible/i)
  // Four revisions of a branch-only proposal, then a second entry and
  // a merge. No registration changes or platform edits are needed.
  git("switch", "-qc", "feature/new", proposal)
  const revisions = []
  for (let i = 1; i <= 4; i++) {
    write("version", `1.2.${i + 3}\n`)
    const revision = commit()
    revisions.unshift(revision)
    const revised = json(...args, "--plan")
    assert.equal(revised.trial.commit, revision)
    assert.notEqual(revised.source, plan.source)
    if (i === 1) cli(submit, /differs from preview/)
    const accepted = json(...args, "--expect", revised.source, "--key", `edit-${i}`)
    assert.equal(json(...history, "--key", `edit-${i}`).items[0].run, accepted.run)
    assert.deepEqual(json(...history, "--key", revised.source).items, [])
    assert.equal(finish(accepted.run).conclusion, "succeeded")
    assert.equal(cli(["artifact", accepted.run, "read"]), `1.2.${i + 3}\n`)
  }
  assert.deepEqual(
    json(...history).items.map((row) => row.trial.commit),
    revisions,
  )
  cpSync(join(cwd, only), join(cwd, "danube/pipelines/another.blood"))
  const second = commit()
  const another = args.with(2, "another")
  const added = json(...another, "--plan")
  assert.equal(added.trial.commit, second)
  const extraRun = json(...another, "--expect", added.source)
  assert.equal(finish(extraRun.run).conclusion, "succeeded")
  git("switch", "-q", "main")
  git("merge", "--no-ff", "-qm", "Integrate proposals", "feature/new")
  const merged = git("rev-parse", "HEAD")
  const inventory = json("connect", "--repository", "catalog", "--scan").inventory
  assert.equal(inventory.commit, merged)
  assert.ok(["preview", "another"].every((name) => inventory.entries.some((item) => item.name === name)))
  assert.ok(!existsSync(join(state, "registrations/proposed")))
  assert.equal(json("trial", "catalog", "another", "--history").items[0].run, extraRun.run)
  const enablePreview = [
    "activate",
    "proposed",
    "--connection",
    "catalog",
    "--pipeline",
    "preview",
    "--library",
    "version",
    "--input",
    "version",
  ]
  cli([...start, "--plan"], /inputs differ from trial/)
  const reviewed = json(...history).items[0]
  const linkedApproval = from("proposed", reviewed.run)
  git("branch", "-D", "feature/new")
  const plain = json(...enablePreview, "--plan").after
  await serve()
  const approved = json(...linkedApproval, "--plan").after
  assert.deepEqual(approved.from_trial, {
    run: reviewed.run,
    source: reviewed.source,
    revision: reviewed.revision,
    trial: reviewed.trial,
  })
  assert.notEqual(plain.activation, approved.activation)
  assert.deepEqual(
    { ...approved, activation: plain.activation, from_trial: undefined },
    { ...plain, from_trial: undefined },
  )
  cli([...linkedApproval, "--expect", plain.activation], /differs from preview/)
  json(...linkedApproval, "--expect", approved.activation)
  assert.deepEqual(json("registration", "proposed", "--history").items[0].from_trial, approved.from_trial)
  await stop()
  const compare = ["registration", "proposed", "--trials", approved.activation]
  cli(compare.slice(0, 3), /Usage/)
  cli([...compare.with(2, "--previews"), "--key", "edit-4"], /Usage/)
  const feedback = json(...compare)
  assert.deepEqual(feedback.baseline, {
    validator: { registration: "proposed", activation: approved.activation },
    definition: merged,
  })
  assert.deepEqual(
    feedback.items.map((row) => row.trial.commit),
    revisions,
  )
  const same = {
    same_commit: false,
    same_entry: true,
    same_libraries: true,
    same_module: true,
    same_evaluator: true,
    same_initial_plan: true,
    inputs: "same",
  }
  assert.deepEqual(feedback.items[0].comparison, same)
  assert.deepEqual(json(...compare, "--run", reviewed.run), {
    ...feedback,
    before: null,
    items: [feedback.items[0]],
  })
  assert.deepEqual(json(...compare, "--key", "edit-4"), json(...compare, "--run", reviewed.run))
  assert.deepEqual(feedback.items[1].comparison, { ...same, inputs: "different" })
  assert.equal(json(...compare, String(feedback.before)).items[0].run, extra[0])
  cli([...compare, "00"], /cursor/)
  assert.equal(JSON.parse(cli(["verdict", "proposed", approved.activation, merged], 3)).state, "missing")
  const enable = ["activate", "required", "--connection", "catalog", "--input", "version"]
  const { activation } = json(...enable, "--expect", json(...enable, "--plan").after.activation)
  const check = readFileSync(join(cwd, file), "utf8")
  write(file, check.replace("grep -Ex", "grep -vEx"))
  write("version", "proposal\n")
  const tip = commit()
  write(file, "uncommitted")
  const trial = ["trial", "catalog", "check", "--ref", "main", "--input", "version"]
  const candidate = json(...trial, "--plan", "--record")
  assert.equal(candidate.trial.commit, tip)
  assert.equal(candidate.waiting, "version")
  cli([...trial, "--expect", plan.source], /differs from preview/)
  await serve()
  const { run } = json(...trial, "--expect", candidate.source)
  assert.equal(finish(run).conclusion, "succeeded")
  cli([...from("other", run), "--plan"], /side branch trial/)
  const verdict = ["verdict", "required", activation, tip]
  assert.equal(JSON.parse(cli(verdict, 3)).state, "missing")
  const side = "feature/same-commit"
  git("branch", side, tip)
  const push = ["deliver", "required", "side-push", activation, tip, "--branch", side]
  const skipped = json(...push)
  assert.equal(skipped.run, null)
  const why = ["delivery", "required", "side-push", "--explain"]
  const filtered = json(...why)
  assert.equal(filtered.reason, "branch_filtered")
  assert.equal(filtered.definition, merged)
  assert.equal(filtered.reference, "refs/heads/main")
  assert.equal(filtered.result, null)
  const branched = { event: skipped.event, observed: tip, admission: null }
  assert.equal((await request("/deliveries", branched, credentials.viewer)).status, 401)
  assert.deepEqual(await (await request("/deliveries", branched)).json(), skipped)
  const different = structuredClone(branched)
  different.event.branches.pushed = "feature/another"
  assert.equal((await request("/deliveries", different)).status, 409)
  different.event.id.delivery = "wrong"
  assert.equal((await request("/deliveries", different)).status, 409)
  different.event.branches.pushed = "main"
  assert.equal((await request("/deliveries", different)).status, 400)
  different.event.branches.subscribed = "other"
  assert.equal((await request("/deliveries", different)).status, 409)
  assert.equal((await request("/deliveries/required/wrong")).status, 404)
  assert.equal(JSON.parse(cli(verdict, 3)).state, "missing")
  const required = json("poll", "required")
  assert.equal(required.checkout.subject, tip)
  assert.equal(required.checkout.definition, merged)
  assert.notEqual(required.receipt.run, run)
  assert.equal(finish(required.receipt.run).conclusion, "failed")
  assert.equal(JSON.parse(cli(verdict, 1)).run, required.receipt.run)
  assert.deepEqual(json(...push), skipped)
  assert.deepEqual(json(...why), filtered)
  assert.equal(json(...push.with(2, "second-side")).run, null)
  assert.equal(json(...push.with(2, "correct").with(-1, "main")).run, required.receipt.run)
  assert.equal(json("registration", "required").activation, activation)
  const displaced = json("deliver", "required", "after-merge", activation, second)
  assert.equal(displaced.run, null)
  const explanation = json("delivery", "required", "after-merge", "--explain")
  assert.equal(explanation.reason, "tip_moved")
  assert.equal(explanation.definition, merged)
  assert.equal(explanation.receipt.observed, tip)
  const trials = json("trial", "catalog", "check", "--history")
  const requiredTrials = ["registration", "required", "--trials", activation]
  const changed = json(...requiredTrials)
  const previews = requiredTrials.with(2, "--previews")
  const recorded = json(...previews)
  assert.deepEqual(recorded.baseline, changed.baseline)
  assert.equal(recorded.items[0].id, candidate.preview_id)
  assert.deepEqual(recorded.items[0].comparison, changed.items[0].comparison)
  assert.deepEqual(changed.items[0].comparison, {
    ...same,
    same_entry: false,
    same_initial_plan: false,
    same_module: false,
    inputs: "different",
  })
  const link = { ...query, compare: feedback.baseline.validator }
  const linked = await request("/trials", link)
  assert.equal(linked.status, 200)
  assert.deepEqual(await linked.json(), feedback)
  assert.equal((await request("/trials", link, credentials.viewer)).status, 401)
  assert.equal((await request("/trials", { ...link, pipeline: "another" })).status, 409)
  assert.equal(
    (await request("/trials", { ...link, compare: { registration: "proposed", activation } })).status,
    409,
  )
  assert.equal(
    (await request("/trials", { ...link, compare: { registration: "proposed", activation: "short" } }))
      .status,
    400,
  )
  const baselineObject = join(state, "objects", approved.snapshot)
  const savedBaseline = readFileSync(baselineObject)
  try {
    writeFileSync(baselineObject, "corrupt")
    assert.equal((await request("/trials", link)).status, 409)
    assert.equal((await request("/trials/previews", link)).status, 409)
    assert.equal((await request("/trials", query)).status, 200)
  } finally {
    writeFileSync(baselineObject, savedBaseline)
  }
  const replace = ["replace", "required", activation, ...enable.slice(2)]
  const { after: updated, previews: review } = json(...replace, "--plan")
  json(...replace, "--expect", updated.activation)
  assert.deepEqual(json(...requiredTrials), changed)
  assert.deepEqual(json(...previews), recorded)
  assert.deepEqual(json(...previews.with(-1, updated.activation)), review)
  assert.deepEqual(review.items[0].comparison, { ...same, same_commit: true })
  assert.deepEqual(json(...requiredTrials.with(-1, updated.activation)).items[0].comparison, {
    ...same,
    same_commit: true,
  })
  assert.equal(JSON.parse(cli(verdict.with(2, updated.activation), 3)).state, "missing")
  assert.deepEqual(
    trials.items.map((row) => row.run),
    [run],
  )
  assert.equal(trials.items[0].conclusion, "succeeded")
  assert.equal(trials.items[0].trial.commit, tip)
  assert.doesNotMatch(JSON.stringify(trials), /script|DANUBE_ARTIFACT|\.git|stdout/)
  for (let i = 0; i < 32; i++) {
    const requestBody = { kind: "start", key: `other-${i}`, source: "unrelated" }
    const response = await request("/commands", requestBody)
    assert.equal(response.status, 201)
    const { run: other } = await response.json()
    assert.equal(await post({ kind: "cancel", key: `close-${i}`, run: other }), 201)
  }
  const gap = json("trial", "catalog", "check", "--history")
  assert.deepEqual(gap.items, [])
  assert.deepEqual(json(...requiredTrials), { ...gap, baseline: changed.baseline })
  assert.ok(gap.before > 0)
  assert.deepEqual(json("trial", "catalog", "check", "--history", String(gap.before)), trials)
  assert.deepEqual(json("trial", "catalog", "check", "--history", "--run", run), trials)
  assert.deepEqual(json(...requiredTrials, "--key", candidate.source), changed)
  await stop()
  const pin = pinHistory(home, "trials", admin)
  const archive = join(home, "archive")
  const digest = admin("backup", archive)
  env.DANUBE_STATE = join(home, "restore")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  const recovery = JSON.parse(admin("restore", archive, digest, "--history", ...pin.args))
  // First request after restore, before any CLI creates registration locks.
  await serve()
  const archived = await request("/trials", {
    project: "catalog",
    pipeline: "check",
    compare: changed.baseline.validator,
    before: gap.before,
  })
  assert.equal(archived.status, 200)
  assert.deepEqual(await archived.json(), {
    ...changed,
    items: changed.items.map((row) => ({ ...row, archived: true })),
  })
  await stop()
  const restored = json(...trial, "--plan")
  assert.equal(restored.trial.generation, recovery.generation)
  cli([...trial, "--expect", candidate.source], /differs from preview/)
  assert.deepEqual(json("status", run).trial, candidate.trial)
  assert.deepEqual(json("trial", "catalog", "check", "--history", String(gap.before)).items, [
    { ...trials.items[0], archived: true },
  ])
  assert.equal(json(...history, String(newest.before)).items[0].archived, true)
  cli([...linkedApproval.with(1, "other"), "--plan"], /successful trial/)
  rmSync(join(cwd, ".git"), { recursive: true })
  assert.deepEqual(json(...compare, "--key", "edit-4"), json(...compare, "--run", reviewed.run))
  assert.equal(json(...history, "--key", plan.source).items[0].archived, true)
  assert.deepEqual(json("registration", "proposed", "--diff", approved.activation).after, approved)
  assert.deepEqual(json(...compare, "--run", reviewed.run).items, [
    { ...feedback.items[0], archived: true },
  ])
  assert.deepEqual(json(...push), skipped)
  assert.deepEqual(json(...why), { ...filtered, current: json("registration", "required") })
  assert.deepEqual(json(...requiredTrials, String(gap.before)), {
    ...changed,
    items: changed.items.map((row) => ({ ...row, archived: true })),
  })
  admin("audit")
  console.log(
    "Passed: branch-only trials, pinned approval, independent controller checks, restart, artifact isolation, required verdict separation and restore",
  )
}
try {
  await exercise()
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
