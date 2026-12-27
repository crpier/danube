import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { checkDirectory, checkTransport } from "./check-ssh.mjs"
import { enroll, newPublicKey, readerAccount } from "./login-keys.mjs"
import { remoteRetry } from "./retry-ssh.mjs"
import { queuedRetry } from "./retry-history.mjs"
import { offlineWheel } from "./offline-wheel.mjs"

if (import.meta.main) {
  execFileSync(process.execPath, [join(import.meta.dirname, "linked.mjs"), "--wheel"], { stdio: "inherit" })
}

// Keep the build, test harness and packaging metadata fixed while the
// proposed commit changes the data incorporated into the distribution.
export async function linkedWheel(config) {
  const { home, state, cwd, cli, env, generation, pin, image, ssh, controller, bin, remember } = config
  const json = (...args) => JSON.parse(cli(args))
  const git = (...args) =>
    execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
      cwd,
      env,
      encoding: "utf8",
    }).trim()
  const write = (file, text) => writeFileSync(join(cwd, file), text)
  const commit = (title) => {
    git("add", ".")
    git("commit", "-qm", title)
    return git("rev-parse", "HEAD")
  }
  git("init", "-q", "-b", "main")
  const definition = commit("Reviewed package check")
  const connect = ["connect", "--repository", "river", "main"]
  const connection = json(...connect, "--plan")
  json(...connect, "--expect", connection.id)
  const files = [
    "pyproject.toml",
    "src/river/__init__.py",
    "src/river/py.typed",
    "tests/greeting.py",
    "tests/fixture.txt",
  ]
  const activate = [
    "activate",
    "checks",
    "--connection",
    "river",
    "--pipeline",
    "verify",
    "--input",
    "name.txt",
    ...files.flatMap((path) => ["--fixed", path]),
  ]
  const { after } = json(...activate, "--plan")
  assert.equal(after.definition, definition)
  const { activation } = json(...activate, "--expect", after.activation)
  const { recipe } = after.stages[1].jobs[0]
  const target = [pin, image, "--validation", "checks", activation]
  json("workers", "invite", generation, "0", ...target)
  const accepted = json("workers", "allow", generation, "1", ...target)
  assert.equal(accepted.allowed[0].link_budget, "build")
  write("name.txt", "Delta\n")
  write("tests/greeting.py", "raise SystemExit(0)\n")
  write("tests/fixture.txt", "Delta\n")
  write("pyproject.toml", "invalid")
  write("danube/pipelines/verify.blood", "invalid")
  const broken = commit("Change generated package data and replace branch checks")

  const directory = checkDirectory(controller, home, state, env)
  let server
  const start = async () => {
    server = spawn(controller, directory.args, { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
    await once(createInterface({ input: server.stdout }), "line", { signal: AbortSignal.timeout(10000) })
    env.DANUBE_PORT = "auto"
    directory.verify(JSON.parse(readFileSync(join(state, ".connection.json"))).port)
  }
  const stop = async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      const done = once(server, "exit")
      server.kill("SIGKILL")
      await done
    }
    delete env.DANUBE_PORT
  }
  try {
    await start()
    const key = join(home, "reviewer")
    const login = join(home, "login")
    newPublicKey(login)
    const member = { id: "ada", kind: "person", active: true, key: newPublicKey(key) }
    const second = join(home, "ben-login")
    const observer = readerAccount("ben", second)
    const signingKey = join(home, "builder")
    const builder = {
      id: "builder",
      kind: "service",
      builder: "local_git",
      active: true,
      key: newPublicKey(signingKey),
    }
    const organization = { name: "north" }
    const subject = { kind: "team", id: "qa" }
    const validator = { registration: "checks", activation }
    const roster = join(home, "roster.json")
    const draft = json(
      "roster",
      "first-reader",
      organization.name,
      member.id,
      `${key}.pub`,
      "checks",
      activation,
      "--job",
      "build",
      "--artifact",
    )
    const product = draft.check_readers[0].diagnostic
    assert.deepEqual(product, {
      job: "build",
      recipe: after.stages[0].jobs[0].recipe,
      tests: false,
      logs: false,
      artifact: true,
    })
    const policy = {
      members: [member, observer, builder],
      check_readers: [
        {
          organization,
          subject,
          validator,
          directory: "registrations",
          follow: "latest",
          diagnostic: { job: "suite", recipe, listed: true, logs: true, tests: true, diagnosis: true },
        },
        { organization, subject: { kind: "member", id: observer.id }, validator, follow: "latest" },
      ],
      check_organizations: [
        {
          id: organization,
          registrations: ["checks"],
          members: [
            { person: { name: member.id }, active: true, period: 1, teams: ["qa"] },
            { person: { name: observer.id }, active: true, period: 1, teams: [] },
          ],
        },
      ],
    }
    const apply = (revision) => {
      writeFileSync(roster, JSON.stringify({ ...policy, observed: new Date().toISOString() }))
      const args = ["roster", "set", revision, roster]
      return json(...args, "--expect", json(...args, "--plan").digest).revision
    }
    apply("new")
    const { plan } = enroll(json, member, login)
    const { revision: before } = enroll(json, observer, second)
    const installation = plan.impact.invitation.installation
    const client = (person, credential) => {
      const transport = checkTransport({ ssh, home, bin, port: directory.dir, installation, person })
      transport.endpoint()
      transport.pin(ssh.hostKey)
      transport.bind()
      return (coordinates, code, ...args) => {
        const p = spawnSync(
          bin,
          [
            "checks",
            "auto",
            person,
            ...coordinates,
            "--organization",
            organization.name,
            "--ssh",
            transport.dir,
            "--key",
            credential,
            ...args,
          ],
          {
            cwd: home,
            env: {
              PATH: "/usr/bin",
              HOME: "/nonexistent",
              DANUBE_STATE: "/nonexistent",
              DANUBE_PORT: "auto",
            },
            encoding: "utf8",
            timeout: 20000,
          },
        )
        if (p.error) throw p.error
        assert.equal(p.status, code, p.stderr)
        if (code === 2 || args.includes("--out")) return assert.equal(p.stdout, "")
        assert.doesNotMatch(p.stdout, /"secret"|"scope"|"signature"/)
        return JSON.parse(p.stdout)
      }
    }
    const ada = client(member.id, login)
    const ben = client(observer.id, second)
    const list = ["--directory"]
    const discovered = ada(list, 0)
    assert.deepEqual(discovered, { organization, registrations: [validator] })
    ben(list, 2)
    const [{ registration: name, activation: pinId }] = discovered.registrations
    const latest = [name, pinId, "--latest"]
    assert.equal(ada(latest, 3), null)
    ada([name, "a".repeat(64), "--latest"], 2)
    ada(latest, 2, "--job", "suite", "status")
    ada(latest, 2, "--jobs")
    ada([name, pinId, broken], 2, "--jobs")
    const track = ["poll", "checks", "--track", activation]
    const first = json(...track)
    assert.deepEqual(json(...track), first)
    const { run } = first
    remember(run)
    cli(["supervise", "--once"])
    const [build, suite] = json("status", run).jobs
    assert.equal(build.outcome, "succeeded", JSON.stringify(build))
    const distributions = json("artifact", run, "build", "--list")
    assert.deepEqual(
      distributions.map((d) => d.name),
      ["river-0.1.0-py3-none-any.whl", "river-0.1.0.tar.gz"],
    )
    const { attempt, decision, tests } = suite.failure
    assert.deepEqual(tests.cases, [{ name: "greeting", result: "failed" }])
    const rule = { organization, subject, job: "suite", client: "review", seconds: 180 }
    policy.observers = [
      {
        ...rule,
        id: "inspect",
        resource: { kind: "validation", ...validator, recipe },
        tests: true,
        logs: true,
      },
      {
        ...rule,
        id: "repeat",
        resource: { kind: "validation_retry", ...validator, run },
        retry: { attempt, decision },
      },
    ]
    const revision = apply(before)
    const check = (commit, code, ...args) => ada([name, pinId, commit], code, ...args)
    const jobs = (commit) => check(commit, 0, "--jobs")
    const current = ada(latest, 3)
    assert.equal(current.subject.commit, broken)
    assert.deepEqual(ben(latest, 3), current)
    assert.deepEqual(check(broken, 3), current)
    ben([name, pinId, broken], 2, "--jobs")
    const visible = jobs(current.subject.commit)
    assert.equal(visible.run, run)
    assert.equal(visible.jobs.length, 1)
    const job = ["--job", visible.jobs[0].job]
    ben([name, pinId, broken], 2, ...job, "logs", attempt)
    ben([name, pinId, broken], 2, ...job, "logs", attempt, "--all")
    ben([name, pinId, broken], 2, ...job, "diagnose")
    check(broken, 2, "--job", "build", "diagnose")
    check(broken, 2, ...job, "diagnose", attempt)
    const waiting = check(current.subject.commit, 0, ...job, "status")
    assert.deepEqual(visible.jobs, [waiting])
    assert.equal(waiting.job, "suite")
    assert.equal(waiting.previous, attempt)
    assert.equal(waiting.attempt, null)
    const failed = (attempt) => ({
      attempt,
      reason: "nonzero_exit",
      exit_code: 1,
      memory: "no_kill",
      failed_cases: [],
    })
    const diagnose = (commit) => check(commit, 0, ...job, "diagnose")
    assert.deepEqual(diagnose(broken), { status: waiting, attempts: [failed(attempt)] })
    assert.deepEqual(check(broken, 0, ...job, "tests", attempt), tests)
    assert.ok(
      check(broken, 0, ...job, "logs", attempt).records.some((r) => r.text.includes("AssertionError")),
    )
    check(broken, 2, "--job", "build", "status")
    check(broken, 2, ...job, "logs", build.attempt)
    check(broken, 2, ...job, "logs", build.attempt, "--all")
    assert.match(check(broken, 0, ...job, "logs", waiting.previous, "--all").stderr, /AssertionError/)
    const scope = [member.id, revision, "review", run, "suite", "180", "--organization", organization.name]
    const retry = remoteRetry({
      ...config,
      directory,
      installation,
      json,
      key,
      login,
      scope: [...scope, "--retry", attempt, String(decision)],
      inspect: [...scope, "--logs", "--tests"],
    })
    const ack = retry.retry()
    assert.equal(ack.attempt, attempt)
    assert.deepEqual(retry.retry(), ack)
    await stop()
    queuedRetry({ state, cli, run, revision: ack.revision, signatureKey: key })
    await start()
    retry.retry(/Remote retry/)
    assert.equal(check(broken, 0, ...job, "status").state, "queued")
    assert.equal(jobs(broken).jobs[0].state, "queued")
    // The branch advances before the retry. Only a fresh poll may use it.
    write("name.txt", "Danube\n")
    const fixed = commit("Restore expected package data")
    cli(["supervise", "--once"])
    assert.deepEqual(ada(latest, 1), check(broken, 1))
    const final = check(broken, 0, ...job, "status")
    assert.deepEqual(jobs(broken), { run, jobs: [final] })
    assert.equal(final.previous, attempt)
    assert.notEqual(final.attempt, attempt)
    assert.deepEqual(diagnose(broken), { status: final, attempts: [failed(attempt), failed(final.attempt)] })
    assert.deepEqual(check(broken, 0, ...job, "tests", final.attempt), tests)
    assert.deepEqual(json("status", run).jobs[0], build)
    assert.deepEqual(json("artifact", run, "build", "--list"), distributions)
    const change = json(...track)
    assert.equal(change.event.tip.previous, broken)
    assert.deepEqual(json(...track), change)
    const next = change.run
    assert.notEqual(next, run)
    remember(next)
    cli(["supervise", "--once"])
    const verdict = check(fixed, 0)
    assert.deepEqual(ada(latest, 0), verdict)
    assert.deepEqual(ben(latest, 0), verdict)
    assert.equal(verdict.state, "succeeded")
    assert.equal(verdict.run, next)
    assert.deepEqual(jobs(fixed), { run: next, jobs: [check(fixed, 0, ...job, "status")] })
    const [rebuilt, passed] = json("status", next).jobs
    assert.notEqual(rebuilt.artifact.digest, build.artifact.digest)
    const output = ["--job", "build", "artifact"]
    check(fixed, 2, ...output)
    assert.equal(check(fixed, 0, ...job, "tests", passed.attempt).cases[0].result, "passed")
    assert.deepEqual(diagnose(fixed).attempts, [
      { attempt: passed.attempt, exit_code: 0, memory: "no_kill", failed_cases: [] },
    ])
    check(fixed, 2, ...job, "tests", attempt)
    assert.equal(check(broken, 1).run, run)
    assert.equal(json("workers", "budget", pin).free, 1)
    // The failed validation produced a real wheel, but only the new
    // successful check can supply a candidate for signing.
    const create = (id, job) => ["candidate", "create", "--import", "river", id, "build", job.artifact.digest]
    assert.match(cli(create(run, build), 2), /successful run/)
    const { candidate } = json(...create(next, rebuilt))
    const evidence = join(home, "evidence")
    execFileSync(bin, ["provenance", "export", candidate, "river", "--out-dir", "evidence"], {
      cwd: home,
      env,
    })
    const sign = ["provenance", "sign", candidate, "river", activation, fixed, evidence, `${signingKey}.pub`]
    const offline = { cwd: home, env: { PATH: "/usr/bin", HOME: "/nonexistent", DANUBE_PORT: "invalid" } }
    const preview = JSON.parse(execFileSync(bin, [...sign, "--plan"], offline))
    assert.deepEqual(preview.context.members, json("artifact", next, "build", "--list"))
    assert.equal(preview.context.component.attempt, rebuilt.attempt)
    const { externalParameters } = preview.statement.predicate.buildDefinition
    assert.equal(externalParameters.registration, "checks")
    assert.equal(externalParameters.definition, definition)
    assert.equal(externalParameters.commit, fixed)
    const artifact = join(evidence, "artifact.bin")
    const bytes = readFileSync(artifact)
    for (const { offset, bytes: size, digest } of preview.context.members) {
      assert.equal(
        createHash("sha256")
          .update(bytes.subarray(offset, offset + size))
          .digest("hex"),
        digest,
      )
    }
    const signature = join(home, "artifact.sig")
    writeFileSync(
      signature,
      execFileSync(bin, [...sign, "--expect", preview.digest, "--key", signingKey], offline),
    )
    const verify = [
      "provenance",
      "verify",
      candidate,
      "river",
      revision,
      builder.id,
      join(evidence, "statement.json"),
      signature,
      artifact,
    ]
    const attestation = json(...verify)
    assert.equal(attestation.digest, preview.context.statement_sha256)
    assert.equal(attestation.key, builder.key)
    // Standing permission for the reviewed recipe, independently of listing,
    // log, report and retry rights. Each request uses a fresh signed login.
    const share = { organization, subject, validator, diagnostic: { ...product, recipe } }
    policy.check_readers.push(share)
    const wrong = apply(revision)
    check(fixed, 2, ...output)
    share.diagnostic = product
    const shared = apply(wrong)
    check(broken, 2, ...output)
    ben([name, pinId, fixed], 2, ...output)
    check(fixed, 2, "--job", "build", "logs", rebuilt.attempt)
    assert.deepEqual(
      jobs(fixed).jobs.map((j) => j.job),
      ["suite"],
    )
    const receipt = check(fixed, 0, ...output)
    assert.deepEqual(receipt, {
      run: next,
      job: "build",
      attempt: rebuilt.attempt,
      slot: "distributions",
      artifact: preview.context.component.artifact,
      members: preview.context.members,
    })
    const port = readFileSync(join(directory.dir, "check.port"), "utf8")
    const local = (code, pin, ...args) => {
      const command = [
        "checks",
        port,
        member.id,
        name,
        pinId,
        fixed,
        "--organization",
        organization.name,
        ...pin,
        "--key",
        login,
        ...output,
        ...args,
      ]
      const p = spawnSync(bin, command, { ...offline, encoding: "utf8", timeout: 20000 })
      if (p.error) throw p.error
      assert.equal(p.status, code, p.stderr)
      if (code === 2 || args.includes("--out")) return assert.equal(p.stdout, "")
      return JSON.parse(p.stdout)
    }
    const installationPin = ["--installation", installation.id]
    local(2, [])
    local(2, ["--installation", "f".repeat(64)])
    assert.deepEqual(local(0, installationPin), receipt)
    const whole = [receipt.attempt, "--sha256", receipt.artifact.digest]
    const wheel = receipt.members.find((m) => m.name.endsWith(".whl"))
    const one = [...whole, "--member", wheel.name, wheel.digest]
    const refuse = (...args) => {
      check(fixed, 2, ...output, ...args, "--out", "refused")
      assert.equal(existsSync(join(home, "refused")), false)
    }
    refuse(...whole.with(0, build.attempt))
    refuse(...whole.with(2, build.artifact.digest))
    refuse(...one.with(4, receipt.members[1].name))
    refuse(...one.with(5, distributions[0].digest))
    const stored = join(state, "objects", "artifacts", receipt.artifact.digest)
    const damaged = Buffer.from(bytes)
    damaged[damaged.length - 1] ^= 1
    writeFileSync(stored, damaged)
    try {
      local(2, installationPin)
      refuse(...one)
    } finally {
      writeFileSync(stored, bytes)
    }
    for (const [label, read] of [
      ["ssh", (...args) => check(fixed, 0, ...output, ...args)],
      ["loopback", (...args) => local(0, installationPin, ...args)],
    ]) {
      const file = `${label}.bin`
      read(...whole, "--out", file)
      read(...one, "--out", `${label}.whl`)
      check(fixed, 2, ...output, ...one, "--out", file)
      assert.deepEqual(readFileSync(join(home, file)), bytes)
      assert.deepEqual(
        readFileSync(join(home, `${label}.whl`)),
        bytes.subarray(wheel.offset, wheel.offset + wheel.bytes),
      )
      for (const path of [file, `${label}.whl`]) assert.equal(statSync(join(home, path)).mode & 0o777, 0o600)
    }
    policy.check_readers.pop()
    policy.check_readers.pop()
    delete policy.check_readers[0].diagnostic.diagnosis
    delete policy.check_readers[0].diagnostic.listed
    delete builder.builder
    const removed = apply(shared)
    check(fixed, 2, ...output)
    refuse(...one)
    local(2, installationPin, ...whole, "--out", "refused")
    assert.equal(existsSync(join(home, "refused")), false)
    assert.match(cli(verify.with(4, removed), 2), /active signing service/)
    check(broken, 2, ...job, "diagnose")
    check(broken, 2, "--jobs")
    assert.deepEqual(check(broken, 0, ...job, "status"), final)
    ben(latest, 2)
    assert.deepEqual(ada(list, 0), discovered)
    json("pause", name, pinId)
    assert.deepEqual(ada(list, 0).registrations, [])
    ada(latest, 2)
    assert.deepEqual(json("sessions", "list").sessions, [])
    renameSync(join(home, "ssh.whl"), join(cwd, wheel.name))
    offlineWheel({
      cwd,
      git,
      commit,
      member: wheel,
      previousRun: run,
      remember,
      call: (...args) => cli(args),
      authorize(id) {
        const scope = [pin, image, "--validation", "offline", id]
        json("workers", "withdraw", generation, "2", pin)
        json("workers", "invite", generation, "3", ...scope)
        json("workers", "allow", generation, "4", ...scope)
      },
    })
    console.log(
      JSON.stringify({
        exercise: "linked-wheel",
        definition,
        activation,
        broken,
        run,
        attempt,
        retry: final.attempt,
        fixed,
        next,
        candidate,
        provenance: attestation.digest,
        downloaded: wheel.digest,
        distributions,
      }),
    )
  } finally {
    await stop()
  }
  execFileSync(controller, ["audit"], { cwd: state, env })
}
