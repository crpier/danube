import assert from "node:assert/strict"
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process"
import { promisify } from "node:util"
import { once } from "node:events"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { newPublicKey, readerAccount, rotateLogin, enroll } from "./login-keys.mjs"
import { administer } from "./session-admin.mjs"
import { checkLoginLimit } from "./login-limit.mjs"
import { auditLogins, collectLogins } from "./login-history.mjs"
import { checkEnrollmentProof } from "./login-evidence.mjs"
import { loginAuthorization } from "./login-authorization.mjs"
import { organizationChecks } from "./check-organizations.mjs"
import { readerOwners } from "./reader-owners.mjs"
import { checkSignOut } from "./check-sign-out.mjs"
import { pinHistory } from "./history-pin.mjs"
import { rehearseLogins } from "./witness.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-check-login-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
const reader = join(home, "reader")
const key = join(reader, "key")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
const installInspection = process.argv[2] === "--inspection" && process.argv[3] === "--install"
if (installInspection) {
  assert.ok(process.env.DANUBE_TEST_BUNDLE?.startsWith("/"))
  delete env.DANUBE_EVALUATOR
} else {
  for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
    assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
    env[name] = process.env[name]
  }
}
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim()
function commit(version) {
  writeFileSync(join(cwd, "version"), `${version}\n`)
  git("add", ".")
  git("commit", "-qm", version)
  return git("rev-parse", "HEAD")
}
const cli = (...args) =>
  execFileSync(bin, args, { env, cwd, encoding: "utf8", timeout: 60000, stdio: "pipe" })
const json = (...args) => JSON.parse(cli(...args))
// Keep the viewer credential in the private harness. Only the
// independently signed browser sessions go through the public test proxy.
async function preparePressure() {
  const dir = join(home, "log-source")
  mkdirSync(join(dir, "danube/pipelines"), { recursive: true })
  writeFileSync(
    join(dir, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"verbose", label:"Verbose", stdout:ci.log_only(),
        script:r#"awk 'BEGIN { for (i=1;i<=2048;i++) printf "%063d\\n",i }'"# }
    plan.stages.push(ci.Stage { label:"Logs",tasks:[task] })
}`,
  )
  const call = async (...args) =>
    (
      await promisify(execFile)(bin, args, {
        env: { ...env, DANUBE_LOCAL_BUDGET: "build" },
        cwd: dir,
        timeout: 60000,
      })
    ).stdout
  const { run } = JSON.parse(await call("check", "--enqueue"))
  await call("supervise", "--once")
  const { jobs, conclusion } = JSON.parse(await call("status", run))
  assert.equal(conclusion, "succeeded")
  const { viewer } = JSON.parse(readFileSync(join(env.DANUBE_STATE, ".connection.json")))
  const body = JSON.stringify({ job: "verbose", run, attempt: jobs[0].attempt, position: { kind: "tail" } })
  return async () => {
    const reply = await fetch(`${base}/log-pages`, {
      method: "POST",
      headers: { authorization: `Bearer ${viewer}`, "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(reply.status, 200)
    const { records } = await reply.json()
    assert.equal(records.length, 50)
    assert.equal(records.at(-1).id, "stdout-2048")
  }
}
let child, base, port, metrics
async function serve(directory = state, browserOrigin, previews) {
  env.DANUBE_STATE = directory
  child = spawn(controller, ["serve"], {
    env: {
      ...env,
      DANUBE_CHECK_ORIGIN: browserOrigin,
      DANUBE_BROWSER_PREVIEWS: previews,
      DANUBE_METRICS_FILE: metrics?.file,
    },
    cwd: directory,
    stdio: ["ignore", "pipe", "inherit"],
  })
  ;[base] = await once(createInterface({ input: child.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  port = new URL(base).port
  env.DANUBE_PORT = "auto"
  return base
}
async function stop() {
  if (child && child.exitCode === null && !child.signalCode) {
    const exit = once(child, "exit")
    child.kill("SIGKILL")
    await exit
  }
  delete env.DANUBE_PORT
}
async function request(action, body, status = 200, session, extra = {}) {
  const headers = { connection: "close", "content-type": "application/json", ...extra }
  if (session) {
    headers.authorization = `Bearer ${session.secret}`
    headers["Danube-Scope"] = session.scope
  }
  const response = await fetch(`${base}/checks/${action}`, {
    headers,
    method: "POST",
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })
  assert.equal(response.status, status, action)
  if (extra.origin) return
  assert.equal(response.headers.get("cache-control"), "no-store")
  if (status !== 200) return response.body?.cancel()
  const data = await response.json()
  if (action === "sessions") assert.equal(response.headers.get("danube-scope"), null)
  else if (action !== "challenge")
    assert.equal(response.headers.get("danube-scope"), session?.scope ?? data.scope)
  return data
}
async function proof(login, file = key, namespace = "danube-check-login-v1", action) {
  const p = await request("challenge", login)
  assert.deepEqual(p.login, login)
  assert.equal(p.port, Number(port))
  const signature = execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-f", file, "-n", namespace], {
    input: `${JSON.stringify(action ? { challenge: p, action } : p)}\n`,
    encoding: "utf8",
  })
  return { challenge: p.challenge, signature }
}
async function exercise() {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  // Give the failed version check two pages of diagnostics. Keep the
  // successful stdout value and the shared repository fixture unchanged.
  const pipeline = join(cwd, "danube/pipelines/check.blood")
  const source = readFileSync(pipeline, "utf8")
  const diagnostic = ` || { awk 'BEGIN { for (i=1;i<=60;i++) print "Invalid version",i }' >&2; exit 1; }`
  const instrumented = source.replace("'\"#,", `'${diagnostic}"#,`)
  assert.notEqual(source, instrumented)
  const builds = process.argv[2] === "--manual-builds"
  const wide = process.argv[2] === "--wide-jobs"
  const jobs = wide || process.argv[2] === "--jobs" ? 8 : 0
  writeFileSync(
    pipeline,
    jobs
      ? `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let stage = ci.Stage { label:"Checks", tasks:[] }
    for i in 0..${jobs} {
        stage.tasks.push(ci.Task { id:"check-$i", label:"Check $i", input:"version", script:r#"test -n "$1""# })
    }
    plan.stages.push(stage)
}`
      : builds ? `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let core = ci.Task { id:"core",label:"Core",input:"version",reuse:ci.reusable(),script:r#"test -n "$1""# }
    let verify = ci.Task { id:"verify",label:"Verify",script:"true" }
    plan.stages.push(ci.Stage { label:"Checks",tasks:[core,verify] })
}` : instrumented,
  )
  mkdirSync(reader, { mode: 0o700 })
  mkdirSync(state, { mode: 0o700 })
  execFileSync(controller, ["bootstrap"], { env, cwd: state })
  const invalidOrigin = spawnSync(controller, ["serve"], {
    env: { ...env, DANUBE_CHECK_ORIGIN: "https://ci.example.test/" },
    cwd: state,
    timeout: 5000,
    encoding: "utf8",
  })
  assert.equal(invalidOrigin.status, 2)
  assert.equal(invalidOrigin.stdout, "")
  assert.match(invalidOrigin.stderr, /canonical HTTPS origin/)
  git("init", "-q", "-b", "main")
  const first = commit("1.0.0")
  if (builds || process.argv[2] === "--github-sessions") {
    const { githubSessions } = await import("./github-sessions.mjs")
    return githubSessions({ home, first, state, key, json, serve, stop, builds, cli, commit })
  }
  if (process.argv[2] === "--inspection") {
    const { inspection } = await import("./browser-inspection.mjs")
    if (installInspection) {
      const native = join(home, "native")
      cli("worker-install", native, "--runtime", "python")
      env.DANUBE_NATIVE_DIR = native
    }
    const wheel = installInspection ? join(root, "wheel") : join(import.meta.dirname, "wheel")
    return inspection({ home, cwd, bin, env, cli, json, state, git, serve, stop, controller, wheel })
  }
  if (process.argv[2] === "--sidebar") {
    const { browserSidebar } = await import("./browser-sidebar.mjs")
    metrics = (await import("./metrics.mjs")).meter(home)
    const pressure = async () => {
      const values = await metrics.get(base)
      return {
        overflows: values.danube_activity_overflows_total,
        timeouts: values.danube_activity_write_timeouts_total,
      }
    }
    return browserSidebar({
      home,
      cwd,
      bin,
      cli,
      json,
      state,
      first,
      commit,
      serve,
      stop,
      key,
      env,
      controller,
      pressure,
    })
  }
  if (process.argv[2] === "--stop") {
    const { browserStop } = await import("./browser-stop.mjs")
    return browserStop({ home, cwd, bin, env, cli, json, state, commit, serve, stop, controller })
  }
  if (process.argv[2] === "--timings") {
    const { browserTimings } = await import("./browser-timings.mjs")
    return browserTimings({ home, cwd, bin, env, cli, json, state, commit, serve, stop, controller })
  }
  if (process.argv[2] === "--output") {
    const { browserOutput } = await import("./browser-output.mjs")
    metrics = (await import("./metrics.mjs")).meter(home)
    return browserOutput({
      home,
      cwd,
      bin,
      env,
      cli,
      json,
      state,
      commit,
      serve,
      stop,
      controller,
      measure: () => metrics.get(base),
    })
  }
  if (wide || ["--viewers", "--sustain", "--jobs"].includes(process.argv[2])) {
    const { browserViewers } = await import("./browser-viewers.mjs")
    const sustain = process.argv[2] !== "--viewers"
    if (sustain) metrics = (await import("./metrics.mjs")).meter(home)
    return browserViewers({
      home,
      bin,
      cli,
      json,
      state,
      first,
      commit,
      serve: (dir, origin) => serve(dir, origin, sustain && origin ? env.DANUBE_NATIVE_DIR : undefined),
      stop,
      sustained: sustain
        ? {
            cwd,
            env,
            jobs,
            wide,
            measure: (counts) => metrics.report(base, counts),
            metrics: () => metrics.get(base),
            reactorNs: () => Number(readFileSync(`/proc/${child.pid}/schedstat`, "utf8").split(" ")[0]),
          }
        : undefined,
      preparePressure,
      runCli: async (...args) =>
        (await promisify(execFile)(bin, args, { env, cwd, timeout: 60000 })).stdout,
      audit: () => execFileSync(controller, ["audit"], { cwd: state, env, timeout: 30000 }),
    })
  }
  const args = [first, "main", "--input", "version"]
  const { activation } = json("activate", "check", ...args)
  const validator = { registration: "check", activation }
  const check = { ...validator, commit: first }
  const login = { person: "ada", check }
  const members = ["ada", "bot", "other"].map((id) => {
    const file = id === "ada" ? key : join(home, id)
    if (id === "bot") return { id, key: newPublicKey(file), kind: "service", active: true, teams: ["qa"] }
    return { ...readerAccount(id, file), teams: id === "other" ? [] : ["qa"] }
  })
  await serve()
  assert.deepEqual(json("sessions", "list"), { sessions: [] })
  await request("challenge", login, 401)
  const file = join(home, "members.json")
  const rule = { validator, subject: { kind: "team", id: "qa" } }
  const install = (previous, added) => {
    const observed = new Date().toISOString()
    writeFileSync(file, JSON.stringify({ members, observed, check_readers: [rule] }))
    const set = ["roster", "set", previous, file]
    const plan = json(...set, "--plan")
    if (added) assert.deepEqual(plan.impact.added.check_readers, [{ rule, members: added }])
    return json(...set, "--expect", plan.digest).revision
  }
  install("new", [])
  await request("sign-in", await proof(login, `${key}-signing`), 401)
  await request("sign-in", await proof(login), 401)
  enroll(json, members[2], join(home, "other"))
  const { revision: roster, plan: enrolled } = enroll(json, members[0], key)
  assert.deepEqual(enrolled.impact.added.check_readers, [{ rule, members: ["ada"] }])
  await checkEnrollmentProof({ state, json, prove: () => proof(login), request })
  await request("sign-in", await proof(login, `${key}-signing`), 401)
  const signIn = async () => request("sign-in", await proof(login))
  await request("challenge", login, 403, null, { origin: new URL(base).origin })
  await request("challenge", { ...login, check: { ...check, merge_group: "bad/group" } }, 400)
  await request("sign-in", await proof({ ...login, check: { ...check, merge_group: "group" } }), 401)
  for (const person of ["bot", "other"]) {
    await request("sign-in", await proof({ person, check }, join(home, person)), 401)
  }
  await request("sign-in", await proof(login, key, "danube-observation-v1"), 401)
  const bad = await proof(login)
  await request("sign-in", { ...bad, signature: "" }, 401)
  await request("sign-in", bad, 401)
  const signed = await proof(login)
  assert.deepEqual(json("sessions", "history"), { sign_ins: [] })
  const session = await request("sign-in", signed)
  await request("sign-in", signed, 401)
  await request("verdict", check, 412, { ...session, scope: "a".repeat(64) })
  await request("verdict", check, 401, { ...session, secret: session.scope })
  await request("verdict", { ...check, commit: "a".repeat(40) }, 403, session)
  await request("verdict", { ...check, registration: "other" }, 403, session)
  await request("verdict", { ...check, merge_group: "group" }, 403, session)
  const view = (status = 200) => request("verdict", check, status, session)
  assert.equal((await view()).state, "missing")
  const user = { HOME: reader, PATH: "/usr/bin", DANUBE_PORT: "auto", DANUBE_STATE: join(reader, "absent") }
  const readArgs = (sha) => ["checks", port, "ada", "check", activation, sha, "--key", key]
  const read = (sha, status) => {
    const proc = spawnSync(bin, readArgs(sha), { cwd: reader, env: user, encoding: "utf8", timeout: 15000 })
    assert.equal(proc.status, status, proc.stderr)
    assert.ok(!existsSync(user.DANUBE_STATE))
    if (status === 2) return assert.equal(proc.stdout, "")
    return JSON.parse(proc.stdout)
  }
  assert.deepEqual(read(first, 3), await view())
  const run = json("poll", "check").receipt.run
  assert.equal((await view()).state, "pending")
  const access = JSON.parse(readFileSync(join(state, ".connection.json")))
  await administer({ base, access, json, session, roster, signIn, request })
  await request("verdict", check, 401, { ...session, secret: access.worker })
  for (const path of [`runs/${run}`, "job", "activity"]) {
    const r = await fetch(`${base}/${path}`, { headers: { authorization: `Bearer ${session.secret}` } })
    assert.equal(r.status, 401)
    await r.body?.cancel()
  }
  const watching = spawn(bin, [...readArgs(first), "--wait", "30"], { cwd: reader, env: user })
  let output = ""
  watching.stdout.on("data", (chunk) => (output += chunk))
  const exit = once(watching, "close")
  cli("supervise", "--once")
  assert.equal((await exit)[0], 0)
  const expected = json("verdict", "check", activation, first)
  assert.equal(expected.run, run)
  assert.deepEqual(JSON.parse(output), expected)
  assert.deepEqual(await view(), expected)
  const second = commit("invalid")
  cli("poll", "check")
  cli("supervise", "--once")
  assert.equal(read(second, 1).state, "failed")
  assert.deepEqual(read(first, 0), expected)
  await request("sign-out", check, 204, session)
  assert.deepEqual(json("sessions", "list"), { sessions: [] })
  await view(401)
  const pending = await proof(login)
  const active = await signIn()
  const revision = install(roster)
  assert.deepEqual(json("sessions", "list"), { sessions: [] })
  await request("sign-in", pending, 401)
  await request("verdict", check, 401, active)
  const prior = await signIn()
  const history = await collectLogins({ json, signIn, request, login, prior })
  await stop()
  const archive = join(home, "archive")
  const offline = (directory, ...args) =>
    execFileSync(controller, args, {
      env,
      cwd: directory,
      encoding: "utf8",
      timeout: 15000,
      stdio: "pipe",
    }).trim()
  const digest = offline(state, "backup", archive)
  const archived = pinHistory(home, "archived", (...args) => offline(state, ...args))
  assert.equal(archived.data.roster, revision)
  const oldRoster = readFileSync(file)
  await serve()
  assert.deepEqual(json("sessions", "history"), history)
  assert.deepEqual(json("sessions", "list"), { sessions: [] })
  await request("verdict", check, 401, prior)
  assert.deepEqual(read(first, 0), expected)
  await checkSignOut({ json, proof, request, login, key, readArgs, bin, cwd: reader, env: user, expected })
  const current = await signIn()
  const idle = await signIn()
  const beforePause = await proof(login)
  cli("pause", "check", activation)
  const whilePaused = await proof(login)
  await request("verdict", check, 409, current)
  read(first, 2)
  const resumed = json("unpause", "check", activation)
  assert.equal(resumed.resumes, 1)
  await request("verdict", check, 401, current)
  await request("verdict", check, 401, idle)
  await request("sign-in", beforePause, 401)
  await request("sign-in", whilePaused, 401)
  assert.deepEqual(json("sessions", "list"), { sessions: [] })
  const live = await signIn()
  assert.deepEqual(json("unpause", "check", activation), resumed)
  assert.deepEqual(await request("verdict", check, 200, live), expected)
  members[0].active = false
  members[2].teams = ["qa"]
  const revoked = install(revision)
  await request("verdict", check, 401, live)
  read(first, 2)
  const other = { person: "other", check }
  const replacement = () => proof(other, join(home, "other")).then((p) => request("sign-in", p))
  assert.deepEqual(await request("verdict", check, 200, await replacement()), expected)
  cli("replace", "check", activation, ...args)
  read(first, 2)
  await request("sign-in", await proof(other, join(home, "other")), 401)
  await stop()
  offline(state, "audit")
  const latest = pinHistory(home, "revoked", (...args) => offline(state, ...args), archived.args)
  assert.equal(latest.data.roster, revoked)
  assert.ok(latest.data.sign_ins.seq > archived.data.sign_ins.seq)
  const stale = join(home, "stale")
  mkdirSync(stale, { mode: 0o700 })
  assert.throws(
    () => offline(stale, "restore", archive, digest, "--history", ...latest.args),
    /History divergence: prior roster observation missing/,
  )
  assert.ok(existsSync(join(stale, ".restoring")))
  assert.throws(() => offline(stale, "audit"), /incomplete restore/)
  const rehearsal = rehearseLogins({ server: controller, home, archive, digest, archived, latest })
  if (process.env.DANUBE_TEST_RESTORE_VM === "1") {
    const { restoreVM } = await import("./restore-vm.mjs")
    await restoreVM({ home, server: controller, archive, digest, archived, latest, activation })
  }

  // Exercise disaster recovery without independent evidence as well.
  // This archive still grants access to the former reader. Even after
  // unpausing the validator, no read is allowed until a fresh roster arrives.
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  const recovery = JSON.parse(offline(restored, "restore", archive, digest, "--max-age", "600"))
  assert.notEqual(recovery.generation, rehearsal)
  await serve(restored)
  assert.deepEqual(json("sessions", "history"), history)
  assert.deepEqual(json("sessions", "list"), { sessions: [] })
  const suspended = json("roster", "show")
  assert.equal(suspended.suspended, true)
  assert.equal(suspended.revision, revision)
  cli("unpause", "check", activation, "--recovery", recovery.generation)
  await request("challenge", login, 401)
  read(first, 2)
  writeFileSync(file, oldRoster)
  const resume = ["roster", "resume", suspended.suspension, file]
  const refused = spawnSync(bin, resume, { env, cwd, encoding: "utf8", timeout: 10000 })
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /after recovery/)
  writeFileSync(
    file,
    JSON.stringify({ members, observed: new Date().toISOString(), check_readers: [rule] }),
  )
  assert.throws(() => json(...resume, "--plan"), /Retire restored login keys/)
  for (const member of members) {
    for (const entry of member.logins ?? []) entry.state = "retired"
  }
  writeFileSync(
    file,
    JSON.stringify({ members, observed: new Date().toISOString(), check_readers: [rule] }),
  )
  const plan = json(...resume, "--plan")
  assert.equal(plan.impact.generation, recovery.generation)
  const refreshed = json(...resume, "--expect", plan.digest)
  assert.equal(refreshed.suspended, false)
  assert.equal(refreshed.record.generation, recovery.generation)
  await request("verdict", check, 401, prior)
  await request("verdict", check, 401, live)
  await request("sign-in", await proof(login), 401)
  read(first, 2)
  await request("sign-in", await proof(other, join(home, "other")), 401)
  assert.throws(() => json("login", "invite", "other", join(home, "other.pub")), /unused login key/)
  const recoveredKey = join(home, "other-recovered")
  newPublicKey(recoveredKey)
  const fresh = enroll(json, members[2], recoveredKey)
  assert.equal(fresh.plan.impact.invitation.generation, recovery.generation)
  const recovered = await request("sign-in", await proof(other, recoveredKey))
  const historical = { archived: recovery.generation, verdict: expected }
  assert.deepEqual(await request("verdict", check, 200, recovered), historical)
  const archivedCheck = (args) => {
    const proc = spawnSync(bin, args, {
      cwd: reader,
      env: args[0] === "checks" ? user : env,
      encoding: "utf8",
      timeout: 15000,
    })
    assert.equal(proc.status, 3, proc.stderr)
    const record = JSON.parse(proc.stdout)
    assert.equal(record.state, undefined)
    assert.equal(record.archived, recovery.generation)
    return record
  }
  const original = ["verdict", "check", activation, first]
  assert.deepEqual(archivedCheck(original), historical)
  assert.equal(archivedCheck(original.with(-1, second)).verdict.state, "failed")
  const rotated = await rotateLogin({
    json,
    file,
    rule,
    login: other,
    path: recoveredKey,
    signing: join(home, "other-signing"),
    proof,
    request,
    expected: historical,
  })
  await checkLoginLimit({ base, request, login: other, session: rotated, expected: historical, json })
  const recent = json("sessions", "history").sign_ins
  assert.equal(recent[0].login.person, other.person)
  assert.notEqual(recent[0].roster, recent[1].roster)
  assert.deepEqual(recent.slice(3), history.sign_ins.slice(0, 13))
  await stop()
  assert.deepEqual(archivedCheck(original), historical)
  offline(restored, "audit")
  await serve(restored)
  const query = readArgs(first).with(2, other.person).with(-1, `${recoveredKey}-replacement`)
  assert.deepEqual(archivedCheck([...query, "--wait", "30"]), historical)
  assert.ok(!existsSync(user.DANUBE_STATE))
  const scoped = await organizationChecks({
    json,
    file,
    rule,
    login: other,
    key: `${recoveredKey}-replacement`,
    proof,
    request,
    expected: historical,
  })
  await stop()
  offline(restored, "audit")
  auditLogins(restored, offline, scoped)
  await loginAuthorization({ home, bin, cli, json, serve, stop, offline, proof, request, commit: second })
  await readerOwners({
    home,
    bin,
    cli,
    json,
    serve,
    stop,
    offline,
    proof,
    request,
    commit: second,
    advance: () => commit("2.0.0"),
    browserLab: {
      commit,
      advanceBranch: () => commit("2.1.0"),
      runCli: async (...args) =>
        (await promisify(execFile)(bin, args, { env, cwd, timeout: 60000 })).stdout,
      preparePressure,
    },
  })
  console.log(
    JSON.stringify({
      exercise: "pre-revocation-restore",
      run,
      digest,
      revision,
      revoked,
      generation: recovery.generation,
      refreshed: refreshed.revision,
    }),
  )
  console.log(
    "Passed: enrollment proofs, key rotation, CLI verdicts, pause, revocation, limits, signed history, restore, organization membership periods and corruption refusal",
  )
}

try {
  await exercise()
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
