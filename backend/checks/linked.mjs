import * as native from "./native.mjs"
import { smoke } from "./scratch.mjs"
import { pinHistory } from "./history-pin.mjs"
import { meter } from "./metrics.mjs"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { userInfo } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"

// Only the controller host runs sshd. It accepts a temporary worker key
// for one forced command with no shell, tty, forwarding or controller API.
const backend = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(backend, "danube")
const controller = join(backend, "danube-controller")
const home = mkdtempSync(join(userInfo().homedir, ".danube-link-test-"))
const state = join(home, "state")
const cwd = join(home, "repo")
const dir = join(home, "link")
const client = join(home, "outgoing")
const worker = join(home, "worker")
const runtime = process.env.DANUBE_NATIVE_DIR
const plain = { PATH: "/usr/bin", HOME: home, TMPDIR: home }
const github = process.argv[2] === "--branch-reuse-github"
const preparation = process.argv[2] === "--prepare-profile"
const branchReuse = github || process.argv[2] === "--branch-reuse"
const wheel = process.argv[2] === "--wheel"
const staticBuild = process.argv[2] === "--static-app"
const nativeBuild = process.argv[2] === "--self-build" || staticBuild
const restrictedTest = process.argv[2] === "--restricted-test"
const nativeTest = process.argv[2] === "--self-test" || restrictedTest
if (nativeTest) {
  const { kvmImage, restrictedImage } = await import("./self-test.mjs")
  plain.DANUBE_IMAGE = restrictedTest ? restrictedImage : kvmImage
}
if (staticBuild) plain.DANUBE_IMAGE = (await import("./static-app.mjs")).staticImage
else if (nativeBuild) plain.DANUBE_IMAGE = (await import("./self-build.mjs")).nativeImage
if (wheel) plain.DANUBE_IMAGE = "62ac3f2f48ceaee3c4216d5d73b805ec647abdc5de07afbf0f7bca0f7369a71d"
const driver = {
  ...plain,
  DANUBE_BACKEND: backend,
  DANUBE_STATE: state,
  DANUBE_LINK_DIR: dir,
  DANUBE_EVALUATOR: join(backend, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB"]) {
  assert.ok(process.env[name]?.startsWith("/"))
  driver[name] = process.env[name]
}
const verifier = {
  ...plain,
  DANUBE_EVALUATOR: driver.DANUBE_EVALUATOR,
  DANUBE_WASMTIME_LIB: driver.DANUBE_WASMTIME_LIB,
}
let server,
  api,
  agent,
  supervisor,
  diagnostics = "",
  run
const cli = (args, code = 0, env = driver) => {
  const p = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, code, `${args.join(" ")}: ${p.stderr}\n${diagnostics.slice(-1000)}`)
  return code ? p.stderr : p.stdout.trim()
}
const json = (...args) => JSON.parse(cli(args))
const inventory = (id) => native.byRun(id).join("\n")
const admin = (...args) => JSON.parse(cli(["worker-admin", worker, ...args], 0, plain))
const connect = ["connect", runtime, worker, client]
const probe = ["doctor", "--worker"]
const status = (id) => json("status", id)
const onceLine = (stream) =>
  once(createInterface({ input: stream }), "line", { signal: AbortSignal.timeout(15000) })
const stop = async (proc) => {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
  const done = once(proc, "exit")
  proc.kill("SIGKILL")
  await done
}
const until = async (condition) => {
  const end = Date.now() + 15000
  while (!condition()) {
    assert.ok(Date.now() < end, diagnostics.slice(-1000))
    await delay(50)
  }
}
const start = async (pin, parser = backend) => {
  agent = spawn(bin, connect, {
    env: { ...plain, DANUBE_BACKEND: parser },
    cwd: home,
    stdio: ["ignore", "ignore", "pipe"],
  })
  const [line] = await onceLine(agent.stderr)
  assert.equal(line, `Connected: ${pin}`, `${line}\n${diagnostics.slice(-1000)}`)
}
// Exercise the controller end over pipes with the same probe twice.
// The request digest alone cannot distinguish the two responses.
async function checkReplies(pin) {
  for (const version of [1, 2, 3, 4])
    assert.match(
      cli(["link-serve", dir, pin], 2, { ...plain, SSH_ORIGINAL_COMMAND: `danube-link-v${version}` }),
      /restricted SSH worker link/,
    )
  const relay = spawn(bin, ["link-serve", dir, pin], {
    cwd: home,
    env: { ...plain, SSH_ORIGINAL_COMMAND: "danube-link-v5" },
  })
  const lines = createInterface({ input: relay.stdout })[Symbol.asyncIterator]()
  const closed = once(relay, "close", { signal: AbortSignal.timeout(15000) })
  let errors = ""
  relay.stderr.on("data", (chunk) => (errors += chunk))
  let first
  try {
    relay.stdin.write(pin + "\n")
    assert.equal((await lines.next()).value, "ready:" + pin)
    for (let i = 0; i < 2; i++) {
      const request = spawn(bin, probe, { env: driver, cwd, timeout: 10000 })
      let log = ""
      request.stderr.on("data", (chunk) => (log += chunk))
      const done = once(request, "close")
      const frame = (await lines.next()).value
      assert.match(frame, /^[a-f0-9-]{36}:/)
      if (i === 0) first = frame
      else {
        assert.notEqual(frame.slice(0, 36), first.slice(0, 36))
        assert.equal(frame.slice(37), first.slice(37))
      }
      relay.stdin.write(first.slice(0, 37) + "refused\n")
      assert.equal((await done)[0], 2, log)
      assert.match(log, i === 0 ? /refused operation/ : /link interrupted/)
    }
    assert.equal((await closed)[0], 2)
    assert.match(errors, /does not match request/)
  } finally {
    await stop(relay)
  }
}
async function exercise() {
  assert.notEqual(process.getuid(), 0)
  for (const path of [bin, home, runtime]) assert.match(path, /^\/[a-zA-Z0-9_./-]+$/)
  for (const path of [dir, client, worker, state]) mkdirSync(path, { mode: 0o700 })
  cpSync(join(import.meta.dirname, wheel ? "wheel" : "repository"), cwd, { recursive: true })
  if (!branchReuse && !preparation) cpSync(resolve(import.meta.dirname, "../slow.wasm"), join(home, "slow.wasm"))
  if (!wheel) writeFileSync(join(cwd, "api"), "1.2.3\n")
  const host = join(home, "host"),
    launchKey = join(state, "launch-key"),
    key = join(client, "identity"),
    other = join(home, "other")
  for (const file of [host, key, other, launchKey])
    execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file])
  const pub = (file) => readFileSync(file + ".pub", "utf8").split(" ")[1]
  const verbose = process.argv[2] === "--bulk-logs"
  const bulkRetry = process.argv[2] === "--retry-bulk"
  const bulkImage = process.argv[2] === "--bulk-image"
  const bulk = preparation || nativeBuild || nativeTest || verbose || bulkRetry || bulkImage || process.argv[2] === "--bulk-artifacts"
  const largeLink = bulk || process.argv[2] === "--large-artifacts"
  const blockBudget = bulk ? "bulk-build" : "large-build"
  const artifacts = largeLink || process.argv[2] === "--artifacts"
  const build = artifacts || wheel || ["--build", "--retry", "--inventory", "--project-size"].includes(process.argv[2])
  if (largeLink) {
    assert.match(
      cli(["worker-admin", worker, "init", runtime, "--budget", blockBudget], 2, plain),
      /requires --controller-key/,
    )
    assert.ok(!existsSync(join(worker, "enrollment.json")))
  }
  const init = admin(
    "init",
    runtime,
    "--controller-key",
    launchKey + ".pub",
    ...(build ? ["--budget", largeLink ? blockBudget : artifacts ? "build-artifacts" : "build"] : []),
  )
  assert.equal(
    init.budget,
    largeLink ? blockBudget.replace("-", "_") : artifacts ? "build_artifacts" : build ? "build" : undefined,
  )
  assert.equal(init.launch_key, pub(launchKey))
  assert.equal(init.slots, 1)
  const route = (file, daemon = init.daemon, launch_key = init.launch_key, budget = init.budget) =>
    writeFileSync(
      join(dir, "route.json"),
      JSON.stringify({ worker: init.id, key: pub(file), daemon, launch_key, budget: budget ?? undefined }),
    )
  route(key)
  const pin = cli(["link-pin", dir], 0, plain)
  assert.match(pin, /^[a-f0-9]{64}$/)
  route(key, init.daemon, init.launch_key, "unlimited")
  cli(["link-pin", dir], 2, plain)
  const mismatch = bulk
    ? "large_build"
    : largeLink
      ? "build_artifacts"
      : artifacts
        ? "build"
        : build
          ? "build_artifacts"
          : "build"
  route(key, init.daemon, init.launch_key, mismatch)
  const wrongBudget = cli(["link-pin", dir], 0, plain)
  assert.notEqual(wrongBudget, pin)
  route(key, "a".repeat(64))
  assert.notEqual(cli(["link-pin", dir], 0, plain), pin)
  route(key, init.daemon, pub(key))
  cli(["link-pin", dir], 2, plain)
  route(key, init.daemon, pub(other))
  assert.notEqual(cli(["link-pin", dir], 0, plain), pin)
  route(key)
  assert.match(cli(["link-serve", dir, pin], 2, plain), /restricted SSH/)
  const listen = createServer()
  listen.listen(0, "127.0.0.1")
  await once(listen, "listening")
  const port = listen.address().port
  listen.close()
  await once(listen, "close")
  const user = userInfo().username
  const config = join(home, "sshd_config")
  writeFileSync(
    config,
    `ListenAddress 127.0.0.1
Port ${port}
HostKey ${host}
PidFile ${home}/pid
AuthorizedKeysFile ${home}/allowed
AllowUsers ${user}
UsePAM no
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
PermitUserRC no
PermitTTY no
DisableForwarding yes
PermitRootLogin no
`,
  )
  const authorize = (file, p = pin) =>
    writeFileSync(
      join(home, "allowed"),
      `restrict,command="${bin} link-serve ${dir} ${p}" ssh-ed25519 ${pub(file)}\n`,
      { mode: 0o600 },
    )
  authorize(key)
  const trust = (file) =>
    writeFileSync(join(client, "known_hosts"), `danube-controller ssh-ed25519 ${pub(file)}\n`)
  const endpoint = (id) =>
    writeFileSync(
      join(client, "endpoint.json"),
      JSON.stringify({ host: "127.0.0.1", port, user, worker: id }),
    )
  endpoint(init.id)
  server = spawn("/usr/bin/sshd", ["-D", "-e", "-f", config], {
    cwd: home,
    env: { PATH: "/usr/bin" },
    stdio: ["ignore", "ignore", "pipe"],
  })
  server.stderr.on("data", (chunk) => (diagnostics += chunk))
  assert.match((await onceLine(server.stderr))[0], /Server listening/)
  trust(other)
  cli(connect, 2, plain)
  trust(host)
  authorize(other)
  cli(connect, 2, plain)
  authorize(key, "0".repeat(64))
  cli(connect, 2, plain)
  route(key, init.daemon, init.launch_key, mismatch)
  authorize(key, wrongBudget)
  cli(connect, 2, plain)
  route(key)
  authorize(key)
  endpoint("0".repeat(64))
  assert.match(cli(connect, 2, plain), /Wrong controller/)
  endpoint(init.id)
  execFileSync(controller, ["bootstrap"], { cwd: state, env: plain })
  assert.match(cli(probe, 2), /restrict/)
  const { generation } = json("workers", "restrict")
  assert.match(
    cli(probe, 2, {
      ...driver,
      DANUBE_LINK_DIR: undefined,
      DANUBE_ENROLLMENT: worker,
      DANUBE_NATIVE_DIR: runtime,
    }),
    nativeTest ? /bulk-build worker link/ : /worker-initiated link/,
  )
  assert.match(cli(probe, 2), /not connected/)
  await checkReplies(pin)
  const path = join(dir, "link.sock")
  writeFileSync(path, "preserve")
  cli(connect, 2, plain)
  assert.equal(readFileSync(path, "utf8"), "preserve")
  rmSync(path)
  await start(pin)
  assert.match(cli(connect, 2, plain), /already owned/)
  assert.match(cli(probe, 2, { ...driver, DANUBE_NATIVE_DIR: runtime }), /Choose only/)
  const health = json(...probe).worker
  assert.equal(health.transport, "linked")
  assert.equal(health.clock.relation, "overlap")
  assert.equal(health.clock.minimum_gap_ms, 0)
  assert.equal(health.capacity.sample_ns, undefined)
  assert.equal(health.authorized, false)
  assert.equal(health.pin, pin)
  assert.equal(health.enrollment, init.id)
  assert.equal(health.capacity.daemon, init.daemon)
  assert.equal(health.capacity.budget, init.budget)
  assert.equal(health.local_limits.command_seconds, build ? 120 : 15)
  assert.equal(health.local_limits.stderr_bytes, bulk && !nativeTest ? 1048576 : build ? 131072 : 2048)
  assert.equal(
    health.local_limits.scratch_mib,
    nativeTest ? 32 : nativeBuild ? 2048 : bulk ? 128 : build ? 64 : 2,
  )
  assert.equal(
    health.local_limits.artifact_bytes,
    nativeTest ? 0 : bulk ? 33554432 : largeLink ? 8388608 : artifacts ? 1048576 : 32768,
  )
  if (preparation) {
    const { prepareProfile } = await import("./prepare-profile.mjs")
    driver.DANUBE_RENEWALS = verifier.DANUBE_RENEWALS = "dedicated"
    api = spawn(controller, ["serve"], { cwd: state, env: verifier, stdio: ["ignore", "pipe", "inherit"] })
    await onceLine(api.stdout)
    driver.DANUBE_PORT = "auto"
    prepareProfile({ cwd, driver, bin, generation, pin, image: init.image, remember: (id) => (run = id) })
    await stop(api)
    execFileSync(controller, ["audit"], { cwd: state, env: verifier })
    return
  }
  if (branchReuse) {
    const { branchReuseCheck } = await import("./linked-branch-reuse.mjs")
    const borrowed = branchReuseCheck({
      controller, verifier, cwd, state, github, env: driver, cli, admin, generation, pin, image: init.image, remember: (id) => (run = id),
    })
    assert.equal(json("workers", "budget", pin).free, 1)
    execFileSync(controller, ["audit"], { cwd: state, env: verifier })
    // A compatible reader must restore linked originals without granting
    // new execution authority or losing the donor's direct evidence.
    const offline = (cwd) => (...args) =>
      execFileSync(controller, args, { cwd, env: verifier, encoding: "utf8" }).trim()
    const history = pinHistory(home, "reuse-history", offline(state))
    const archive = join(home, "reuse-archive")
    const digest = offline(state)("backup", archive)
    const restored = join(home, "reuse-restored")
    mkdirSync(restored, { mode: 0o700 })
    const recover = offline(restored)
    const receipt = JSON.parse(recover("restore", archive, digest, "--history", ...history.args))
    assert.equal(receipt.history, history.args[1])
    assert.notEqual(receipt.generation, generation)
    assert.equal(existsSync(join(restored, "branch-reuse.json")), false)
    assert.equal(existsSync(join(restored, "pull-reuse.json")), false)
    assert.equal(existsSync(join(restored, "launch-key")), false)
    const next = pinHistory(home, "reuse-next", recover, history.args)
    assert.equal(next.data.runs, history.data.runs)
    assert.equal(next.data.fleet.seq, history.data.fleet.seq + 1)
    const recovered = { ...driver, DANUBE_STATE: restored }
    assert.deepEqual(JSON.parse(cli(["workers", "show"], 0, recovered)).allowed, [])
    assert.equal(borrowed.length, github ? 6 : 2)
    for (const original of borrowed) {
      const row = JSON.parse(cli(["status", original.run], 0, recovered))
      assert.equal(row.borrowed_from, original.borrowed_from)
      assert.equal(row.conclusion, "succeeded")
      assert.deepEqual(row.jobs, original.jobs)
      assert.deepEqual(row.checkout, original.checkout)
    }
    const product = join(restored, "objects/artifacts", borrowed[0].jobs[0].artifact.digest)
    const bytes = readFileSync(product)
    try {
      writeFileSync(product, "corrupt")
      assert.equal(spawnSync(controller, ["audit"], { cwd: restored, env: verifier }).status, 1)
    } finally { writeFileSync(product, bytes) }
    assert.equal(JSON.parse(recover("audit")).active, 0)
    const scope = github ? "GitHub main and same-repository PR" : "Git branch"
    console.log(`Passed: automatic ${scope} reuse over a worker-initiated SSH link, verdicts, backup, restore and audit`)
    return
  }
  if (process.argv[2] === "--project-size") {
    const { projectSize } = await import("./project-size.mjs")
    projectSize(home, driver, (id) => (run = id), (activation) => {
      const target = [pin, init.image, "--validation", "size", activation]
      json("workers", "invite", generation, "0", ...target)
      json("workers", "allow", generation, "1", ...target)
    })
    assert.equal(json("workers", "budget", pin).free, 1)
    return
  }
  if (nativeBuild || nativeTest || verbose || bulkImage) {
    assert.equal(health.local_limits.memory_mib, nativeBuild || nativeTest ? 6144 : 512)
    assert.equal(health.local_limits.cpu_percent, nativeBuild || nativeTest ? 400 : 100)
    json("workers", "invite", generation, "0", pin, init.image)
    const approval = json("workers", "allow", generation, "1", pin, init.image)
    assert.equal(approval.allowed[0].link_budget, "bulk_build")
    if (staticBuild) {
      const { staticApp } = await import("./static-app.mjs")
      const result = staticApp(home, join(import.meta.dirname, "stock"), driver, runtime, (id) => (run = id))
      for (const attempt of [result.build, result.attempt]) assert.equal(admin("attempt", attempt).phase, "retired")
      execFileSync(controller, ["audit"], { cwd: state, env: verifier })
    } else if (bulkImage) {
      const job = smoke(cwd, (args, code = 0, extra = {}) => {
        const text = cli(args, code, { ...driver, ...extra })
        if (args.includes("--enqueue")) run = JSON.parse(text).run
        return code ? { stderr: text } : { stdout: text }
      }, runtime, true, {}, "bulk")
      assert.equal(job.lease.expired, false)
      assert.equal(admin("attempt", job.attempt).phase, "retired")
      execFileSync(controller, ["audit"], { cwd: state, env: verifier })
    } else if (verbose) {
      const { bulkLogs } = await import("./bulk-logs.mjs")
      await bulkLogs(home, driver, (id) => (run = id))
    } else if (nativeTest) {
      const { selfTest } = await import("./self-test.mjs")
      await selfTest(home, driver, (id) => (run = id))
    } else {
      const { selfBuild } = await import("./self-build.mjs")
      selfBuild(home, driver, ["danube-controller"], (id) => (run = id))
    }
    assert.equal(json("workers", "budget", pin).free, 1)
    assert.equal(inventory(run), "")
    return
  }
  if (process.argv[2] === "--guest-wheel" || process.argv[2] === "--guest-wheel-files") {
    const { guestWheelLinked } = await import("./guest-wheel-linked.mjs")
    const second = async (test) => {
      const runtime = process.env.DANUBE_TEST_CONSUMER
      assert.match(runtime, /^\/[a-zA-Z0-9_./-]+$/)
      assert.notEqual(runtime, process.env.DANUBE_NATIVE_DIR)
      const link = join(home, "second-link")
      const peer = join(home, "second-client")
      const worker = join(home, "second-worker")
      for (const path of [link, peer, worker]) mkdirSync(path, { mode: 0o700 })
      const init = JSON.parse(
        cli(["worker-admin", worker, "init", runtime, "--controller-key", launchKey + ".pub"], 0, plain),
      )
      const key = join(peer, "identity")
      execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key])
      writeFileSync(
        join(link, "route.json"),
        JSON.stringify({ worker: init.id, key: pub(key), daemon: init.daemon, launch_key: init.launch_key }),
      )
      const pin = cli(["link-pin", link], 0, plain)
      writeFileSync(
        join(home, "allowed"),
        `restrict,command="${bin} link-serve ${link} ${pin}" ssh-ed25519 ${pub(key)}\n`,
        { flag: "a" },
      )
      writeFileSync(join(peer, "known_hosts"), `danube-controller ssh-ed25519 ${pub(host)}\n`)
      writeFileSync(
        join(peer, "endpoint.json"),
        JSON.stringify({ host: "127.0.0.1", port, user, worker: init.id }),
      )
      const child = spawn(bin, ["connect", runtime, worker, peer], {
        env: { ...plain, DANUBE_BACKEND: backend },
        cwd: home,
        stdio: ["ignore", "ignore", "pipe"],
      })
      try {
        const [line] = await onceLine(child.stderr)
        assert.equal(line, `Connected: ${pin}`)
        return test({ pin, image: init.image, link })
      } finally {
        await stop(child)
      }
    }
    return guestWheelLinked({
      home,
      state,
      cwd,
      driver,
      generation,
      pin,
      image: init.image,
      bin,
      controller,
      second: process.env.DANUBE_TEST_CONSUMER ? second : undefined,
      remember: (id) => (run = id),
    })
  }
  if (process.argv[2] === "--browser-pair") {
    const { browserPair } = await import("./browser-pair.mjs")
    return browserPair({
      home,
      state,
      cwd,
      cli,
      env: driver,
      generation,
      pin,
      image: init.image,
      remember: (id) => (run = id),
    })
  }
  if (artifacts && !bulkRetry) {
    const { linkedArtifacts } = await import("./linked-artifacts.mjs")
    return linkedArtifacts({
      large: largeLink,
      bulk,
      home,
      state,
      cwd,
      dir,
      driver,
      bin,
      cli,
      generation,
      pin,
      image: init.image,
      controller,
      verifier,
      admin,
      remember: (id) => (run = id),
      reconnect: async () => {
        await stop(agent)
        await until(() => !existsSync(join(dir, "link.sock")))
        await start(pin)
      },
    })
  }
  if (process.argv[2] === "--inventory") {
    const { linkedInventory } = await import("./linked-inventory.mjs")
    return linkedInventory({
      state,
      cwd,
      cli,
      bin,
      driver,
      generation,
      pin,
      image: init.image,
      controller,
      verifier,
      remember: (id) => (run = id),
    })
  }
  if (process.argv[2] === "--build") {
    const { linkedBuild } = await import("./linked-build.mjs")
    return linkedBuild({
      home,
      state,
      cwd,
      cli,
      driver,
      generation,
      pin,
      image: init.image,
      controller,
      verifier,
      remember: (id) => (run = id),
    })
  }
  if (wheel || bulkRetry || process.argv[2] === "--retry") {
    const ssh = { port, user, hostKey: pub(host), allowed: join(home, "allowed") }
    const config = { home, state, cwd, cli, env: driver, generation, pin, image: init.image, ssh, bulkRetry }
    if (wheel) {
      const { linkedWheel } = await import("./linked-wheel.mjs")
      return linkedWheel({ ...config, controller, bin, remember: (id) => (run = id) })
    }
    const { workerRetry } = await import("./worker-retry.mjs")
    return workerRetry(config)
  }
  const check = ["run", "api", "--input", "api", "--enqueue"]
  const slow = { ...driver, DANUBE_PIPELINE: join(home, "slow.wasm") }
  assert.match(cli(check, 2, slow), /409/)
  const grant = (revision) => json("workers", "allow", generation, String(revision), pin, init.image)
  const invite = (revision) => json("workers", "invite", generation, String(revision), pin, init.image)
  assert.match(cli(["workers", "allow", generation, "0", pin, init.image], 2), /invite first/)
  const privateBytes = readFileSync(launchKey)
  const publicBytes = readFileSync(launchKey + ".pub")
  for (const wrong of [undefined, readFileSync(other)]) {
    if (wrong) writeFileSync(launchKey, wrong, { mode: 0o600 })
    else rmSync(launchKey)
    cli(["workers", "invite", generation, "0", pin, init.image], 2)
    assert.equal(json("workers", "show").revision, 0)
  }
  writeFileSync(launchKey, privateBytes)
  writeFileSync(launchKey + ".pub", readFileSync(other + ".pub"))
  cli(["workers", "invite", generation, "0", pin, init.image], 2)
  writeFileSync(launchKey + ".pub", publicBytes)
  const first = invite(0)
  assert.equal(first.revision, 1)
  assert.deepEqual(first.allowed, [])
  assert.match(cli(check, 2, slow), /409/)
  assert.match(
    cli(["workers", "allow", generation, "1", pin, init.image, "--validation", "main", "b".repeat(64)], 2),
    /matching worker/,
  )
  const offered = first.history[0].change.invitation
  assert.equal(offered.key, pub(key))
  assert.equal(offered.target.daemon, init.daemon)
  assert.equal(offered.target.launch_key, init.launch_key)
  // The persisted challenge works across a controller restart. Only the
  // authenticated operator can submit a proof, even with a public challenge.
  const metrics = meter(home)
  const dedicated = process.argv[2] === "--renewal-lane"
  if (dedicated) driver.DANUBE_RENEWALS = verifier.DANUBE_RENEWALS = "dedicated"
  api = spawn(controller, ["serve"], {
    cwd: state,
    env: { ...verifier, DANUBE_METRICS_FILE: metrics.file },
    stdio: ["ignore", "pipe", "inherit"],
  })
  const [base] = await onceLine(api.stdout)
  driver.DANUBE_PORT = "auto"
  const tokens = JSON.parse(readFileSync(join(state, ".connection.json")))
  const hash = (s) => createHash("sha256").update(s).digest("hex")
  let lane, leaseToken
  if (dedicated) {
    const file = join(state, `.renewal-${hash(`danube-renewal-file-v1:${tokens.worker}`)}`)
    await until(() => existsSync(file))
    const port = Number(readFileSync(file, "utf8"))
    assert.ok(port > 0 && port <= 65535 && port !== tokens.port)
    lane = `http://127.0.0.1:${port}/dev`
    leaseToken = hash(`danube-renewal-v1:${tokens.port}:${port}:${tokens.worker}`)
    const check = async (target, path, token, code, extra = {}) => {
      const res = await fetch(target + path, { method: "POST", body: "{}",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...extra } })
      assert.equal(res.status, code)
      await res.body.cancel()
    }
    await check(lane, "/commands", leaseToken, 404)
    await check(lane, "/workers/renew", tokens.worker, 401)
    await check(lane, "/workers/renew", tokens.viewer, 401)
    await check(lane, "/workers/renew", leaseToken, 403, { origin: lane })
    await check(lane, "/workers/renew", leaseToken, 400)
    await check(base, "/workers/renew", leaseToken, 401)
  }
  const reservations = () => json("workers", "reservations", pin)
  const requestSlots = async (worker, token, code) => {
    const r = await fetch(`${base}/workers/${worker}/reservations`, {
      headers: { authorization: `Bearer ${token}`, connection: "close" },
    })
    assert.equal(r.status, code)
    if (!r.ok) return r.body.cancel()
    assert.equal(r.headers.get("cache-control"), "no-store")
    return r.json()
  }
  await requestSlots(pin, tokens.viewer, 401)
  await requestSlots(pin, metrics.token, 401)
  await requestSlots("unknown", tokens.worker, 400)
  await requestSlots(pin, tokens.worker, 404)
  const post = async (q, code = 409, token = tokens.worker, path = "/workers", target = base) => {
    const r = await fetch(target + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify(q),
    })
    const raw = await r.text()
    assert.equal(r.status, code, raw)
    if (r.ok) return JSON.parse(raw)
  }
  const allow = { kind: "allow", generation, revision: 1, target: offered.target }
  await post(allow, 401, tokens.viewer)
  await post(allow, 400)
  await post({ ...allow, target: { ...offered.target, launch_key: undefined } })
  const packet = JSON.stringify({ invitation: offered, issued: first.history[0].at }) + "\n"
  const sign = (file, domain = "danube-worker-enrollment-v1", input = packet) =>
    execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", domain, "-f", file], {
      input,
      encoding: "utf8",
    })
  for (const signature of [sign(other), sign(key, "danube-review-v1")]) {
    await post({ ...allow, target: { ...offered.target, signature } })
  }
  assert.deepEqual(json("workers", "show"), first)
  const approved = grant(1)
  assert.deepEqual((await requestSlots(pin, tokens.worker, 200)).held, [])
  assert.equal(approved.allowed[0].daemon, health.capacity.daemon)
  assert.equal(approved.allowed[0].signature, sign(key))
  await post(approved.history[1].change)
  assert.deepEqual(json("workers", "show"), approved)
  const linkCall = (op, launch_signature) =>
    execFileSync(bin, ["link-call", dir, pin], {
      env: plain,
      cwd,
      encoding: "utf8",
      timeout: 30000,
      input: JSON.stringify({ version: 6, image: init.image, worker: init.id, op, launch_signature }),
    })
  // An assignment may be cancelled before the worker sees it. Require
  // independent signed absence even when the controller has no Casket ID.
  const pending = JSON.parse(cli(check, 0, { ...slow, DANUBE_PORT: "auto" }))
  const assignment = await post(
    { kind: "assign", key: "unprepared", run: pending.run, revision: 1, job: "api" },
    201,
    tokens.worker,
    "/commands",
  )
  const absent = { generation, pin, run: pending.run, attempt: assignment.attempt, container: "" }
  assert.equal(reservations().held[0].phase, "assigned")
  const cleanup = (q, code = 409, token = tokens.worker) => post(q, code, token, "/workers/cleanup")
  const domain = "danube-worker-retirement-v1"
  const unsigned = {
    cleanup: absent,
    source: status(pending.run).source,
    image: init.image,
    reason: "cancelled",
  }
  const bytes = (value) => JSON.stringify(value) + "\n"
  const signed = { ...absent, signature: sign(key, domain, bytes(unsigned)) }
  await cleanup(signed)
  cli(["cancel", pending.run])
  await cleanup(absent)
  await cleanup(signed, 401, tokens.viewer)
  for (const signature of [
    approved.allowed[0].signature,
    sign(key, "danube-worker-enrollment-v1", bytes(unsigned)),
    sign(other, domain, bytes(unsigned)),
    sign(key, domain, bytes({ ...unsigned, reason: "reported" })),
    sign(key, domain, bytes({ ...unsigned, source: "c".repeat(64) })),
    sign(key, domain, bytes({ ...unsigned, cleanup: { ...absent, attempt: "different" } })),
  ])
    await cleanup({ ...absent, signature })
  assert.equal(json("workers", "budget", pin).free, 0)
  assert.equal(json("queue").ready[0].state, "cleanup")
  assert.equal(reservations().held[0].phase, "cleanup")
  const timed = JSON.parse(cli([...check, "--queue-timeout", "2"], 0, { ...slow, DANUBE_PORT: "auto" }))
  assert.equal(json("queue").ready.find((r) => r.run === timed.run).state, "capacity")
  const deadline = Date.parse(status(timed.run).queue_deadline)
  await until(() => Date.now() >= deadline && status(timed.run).revision === 2)
  const expiredRun = status(timed.run)
  assert.equal(expiredRun.conclusion, "cancelled")
  assert.equal(expiredRun.jobs[0].attempt, null)
  assert.ok(Date.parse(expiredRun.queue_expired) >= deadline)
  assert.equal(json("workers", "budget", pin).free, 0)
  cli(["supervise", "--once"])
  assert.equal(admin("attempt", assignment.attempt).phase, "closed")
  assert.deepEqual(await cleanup(signed, 200), signed)
  await cleanup(absent)
  assert.equal(json("workers", "budget", pin).free, 1)
  // A 5 KiB set of valid control characters expands to 30 KiB in JSON.
  // Keep the entire signed observation, including the independent service,
  // normalized inventory and receipt. Replay it through the other channel.
  const names = Array.from({ length: 16 }, (_, i) => `case-${i}-${"x".repeat(165)}`)
  const records = names.map((name) => ({ name, result: "passed" }))
  writeFileSync(
    join(cwd, "danube/pipelines/escaped.blood"),
    String.raw`namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task {
        id: "escaped", label: "Escaped output", artifact: "payload",
        service: .Some(ci.Service { name: "fixture", command: "sleep 10", ready: "true",
            setup: r#"head -c 1024 /dev/zero | tr '\000' '\001'"# }),
        testing: ci.inventory(.Json, ${JSON.stringify(names)}),
        script: r#"head -c 2048 /dev/zero | tr '\000' '\001'
            head -c 2048 /dev/zero | tr '\000' '\002' >&2
            echo '${JSON.stringify(records)}' > "$DANUBE_REPORT"
            printf abc > "$DANUBE_ARTIFACT""#,
    }
    plan.stages.push(ci.Stage { label: "Collect", tasks: [task] })
}`,
  )
  run = json("check", "--pipeline", "escaped", "--enqueue").run
  cli(["supervise", "--once"])
  const escaped = status(run)
  assert.equal(escaped.conclusion, "succeeded")
  writeFileSync(
    join(cwd, "danube/pipelines/leased.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"long", label:"Renewable", artifact:"product",
        script:r#"printf data > "$DANUBE_ARTIFACT"; sleep 11; echo finished"# }
    plan.stages.push(ci.Stage { label:"Lease", tasks:[task] })
}`,
  )
  const interrupt = async () => {
    run = json("check", "--pipeline", "leased", "--enqueue").run
    supervisor = spawn(bin, ["supervise", "--once"], { cwd, env: driver, stdio: "ignore" })
    await until(() => native.byRun(run).some(native.started))
    await stop(supervisor)
    return admin("attempt", status(run).jobs[0].attempt)
  }
  const renew = (q, code = 409, token = leaseToken ?? tokens.worker) =>
    post(q, code, token, "/workers/renew", lane ?? base)
  const stoppedDriver = await interrupt()
  const watch = (record) => JSON.parse(linkCall({ Watch: { 0: record.bound } })).answer.Lease[0]
  const initial = watch(stoppedDriver)
  assert.deepEqual(initial, {
    launch: stoppedDriver.launch,
    step: 0,
    signature: stoppedDriver.launch_signature,
  })
  await renew(initial, 401, tokens.viewer)
  await renew(initial)
  if (dedicated) {
    // The main listener still refuses early requests. The dedicated lane
    // may start signature work, but cannot issue a grant before it is due.
    const issued = Date.parse(initial.launch.issued)
    await until(() => Date.now() >= issued + 2250)
    await post(initial, 409, tokens.worker, "/workers/renew", base)
    assert.ok(Date.now() < issued + 4000)
    const pending = renew(initial, 200)
    const grant = await pending
    assert.ok(Date.now() >= issued + 4000)
    assert.equal(grant.step, 1)
    assert.deepEqual(watch(stoppedDriver), initial)
  }
  await until(() => Date.now() >= Date.parse(initial.launch.issued) + 4100)
  await renew({ ...initial, signature: approved.allowed[0].signature })
  await renew({ ...initial, launch: { ...initial.launch, revision: 4 } })
  const leaseSnapshot = JSON.parse(readFileSync(join(state, "objects", stoppedDriver.bound.source)))
  const leaseModule = join(state, "objects", leaseSnapshot.module)
  const leaseBytes = readFileSync(leaseModule)
  writeFileSync(leaseModule, "corrupt")
  await renew(initial)
  assert.deepEqual(watch(stoppedDriver), initial)
  writeFileSync(leaseModule, leaseBytes)
  const renewed = await renew(initial, 200)
  assert.deepEqual(renewed, await renew(initial, 200))
  assert.equal(renewed.step, 1)
  assert.deepEqual(renewed.launch, initial.launch)
  const extend = (grant) => linkCall({ Extend: { bound: stoppedDriver.bound, grant } })
  assert.equal(extend({ ...renewed, signature: initial.signature }), "refused")
  assert.equal(extend({ ...renewed, step: 2 }), "refused")
  assert.deepEqual(watch(stoppedDriver), initial)
  assert.equal(JSON.parse(extend(renewed)).answer, "Ok")
  assert.equal(extend(renewed), "refused")
  assert.deepEqual(watch(stoppedDriver), renewed)
  assert.equal(status(run).revision, 3)
  if (dedicated) {
    // Change one byte without changing the size while the early request
    // waits for its boundary. A preflight digest alone cannot authorize it.
    const sourcePath = join(state, "objects", stoppedDriver.bound.source)
    const original = readFileSync(sourcePath)
    const changed = Buffer.from(original)
    changed[changed.length - 1] ^= 1
    const issued = Date.parse(renewed.launch.issued)
    await until(() => Date.now() >= issued + 6250)
    const pending = renew(renewed)
    await until(() => Date.now() >= issued + 7250)
    assert.ok(Date.now() < issued + 8000)
    try {
      writeFileSync(sourcePath, changed)
      await pending
      assert.deepEqual(watch(stoppedDriver), renewed)
    } finally {
      writeFileSync(sourcePath, original)
    }
  }
  // Recover the applied grant from the worker after a driver crash. The
  // next interval must be renewed automatically to finish this job.
  cli(["supervise", "--once"])
  assert.equal(status(run).conclusion, "succeeded")
  const longRun = run
  await renew(renewed)
  const orphaned = await interrupt()
  const early = watch(orphaned)
  await stop(agent)
  await until(() => !existsSync(join(dir, "link.sock")))
  await until(() => native.state(orphaned.bound.container) === "exited")
  const timedOut = native.result(orphaned.bound.container)
  assert.equal(timedOut.code, 124)
  assert.equal(timedOut.execution.expired, true)
  assert.equal(timedOut.stdout, "")
  assert.equal(timedOut.stderr, "Execution lease expired")
  assert.deepEqual(admin("status").held, [early.launch.attempt])
  assert.equal(json("workers", "budget", pin).free, 0)
  await until(() => Date.now() >= Date.parse(early.launch.issued) + 8050)
  const [unreachable] = (await requestSlots(pin, tokens.worker, 200)).held
  assert.equal(unreachable.phase, "bound")
  assert.equal(unreachable.run, run)
  assert.equal(unreachable.attempt, early.launch.attempt)
  assert.equal(unreachable.bound, early.launch.issued)
  assert.equal(unreachable.lease_limit_seconds, 32)
  assert.equal(unreachable.past_lease_limit, false)
  assert.ok(unreachable.phase_ms >= 8000)
  assert.doesNotMatch(JSON.stringify(unreachable), /SSH SIGNATURE|container|source|worker/)
  const disconnected = await metrics.get(base)
  assert.equal(disconnected.danube_bound_reservations, 1)
  assert.equal(disconnected.danube_execution_lease_expirations_total, 0)
  await renew(early)
  await start(pin)
  const orphanModule = JSON.parse(readFileSync(join(state, "objects", orphaned.bound.source))).module
  assert.equal(orphanModule, leaseSnapshot.module)
  rmSync(leaseModule)
  cli(["supervise", "--once"])
  writeFileSync(leaseModule, leaseBytes)
  assert.equal(status(run).conclusion, "failed")
  assert.equal(status(run).jobs[0].artifact, undefined)
  assert.equal(status(run).jobs[0].attempt, early.launch.attempt)
  assert.deepEqual(status(run).jobs[0].lease, {
    renewals: 0,
    expired: true,
    finished: timedOut.execution.finished,
  })
  const view = await (
    await fetch(`${base}/runs/${run}`, {
      headers: { authorization: `Bearer ${tokens.viewer}` },
    })
  ).json()
  assert.equal(view.entities.find((e) => e.id === early.launch.attempt).reason.code, "lease_expired")
  const leaseDiagnosis = json("diagnose", run, "long")
  assert.equal(leaseDiagnosis.attempts[0].reason, "lease_expired")
  assert.equal(leaseDiagnosis.attempts[0].exit_code, 124)
  assert.deepEqual(reservations().held, [])
  const collectedMetrics = await metrics.get(base)
  assert.equal(collectedMetrics.danube_bound_reservations, 0)
  assert.equal(collectedMetrics.danube_execution_lease_expirations_total, 1)
  const receipts = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const expiredReport = JSON.parse(
    receipts.prepare("SELECT command FROM transitions WHERE run=? AND revision=4").get(run).command,
  )
  receipts.close()
  assert.equal(expiredReport.result.execution.expired, true)
  const retryReceipt = await post(expiredReport, 200, tokens.worker, "/commands")
  assert.equal(retryReceipt.run, run)
  assert.equal((await metrics.get(base)).danube_execution_lease_expirations_total, 1)
  assert.doesNotMatch(JSON.stringify(leaseDiagnosis), /SSH SIGNATURE|Execution lease expired/)
  assert.ok(!JSON.stringify(view).includes("SSH SIGNATURE"))
  assert.equal(json("workers", "budget", pin).free, 1)
  await stop(api)
  delete driver.DANUBE_PORT
  const collected = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const longReport = JSON.parse(
    collected.prepare("SELECT command FROM transitions WHERE run=? AND revision=4").get(longRun).command,
  )
  assert.equal(longReport.result.execution.step, 2)
  assert.equal(longReport.result.execution.expired, false)
  if (dedicated) {
    collected.close()
    execFileSync(controller, ["audit"], { cwd: state, env: verifier })
    console.log("Passed: dedicated renewal scope, signed successors, supervisor recovery, expiry and audit")
    return
  }
  const full = collected
    .prepare("SELECT command FROM transitions WHERE request_key=?")
    .get(`result-${escaped.jobs[0].attempt}`).command
  collected.close()
  assert.ok(full.length > 32768 && full.length < 49152)
  const decoded = JSON.parse(full)
  assert.deepEqual(decoded.result.tests.cases, records)
  assert.equal(decoded.result.service.log, "\x01".repeat(1024))
  assert.equal(decoded.result.stdout, "\x01".repeat(2048))
  assert.equal(decoded.result.stderr, "\x02".repeat(2048))
  assert.equal(decoded.result.artifact.bytes, 3)
  const replayFull = execFileSync(controller, ["stdio"], {
    cwd: state,
    env: plain,
    encoding: "utf8",
    input: JSON.stringify({ Commit: { 0: decoded } }),
  })
  assert.match(replayFull, /Replayed/)
  assert.equal(json("workers", "budget", pin).linked, true)
  assert.equal(json(...probe).worker.available, true)
  run = JSON.parse(cli(check, 0, slow)).run
  supervisor = spawn(bin, ["supervise", "--once"], { cwd, env: driver })
  let errors = ""
  supervisor.stderr.on("data", (chunk) => (errors += chunk))
  const stopped = once(supervisor, "close")
  await until(() => native.byRun(run).some(native.started))
  const before = status(run).jobs[0]
  assert.ok(before.attempt)
  await stop(agent)
  assert.equal((await stopped)[0], 2, errors)
  assert.equal(json("workers", "budget", pin).free, 0)
  assert.equal(status(run).jobs[0].attempt, before.attempt)
  const started = admin("attempt", before.attempt)
  assert.deepEqual(admin("status").held, [before.attempt])
  assert.equal(started.phase, "start_issued")
  assert.equal(started.bound.run, run)
  assert.equal(started.bound.container, inventory(run))
  const ledger = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const bind = ledger
    .prepare("SELECT recorded, revision, command FROM transitions WHERE run=? AND revision=3")
    .get(run)
  ledger.close()
  assert.deepEqual(started.launch, {
    run,
    attempt: before.attempt,
    container: started.bound.container,
    issued: bind.recorded,
    revision: bind.revision,
  })
  await until(() => !existsSync(join(dir, "link.sock")))
  assert.match(cli(["supervise", "--once"], 2), /not connected/)
  const [offlineSlot] = reservations().held
  assert.equal(offlineSlot.bound, bind.recorded)
  assert.equal(offlineSlot.phase, "bound")
  const preflight = (...extra) =>
    spawnSync(controller, ["upgrade", "--check-runtime", ...extra], {
      cwd: state,
      env: verifier,
      encoding: "utf8",
      timeout: 30000,
    })
  const preview = preflight()
  assert.equal(preview.status, 0, preview.stderr)
  const plan = JSON.parse(preview.stdout)
  assert.equal(plan.reservations, 1)
  assert.equal(plan.bound, 1)
  assert.equal(plan.worker_holds.length, 1)
  const [hold] = plan.worker_holds
  assert.equal(hold.pin, pin)
  assert.equal(hold.approved, true)
  assert.equal(hold.slot.attempt, before.attempt)
  assert.equal(hold.slot.bound, bind.recorded)
  assert.equal(hold.slot.lease_limit_seconds, 32)
  assert.equal(Date.parse(hold.lease_not_after) - Date.parse(bind.recorded), 32000)
  const margin = Math.max(0, Date.parse(hold.lease_not_after) - Date.parse(hold.observed))
  assert.ok(Math.abs(hold.max_remaining_ms - margin) <= 1)
  assert.doesNotMatch(preview.stdout, /SSH SIGNATURE|launch_key|container|daemon/)
  const guarded = preflight("--min-free", "1", "--window", "1")
  assert.equal(guarded.status, 1)
  assert.equal(guarded.stdout, "")
  assert.match(guarded.stderr, /Reconcile pending Casket cleanup before guarded upgrade/)
  console.log(JSON.stringify({ exercise: "upgrade-linked", hold }))
  const damaged = new DatabaseSync(join(state, "danube.db"))
  const alter = damaged.prepare("UPDATE transitions SET command=? WHERE run=? AND revision=3")
  const alteredBind = JSON.parse(bind.command)
  alteredBind.proof.signature = approved.allowed[0].signature
  alter.run(JSON.stringify(alteredBind), run)
  assert.match(cli(["workers", "reservations", pin], 2), /Database error/)
  const rejected = preflight()
  assert.equal(rejected.status, 1)
  assert.equal(rejected.stdout, "")
  alter.run(bind.command, run)
  damaged.close()
  assert.equal(reservations().held[0].attempt, before.attempt)
  // An old journal cannot establish which test policy to sign. Migration
  // must refuse an outstanding linked attempt.
  const busy = join(home, "busy")
  mkdirSync(busy, { mode: 0o700 })
  cpSync(join(state, "danube.db"), join(busy, "danube.db"))
  const previous = new DatabaseSync(join(busy, "danube.db"))
  previous.exec("DROP TABLE access_head; DROP TABLE custody_heads")
  previous.exec(
    "DROP TABLE session_end_head; DROP TABLE session_ends; DROP TABLE login_head; DROP TABLE check_logins; DROP TABLE github_checks; DROP TABLE github_pushes; DROP TABLE guest_probes; DROP TABLE report_policy; UPDATE installation SET format='danube-dev-12'",
  )
  previous.close()
  assert.equal(spawnSync(controller, ["upgrade"], { cwd: busy, env: plain }).status, 1)
  await start(pin)
  const collect = { bound: started.bound, job: "api", exporting: false, testing: null, service: "" }
  const prove = (bound) => linkCall({ Prove: { 0: bound } })
  assert.equal(prove(started.bound), "refused")
  const preparationDomain = "danube-worker-preparation-v1"
  const binding = JSON.parse(bind.command)
  const hashBytes = (value) => createHash("sha256").update(value).digest("hex")
  const mark = (name, value) => ({ path: hashBytes(name), digest: hashBytes(value) })
  const workspace = (argument = null, files = [], trees = []) => ({
    kind: "workspace",
    observed: { argument, files, trees },
  })
  assert.deepEqual(binding.proof.inputs, [workspace(mark("api", readFileSync(join(cwd, "api"))))])
  const preparedPacket = (record) => ({
    pin,
    run: record.bound.run,
    attempt: record.bound.attempt,
    source: record.bound.source,
    image: init.image,
    container: record.bound.container,
    scope: record.scope,
    request: record.request,
  })
  assert.equal(binding.proof.request, started.request)
  assert.equal(binding.proof.signature, sign(key, preparationDomain, bytes(preparedPacket(started))))
  const launchDomain = "danube-controller-launch-v1"
  const permit = (launch, record) => ({ launch, preparation: hashBytes(bytes(preparedPacket(record))) })
  assert.equal(
    started.launch_signature,
    sign(launchKey, launchDomain, bytes(permit(started.launch, started))),
  )
  assert.equal(
    linkCall({ Start: { bound: started.bound, lease: started.launch } }, started.launch_signature),
    "refused",
  )
  const activeSource = join(state, "objects", started.bound.source)
  const activeBytes = readFileSync(activeSource)
  writeFileSync(activeSource, "{}")
  assert.match(cli(["status", run], 2), /Database error/)
  writeFileSync(activeSource, activeBytes)
  assert.equal(status(run).revision, 3)
  const witness = (q) => linkCall({ Witness: { 0: q } })
  assert.equal(witness({ ...collect, job: "another" }), "refused")
  assert.equal(witness({ ...collect, exporting: true }), "refused")
  assert.equal(linkCall({ Collect: { bound: started.bound, exporting: false, testing: false } }), "refused")
  const { report } = JSON.parse(witness(collect)).answer.Completed
  const { signature: workerSignature, ...unsignedResult } = report
  assert.equal(report.execution.signature, started.launch_signature)
  assert.equal(report.execution.step, 0)
  assert.equal(report.execution.expired, false)
  const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
  const statement = {
    pin,
    source: started.bound.source,
    job: "api",
    launch: started.launch,
    report: digest(unsignedResult),
  }
  const resultDomain = "danube-worker-result-v1"
  assert.equal(workerSignature, sign(key, resultDomain, bytes(statement)))
  const finish = (result) =>
    execFileSync(controller, ["stdio"], {
      cwd: state,
      env: plain,
      encoding: "utf8",
      input: JSON.stringify({
        Commit: {
          0: {
            kind: "report",
            run,
            job: "api",
            key: `result-${before.attempt}`,
            attempt: before.attempt,
            result,
          },
        },
      }),
    })
  for (const change of [
    { signature: undefined, execution: undefined },
    { signature: sign(other, resultDomain, bytes(statement)) },
    { signature: sign(key, domain, bytes(statement)) },
    {
      signature: sign(
        key,
        resultDomain,
        bytes({ ...statement, launch: { ...started.launch, revision: 4 } }),
      ),
    },
    { signature: sign(key, resultDomain, bytes({ ...statement, source: "c".repeat(64) })) },
    { stdout: "altered" },
    { stderr: "altered" },
    { code: 1 },
    { memory: "out_of_memory" },
  ])
    assert.match(finish({ ...report, ...change }), /Conflict/)
  // Even an otherwise valid worker signature cannot authorize an expired
  // successful result or substitute a different controller permit.
  for (const execution of [
    undefined,
    { ...report.execution, signature: renewed.signature },
    { ...report.execution, finished: new Date(Date.parse(started.launch.issued) + 12000).toISOString() },
  ]) {
    const body = { ...unsignedResult, execution }
    const signed = sign(key, resultDomain, bytes({ ...statement, report: digest(body) }))
    assert.match(finish({ ...body, signature: signed }), /Conflict/)
  }
  assert.equal(status(run).revision, 3)
  assert.equal(json("workers", "budget", pin).free, 0)
  cli(["supervise", "--once"])
  assert.match(finish(report), /Replayed/)
  assert.equal(status(run).conclusion, "succeeded")
  assert.equal(status(run).jobs[0].attempt, before.attempt)
  assert.deepEqual(admin("attempt", before.attempt), { ...started, phase: "retired" })
  assert.deepEqual(admin("status"), init)
  assert.equal(inventory(run), "")
  assert.equal(json("workers", "budget", pin).free, 1)
  const original = { generation, pin, run, attempt: before.attempt, container: started.bound.container }
  const submit = (cmd, env = plain) =>
    execFileSync(controller, ["stdio"], {
      cwd: state,
      env,
      encoding: "utf8",
      input: JSON.stringify({ Commit: { 0: cmd } }),
    })
  const replayed = JSON.parse(submit(binding)).Replayed[0]
  assert.equal(replayed.revision, 3)
  assert.equal(replayed.launch, undefined)
  assert.equal(replayed.launch_signature, undefined)
  rmSync(launchKey)
  assert.deepEqual(JSON.parse(submit(binding)).Replayed[0], replayed)
  writeFileSync(launchKey, privateBytes, { mode: 0o600 })
  assert.match(submit({ ...binding, proof: undefined }), /Conflict/)
  // A real host can prepare a different recipe from the one admitted.
  // Such a signature must never authorize the controller's binding.
  run = JSON.parse(cli(check, 0, slow)).run
  const { attempt } = JSON.parse(submit({ kind: "assign", key: "alternate", run, job: "api", revision: 1 }))
    .Accepted[0]
  const source = status(run).source
  const task = { id: "api", label: "Other", script: "true", input: "", dependencies: [] }
  const alternate = {
    job: "api",
    attempt,
    name: `danube-${run}-${attempt}`,
    script: "true",
    args: [""],
    recover: false,
    source,
    container: "",
    files: [],
    exporting: false,
    task,
  }
  const prepare = (changes) => linkCall({ Prepare: { run, assignment: { ...alternate, ...changes } } })
  for (const changes of [
    { task: undefined },
    { script: "false" },
    { files: ["secret", "AA=="] },
    { args: ["wrong"] },
    { exporting: true },
  ])
    assert.equal(prepare(changes), "refused")
  assert.equal(inventory(run), "")
  const container = JSON.parse(prepare({})).answer.Prepared["0"]
  const record = admin("attempt", attempt)
  assert.equal(
    record.scope,
    digest({ job: "api", recipe: digest(task), testing: null, shard: null, inputs: [workspace()] }),
  )
  const signature = JSON.parse(prove(record.bound)).answer.Signed["0"]
  assert.equal(signature, sign(key, preparationDomain, bytes(preparedPacket(record))))
  const timestamp = (age) => new Date(Date.now() - age).toISOString().replace(/\.?0+Z$/, "Z")
  const lease = { run, revision: 3, attempt, container, issued: timestamp(100) }
  const packetForStart = permit(lease, record)
  const startOp = { Start: { bound: record.bound, lease } }
  const inbound = spawnSync(bin, ["worker", runtime, worker], {
    cwd,
    env: { ...plain, SSH_ORIGINAL_COMMAND: "danube-worker-v6" },
    input: JSON.stringify({ version: 6, image: init.image, worker: init.id, op: startOp }),
    timeout: 10000,
  })
  assert.equal(inbound.status, 2)
  for (const invalid of [
    undefined,
    "-----BEGIN SSH SIGNATURE-----\ninvalid\n-----END SSH SIGNATURE-----\n",
    started.launch_signature,
    signature,
    sign(key, launchDomain, bytes(packetForStart)),
    sign(other, launchDomain, bytes(packetForStart)),
    sign(launchKey, preparationDomain, bytes(packetForStart)),
    sign(launchKey, launchDomain, bytes({ ...packetForStart, preparation: "b".repeat(64) })),
    sign(launchKey, launchDomain, bytes(permit({ ...lease, revision: 4 }, record))),
  ]) {
    assert.equal(linkCall(startOp, invalid), "refused")
    assert.deepEqual(admin("attempt", attempt), record)
    assert.equal(native.state(container), "created")
  }
  const expired = { ...lease, issued: timestamp(60000) }
  assert.equal(
    linkCall(
      { Start: { bound: record.bound, lease: expired } },
      sign(launchKey, launchDomain, bytes(permit(expired, record))),
    ),
    "refused",
  )
  assert.deepEqual(admin("attempt", attempt), record)
  const restoreRequest = native.alter(container, (s) => ({ ...s, image: "0".repeat(64) }))
  assert.equal(prove(record.bound), "refused")
  assert.deepEqual(admin("attempt", attempt), record)
  restoreRequest()
  assert.equal(JSON.parse(prove(record.bound)).answer.Signed["0"], signature)
  const wrongBind = { kind: "bind", key: `bind-${attempt}`, run, attempt, container }
  for (const proof of [
    undefined,
    binding.proof,
    { request: record.request, signature, inputs: [workspace()] },
  ]) {
    assert.match(submit({ ...wrongBind, proof }), /Conflict/)
    assert.equal(status(run).revision, 2)
    assert.equal(native.state(container), "created")
  }
  cli(["cancel", run])
  linkCall({ Discard: { 0: record.bound } })
  assert.equal(prove(record.bound), "refused")
  cli(["drain", run])
  assert.equal(json("workers", "budget", pin).free, 1)
  const reported = {
    cleanup: original,
    source: started.bound.source,
    image: init.image,
    reason: "reported",
  }
  const proof = sign(key, domain, bytes(reported))
  const query = (q) =>
    execFileSync(controller, ["stdio"], {
      cwd: state,
      env: plain,
      encoding: "utf8",
      input: JSON.stringify({ Cleanup: { 0: q } }),
    })
  assert.match(query({ ...original, signature: proof }), /Cleaned/)
  assert.match(query({ ...original, signature: signed.signature }), /Conflict/)
  assert.match(query(original), /Conflict/)
  admin("drain", init.id, "1")
  assert.equal(json(...probe).worker.available, false)
  admin("enable", init.id, "2")
  // Use the ordinary linked budget. The signed preparation must cover
  // the complete set and the recipe's exact materialization directory.
  writeFileSync(
    join(cwd, "danube/pipelines/distributions.blood"),
    readFileSync(join(import.meta.dirname, "file-set.blood"), "utf8").replaceAll("65535", "1023"),
  )
  run = json("check", "--pipeline", "distributions", "--enqueue").run
  cli(["supervise", "--once"])
  assert.equal(status(run).conclusion, "succeeded")
  assert.deepEqual(
    json("artifact", run, "pack", "--list").map((file) => [file.name, file.bytes]),
    [
      ["app.bin", 1024],
      ["empty", 0],
      ["version.txt", 4],
    ],
  )
  assert.equal(inventory(run), "")
  rmSync(join(cwd, "danube/pipelines/distributions.blood"))
  const pack = [
    "check",
    "--pipeline",
    "package",
    "--input",
    "tools/pack.sh",
    "--input",
    "src/message.txt",
    "--input",
    "tests/expected.txt",
    "--enqueue",
  ]
  run = json(...pack).run
  cli(["supervise", "--once"])
  assert.equal(status(run).conclusion, "succeeded")
  assert.ok(status(run).jobs[0].artifact.bytes > 0)
  assert.equal(inventory(run), "")
  const file = status(run).jobs[0].artifact
  const packRun = run
  const transferDb = new DatabaseSync(join(state, "danube.db"))
  const sourceRow = transferDb
    .prepare("SELECT command FROM transitions WHERE run=? AND revision=3")
    .get(packRun)
  const sourceProof = JSON.parse(sourceRow.command)
  sourceProof.proof.signature = approved.allowed[0].signature
  const modifyProducer = (damaged) =>
    transferDb
      .prepare("UPDATE transitions SET command=? WHERE run=? AND revision=3")
      .run(damaged ? JSON.stringify(sourceProof) : sourceRow.command, packRun)
  // Selective reruns can consume a signed parent without any --import.
  // Tampering after admission must fence new work, even without changing
  // the materialized parent or the child's copied receipt.
  const selective = json("rerun", packRun, "--job", "verify", "--enqueue").run
  assert.equal(status(selective).jobs[0].reused_attempt, status(packRun).jobs[0].attempt)
  const claimReuse = { kind: "assign", key: "claim-reuse", run: selective, job: "verify", revision: 1 }
  modifyProducer(true)
  assert.equal(json("queue").ready.find((row) => row.run === selective).state, "imports_blocked")
  assert.match(submit(claimReuse), /Conflict/)
  assert.equal(status(selective).revision, 1)
  modifyProducer(false)
  const reuseAttempt = JSON.parse(submit(claimReuse)).Accepted[0].attempt
  modifyProducer(true)
  assert.equal(JSON.parse(submit(claimReuse)).Replayed[0].attempt, reuseAttempt)
  assert.equal(status(selective).jobs[1].state, "imports_blocked")
  assert.equal(inventory(selective), "")
  modifyProducer(false)
  cli(["supervise", "--once"])
  assert.equal(status(selective).jobs[1].attempt, reuseAttempt)
  assert.equal(status(selective).conclusion, "succeeded")
  const consume = [
    "check",
    "--pipeline",
    "consume",
    "--input",
    "tests/expected.txt",
    "--import",
    "upstream",
    run,
    "pack",
    file.digest,
    "--enqueue",
  ]
  modifyProducer(true)
  assert.equal(status(packRun).conclusion, "succeeded")
  // The CLI now replays the producer before constructing an admission.
  assert.match(cli(consume, 2), /Database error: Error.Decode/)
  modifyProducer(false)
  run = json(...consume).run
  const destination = status(run).source
  const originalTask = JSON.parse(readFileSync(join(state, "objects", destination))).plan.stages[0].tasks[0]
  const transferCommand = { kind: "assign", key: "transfer", run, job: "check", revision: 1 }
  const submitted = JSON.parse(
    transferDb.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(run).command,
  )
  modifyProducer(true)
  // Independently check the controller with a fresh request key.
  assert.match(submit({ ...submitted, key: "damaged-origin" }, verifier), /Conflict/)
  assert.match(submit(transferCommand), /Conflict/)
  assert.equal(status(run).revision, 1)
  modifyProducer(false)
  const recipient = JSON.parse(submit(transferCommand)).Accepted[0].attempt
  const substitute = Buffer.alloc(file.bytes, 42)
  const sent = {
    ...alternate,
    job: "check",
    source: destination,
    attempt: recipient,
    name: `danube-${run}-${recipient}`,
    task: originalTask,
    script: originalTask.script,
    exporting: true,
    files: [
      "tests/expected.txt",
      readFileSync(join(cwd, "tests/expected.txt")).toString("base64"),
      "in/package.bin",
      substitute.toString("base64"),
    ],
  }
  const created = JSON.parse(prepare(sent)).answer.Prepared[0]
  const received = admin("attempt", recipient)
  const observed = JSON.parse(prove(received.bound)).answer.Signed[0]
  const wrong = { digest: createHash("sha256").update(substitute).digest("hex"), bytes: file.bytes }
  assert.notEqual(wrong.digest, file.digest)
  const inputs = (artifact) => [
    workspace(null, [mark("tests/expected.txt", readFileSync(join(cwd, "tests/expected.txt")))]),
    { kind: "import", alias: "upstream", artifact },
  ]
  assert.equal(
    received.scope,
    digest({
      job: "check",
      recipe: digest(originalTask),
      testing: null,
      shard: null,
      inputs: inputs(wrong),
    }),
  )
  // The actual host signed different bytes. Neither its honest observation
  // nor a driver substitution of the expected digest can authorize start.
  for (const list of [[], inputs(wrong), inputs(file)]) {
    const proof = { request: received.request, signature: observed, inputs: list }
    assert.match(
      submit({
        kind: "bind",
        key: `bind-${recipient}`,
        run,
        attempt: recipient,
        container: created,
        proof,
      }),
      /Conflict/,
    )
  }
  assert.equal(status(run).revision, 2)
  assert.equal(native.state(created), "created")
  cli(["cancel", run])
  linkCall({ Discard: { 0: received.bound } })
  cli(["drain", run])
  run = json(...consume).run
  cli(["supervise", "--once"])
  assert.deepEqual(status(run).jobs[0].artifact, file)
  modifyProducer(true)
  assert.match(cli(["rerun", run, "--enqueue"], 2), /Database error: Error.Decode/)
  const parent = status(run)
  const repeatImport = {
    kind: "rerun",
    key: "damaged-rerun",
    parent: run,
    revision: parent.revision,
    source: parent.source,
    selected: "",
    supervised: true,
  }
  assert.match(submit(repeatImport, verifier), /Conflict/)
  modifyProducer(false)
  // A lease extension is a new decision. An unavailable input prevents
  // it, even though collection of the existing attempt remains possible.
  writeFileSync(
    join(cwd, "danube/pipelines/leasedinput.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"long", label:"Renewable with import",
        mounts:[ci.materialize(ci.imported("upstream"),"pkg")],
        script:"sleep 9; sha256sum pkg" }
    plan.stages.push(ci.Stage { label:"Lease", tasks:[task] })
}`,
  )
  const imported = json("check", "--pipeline", "leasedinput", ...consume.slice(5)).run
  supervisor = spawn(bin, ["supervise", "--once"], { cwd, env: driver, stdio: "ignore" })
  await until(() => native.byRun(imported).some(native.started))
  await stop(supervisor)
  const activeInput = admin("attempt", status(imported).jobs[0].attempt)
  const inputLease = watch(activeInput)
  const extendInput = (lease = inputLease) =>
    JSON.parse(
      execFileSync(controller, ["stdio"], {
        cwd: state,
        env: plain,
        encoding: "utf8",
        input: JSON.stringify({ Renew: { 0: lease } }),
      }),
    )
  const product = join(state, "objects/artifacts", file.digest)
  const savedInput = readFileSync(product)
  await until(() => Date.now() >= Date.parse(inputLease.launch.issued) + 4100)
  modifyProducer(true)
  assert.equal(extendInput(), "Conflict")
  modifyProducer(false)
  rmSync(product)
  assert.equal(extendInput(), "Conflict")
  writeFileSync(product, savedInput, { mode: 0o600 })
  const applied = extendInput().Renewed[0]
  assert.equal(applied.step, 1)
  assert.equal(JSON.parse(linkCall({ Extend: { bound: activeInput.bound, grant: applied } })).answer, "Ok")
  rmSync(product)
  cli(["supervise", "--once"])
  const completedInput = status(imported)
  assert.equal(completedInput.conclusion, "succeeded")
  assert.equal(completedInput.jobs[0].attempt, activeInput.bound.attempt)
  assert.equal(completedInput.jobs[0].lease.renewals, 1)
  assert.equal(json("workers", "budget", pin).free, 1)
  writeFileSync(product, savedInput, { mode: 0o600 })
  // The child consumes both a direct import and its own parent's signed
  // value. Each origin independently gates the next interval.
  writeFileSync(
    join(cwd, "danube/pipelines/leasedreuse.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let value = ci.Task { id:"value", label:"Reusable", script:"printf ready", reuse:ci.reusable() }
    let long = ci.Task { id:"long", label:"Renewable", dependencies:["value"],
        mounts:[ci.materialize(ci.imported("upstream"),"pkg")],
        script:"sleep 9; sha256sum pkg" }
    plan.stages.push(ci.Stage { label:"First", tasks:[value] })
    plan.stages.push(ci.Stage { label:"Lease", tasks:[long] })
}`,
  )
  const reuseParent = json("check", "--pipeline", "leasedreuse", ...consume.slice(5)).run
  cli(["supervise", "--once"])
  assert.equal(status(reuseParent).conclusion, "succeeded")
  const reusedRun = json("rerun", reuseParent, "--job", "long", "--enqueue").run
  assert.equal(status(reusedRun).jobs[0].reused_attempt, status(reuseParent).jobs[0].attempt)
  supervisor = spawn(bin, ["supervise", "--once"], { cwd, env: driver, stdio: "ignore" })
  await until(() => native.byRun(reusedRun).some(native.started))
  await stop(supervisor)
  const reusedAttempt = admin("attempt", status(reusedRun).jobs[1].attempt)
  const reusedLease = watch(reusedAttempt)
  const parentCommand = transferDb
    .prepare("SELECT command FROM transitions WHERE run=? AND revision=3")
    .get(reuseParent).command
  const alteredParent = JSON.parse(parentCommand)
  alteredParent.proof.signature = approved.allowed[0].signature
  const parentBinding = transferDb.prepare("UPDATE transitions SET command=? WHERE run=? AND revision=3")
  await until(() => Date.now() >= Date.parse(reusedLease.launch.issued) + 4100)
  parentBinding.run(JSON.stringify(alteredParent), reuseParent)
  assert.equal(extendInput(reusedLease), "Conflict")
  parentBinding.run(parentCommand, reuseParent)
  modifyProducer(true)
  assert.equal(extendInput(reusedLease), "Conflict")
  modifyProducer(false)
  assert.equal(extendInput(reusedLease).Renewed[0].step, 1)
  cli(["supervise", "--once"])
  assert.equal(status(reusedRun).conclusion, "succeeded")
  assert.equal(status(reusedRun).jobs[1].attempt, reusedAttempt.bound.attempt)
  transferDb.close()
  const materialDb = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const handoff = JSON.parse(
    materialDb.prepare("SELECT command FROM transitions WHERE run=? AND revision=3").get(run).command,
  )
  assert.deepEqual(handoff.proof.inputs, inputs(file))
  materialDb.close()
  // A missing parser on the linked worker cannot fall back to accepting
  // the driver's interpretation. Restore it and collect the same attempt.
  await stop(agent)
  await until(() => !existsSync(join(dir, "link.sock")))
  await start(pin, home)
  const tests = json("run", "suite", "--pipeline", "reports", "--enqueue").run
  assert.match(cli(["supervise", "--once"], 2), /refused operation/)
  const testing = status(tests).jobs[0].attempt
  assert.equal(json("workers", "budget", pin).free, 0)
  await stop(agent)
  await until(() => !existsSync(join(dir, "link.sock")))
  await start(pin)
  const suite = admin("attempt", testing)
  const request = {
    bound: suite.bound,
    job: "suite",
    exporting: true,
    testing: { format: "junit", role: "required" },
    service: "",
  }
  assert.equal(witness({ ...request, testing: { format: "junit", role: "diagnostic" } }), "refused")
  const raw = JSON.parse(witness(request)).answer.Completed
  const changed = {
    ...raw.report,
    tests: {
      policy: request.testing,
      coverage: "complete",
      cases: [{ name: "another", result: "failed" }],
    },
  }
  delete changed.artifact
  const fake = {
    kind: "report",
    run: tests,
    job: "suite",
    key: `result-${testing}`,
    attempt: testing,
    result: changed,
  }
  assert.match(submit(fake), /Conflict/)
  cli(["supervise", "--once"])
  const failure = status(tests).jobs[0].failure
  assert.equal(failure.attempt, testing)
  assert.equal(failure.tests.cases.length, 3)
  assert.equal(failure.code, 0)
  assert.equal(json("workers", "budget", pin).free, 1)
  // An active, structurally consistent run with modified normalized
  // evidence must fail startup even before the operator decides a retry.
  const pendingDb = new DatabaseSync(join(state, "danube.db"))
  const pendingCommand = pendingDb
    .prepare("SELECT command FROM transitions WHERE request_key=?")
    .get(fake.key).command
  const pendingGraph = pendingDb.prepare("SELECT graph FROM runs WHERE id=?").get(tests).graph
  const updatePending = (cmd, graph) => {
    pendingDb.prepare("UPDATE transitions SET command=? WHERE request_key=?").run(cmd, fake.key)
    pendingDb.prepare("UPDATE runs SET graph=? WHERE id=?").run(graph, tests)
  }
  const altered = JSON.parse(pendingGraph)
  altered.stages[0].jobs[0].failure.report = changed
  updatePending(JSON.stringify(fake), JSON.stringify(altered))
  assert.match(cli(["status", tests], 2), /Database error/)
  updatePending(pendingCommand, pendingGraph)
  pendingDb.close()
  cli(["finish", tests, "suite", testing, String(failure.decision)])
  assert.equal(status(tests).conclusion, "failed")
  // Force a request past the anonymous pipe buffer and several reads.
  const files = Array.from({ length: 12 }, (_, i) => `block${i}`)
  for (const name of files) writeFileSync(join(cwd, name), "ș".repeat(4000))
  writeFileSync(
    join(cwd, "danube/pipelines/large.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Read",tasks:[ci.Task {
        id:"size",label:"Size", files:${JSON.stringify(files)},script:"cat block* | wc -c"
    }] })
}`,
  )
  const large = ["check", "--pipeline", "large", ...files.flatMap((path) => ["--input", path])]
  assert.match(cli(large, 2), /--retain or --enqueue/)
  assert.equal(cli([...large, "--retain"]), "96000")
  const imageJob = smoke(
    cwd,
    (args, code = 0, extra = {}) => ({ stdout: cli(args, code, { ...driver, ...extra }) }),
    runtime,
  )
  assert.equal(imageJob.lease.expired, false)
  assert.equal(admin("attempt", imageJob.attempt).phase, "retired")
  const git = (...args) =>
    execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=a@example.org", ...args], {
      cwd,
      env: plain,
      encoding: "utf8",
    }).trim()
  git("init", "-q", "-b", "main")
  writeFileSync(join(cwd, "src/second"), "another\n")
  writeFileSync(
    join(cwd, "danube/pipelines/sources.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task=ci.Task { id:"read",label:"Read",input:"version",files:["tests/expected.txt"],trees:["src"],
        script:r#"test -n "$1"; cat src/second"# }
    plan.stages.push(ci.Stage { label:"Read",tasks:[task.clone()] })
    plan.stages.push(ci.Stage { label:"Verify",tasks:[ci.Task {id:"verify",label:"Verify",
        dependencies:ci.inputs([ci.stdout(task)]),script:r#"test "$2_" = "$(printf 'another\\n_')""# }] })
}`,
  )
  git("add", ".")
  git("commit", "-qm", "Source inputs")
  const sourceArgs = [
    "check",
    "--pipeline",
    "sources",
    "--input",
    "version",
    "--input",
    "tests/expected.txt",
    "--tree",
    "src",
    "--enqueue",
  ]
  const memberNames = ["src/message.txt", "src/second"]
  const contents = (name) => readFileSync(join(cwd, name), "utf8")
  const actual = memberNames.map((name) => [name, contents(name)])
  const sourceObservation = (argument, explicit, members) =>
    workspace(
      mark("version", argument),
      [mark("tests/expected.txt", explicit)],
      [mark("src", JSON.stringify(members.map(([name, value]) => mark(name, value))))],
    )
  const value = contents("version")
  const expected = contents("tests/expected.txt")
  const authentic = sourceObservation(value, expected, actual)
  // Use exactly the admitted recipe and let the real worker sign the
  // substituted assignment. Test both a truthful and a rewritten receipt.
  for (const [index, [argument, explicit, members]] of [
    [value + "!", expected, actual],
    [value, expected + "!", actual],
    [value, expected, actual.slice(0, 1)],
    [value, expected, [actual[0], ["src/second", "different"]]],
    [value, expected, [...actual, ["src/third", "extra"]]],
  ].entries()) {
    run = json(...sourceArgs).run
    const source = status(run).source
    const task = JSON.parse(readFileSync(join(state, "objects", source))).plan.stages[0].tasks[0]
    const attempt = JSON.parse(
      submit({ kind: "assign", key: `workspace-${index}`, run, job: "read", revision: 1 }),
    ).Accepted[0].attempt
    const assignment = {
      ...alternate,
      task,
      job: task.id,
      script: task.script,
      source,
      attempt,
      name: `danube-${run}-${attempt}`,
      args: [argument],
      files: [["tests/expected.txt", explicit], ...members].flatMap(([name, value]) => [
        name,
        Buffer.from(value).toString("base64"),
      ]),
    }
    const container = JSON.parse(prepare(assignment)).answer.Prepared[0]
    assert.equal(JSON.parse(prepare({ ...assignment, recover: true })).answer.Prepared[0], container)
    const seen = admin("attempt", attempt)
    const signature = JSON.parse(prove(seen.bound)).answer.Signed[0]
    const supplied = sourceObservation(argument, explicit, members)
    assert.equal(
      seen.scope,
      digest({ job: "read", recipe: digest(task), testing: null, shard: null, inputs: [supplied] }),
    )
    for (const inputs of [[supplied], [authentic], [], [workspace()]]) {
      const proof = { request: seen.request, signature, inputs }
      assert.match(
        submit({ kind: "bind", key: `bind-${attempt}`, run, attempt, container, proof }),
        /Conflict/,
      )
    }
    assert.equal(status(run).revision, 2)
    assert.equal(native.state(container), "created")
    cli(["cancel", run])
    linkCall({ Discard: { 0: seen.bound } })
    cli(["drain", run])
  }
  run = json(...sourceArgs).run
  writeFileSync(join(cwd, "src/second"), "after capture")
  // Signer loss after approval must leave a retryable assignment and
  // no durable binding. Restore the key and reuse that same attempt.
  rmSync(launchKey)
  assert.match(cli(["supervise", "--once"], 2), /Launch authorization refused/)
  const interrupted = status(run)
  assert.equal(interrupted.revision, 2)
  assert.equal(admin("attempt", interrupted.jobs[0].attempt).phase, "discarded")
  assert.equal(inventory(run), "")
  writeFileSync(launchKey, privateBytes, { mode: 0o600 })
  cli(["supervise", "--once"])
  assert.equal(status(run).conclusion, "succeeded")
  assert.equal(status(run).jobs[0].attempt, interrupted.jobs[0].attempt)
  const sourceDb = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const inputsAt = (revision) =>
    JSON.parse(
      sourceDb.prepare("SELECT command FROM transitions WHERE run=? AND revision=?").get(run, revision)
        .command,
    ).proof.inputs
  assert.deepEqual(inputsAt(3), [authentic])
  assert.deepEqual(inputsAt(6), [
    workspace(),
    { kind: "output", job: "read", digest: hashBytes("another\n") },
  ])
  sourceDb.close()
  // The controller can reconstruct both halves of a registered workspace
  // after the definition has been replaced and the checkout has changed.
  writeFileSync(join(cwd, "tools/check.sh"), 'sleep 9\ntest "$(cat src/third)" = subject\n')
  writeFileSync(
    join(cwd, "danube/pipelines/directories.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Check",tasks:[ci.Task {
        id:"check",label:"Check",trees:["tools","src"],script:"sh -eu tools/check.sh"
    }] })
}`,
  )
  git("add", ".")
  git("commit", "-qm", "Reviewed checks")
  const definition = git("rev-parse", "HEAD")
  const grants = ["main", "--pipeline", "directories", "--fixed-tree", "tools", "--tree", "src"]
  const reviewed = json("activate", "directories", definition, ...grants)
  writeFileSync(join(cwd, "tools/check.sh"), "exit 5\n")
  writeFileSync(join(cwd, "src/third"), "subject")
  git("add", ".")
  git("commit", "-qm", "Branch files")
  const subject = git("rev-parse", "HEAD")
  const captured = json("poll", "directories")
  run = captured.receipt.run
  writeFileSync(join(cwd, "src/third"), "uncommitted")
  cli(["supervise", "--once"])
  const verdictArgs = ["verdict", "directories", reviewed.activation, subject]
  assert.equal(json(...verdictArgs).state, "succeeded")
  assert.ok(status(run).jobs[0].lease.renewals >= 2)
  const directoryDb = new DatabaseSync(join(state, "danube.db"))
  const bindingRow = directoryDb
    .prepare("SELECT command FROM transitions WHERE run=? AND revision=3")
    .get(run)
  const treeMarks = captured.trees.map(({ root, paths }) => {
    const revision = root === "tools" ? definition : subject
    const marks = paths.map((path) =>
      mark(path, execFileSync("/usr/bin/git", ["show", `${revision}:${path}`], { cwd, env: plain })),
    )
    return mark(root, JSON.stringify(marks))
  })
  assert.deepEqual(JSON.parse(bindingRow.command).proof.inputs, [workspace(null, [], treeMarks)])
  assert.doesNotMatch(bindingRow.command, /check\.sh|src\/third|uncommitted/)
  const updateCommand = directoryDb.prepare("UPDATE transitions SET command=? WHERE run=? AND revision=?")
  const wrongProof = JSON.parse(bindingRow.command)
  const repeat = ["rerun", run, "--enqueue", "--key", "verified-rerun"]
  wrongProof.proof.signature = approved.allowed[0].signature
  updateCommand.run(JSON.stringify(wrongProof), run, 3)
  assert.match(cli(verdictArgs, 2), /Cannot establish validation verdict/)
  assert.match(cli(repeat, 2), /Database error/)
  updateCommand.run(bindingRow.command, run, 3)
  const recordedResult = directoryDb
    .prepare("SELECT command FROM transitions WHERE run=? AND revision=4")
    .get(run).command
  const recordedGraph = directoryDb.prepare("SELECT graph FROM runs WHERE id=?").get(run).graph
  const forgedResult = JSON.parse(recordedResult)
  const forgedGraph = JSON.parse(recordedGraph)
  forgedResult.result.stdout = forgedGraph.stages[0].jobs[0].report.stdout = "changed"
  const updateGraph = directoryDb.prepare("UPDATE runs SET graph=? WHERE id=?")
  updateCommand.run(JSON.stringify(forgedResult), run, 4)
  updateGraph.run(JSON.stringify(forgedGraph), run)
  assert.equal(status(run).conclusion, "succeeded")
  assert.match(cli(verdictArgs, 2), /Cannot establish validation verdict/)
  assert.match(cli(repeat, 2), /Database error/)
  updateCommand.run(recordedResult, run, 4)
  updateGraph.run(recordedGraph, run)
  directoryDb.close()
  assert.equal(json(...verdictArgs).state, "succeeded")
  const verifiedChild = json(...repeat)
  assert.equal(status(verifiedChild.run).parent, run)
  cli(["cancel", verifiedChild.run])
  route(other)
  assert.match(cli(probe, 2), /link interrupted|not connected/)
  await until(() => !existsSync(join(dir, "link.sock")))
  await stop(agent)
  route(key)
  await start(pin)
  const closing = JSON.parse(cli(check, 0, slow))
  const claim = JSON.parse(
    execFileSync(controller, ["stdio"], {
      cwd: state,
      env: plain,
      encoding: "utf8",
      input: JSON.stringify({
        Commit: { 0: { kind: "assign", key: "withdrawn", run: closing.run, revision: 1, job: "api" } },
      }),
    }),
  )
  assert.ok(claim.Accepted)
  json("workers", "withdraw", generation, "2", pin)
  cli(["cancel", closing.run])
  assert.equal(json("workers", "budget", pin).held.length, 1)
  assert.equal(json("queue").ready[0].state, "cleanup")
  const withdrawn = reservations()
  assert.equal(withdrawn.approved, false)
  assert.equal(withdrawn.held[0].attempt, claim.Accepted[0].attempt)
  assert.equal(withdrawn.held[0].phase, "cleanup")
  // Startup verifies the outstanding reservation even after withdrawal.
  assert.equal(json(...verdictArgs).state, "succeeded")
  const withdrawnDb = new DatabaseSync(join(state, "danube.db"))
  const archivedFleet = withdrawnDb
    .prepare("SELECT body FROM fleet WHERE generation=?")
    .get(generation).body
  const changedFleet = JSON.parse(archivedFleet)
  changedFleet.history[1].change.target.signature = sign(other)
  const setFleet = withdrawnDb.prepare("UPDATE fleet SET body=? WHERE generation=?")
  setFleet.run(JSON.stringify(changedFleet), generation)
  assert.match(cli(["workers", "reservations", pin], 2), /Database error/)
  setFleet.run(archivedFleet, generation)
  assert.equal(reservations().held[0].cleanup, withdrawn.held[0].cleanup)
  cli(["supervise", "--once"])
  assert.equal(admin("attempt", claim.Accepted[0].attempt).phase, "closed")
  cli(["workers", "reconcile", closing.run])
  assert.equal(json("workers", "budget", pin).held.length, 0)
  assert.deepEqual(reservations().held, [])
  // After cleanup, the verdict itself must verify the old invitation.
  setFleet.run(JSON.stringify(changedFleet), generation)
  assert.match(cli(verdictArgs, 2), /Cannot establish validation verdict/)
  setFleet.run(archivedFleet, generation)
  withdrawnDb.close()
  assert.equal(json(...verdictArgs).state, "succeeded")
  const replaced = json("replace", "directories", reviewed.activation, subject, ...grants)
  assert.match(cli(verdictArgs, 2), /Stale activation/)
  execFileSync(controller, ["audit"], { cwd: state, env: plain })
  assert.match(query({ ...original, signature: proof }), /Cleaned/)
  assert.match(cli(check, 2, slow), /409/)
  const fresh = invite(3)
  assert.notEqual(fresh.history[3].change.invitation.challenge, offered.challenge)
  const replay = { ...approved.history[1].change, revision: 4 }
  const stale = execFileSync(controller, ["stdio"], {
    cwd: state,
    env: plain,
    encoding: "utf8",
    input: JSON.stringify({ Workers: { 0: replay } }),
  })
  assert.match(stale, /conflict/i)
  assert.deepEqual(json("workers", "show"), fresh)
  const packScript = join(cwd, "tools/pack.sh")
  writeFileSync(
    packScript,
    `sleep 6\n${readFileSync(packScript, "utf8")}\nprintf late >> "$DANUBE_ARTIFACT"\n`,
  )
  git("add", ".")
  git("commit", "-qm", "Subject")
  const { activation } = json(
    "activate",
    "checks",
    git("rev-parse", "HEAD"),
    "main",
    "--pipeline",
    "package",
    "--fixed",
    "tools/pack.sh",
    ...pack.slice(5, -1),
  )
  const scoped = (action, rev) => [
    "workers",
    action,
    generation,
    String(rev),
    pin,
    init.image,
    "--validation",
    "checks",
    activation,
  ]
  const directories = ["--validation", "directories", replaced.activation]
  const pool = ["--pool", "checks", "7", "--weight", "3", "--per-registration", "4"]
  const project = ["--project", "store", "5"]
  const invitation = json(...scoped("invite", 4), ...directories, ...pool, ...project)
  assert.match(cli(["workers", "allow", generation, "5", pin, init.image], 2), /matching worker/)
  assert.match(cli(scoped("allow", 5), 2), /matching worker/)
  const scopedPool = [
    ...scoped("allow", 5).slice(0, 6),
    ...directories,
    ...scoped("allow", 5).slice(6),
    ...pool,
  ]
  const allowBoth = [...scopedPool, ...project]
  for (const mismatch of [
    scopedPool.slice(0, -7),
    [...scopedPool.slice(0, -4), ...project],
    [...scopedPool.slice(0, -2), ...project],
    [...scopedPool.with(-5, "6"), ...project],
    [...scopedPool.with(-3, "2"), ...project],
    [...scopedPool.with(-1, "3"), ...project],
    scopedPool,
    allowBoth.with(-2, "tools"),
    allowBoth.with(-1, "6"),
  ])
    assert.match(cli(mismatch, 2), /matching worker/)
  json("pause", "checks", activation)
  assert.match(cli(allowBoth, 2), /conflict/)
  json("unpause", "checks", activation)
  const accepted = json(...allowBoth)
  assert.deepEqual(accepted.allowed[0].pool, {
    name: "checks",
    limit: 7,
    weight: 3,
    per_registration: 4,
    project: "store",
    per_project: 5,
  })
  assert.deepEqual(accepted.allowed[0].validators, [
    { registration: "checks", activation },
    { registration: "directories", activation: replaced.activation },
  ])
  assert.deepEqual(
    accepted.allowed[0].validators,
    invitation.history[4].change.invitation.target.validators,
  )
  assert.match(cli(check, 2, slow), /409/)
  // Recovery over HTTP after withdrawal requires the original host
  // signature even when cancellation withholds an otherwise valid artifact.
  api = spawn(controller, ["serve"], { cwd: state, env: verifier, stdio: ["ignore", "pipe", "inherit"] })
  const [nextBase] = await onceLine(api.stdout)
  const rotated = JSON.parse(readFileSync(join(state, ".connection.json")))
  driver.DANUBE_PORT = "auto"
  run = json("poll", "checks").receipt.run
  supervisor = spawn(bin, ["supervise", "--once"], { cwd, env: driver, stdio: "ignore" })
  await until(() => native.byRun(run).some(native.started))
  await stop(supervisor)
  const active = status(run).jobs[0].attempt
  const outstanding = watch(admin("attempt", active))
  const requestRenewal = () =>
    fetch(nextBase + "/workers/renew", {
      method: "POST",
      headers: { authorization: `Bearer ${rotated.worker}`, "content-type": "application/json" },
      body: JSON.stringify(outstanding),
    })
  await until(() => Date.now() >= Date.parse(outstanding.launch.issued) + 4100)
  json("pause", "checks", activation)
  assert.equal((await requestRenewal()).status, 409)
  json("unpause", "checks", activation)
  assert.equal((await requestRenewal()).status, 200)
  json("workers", "withdraw", generation, "6", pin)
  assert.equal((await requestRenewal()).status, 409)
  cli(["cancel", run])
  // An operator's reboot observation cannot replace signed retirement,
  // even when the original approval has been withdrawn.
  const reboot = {
    launched: "fc6e5e3a-3393-4ad2-9b90-99b743e85bcb",
    observed: "0714987d-2151-4604-b151-1cfc7e6097c7",
  }
  const refused = await fetch(nextBase + "/commands", {
    method: "POST",
    headers: { authorization: `Bearer ${rotated.worker}`, "content-type": "application/json" },
    body: JSON.stringify({
      kind: "retire",
      key: `reboot-${active}`,
      run,
      attempt: active,
      container: outstanding.launch.container,
      reboot,
    }),
  })
  assert.equal(refused.status, 409)
  await refused.body?.cancel()
  assert.equal(status(run).state, "stopping")
  assert.equal(json("workers", "budget", pin).held[0].attempt, active)
  cli(["supervise", "--once"])
  const cancelled = status(run)
  assert.equal(cancelled.conclusion, "cancelled")
  assert.equal(cancelled.jobs[0].attempt, active)
  assert.equal(cancelled.jobs[0].exit_code, 0)
  assert.equal(cancelled.jobs[0].artifact, undefined)
  assert.deepEqual(json("workers", "budget", pin).held, [])
  await stop(api)
  delete driver.DANUBE_PORT
  const drainedDb = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const evidence = JSON.parse(
    drainedDb.prepare("SELECT command FROM transitions WHERE request_key=?").get(`result-${active}`)
      .command,
  ).result
  assert.match(evidence.signature, /BEGIN SSH SIGNATURE/)
  assert.equal(existsSync(join(state, "objects/artifacts", evidence.artifact.digest)), false)
  drainedDb.close()
  const signedFleet = pinHistory(home, "linked-history", (...args) =>
    execFileSync(controller, args, { cwd: state, env: plain, encoding: "utf8" }),
  )
  assert.match(signedFleet.data.retirements, /^[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(signedFleet.data).includes(pin))
  const archive = join(home, "archive")
  const saved = execFileSync(controller, ["backup", archive], {
    cwd: state,
    env: plain,
    encoding: "utf8",
  }).trim()
  if (process.env.DANUBE_GUEST_BUNDLE) {
    const { linkedGuest } = await import("./guest-linked.mjs")
    await linkedGuest({ driver, home, archive, saved, pin, image: init.image, oldRun: packRun, pack })
  }
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  const recovery = JSON.parse(
    execFileSync(controller, ["restore", archive, saved, "--history", ...signedFleet.args], {
      cwd: restored,
      env: plain,
      encoding: "utf8",
    }),
  )
  assert.equal(recovery.history, signedFleet.args[1])
  const nextPin = pinHistory(
    home,
    "restored-history",
    (...args) => execFileSync(controller, args, { cwd: restored, env: plain, encoding: "utf8" }),
    signedFleet.args,
  )
  assert.equal(nextPin.data.fleet.seq, signedFleet.data.fleet.seq + 1)
  assert.equal(nextPin.data.retirements, signedFleet.data.retirements)
  assert.ok(!existsSync(join(restored, "launch-key")))
  assert.ok(!existsSync(join(restored, "launch-key.pub")))
  assert.notEqual(recovery.generation, generation)
  const recovered = { ...driver, DANUBE_STATE: restored }
  assert.equal(JSON.parse(cli(probe, 0, recovered)).worker.authorized, false)
  assert.match(
    cli(["workers", "allow", recovery.generation, "0", pin, init.image], 2, recovered),
    /invite first/,
  )
  execFileSync(controller, ["audit"], { cwd: restored, env: plain })
  const old = new DatabaseSync(join(restored, "danube.db"))
  assert.equal(
    old.prepare("SELECT proof FROM reservations WHERE attempt=?").get(before.attempt).proof,
    proof,
  )
  old.exec("DROP TABLE access_head; DROP TABLE custody_heads")
  old.exec(
    "DROP TABLE session_end_head; DROP TABLE session_ends; DROP TABLE login_head; DROP TABLE check_logins; DROP TABLE github_checks; DROP TABLE github_pushes; DROP TABLE guest_probes; DROP TABLE report_policy; DROP TABLE share_grants; DROP TABLE share_policy; ALTER TABLE fleet DROP COLUMN unsigned_through; ALTER TABLE reservations DROP COLUMN proof; UPDATE installation SET format='danube-dev-10'",
  )
  const last = old.prepare("SELECT max(reserved) AS n FROM reservations").get().n
  old.exec("UPDATE reservations SET released=0 WHERE reserved=" + last)
  old.close()
  assert.equal(spawnSync(controller, ["upgrade"], { cwd: restored, env: plain }).status, 1)
  const drained = new DatabaseSync(join(restored, "danube.db"))
  assert.equal(drained.prepare("SELECT format FROM installation").get().format, "danube-dev-10")
  drained.exec("UPDATE reservations SET released=(SELECT max(rowid) FROM transitions) WHERE released=0")
  drained.close()
  execFileSync(controller, ["upgrade"], { cwd: restored, env: plain })
  execFileSync(controller, ["audit"], { cwd: restored, env: plain })
  const legacy = new DatabaseSync(join(restored, "danube.db"))
  assert.equal(
    legacy.prepare("SELECT unsigned_through FROM fleet WHERE generation=?").get(generation)
      .unsigned_through,
    last,
  )
  assert.equal(
    legacy.prepare("SELECT unsigned_through FROM fleet WHERE generation=?").get(recovery.generation)
      .unsigned_through,
    0,
  )
  legacy.close()
  // The original generation has unrestricted approvals. Explicitly
  // provision the restored controller and scope its first approval to
  // one registration with both a local and a fleet project budget.
  writeFileSync(join(restored, "launch-key"), privateBytes, { mode: 0o600 })
  writeFileSync(join(restored, "launch-key.pub"), publicBytes, { mode: 0o600 })
  const recoveredJson = (...args) => JSON.parse(cli(args, 0, recovered))
  const freshGeneration = recovery.generation
  recoveredJson("unpause", "checks", activation, "--recovery", freshGeneration)
  const capped = (action, rev) => [
    ...scoped(action, rev).with(2, freshGeneration),
    ...pool,
    ...project,
    "--fleet-project",
    "6",
    "--protect-after",
    "30",
  ]
  const offer = recoveredJson(...capped("invite", 0)).history[0]
  assert.equal(offer.change.invitation.target.pool.fleet_project, 6)
  const accept = capped("allow", 1)
  for (const mismatch of [accept.slice(0, -2), accept.with(-1, "31"), accept.with(-3, "7")]) {
    assert.match(cli(mismatch, 2, recovered), /matching worker/)
  }
  const scopedWorker = recoveredJson(...accept).allowed[0]
  const challenge = JSON.stringify({ invitation: offer.change.invitation, issued: offer.at }) + "\n"
  assert.equal(scopedWorker.signature, sign(key, "danube-worker-enrollment-v1", challenge))
  assert.deepEqual(scopedWorker.pool, { ...accepted.allowed[0].pool, fleet_project: 6, protect_after: 30 })
  const budget = () => recoveredJson("workers", "budget", pin).pool.fleet_project
  assert.deepEqual(budget(), { limit: 6, reserved: 0 })
  // The pinned packer appends "late" to distinguish its cancelled
  // artifact above. This time both downstream checks run to completion.
  writeFileSync(join(cwd, "tests/expected.txt"), "late", { flag: "a" })
  git("commit", "-qm", "Restored validation", "--", "tests/expected.txt")
  run = recoveredJson("poll", "checks").receipt.run
  supervisor = spawn(bin, ["supervise", "--once"], { cwd, env: recovered, stdio: "ignore" })
  const completed = once(supervisor, "exit")
  await until(() => native.byRun(run).some(native.started))
  assert.deepEqual(budget(), { limit: 6, reserved: 3 })
  assert.deepEqual(await completed, [0, null])
  const finished = recoveredJson("status", run)
  assert.equal(finished.conclusion, "succeeded", JSON.stringify(finished))
  assert.equal(finished.jobs[0].artifact.digest, evidence.artifact.digest)
  const freshCheck = recoveredJson("verdict", "checks", activation, git("rev-parse", "HEAD"))
  assert.equal(freshCheck.run, run)
  assert.equal(freshCheck.state, "succeeded")
  assert.equal(freshCheck.archived, undefined)
  assert.deepEqual(budget(), { limit: 6, reserved: 0 })
  recoveredJson("workers", "withdraw", freshGeneration, "2", pin)
  execFileSync(controller, ["audit"], { cwd: restored, env: plain })
  // Alter the challenge and acceptance consistently. Only the original
  // worker signature distinguishes these otherwise valid policies.
  const restoredDb = new DatabaseSync(join(restored, "danube.db"))
  const savedFleet = restoredDb
    .prepare("SELECT body FROM fleet WHERE generation=?")
    .get(freshGeneration).body
  const wider = JSON.parse(savedFleet)
  wider.history[0].change.invitation.target.pool.fleet_project = 7
  wider.history[1].change.target.pool.fleet_project = 7
  const replaceFleet = restoredDb.prepare("UPDATE fleet SET body=? WHERE generation=?")
  replaceFleet.run(JSON.stringify(wider), freshGeneration)
  assert.equal(spawnSync(controller, ["audit"], { cwd: restored, env: plain }).status, 1)
  replaceFleet.run(savedFleet, freshGeneration)
  restoredDb.close()
  execFileSync(controller, ["audit"], { cwd: restored, env: plain })
  admin("revoke", init.id, "3")
  cli(probe, 2)
  await until(() => !existsSync(join(dir, "link.sock")))
  assert.match(cli(connect, 2, plain), /live enrollment with a pinned controller key/)
  execFileSync(controller, ["audit"], { cwd: state, env: plain })
  const db = new DatabaseSync(join(state, "danube.db"))
  const changeProof = db.prepare("UPDATE reservations SET proof=? WHERE attempt=?")
  for (const bad of ["", signed.signature, sign(other, domain, bytes(reported))]) {
    changeProof.run(bad, before.attempt)
    assert.equal(spawnSync(controller, ["audit"], { cwd: state, env: plain }).status, 1)
  }
  changeProof.run(proof, before.attempt)
  execFileSync(controller, ["audit"], { cwd: state, env: plain })
  const modifyBinding = db.prepare("UPDATE transitions SET command=? WHERE request_key=?")
  for (const replaced of [
    undefined,
    { ...binding.proof, request: "a".repeat(64) },
    { ...binding.proof, signature: workerSignature },
  ]) {
    modifyBinding.run(JSON.stringify({ ...binding, proof: replaced }), binding.key)
    assert.equal(spawnSync(controller, ["audit"], { cwd: state, env: plain }).status, 1)
  }
  modifyBinding.run(bind.command, binding.key)
  const command = db
    .prepare("SELECT command FROM transitions WHERE request_key=?")
    .get(`result-${before.attempt}`).command
  const graph = db.prepare("SELECT graph FROM runs WHERE id=?").get(original.run).graph
  // Changing both the transition and the stored graph passes a mere
  // structural comparison. The independent host proof must still fail.
  const update = (cmd, body) => {
    db.prepare("UPDATE transitions SET command=? WHERE request_key=?").run(cmd, `result-${before.attempt}`)
    db.prepare("UPDATE runs SET graph=? WHERE id=?").run(body, original.run)
  }
  for (const change of [{ signature: undefined }, { signature: proof }, { stdout: "changed" }]) {
    const cmd = JSON.parse(command)
    const body = JSON.parse(graph)
    Object.assign(cmd.result, change)
    Object.assign(body.stages[0].jobs[0].report, change)
    update(JSON.stringify(cmd), JSON.stringify(body))
    assert.equal(spawnSync(controller, ["audit"], { cwd: state, env: plain }).status, 1)
  }
  update(command, graph)
  execFileSync(controller, ["audit"], { cwd: state, env: plain })
  const row = db.prepare("SELECT body FROM fleet WHERE generation=?").get(generation)
  const invalid = JSON.parse(row.body)
  invalid.history[1].change.target.signature = sign(other)
  db.prepare("UPDATE fleet SET body=? WHERE generation=?").run(JSON.stringify(invalid), generation)
  db.close()
  assert.equal(spawnSync(controller, ["audit"], { cwd: state, env: plain }).status, 1)
  console.log(
    "Passed: outbound SSH, signed enrollment, preparation, controller launch, renewals, disconnected expiry, results and retirement, signer recovery, source arguments, file and directory membership, artifact substitution, parser recovery, revoked placement, restart, migration, restore, signed fleet project budgets and signature audit",
  )
}
try {
  await exercise()
} finally {
  await stop(supervisor)
  await stop(api)
  await stop(agent)
  await stop(server)
  if (run) {
    const remaining = inventory(run)
    if (remaining) native.erase(...remaining.split("\n"))
  }
  rmSync(home, { recursive: true, force: true })
}
