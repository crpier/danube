// Restore into a new restricted generation, reauthorize the signed SSH
// producer, and send a fresh module to the offline guest for packaging.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { installWheel, wheelInput } from "./guest-wheel-profile.mjs"
import { checkGuestTiming } from "./guest-result.mjs"

export async function guestWheelLinked({
  home,
  state,
  cwd,
  driver,
  generation,
  pin,
  image,
  bin,
  controller,
  second,
  remember,
}) {
  const env = { ...driver, DANUBE_LINK_DIR: undefined, DANUBE_VM_PREFIX: process.env.DANUBE_VM_PREFIX }
  const run = (exe, args, dir, vars, encoding = "utf8") =>
    execFileSync(exe, args, { cwd: dir, env: vars, encoding, stdio: "pipe", timeout: 60000 })
  const linked = (...args) => run(bin, args, cwd, { ...driver, DANUBE_STATE: env.DANUBE_STATE })
  const cli = (...args) => run(bin, args, cwd, env)
  const json = (...args) => JSON.parse(cli(...args))
  const guest = (...args) => json("guest", ...args)
  const ctl = (...args) => run(controller, args, env.DANUBE_STATE, env)
  const worker = join(home, "wheel-worker")
  const hash = (data) => createHash("sha256").update(data).digest("hex")
  const pipeline = join(cwd, "danube/pipelines/check.blood")
  const plan = (task) =>
    writeFileSync(
      pipeline,
      `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ${task}
    plan.stages.push(ci.Stage { label:"Build", tasks:[task] })
}`,
    )
  const enroll = (revision, ...scope) => {
    linked("workers", "invite", generation, String(revision), pin, image, ...scope)
    linked("workers", "allow", generation, String(revision + 1), pin, image, ...scope)
  }
  const module = 'raise RuntimeError("do not import")\nVALUE = 42\n'
  const files = process.argv[2] === "--guest-wheel-files"
  const connected = process.argv[4] === "--validation"
  const spec = wheelInput(files)
  const initialDigest = hash(spec.bytes(module))
  const flags = ["--from-link", pin]
  let validation
  const git = (...args) =>
    run(
      "/usr/bin/git",
      ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args],
      cwd,
      env,
    ).trim()
  const commit = (subject) => {
    git("add", ".")
    git("commit", "-qm", subject)
    return git("rev-parse", "HEAD")
  }
  const track = () => {
    const args = ["poll", "modules", "--track", validation.validator.activation]
    const delivery = JSON.parse(linked(...args))
    assert.deepEqual(JSON.parse(linked(...args)), delivery)
    assert.equal(delivery.event.subject, git("rev-parse", "HEAD"))
    return delivery.run
  }
  const capture = () => {
    const run = validation ? track() : JSON.parse(linked("check", "--input", "module.py", "--enqueue")).run
    remember(run)
    linked("supervise", "--once")
    const { jobs, conclusion } = json("status", run)
    assert.equal(conclusion, "succeeded")
    const digest = hash(spec.bytes(readFileSync(join(cwd, "module.py"))))
    assert.equal(jobs[0].artifact.digest, digest)
    return { run, attempt: jobs[0].attempt, digest, commit: validation && git("rev-parse", "HEAD") }
  }
  git("init", "-q", "-b", "main")
  writeFileSync(join(cwd, "module.py"), module)
  plan(spec.capture("capture", ["module.py"], "cat module.py"))
  enroll(0)
  const old = capture()
  const archive = join(home, "wheel-backup")
  const saved = ctl("backup", archive).trim()
  env.DANUBE_STATE = join(home, "wheel-restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  const recovery = JSON.parse(ctl("restore", archive, saved))
  assert.notEqual(recovery.generation, generation)
  generation = recovery.generation
  for (const name of ["launch-key", "launch-key.pub"])
    copyFileSync(join(state, name), join(env.DANUBE_STATE, name))
  if (connected) {
    const definition = commit("Reviewed module capture")
    const connect = ["connect", "--repository", "library", "main"]
    linked(...connect, "--expect", JSON.parse(linked(...connect, "--plan")).id)
    const activate = ["activate", "modules", "--connection", "library", "--input", "module.py"]
    const { after } = JSON.parse(linked(...activate, "--plan"))
    assert.equal(after.definition, definition)
    const { activation } = JSON.parse(linked(...activate, "--expect", after.activation))
    validation = {
      project: "library",
      validator: { registration: "modules", activation },
      resumes: 0,
      job: "capture",
      recipe: after.stages[0].jobs[0].recipe,
    }
    flags.push("--validation", "modules", activation)
  }
  enroll(0, ...flags.slice(2))
  const first = capture()
  assert.equal(first.digest, initialDigest)
  rmSync(join(cwd, "module.py"))
  installWheel({ home, state: env.DANUBE_STATE, worker, env, guest, source: process.argv[3], files })
  const propose = (producer, ...args) =>
    guest("propose", worker, "1", spec.flag, producer.run, "capture", producer.digest, ...args)
  if (connected) {
    assert.throws(() => propose(old, ...flags), /direct local/)
    assert.throws(() => propose(first, "--from-link", pin), /signed linked producer/)
    assert.throws(() => propose(first, ...flags.with(-1, "a".repeat(64))), /active registration/)
  } else assert.throws(() => propose(old, ...flags), /current nonempty artifact/)
  assert.throws(() => propose(first), /direct local/)
  const id = propose(first, ...flags)
  assert.deepEqual(id.linked_source, { pin, approval: 2, ...(connected ? { validation } : {}) })
  const write = (file, value) => writeFileSync(join(env.DANUBE_STATE, file), JSON.stringify(value) + "\n")
  assert.deepEqual(id.input.members, spec.members)
  write(spec.grant, id)
  const q = guest("probe", worker, "1", spec.flag, join(env.DANUBE_STATE, spec.grant))
  assert.ok(q.accepted && q.retired && q.product)
  const limits = (project) => [
    "--fleet-preparations",
    "8",
    "3600",
    "--project-preparations",
    project,
    "4",
    "1800",
  ]
  const allow = (...args) => guest("allow", id.domain, generation, "2", ...args)
  if (connected) assert.throws(() => allow(...limits("different")), /connected repository: library/)
  const route = connected ? allow(...limits(validation.project)) : allow()
  assert.deepEqual(route.guest.linked_source, id.linked_source)
  let peer
  if (connected && second) {
    // Same recipe and bytes, different registered repository, worker and
    // approval. One project must never spend the other project's budget.
    peer = await second(({ pin, image, link }) => {
      const repo = join(home, "client")
      git("clone", "-q", "--no-local", cwd, repo)
      const vars = { ...driver, DANUBE_STATE: env.DANUBE_STATE, DANUBE_LINK_DIR: link }
      const call = (...args) => JSON.parse(run(bin, args, repo, vars))
      const connect = ["connect", "--repository", "client", "main"]
      call(...connect, "--expect", call(...connect, "--plan").id)
      const activate = ["activate", "sources", "--connection", "client", "--input", "module.py"]
      const { after } = call(...activate, "--plan")
      const { activation } = call(...activate, "--expect", after.activation)
      const scope = ["--validation", "sources", activation]
      call("workers", "invite", generation, "3", pin, image, ...scope)
      call("workers", "allow", generation, "4", pin, image, ...scope)
      const delivery = call("poll", "sources", "--track", activation)
      run(bin, ["supervise", "--once"], repo, vars)
      const status = json("status", delivery.run)
      assert.equal(status.conclusion, "succeeded")
      const input = { run: delivery.run, digest: status.jobs[0].artifact.digest }
      assert.equal(input.digest, first.digest)
      const proposal = propose(input, "--from-link", pin, ...scope)
      assert.equal(proposal.linked_source.validation.project, "client")
      assert.equal(proposal.linked_source.validation.recipe, validation.recipe)
      assert.equal(proposal.linked_source.approval, 5)
      write(spec.grant, proposal)
      const check = guest("probe", worker, "1", spec.flag, join(env.DANUBE_STATE, spec.grant))
      assert.deepEqual(check.product, q.product)
      const approved = guest("allow", proposal.domain, generation, "5", ...limits("client"))
      assert.equal(approved.daemon, route.daemon)
      assert.notEqual(approved.pin, route.pin)
      return { input, pin: approved.pin }
    })
  }
  let fresh = first
  let expected
  if (connected) {
    // The branch can change the module. Its replacement capture recipe
    // must never reach the linked worker or the offline guest.
    writeFileSync(pipeline, "invalid branch pipeline")
    const changed = module.replace("42", "43")
    writeFileSync(join(cwd, "module.py"), changed)
    commit("Change module and replace branch pipeline")
    fresh = capture()
    assert.notEqual(fresh.digest, initialDigest)
    rmSync(join(cwd, "module.py"))
    // Independent reference build using only synthetic fixture bytes.
    const project = join(home, "expected")
    mkdirSync(join(project, "src/app"), { recursive: true })
    copyFileSync(join(import.meta.dirname, "guest-wheel.toml"), join(project, "pyproject.toml"))
    writeFileSync(join(project, "src/app/__init__.py"), changed)
    spec.stage(project)
    const uv = join(process.env.DANUBE_NATIVE_DIR, "python/usr/local/bin/uv")
    const name = run(uv, ["build-backend", "build-wheel", project], project, env).trim()
    assert.equal(name, "app-1.2.3-py3-none-any.whl")
    expected = readFileSync(join(project, name))
    rmSync(project, { recursive: true })
  }
  plan(spec.task)
  const submit = (input, pin) =>
    json("check", "--import", "probe", input.run, "capture", input.digest, "--guest", pin, "--enqueue").run
  const enqueue = () => submit(fresh, route.pin)
  if (peer) {
    assert.throws(() => submit(first, peer.pin), /409/)
    assert.throws(() => submit(peer.input, route.pin), /409/)
    peer.build = submit(peer.input, peer.pin)
  }
  const check = (commit, ...args) => json("check", "--guest", route.pin, "--from-check", commit, ...args)
  let build
  if (connected) {
    const preview = check(fresh.commit, "--plan")
    assert.deepEqual(preview.guest, route.guest)
    assert.deepEqual(preview.producer.subject, { ...validation.validator, commit: fresh.commit })
    assert.equal(preview.producer.run, fresh.run)
    assert.equal(preview.producer.state, "succeeded")
    assert.equal(preview.imports[0].attempt, fresh.attempt)
    assert.equal(preview.imports[0].artifact.digest, fresh.digest)
    assert.equal(preview.imports[0].source, preview.producer.source)
    assert.throws(() => check("a".repeat(40), "--plan"), /successful branch check/)
    const confirm = (commit) => check(commit, "--enqueue", "--expect", preview.source)
    assert.throws(() => confirm(first.commit), /differs from preview/)
    plan(spec.task.replace("Package module", "Build package"))
    assert.throws(() => confirm(fresh.commit), /differs from preview/)
    plan(spec.task)
    const receipt = confirm(fresh.commit)
    build = receipt.run
    assert.deepEqual(confirm(fresh.commit), receipt)
  } else {
    assert.throws(() => check("a".repeat(40), "--plan"), /qualified for a connected Git check/)
    build = enqueue()
  }
  const pending = enqueue()
  const download = () => run(bin, ["artifact", build, "build"], cwd, env, null)
  const batch = guest("batch", "60", "--ready", route.pin, "1")
  assert.equal(batch.grants[0].work.run, build)
  assert.deepEqual(batch.grants[0].linked_source, id.linked_source)
  write("guest-batch.json", batch)
  copyFileSync(join(env.DANUBE_STATE, "guest-batch.json"), join(worker, "guest-batch.json"))
  const damaged = (check) => {
    const db = new DatabaseSync(join(env.DANUBE_STATE, "danube.db"))
    const { proof } = db.prepare("SELECT proof FROM reservations WHERE attempt=?").get(fresh.attempt)
    const replace = db.prepare("UPDATE reservations SET proof=? WHERE attempt=?")
    try {
      replace.run(readFileSync(join(env.DANUBE_STATE, "guest-profile.json.sig"), "utf8"), fresh.attempt)
      check()
    } finally {
      replace.run(proof, fresh.attempt)
      db.close()
    }
  }
  damaged(() => {
    assert.equal(json("status", build).jobs[0].state, "imports_blocked")
    assert.throws(() => propose(fresh, ...flags), /producer evidence/)
    if (connected) assert.throws(() => check(fresh.commit, "--plan"), /producer evidence/)
    assert.throws(enqueue, /409/)
  })
  rmSync(pipeline)
  const [done] = guest("supervise", worker, "1")
  assert.ok(done.accepted && done.retired && done.boot !== q.boot)
  if (connected) {
    assert.deepEqual(done.boot_policy.project_preparations, {
      limit: { count: 4, seconds: 1800, project: validation.project },
      used: 0,
    })
  }
  if (connected) assert.notEqual(done.product.digest, q.product.digest)
  else assert.deepEqual(done.product, q.product)
  checkGuestTiming(json("timings", build), done)
  assert.equal(hash(download()), done.product.digest)
  if (connected) assert.deepEqual(download(), expected)
  damaged(() => assert.throws(download, /Database error/))
  const grant = guest("grant", pending)
  write("guest-job.json", grant)
  if (connected) {
    // Simulate a second preparation so the registration can move between
    // reservation and signed readiness without relying on VM boot timing.
    const send = (q) =>
      JSON.parse(
        execFileSync(controller, ["stdio"], {
          cwd: env.DANUBE_STATE,
          env,
          input: JSON.stringify({ Probe: { 0: q } }),
          encoding: "utf8",
          timeout: 10000,
        }),
      )
    const sign = (purpose, packet) =>
      execFileSync(
        "/usr/bin/ssh-keygen",
        ["-q", "-Y", "sign", "-n", `danube-guest-${purpose}-v1`, "-f", join(worker, "observer")],
        { input: JSON.stringify(packet) + "\n", encoding: "utf8" },
      )
    const preparing = guest("grant", pending)
    write("guest-job.json", preparing)
    const offer = send({ kind: "reserve", id: preparing }).Probe[0].offer
    if (peer) assert.equal(json("workers", "budget", peer.pin).free, 0)
    const { policy, reserved, deadline, observer, boot_policy } = offer
    const boot = randomUUID()
    const signature = sign("ready", {
      id: preparing,
      policy,
      reserved,
      deadline,
      observer,
      boot,
      boot_policy,
    })
    const { registration, activation } = validation.validator
    json("pause", registration, activation)
    assert.throws(() => propose(fresh, ...flags), /active registration/)
    json("unpause", registration, activation, "--recovery", generation)
    assert.ok(Date.now() < Date.parse(deadline))
    assert.equal(send({ kind: "ready", id: preparing, boot, signature }), "Conflict")
    assert.ok(Date.now() < Date.parse(deadline))
    assert.equal(guest("inspect", preparing.domain).attempt, "")
    const cancelled = guest("cancel", preparing.domain)
    assert.ok(cancelled.cancelled && !cancelled.attempt)
    const close = { kind: "retire", id: preparing, attempt: "", signature: sign("retirement", cancelled) }
    assert.ok(send(close).Probe[0].offer.retired)
    write("guest-job.json", grant)
    assert.equal(propose(fresh, ...flags).linked_source.validation.resumes, 1)
    plan(spec.task)
    assert.throws(() => check(fresh.commit, "--plan"), /producer evidence/)
    rmSync(pipeline)
  } else {
    json("workers", "withdraw", generation, "3", pin)
    enroll(4)
    assert.throws(() => propose(fresh, ...flags), /producer evidence/)
  }
  assert.equal(json("status", pending).jobs[0].state, "imports_blocked")
  assert.throws(() => guest("probe", worker, "1", "--job", join(env.DANUBE_STATE, "guest-job.json")))
  assert.equal(guest("inspect", grant.domain), null)
  cli("cancel", pending)
  if (peer) {
    const budget = json("workers", "budget", peer.pin)
    assert.equal(budget.free, 1)
    assert.equal(budget.preparations.used, 2)
    assert.equal(budget.project_preparations.used, 0)
    const job = guest("grant", peer.build)
    write("guest-job.json", job)
    const result = guest("probe", worker, "1", "--job", join(env.DANUBE_STATE, "guest-job.json"))
    assert.deepEqual(result.product, q.product)
    assert.ok(result.accepted && result.retired)
    assert.equal(result.boot_policy.project_preparations.limit.project, "client")
    assert.equal(json("workers", "budget", route.pin).project_preparations.used, 2)
  }
  assert.equal(json("timings", pending).guest, undefined)
  assert.equal(hash(download()), done.product.digest)
  ctl("audit")
  const archive2 = join(home, "wheel-finished")
  const checksum = ctl("backup", archive2).trim()
  env.DANUBE_STATE = join(home, "wheel-archived")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  ctl("restore", archive2, checksum)
  checkGuestTiming(json("timings", build), done)
  assert.equal(hash(download()), done.product.digest)
  ctl("audit")
  console.log(
    JSON.stringify({
      exercise: connected
        ? "guest-wheel-validation"
        : files
          ? "guest-wheel-files-linked"
          : "guest-wheel-linked",
      producer: fresh.run,
      ...(peer ? { secondProjectBuild: peer.build } : {}),
      build,
      product: done.product,
    }),
  )
  console.log(
    connected
      ? "Passed: tracked Git input, scoped SSH capture, disposable wheel, pause/resume fencing and restore"
      : "Passed: signed SSH input after restore, disposable wheel batch, source proof verification and withdrawal",
  )
}
