import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { enroll, newPublicKey } from "./login-keys.mjs"
import { checkDiagnostics } from "./check-diagnostics.mjs"
import { checkDirectory, remoteChecks, verifyCheckHistory } from "./check-ssh.mjs"
import { remoteRetry } from "./retry-ssh.mjs"
import { retryOrderChecks } from "./retry-order.mjs"
import { browserRetry } from "./browser-retry.mjs"
import { restoreRetries, retryHistory } from "./retry-history.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const supervise = ["supervise", "--once"]

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const closed = once(child, "exit")
  child.kill("SIGKILL")
  await closed
}

// Hold the real supervisor's cleanup request just outside the controller.
// The job already has a failed report but still occupies a worker slot.
async function beforeCleanup({ cwd, env, state }, inspect) {
  const file = join(state, ".connection.json")
  const access = JSON.parse(readFileSync(file))
  const held = Promise.withResolvers()
  const release = Promise.withResolvers()
  const relay = createServer(async (req, res) => {
    try {
      let body = ""
      for await (const chunk of req) body += chunk
      if (req.url === "/dev/workers/cleanup") {
        held.resolve(JSON.parse(body))
        await release.promise
      }
      const response = await fetch(`http://127.0.0.1:${access.port}${req.url}`, {
        method: req.method,
        headers: { authorization: req.headers.authorization, "content-type": "application/json" },
        body: body || undefined,
      })
      const value = await response.text()
      res.writeHead(response.status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(value),
      })
      res.end(value)
    } catch (error) {
      held.reject(error)
      res.destroy()
    }
  })
  relay.listen(0, "127.0.0.1")
  await once(relay, "listening")
  const proxied = JSON.stringify({ ...access, port: relay.address().port })
  writeFileSync(file, proxied)
  const child = spawn(bin, supervise, { cwd, env, timeout: 30000 })
  let errors = ""
  child.stderr.on("data", (chunk) => (errors += chunk))
  const exited = once(child, "exit")
  try {
    const cleanup = await Promise.race([
      held.promise,
      exited.then(() => assert.fail(errors || "Missing cleanup")),
    ])
    writeFileSync(file, JSON.stringify(access))
    inspect(cleanup)
    writeFileSync(file, proxied)
    release.resolve()
    assert.deepEqual(await exited, [0, null], errors)
  } finally {
    release.resolve()
    writeFileSync(file, JSON.stringify(access))
    await stop(child)
    relay.closeAllConnections()
    relay.close()
  }
}

// Both transports use the same roster, validator and recipient commands.
export async function workerRetry(config) {
  const { home, state, cwd, cli, env, generation, pin, image } = config
  const linked = Boolean(env.DANUBE_LINK_DIR)
  const extra = config.bulkRetry
    ? String.raw`awk 'BEGIN { for (i=1;i<=1023;i++) printf "%01023d\n",i; printf "%01006d\n",0 }' | tr '0-9' '\001' >&2`
    : linked
      ? `awk 'BEGIN { for (i=1;i<=8;i++) printf "line-%d %01000d\\n",i,i }' >&2`
      : ""
  const json = (...args) => JSON.parse(cli(args))
  const negative = (...args) => {
    const p = spawnSync(bin, args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 10000,
    })
    assert.equal(p.status, 1, p.stderr)
    return JSON.parse(p.stdout)
  }
  const unavailable = (scope) =>
    assert.deepEqual(negative("access", "explain", ...scope), { state: "unavailable" })
  const git = (...args) =>
    execFileSync(
      "/usr/bin/git",
      ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args],
      { cwd, env, encoding: "utf8" },
    ).trim()
  git("init", "-q", "-b", "main")
  const path = join(cwd, "danube/pipelines/review.blood")
  writeFileSync(
    path,
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Check", tasks:[ci.Task {
        id:"suite",label:"Tests",input:"version",testing:ci.junit(.Required),retry:ci.manual_retry(300),
        script:r#"echo "Testing $1"
            for i in $(seq 1 54); do echo "sample $i"; done
            ${extra}
            echo 'version mismatch' >&2
            echo '<testsuite tests="1" failures="1"><testcase name="version"><failure message="mismatch"/></testcase></testsuite>' > "$DANUBE_REPORT""#,
    }] })
}`,
  )
  const commit = (text) => {
    writeFileSync(join(cwd, "version"), text)
    git("add", ".")
    git("commit", "-qm", text)
    return git("rev-parse", "HEAD")
  }
  const definition = commit("reviewed")
  const args = ["activate", "checks", definition, "main", "--pipeline", "review", "--input", "version"]
  const { after } = json(...args, "--plan")
  const { activation } = json(...args, "--expect", after.activation)
  const { recipe } = after.stages[0].jobs[0]
  writeFileSync(path, "Invalid branch pipeline")
  const subject = commit("proposed")
  let revision = 0
  const approve = () => {
    const target = [pin, image, "--validation", "checks", activation]
    if (linked) json("workers", "invite", generation, String(revision++), ...target)
    json("workers", "allow", generation, String(revision++), ...target)
  }
  const withdraw = () => json("workers", "withdraw", generation, String(revision++), pin)
  approve()
  const key = join(home, "reviewer")
  const login = join(home, "login")
  newPublicKey(login)
  const member = { id: "ada", kind: "person", active: true, key: newPublicKey(key) }
  const organization = { name: "north" }
  const common = {
    organization,
    subject: { kind: "team", id: "qa" },
    job: "suite",
    client: "review",
    seconds: 180,
  }
  const binding = { registration: "checks", activation }
  const checkReader = {
    organization,
    subject: common.subject,
    validator: binding,
    diagnostic: { job: "suite", recipe, listed: true, logs: true, tests: true },
  }
  const readRule = {
    ...common,
    id: "inspect",
    resource: { kind: "validation", ...binding, recipe },
    tests: true,
    logs: true,
  }
  let previous = "new"
  const install = (run) => {
    const { attempt, decision, tests } = json("status", run).jobs[0].failure
    const retry = { attempt, decision }
    const rule = { ...common, id: "repeat", resource: { kind: "validation_retry", ...binding, run }, retry }
    const file = join(home, "roster.json")
    writeFileSync(
      file,
      JSON.stringify({
        members: [member],
        observed: new Date().toISOString(),
        observers: [readRule, rule],
        check_readers: [checkReader],
        check_organizations: [
          {
            id: organization,
            registrations: ["checks"],
            members: [{ person: { name: member.id }, active: true, period: 1, teams: ["qa"] }],
          },
        ],
      }),
    )
    const proposal = ["roster", "set", previous, file]
    previous = json(...proposal, "--expect", json(...proposal, "--plan").digest).revision
    const scope = [member.id, previous, "review", run, "suite", "180", "--organization", organization.name]
    return {
      attempt,
      tests,
      inspect: [...scope, "--logs", "--tests"],
      retry: [...scope, "--retry", attempt, String(decision)],
    }
  }
  const recipient = (args, input, denied) => {
    const p = spawnSync(bin, ["access", ...args], {
      env: { PATH: "/usr/bin", HOME: "/nonexistent", DANUBE_STATE: "/nonexistent", DANUBE_PORT: "auto" },
      cwd: home,
      encoding: "utf8",
      input,
      maxBuffer: 7 * 1024 * 1024,
      timeout: 12000,
    })
    if (p.error) throw p.error
    assert.equal(p.status, denied ? 2 : 0, p.stderr)
    if (denied) {
      assert.equal(p.stdout, "")
      assert.match(p.stderr, denied)
      return
    }
    return JSON.parse(p.stdout)
  }
  const invite = (scope) => {
    const request = json("access", "invite", ...scope)
    const file = join(home, request.permission.id)
    writeFileSync(file, JSON.stringify(request) + "\n")
    execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", request.purpose, "-f", key, file])
    const dest = [String(request.port), file]
    return (denied) => {
      const claim = recipient(["claim", ...dest, `${file}.sig`], undefined, denied)
      if (denied) return
      return {
        read: (...args) => recipient(["read", ...dest, ...args], JSON.stringify(claim)),
        retry: (refusal) => recipient(["retry", ...dest], JSON.stringify(claim), refusal),
        id: request.permission.id,
        invitation: request,
      }
    }
  }
  const directory = config.ssh && checkDirectory(controller, home, state, env)
  const origin = "https://ci.example.test"
  let server
  const start = async () => {
    server = spawn(controller, directory?.args ?? ["serve"], {
      cwd: state,
      env: { ...env, DANUBE_CHECK_ORIGIN: origin },
      stdio: ["ignore", "pipe", "inherit"],
    })
    await once(createInterface({ input: server.stdout }), "line", { signal: AbortSignal.timeout(10000) })
  }
  let run, attempt, ack, installation
  try {
    await start()
    env.DANUBE_PORT = "auto"
    run = json("poll", "checks").receipt.run
    let active
    await beforeCleanup(config, (q) => {
      active = install(run)
      assert.equal(q.attempt, active.attempt)
      assert.equal(json("workers", "budget", pin).held.length, 1)
      unavailable(active.retry)
      cli(["access", "invite", ...active.retry], 2)
    })
    const enrollment = enroll(json, member, login)
    installation = enrollment.plan.impact.invitation.installation
    previous = enrollment.revision
    active = install(run)
    attempt = active.attempt
    const reader = invite(active.inspect)()
    assert.equal(reader.read("status").state, "awaiting_retry")
    assert.deepEqual(reader.read("tests", attempt), active.tests)
    assert.equal(active.tests.cases[0].result, "failed")
    assert.equal(reader.read("logs", attempt, "--head").records[0].text, "Testing proposed")
    const complete = reader.read("logs", attempt, "--all")
    const samples = Array.from({ length: 54 }, (_, i) => `sample ${i + 1}\n`).join("")
    const lines = config.bulkRetry
      ? `${"\x01".repeat(1023)}\n`.repeat(1023) + `${"\x01".repeat(1006)}\n`
      : linked
        ? Array.from({ length: 8 }, (_, i) => `line-${i + 1} ${String(i + 1).padStart(1000, "0")}\n`).join("")
        : ""
    assert.deepEqual(complete, {
      run,
      job: "suite",
      attempt,
      stdout: `Testing proposed\n${samples}`,
      stderr: `${lines}version mismatch\n`,
    })
    if (config.bulkRetry) assert.equal(complete.stderr.length, 1048576)
    assert.equal(reader.read("search", "mismatch").hits[0].attempt, attempt)
    const port = String(JSON.parse(readFileSync(join(state, ".connection.json"))).port)
    const check = await checkDiagnostics({
      home,
      bin,
      port,
      json,
      login,
      subject,
      activation,
      run,
      attempt,
      tests: active.tests,
      installation,
      complete,
    })
    const remote =
      config.ssh &&
      remoteChecks({
        ...config,
        bin,
        port,
        json,
        login,
        subject,
        activation,
        run,
        attempt,
        tests: active.tests,
        complete,
        installation: enrollment.plan.impact.invitation.installation,
        directory,
      })
    if (remote) await check.signOut(remote.signOut)
    check.full()
    console.log(
      `Passed: complete attempt output (${complete.stderr.length} bytes stderr) with a single signed read`,
    )
    const retry = remote
      ? remoteRetry({
          ...config,
          directory,
          installation: enrollment.plan.impact.invitation.installation,
          bin,
          json,
          key,
          login,
          scope: active.retry,
          inspect: active.inspect,
        })
      : invite(active.retry)()
    const other = invite(active.retry)()
    if (remote) {
      await retryOrderChecks({
        json,
        installation: enrollment.plan.impact.invitation.installation,
        key,
        scope: active.retry,
        inspect: active.inspect,
        claimed: other.invitation,
      })
    }
    ack = retry.retry()
    assert.equal(ack.run, run)
    assert.equal(ack.attempt, attempt)
    other.retry(/409/)
    assert.equal(reader.read("status").state, "queued")
    cli(supervise)
    const final = reader.read("status")
    assert.equal(final.outcome, "failed")
    assert.equal(final.previous, attempt)
    assert.notEqual(final.attempt, attempt)
    assert.deepEqual(reader.read("tests", final.attempt), active.tests)
    const suiteHistory = json("tests", run, "suite")
    const diagnosis = json("diagnose", run, "suite")
    assert.deepEqual(diagnosis.actions, [])
    assert.deepEqual(
      diagnosis.attempts.map((a) => a.reason),
      ["required_tests", "required_tests"],
    )
    assert.deepEqual(
      diagnosis.attempts.map((a) => a.attempt),
      [attempt, final.attempt],
    )
    assert.doesNotMatch(JSON.stringify(diagnosis), /version mismatch|Testing|sample|line-1/)
    assert.equal(suiteHistory.current.commit, subject)
    assert.deepEqual(
      suiteHistory.current.attempts.map((a) => a.attempt),
      [attempt, final.attempt],
    )
    assert.deepEqual(suiteHistory.current.attempts[0].cases, active.tests.cases)
    assert.deepEqual(check.read("status"), final)
    assert.deepEqual(check.read("tests", attempt), active.tests)
    assert.deepEqual(check.read("tests", final.attempt), active.tests)
    remote?.finished(final)
    assert.deepEqual(retry.retry(), ack)
    assert.equal(negative("verdict", "checks", activation, subject).state, "failed")
    let page = json("access", "history", run)
    const history = [...page.events]
    while (page.before) {
      const before = page.before
      page = json("access", "history", run, String(before))
      assert.ok(!page.before || page.before < before)
      history.push(...page.events)
    }
    assert.equal(history.find((e) => e.action === "retry").retry_method, remote ? "signed" : undefined)
    assert.deepEqual(
      history.filter((e) => e.action === "retry").map((e) => e.permission.id),
      [retry.id],
    )
    if (remote) {
      const events = history.filter((event) => event.permission.id === retry.id)
      assert.deepEqual(
        events.map((event) => event.action),
        ["retry", "claim", "invite"],
      )
      assert.equal(events[0].at, events[1].at)
      assert.equal(events[0].revision, events[1].revision + 1)
      retry.revoke()
    }
    // Withdraw and immediately reapprove with the same worker and scope.
    // Neither an issued claim nor a still pending invitation can revive.
    commit("another")
    const next = json("poll", "checks").receipt.run
    cli(supervise)
    const second = install(next)
    assert.deepEqual(json("tests", next, "suite").previous, [suiteHistory.current])
    await check.changed(second.attempt)
    remote?.changed()
    const waiting = invite(second.retry)
    const claimed = invite(second.retry)()
    withdraw()
    approve()
    waiting(/401/)
    claimed.retry(/409/)
    unavailable(second.retry)
    cli(["finish", next, "suite", ...second.retry.slice(-2)])
    const closed = json("tests", next, "suite")
    assert.equal(closed.current.attempts.length, 1)
    assert.equal(closed.current.attempts[0].choice, "finish")
    await check.pause()
    checkReader.diagnostic.recipe = "b".repeat(64)
    install(next)
    check.wrongRecipe()
    remote?.denied()
    if (remote) {
      checkReader.diagnostic.recipe = recipe
      install(next)
      await stop(server)
      remote.stopped()
      await start()
      remote.restarted(JSON.parse(readFileSync(join(state, ".connection.json"))).port)
    }
    checkReader.diagnostic.recipe = recipe
    const last = commit("browser")
    const browserRun = json("poll", "checks").receipt.run
    assert.deepEqual(json("tests", browserRun, "suite").previous, [closed.current, suiteHistory.current])
    cli(supervise)
    await browserRetry({
      inspection: Boolean(config.ssh),
      home,
      bin,
      port: JSON.parse(readFileSync(join(state, ".connection.json"))).port,
      origin,
      installation: enrollment.plan.impact.invitation.installation,
      key,
      login,
      json,
      check: { ...binding, commit: last },
      run: browserRun,
      active: install(browserRun),
      drive: () => cli(supervise),
    })
    withdraw()
    assert.equal(negative("verdict", "checks", activation, subject).state, "failed")
  } finally {
    await stop(server)
    delete env.DANUBE_PORT
  }
  const audit = (expected = 0) => {
    const p = spawnSync(controller, ["audit"], { cwd: state, env, encoding: "utf8" })
    assert.equal(p.status, expected, p.stderr)
  }
  audit()
  const db = new DatabaseSync(join(state, "danube.db"))
  retryHistory({ db, home, installation, publicKey: member.key, login, audit, cli, linked })
  if (config.ssh) verifyCheckHistory(db, audit)
  const { released, proof } = db
    .prepare("SELECT released,proof FROM reservations WHERE attempt=?")
    .get(attempt)
  const { seq } = db
    .prepare("SELECT rowid AS seq FROM transitions WHERE run=? AND revision=?")
    .get(run, ack.revision)
  assert.ok(released < seq)
  assert.equal(Boolean(proof), linked)
  const update = db.prepare("UPDATE reservations SET released=?,proof=? WHERE attempt=?")
  const evidence = (code) => {
    const p = spawnSync(controller, ["stdio"], {
      cwd: state,
      env,
      input: JSON.stringify({ Evidence: { 0: run } }),
      encoding: "utf8",
    })
    assert.equal(p.status, code, p.stderr)
    if (code === 0) assert.equal(JSON.parse(p.stdout).Work[0].id, run)
    else assert.equal(p.stdout, "")
  }
  evidence(0)
  update.run(seq, proof, attempt)
  audit(1)
  evidence(1)
  if (linked) {
    const other = db.prepare("SELECT proof FROM reservations WHERE run=? AND attempt<>?").get(run, attempt)
    update.run(released, other.proof, attempt)
    audit(1)
    evidence(1)
    cli(["verdict", "checks", activation, subject], 2)
    cli(["tests", run, "suite"], 2)
    cli(["diagnose", run, "suite"], 2)
    cli(["diagnose", run], 2)
  }
  update.run(released, proof, attempt)
  evidence(0)
  db.close()
  audit()
  restoreRetries({ home, state, controller, env })
  console.log(
    `Passed: ${linked ? "worker-initiated SSH" : "enrolled local"} Git validation, independent signed diagnosis, one retry, retirement order, withdrawal and audit`,
  )
}

if (import.meta.main) {
  for (const test of ["slots", "linked"]) {
    execFileSync(process.execPath, [join(import.meta.dirname, `${test}.mjs`), "--retry"], {
      stdio: "inherit",
    })
  }
}
