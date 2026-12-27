import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir, userInfo } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { setImmediate } from "node:timers/promises"
import * as native from "./native.mjs"
import { sshWorker } from "./ssh-worker.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const server = join(root, "danube-controller")
const route = process.argv[2] ?? "direct"
assert.ok(["direct", "--enrolled", "--ssh"].includes(route))
const home = mkdtempSync(join(route === "--ssh" ? userInfo().homedir : tmpdir(), ".danube-prune-"))
const state = join(home, "state")
const cwd = join(home, "repo")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"))
  env[name] = process.env[name]
}
const call = (args, code = 0, exe = bin) => {
  const p = spawnSync(exe, args, {
    cwd: exe === server ? env.DANUBE_STATE : cwd,
    env,
    encoding: "utf8",
    timeout: 60000,
  })
  if (p.error) throw p.error
  assert.equal(p.status, code, `${args.join(" ")}: ${p.stderr}`)
  if (code) assert.equal(p.stdout, "")
  return code ? p.stderr : p.stdout
}
const cli = (...args) => JSON.parse(call(args))
const offline = (...args) => call(args, 0, server).trim()

// Model controller replies in a separate disposable state. Count actual
// requests: a lost response must not trigger another delete.
async function waitResponses(args, exact) {
  const dir = join(home, "wait")
  mkdirSync(dir, { mode: 0o700 })
  const connection = join(dir, ".connection.json")
  const identity = { worker: "a".repeat(64), viewer: "b".repeat(64) }
  const events = []
  let mode
  const endpoint = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    events.push(JSON.parse(body))
    if (mode === "lost") return res.destroy()
    if (mode === "restart") writeFileSync(connection, JSON.stringify({ ...identity, worker: "c".repeat(64) }))
    const marker = mode === "duplicate" ? ["busy", "busy"] : "busy"
    res.writeHead(409, events.length === 1 ? { "Danube-Inventory": marker } : {})
    res.end()
  })
  endpoint.listen(0, "127.0.0.1")
  await once(endpoint, "listening")
  identity.port = endpoint.address().port
  try {
    for (const [scenario, expected, message] of [
      ["conflict", 2, /Cannot prune/],
      ["duplicate", 1, /Cannot prune/],
      ["restart", 1, /Controller changed/],
      ["lost", 1, /response lost/],
    ]) {
      events.length = 0
      mode = scenario
      writeFileSync(connection, JSON.stringify(identity))
      const child = spawn("/usr/bin/flock", ["-x", join(dir, "server.lock"), bin, ...args, "--wait", "2"], {
        cwd,
        env: { ...env, DANUBE_STATE: dir },
        timeout: 5000,
      })
      let errors = ""
      child.stderr.on("data", (chunk) => (errors += chunk))
      assert.deepEqual(await once(child, "close"), [2, null], errors)
      assert.match(errors, message)
      assert.deepEqual(events, Array(expected).fill(exact))
    }
  } finally {
    endpoint.close()
  }
}

let controller, sshd, pin
async function enroll() {
  const runtime = env.DANUBE_NATIVE_DIR
  const supervisor = join(home, "worker")
  mkdirSync(supervisor, { mode: 0o700 })
  const { id: worker } = cli("worker-admin", supervisor, "init", runtime)
  if (route === "--ssh") {
    const dir = join(home, "client")
    mkdirSync(dir, { mode: 0o700 })
    sshd = await sshWorker({ bin, runtime, supervisor, home, dir, worker, log: () => {} })
    delete env.DANUBE_NATIVE_DIR
    env.DANUBE_WORKER_DIR = dir
  } else env.DANUBE_ENROLLMENT = supervisor
  mkdirSync(state, { mode: 0o700 })
  offline("bootstrap")
  const { generation } = cli("workers", "restrict")
  const info = cli("doctor", "--worker").worker
  pin = info.pin
  cli("workers", "allow", generation, "0", pin, info.image)
}
const held = () => cli("workers", "budget", pin).held
async function stop() {
  delete env.DANUBE_PORT
  if (controller && controller.signalCode === null && controller.exitCode === null) {
    const closed = once(controller, "exit")
    controller.kill("SIGKILL")
    await closed
  }
}
try {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  if (route !== "direct") await enroll()
  const first = cli(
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
  ).run
  const supervise = () => call(["supervise", "--once"])
  supervise()
  const { digest } = cli("holds", first, "pack").artifact
  const file = join(state, "objects/artifacts", digest)
  const bytes = readFileSync(file)
  const preview = ["prune-artifact", digest]
  const apply = (plan) => [...preview, "--expect", plan.generation]
  const refused = (...args) => assert.match(call(args, 2), /Cannot prune/)
  const expire = (run) => cli("expire-artifact", run, "pack", digest, "0", "cleanup")
  const rerun = () => cli("rerun", first, "--enqueue").run
  const second = rerun()
  await setImmediate()
  supervise()
  expire(first)
  const shared = cli(...preview)
  assert.equal(shared.references, 2)
  assert.equal(shared.live, 1)
  refused(...apply(shared))
  assert.equal(expire(second).expired, true)
  const dead = cli(...preview)
  assert.equal(dead.live, 0)
  assert.notEqual(dead.generation, shared.generation)
  const old = JSON.parse(offline("prune", digest))
  assert.notEqual(dead.generation, old.generation)
  refused(...apply(old))
  const archive = join(home, "archive")
  const checksum = offline("backup", archive)
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  env.DANUBE_STATE = restored
  offline("restore", archive, checksum)
  refused(...apply(dead))
  assert.equal(cli(...apply(cli(...preview))).present, false)
  assert.ok(!existsSync(join(restored, "objects/artifacts", digest)))
  offline("audit")
  env.DANUBE_STATE = state
  controller = spawn(server, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  const [base] = await once(createInterface({ input: controller.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  const { worker, viewer } = JSON.parse(readFileSync(join(state, ".connection.json")))
  const post = async (token, body, expected) => {
    const r = await fetch(`${base}/prune-artifact`, {
      method: "POST",
      headers: {
        connection: "close",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify(body),
    })
    assert.equal(r.status, expected)
    if (r.ok) return r.json()
    await r.body?.cancel()
  }
  const exact = { digest, expect: dead.generation }
  await post(viewer, { digest }, 401)
  await post(viewer, exact, 401)
  await post(worker, { digest, expect: "" }, 400)
  await post(worker, { digest, force: true }, 400)
  await post(worker, { digest: "0".repeat(64) }, 409)
  assert.deepEqual(await post(worker, { digest }, 200), dead)
  assert.match(call(["-s", state, bin, ...apply(dead)], 2, "/usr/bin/flock"), /Cannot prune/)
  if (route === "direct") {
    assert.match(
      call(["-s", state, bin, ...apply(dead), "--wait", "1"], 2, "/usr/bin/flock"),
      /Inventory wait expired/,
    )
    assert.match(call([...preview, "--wait", "0"], 2), /Usage/)
    assert.match(call([...preview, "--expect", "0".repeat(64), "--wait", "2"], 2), /Cannot prune/)
    assert.deepEqual(cli(...preview, "--wait", "2"), dead)
    await waitResponses(apply(dead), exact)
  }
  const other = join(home, "copy")
  writeFileSync(other, bytes)
  rmSync(file)
  symlinkSync(other, file)
  refused(...apply(dead))
  rmSync(file)
  writeFileSync(file, "bad")
  refused(...apply(dead))
  writeFileSync(file, bytes)
  const secondName = join(home, "linked-expired")
  linkSync(file, secondName)
  try {
    refused(...preview)
    await post(worker, exact, 409)
    assert.deepEqual(readFileSync(file), bytes)
  } finally {
    rmSync(secondName)
  }
  const queued = rerun()
  await post(worker, exact, 409)
  const plan = cli(...preview)
  assert.equal(plan.references, 2)
  assert.notEqual(plan.generation, dead.generation)
  assert.deepEqual(readFileSync(file), bytes)
  const deleted = { ...plan, present: false }
  assert.deepEqual(await post(worker, { digest, expect: plan.generation }, 200), deleted)
  assert.ok(!existsSync(file))
  await stop()
  assert.deepEqual(cli(...apply(plan)), deleted)
  supervise()
  assert.deepEqual(execFileSync(bin, ["artifact", queued, "pack"], { cwd, env }), bytes)
  refused(...apply(plan))
  // Stop a live driver only after it has dispatched its collectors and
  // yielded the state directory. Keep the actual native commands running.
  const duringCollection = async (run, count, test, { interrupt = false, supervised = false } = {}) => {
    const driver = spawn(bin, supervised ? ["supervise", "--once"] : ["resume", run], { cwd, env })
    const exit = once(driver, "exit")
    let errors = ""
    driver.stderr.on("data", (chunk) => (errors += chunk))
    try {
      const active = await native.wait(() => {
        assert.equal(driver.exitCode, null, errors)
        const ids = native.byRun(run).filter(native.started)
        if (ids.length === count) return ids
      })
      call(["-x", "-w", "5", state, "/usr/bin/kill", "-STOP", String(driver.pid)], 0, "/usr/bin/flock")
      call(["-n", "-x", join(state, "locks"), "/usr/bin/true"], 1, "/usr/bin/flock")
      assert.match(call(["audit"], 1, server), /ownership/)
      const journals = active.map((id) =>
        join(state, "locks", `cleanup-${native.request(id).assignment.attempt}`),
      )
      const alias = join(home, "alias")
      linkSync(journals[0], alias)
      try {
        refused(...preview)
      } finally {
        rmSync(alias)
      }
      if (pin) {
        const reservations = held()
        assert.equal(reservations.length, count)
        const journal = readFileSync(journals[0], "utf8")
        const { engine, attempt } = JSON.parse(journal)
        assert.equal(engine, pin)
        assert.ok(reservations.some((r) => r.run === run && r.attempt === attempt))
        try {
          writeFileSync(journals[0], journal.replace(pin, "0".repeat(64)))
          refused(...preview)
        } finally {
          writeFileSync(journals[0], journal)
        }
      }
      if (supervised) {
        const marker = join(state, `locks/current-${pin ?? "local"}`)
        assert.equal(readFileSync(marker, "utf8"), run)
        try {
          writeFileSync(marker, first)
          refused(...preview)
        } finally {
          writeFileSync(marker, run)
        }
      }
      await test(journals)
      if (pin) assert.equal(held().length, count)
      if (interrupt) {
        driver.kill("SIGKILL")
        assert.equal((await exit)[1], "SIGKILL")
        refused(...preview)
        if (pin) assert.equal(held().length, count)
        call(["resume", run])
      } else {
        driver.kill("SIGCONT")
        assert.equal((await exit)[0], 0, errors)
      }
      assert.equal(cli("status", run).conclusion, "succeeded")
      if (pin) assert.deepEqual(held(), [])
    } finally {
      if (driver.exitCode === null && driver.signalCode === null) {
        driver.kill("SIGKILL")
        await exit
      }
      native.erase(...native.byRun(run))
    }
  }
  const enqueue = (name, body, ...args) => {
    writeFileSync(
      join(cwd, `danube/pipelines/${name}.blood`),
      `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    ${body}
}`,
    )
    return cli("check", "--pipeline", name, ...args, "--enqueue").run
  }
  const writer = enqueue(
    "produce",
    `plan.stages.push(ci.Stage { label:"Build",tasks:[
      ci.Task { id:"pack",label:"Build",artifact:"payload",script:r#"sleep 2; printf active > "$DANUBE_ARTIFACT""# }
    ] })`,
  )
  await duringCollection(
    writer,
    1,
    () => {
      assert.equal(expire(queued).expired, true)
      assert.equal(cli(...preview).live, 0)
      assert.deepEqual(readFileSync(file), bytes)
    },
    { supervised: true },
  )
  refused(...apply(plan))
  const latest = cli(...preview)
  assert.equal(latest.references, 3)
  assert.equal(latest.live, 0)
  assert.equal(latest.present, true)

  const input = cli("holds", writer, "pack").artifact.digest
  const readers = enqueue(
    "readers",
    `let mount = ci.materialize(ci.imported("upstream"), "input")
    plan.stages.push(ci.Stage { label:"Read",tasks:[
      ci.Task { id:"left",label:"Left",mounts:[mount.clone()],script:"sleep 2; grep active input" },
      ci.Task { id:"right",label:"Right",mounts:[mount],script:"sleep 2; grep active input" }
    ] })`,
    "--import",
    "upstream",
    writer,
    "pack",
    input,
  )
  await duringCollection(
    readers,
    2,
    ([left, right]) => {
      assert.match(call(["expire-artifact", writer, "pack", input, "0", "cleanup"], 2), /Cannot expire/)
      refused(...apply(latest))
      const pinned = cli(...preview)
      const original = readFileSync(left)
      const saved = join(home, "held-journal")
      try {
        writeFileSync(left, readFileSync(right))
        refused(...apply(pinned))
        renameSync(left, saved)
        refused(...apply(pinned))
        // An identical file on a different inode has no live collector.
        writeFileSync(left, original, { mode: 0o600 })
        refused(...apply(pinned))
      } finally {
        if (existsSync(saved)) renameSync(saved, left)
        writeFileSync(left, original)
      }
      assert.equal(cli(...apply(pinned)).present, false)
      assert.ok(!existsSync(file))
    },
    { interrupt: true },
  )
  assert.equal(execFileSync(bin, ["artifact", writer, "pack"], { cwd, env }).toString(), "active")
  assert.equal(cli("expire-artifact", writer, "pack", input, "0", "cleanup").expired, true)
  const twins = enqueue(
    "twins",
    `plan.stages.push(ci.Stage { label:"Build",tasks:[
      ci.Task { id:"left",label:"Left",artifact:"payload",script:r#"sleep 2; printf active > "$DANUBE_ARTIFACT""# },
      ci.Task { id:"right",label:"Right",artifact:"payload",script:r#"sleep 2; printf active > "$DANUBE_ARTIFACT""# }
    ] })`,
  )
  // Both outputs have the digest of expired bytes. Delete the old copy
  // during execution. Drop the first report after the driver republished
  // the file but before the controller could learn its new owner.
  controller = spawn(server, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  const [origin] = await once(createInterface({ input: controller.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  const connection = join(state, ".connection.json")
  const access = JSON.parse(readFileSync(connection))
  const intercepted = Promise.withResolvers()
  const proxy = createServer(async (req, res) => {
    try {
      let raw = ""
      for await (const chunk of req) raw += chunk
      if (raw && JSON.parse(raw).kind === "report") {
        intercepted.resolve(JSON.parse(raw))
        return
      }
      const response = await fetch(`http://127.0.0.1:${access.port}${req.url}`, {
        method: req.method,
        body: raw || undefined,
        headers: { authorization: req.headers.authorization, "content-type": "application/json" },
      })
      const data = await response.text()
      res.writeHead(response.status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(data),
      })
      res.end(data)
    } catch (error) {
      intercepted.reject(error)
      res.destroy()
    }
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  writeFileSync(connection, JSON.stringify({ ...access, port: proxy.address().port }))
  const driver = spawn(bin, ["resume", twins], {
    cwd,
    env: { ...env, DANUBE_PORT: "auto" },
    timeout: 30000,
  })
  const exit = once(driver, "exit")
  let errors = ""
  driver.stderr.on("data", (chunk) => (errors += chunk))
  const staged = join(state, "objects/artifacts", input)
  const request = async (expect, code) => {
    const response = await fetch(`${origin}/prune-artifact`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${access.worker}`,
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify({ digest: input, expect }),
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(response.status, code)
    if (response.ok) return response.json()
    await response.body?.cancel()
  }
  try {
    await native.wait(() => {
      assert.equal(driver.exitCode, null, errors)
      return native.byRun(twins).filter(native.started).length === 2
    })
    call(["-x", "-w", "5", state, "/usr/bin/kill", "-STOP", String(driver.pid)], 0, "/usr/bin/flock")
    const old = await request(undefined, 200)
    assert.equal(old.live, 0)
    assert.equal((await request(old.generation, 200)).present, false)
    assert.ok(!existsSync(staged))
    // Let both commands finish while an inventory owns state. No
    // collector is allowed to write through that lock.
    const lock = spawn("/usr/bin/flock", ["-x", state, "/usr/bin/cat"])
    try {
      lock.stdin.write("ready\n")
      await once(lock.stdout, "data", { signal: AbortSignal.timeout(5000) })
      driver.kill("SIGCONT")
      await native.wait(() => native.byRun(twins).filter((id) => native.state(id) === "exited").length === 2)
      assert.ok(!existsSync(staged))
    } finally {
      lock.stdin.end()
      await once(lock, "exit")
    }
    const report = await Promise.race([
      intercepted.promise,
      exit.then(() => {
        throw Error(errors)
      }),
    ])
    assert.equal(report.run, twins)
    assert.equal(report.result.artifact.digest, input)
    assert.equal(readFileSync(staged, "utf8"), "active")
    await request(old.generation, 409)
    driver.kill("SIGKILL")
    assert.equal((await exit)[1], "SIGKILL")
    await request(undefined, 409)
    await request(old.generation, 409)
    // Let the delayed report commit, then lose the acknowledgment with
    // the driver still down. The stale plan must remain unusable while
    // the accepted producer awaits cleanup and its sibling awaits replay.
    const accepted = await fetch(`${origin}/commands`, {
      method: "POST",
      headers: { authorization: `Bearer ${access.worker}`, "content-type": "application/json" },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(accepted.status, 201)
    await accepted.body.cancel()
    await request(old.generation, 409)
    await stop()
    refused("prune-artifact", input, "--expect", old.generation)
    if (pin) assert.equal(held().length, 2)
    assert.equal(readFileSync(staged, "utf8"), "active")
    const attempts = native
      .byRun(twins)
      .map((id) => native.request(id).assignment.attempt)
      .sort()
    assert.equal(attempts.length, 2)
    assert.equal(cli("holds", twins, report.job).artifact.digest, input)
    call(["resume", twins])
    assert.deepEqual(
      cli("status", twins)
        .jobs.map((job) => job.attempt)
        .sort(),
      attempts,
    )
    assert.deepEqual(native.byRun(twins), [])
    if (pin) assert.deepEqual(held(), [])
    refused("prune-artifact", input, "--expect", old.generation)
    const after = cli("prune-artifact", input)
    assert.equal(after.references, 3)
    assert.equal(after.live, 2)
    assert.equal(after.present, true)
    assert.notEqual(after.generation, old.generation)
    for (const name of ["left", "right"]) {
      assert.equal(cli("holds", twins, name).artifact.digest, input)
    }
  } finally {
    if (driver.exitCode === null && driver.signalCode === null) {
      driver.kill("SIGKILL")
      await exit
    }
    proxy.closeAllConnections()
    proxy.close()
    await stop()
    native.erase(...native.byRun(twins))
  }
  const again = rerun()
  supervise()
  expire(again)
  offline("audit")

  // An interrupted assignment may have a fleet reservation, but no
  // waiting driver. Neither preview nor deletion may touch staged bytes.
  const pending = rerun()
  const before = cli(...preview)
  const command = { kind: "assign", job: "pack", run: pending, revision: 1, key: "assignment" }
  const commit = (cmd) =>
    JSON.parse(
      execFileSync(server, ["stdio"], {
        env,
        cwd: state,
        input: JSON.stringify({ Commit: { 0: cmd } }),
      }),
    ).Accepted[0]
  const { attempt } = commit(command)
  if (pin) assert.deepEqual(held(), [{ run: pending, attempt }])
  refused(...preview)
  refused(...apply(before))
  assert.ok(commit({ kind: "bind", run: pending, key: "binding", attempt, container: "a".repeat(64) }))
  refused(...preview)
  assert.deepEqual(readFileSync(file), bytes)
  console.log(
    `Passed (${route}): live pruning, supervised producer, active imports, simultaneous identical outputs, interrupted publication, stale previews, restart and restore`,
  )
} finally {
  await stop()
  await sshd?.stop()
  rmSync(home, { recursive: true, force: true })
}
