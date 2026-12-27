// Run through checks/kvm.sh. Both protocol peers run Blood.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createConnection } from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import { createInterface } from "node:readline"
import { gzipSync, gunzipSync } from "node:zlib"

const home = "/tmp/probe"
const env = {
  PATH: "/usr/bin",
  HOME: home,
  XDG_RUNTIME_DIR: `${home}/run`,
  LIBVIRT_AUTOSTART: "0",
  LC_ALL: "C",
}
const daemons = []
const stateDir = "/tmp/controller"
const withInput = existsSync("/fixture")
const control = (args, input) =>
  execFileSync("/backend/danube-controller", args, {
    cwd: stateDir,
    env,
    input,
    stdio: "pipe",
    encoding: "utf8",
    timeout: 5000,
  }).trim()
const probe = (kind, fields) =>
  JSON.parse(control(["stdio"], JSON.stringify({ Probe: { 0: { kind, ...fields } } })))
const inspect = (domain = "") => probe("inspect", { domain }).Probe?.[0].offer
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex")

function image() {
  copyFileSync("/initrd", `${home}/initrd`)
  writeFileSync(`${home}/current`, "idle", { flag: "wx" })
  console.log(`KVM kernel ${sha("/kernel")}, initrd ${sha(`${home}/initrd`)}`)
}

function updates() {
  const state = "/tmp/policy"
  const source = "/tmp/incoming"
  const key = "/tmp/publisher"
  const run = (...args) =>
    execFileSync("/backend/danube", ["guest", ...args], {
      cwd: "/tmp",
      env: { ...env, DANUBE_BACKEND: "/backend" },
      timeout: 35000,
      stdio: "pipe",
      encoding: "utf8",
    })
  const cli = (...args) => JSON.parse(run(...args))
  assert.deepEqual(cli("limits"), {
    memory_bytes: 1073741824,
    swap_bytes: 0,
    tasks: 128,
    cpu_quota_us: 150000,
    cpu_period_us: 100000,
  })
  const keys = (...args) => execFileSync("/usr/bin/ssh-keygen", ["-q", ...args], { env, stdio: "pipe" })
  for (const k of [key, "/tmp/untrusted", "/tmp/observer"]) keys("-t", "ed25519", "-N", "", "-f", k)
  mkdirSync(source, { mode: 0o700 })
  copyFileSync("/kernel", `${source}/kernel`)
  copyFileSync(`${home}/initrd`, `${source}/initrd`)
  const at = (offset) =>
    new Date(Math.floor(Date.now() / 1000) * 1000 + offset * 1000).toISOString().replace(".000Z", "Z")
  const manifest = `${source}/manifest.json`
  function sign(serial, signer = key, namespace = "danube-guest-bundle-v1", end = 3600) {
    const raw = run("manifest", source, String(serial), at(-120), at(end))
    writeFileSync(manifest, raw)
    const signature = execFileSync(
      "/usr/bin/ssh-keygen",
      ["-q", "-Y", "sign", "-n", namespace, "-f", signer],
      { env, input: raw },
    )
    writeFileSync(`${manifest}.sig`, signature)
    return JSON.parse(raw)
  }
  const install = (serial) => cli("install", state, String(serial), source)
  const status = () => cli("status", state)
  assert.equal(cli("init", state, `${key}.pub`).serial, 0)
  assert.throws(() => cli("init", state, "/tmp/untrusted.pub"), /new private guest directory/)
  sign(1, "/tmp/untrusted")
  assert.throws(() => install(0), /publisher signature/)
  sign(1, key, "danube-review-v1")
  assert.throws(() => install(0), /publisher signature/)
  sign(1, key, undefined, -10)
  assert.throws(() => install(0), /current canonical/)
  const one = sign(1)
  writeFileSync(`${source}/initrd`, "wrong")
  assert.throws(() => install(0), /digest mismatch/)
  copyFileSync(`${home}/initrd`, `${source}/initrd`)
  assert.equal(status().serial, 0)
  const first = install(0)
  assert.deepEqual(first.installed.bundle, one)
  assert.equal(first.revoked, false)
  assert.match(first.installed.probe.digest, /^[0-9a-f]{64}$/)
  assert.deepEqual(status(), first)
  assert.throws(() => install(0), /Stale guest serial/)
  assert.throws(() => install(1), /newer guest serial/)
  // A signed but unbootable replacement must never become current.
  writeFileSync(`${source}/initrd`, "invalid initrd")
  sign(2)
  assert.throws(() => install(1), /Guest qualification failed/)
  assert.deepEqual(status(), first)
  const path = `${state}/${first.installed.directory}/initrd`
  writeFileSync(path, "changed")
  assert.throws(status, /digest mismatch/)
  assert.throws(() => cli("revoke", state, "0"), /current installed serial/)
  assert.deepEqual(cli("drain", state, "1", "1").gate, { revision: 2, draining: true })
  const revoked = cli("revoke", state, "1")
  assert.equal(revoked.revoked, true)
  assert.deepEqual(status(), revoked)
  copyFileSync(`${home}/initrd`, `${source}/initrd`)
  sign(1)
  assert.throws(() => install(1), /newer guest serial/)
  writeFileSync(`${source}/initrd`, gzipSync(gunzipSync(readFileSync(`${home}/initrd`)), { level: 1 }))
  const three = sign(3)
  assert.notEqual(three.initrd, one.initrd)
  const next = install(1)
  assert.deepEqual(next.installed.bundle, three)
  assert.notEqual(next.installed.probe.boot, first.installed.probe.boot)
  assert.equal(next.revoked, false)
  assert.deepEqual(next.gate, { revision: 2, draining: true })
  assert.deepEqual(status(), next)
  assert.throws(() => cli("enable", state, "1", "2"), /current active/)
  assert.deepEqual(cli("enable", state, "3", "2").gate, { revision: 3, draining: false })
  assert.throws(() => cli("revoke", state, "1"), /current installed serial/)
  assert.equal(readdirSync(state).filter((n) => n.startsWith("bundle-")).length, 2)
  // Use exactly the qualified replacement. Pin its publisher and signed
  // manifest independently in a fresh restricted controller.
  if (withInput) cpSync("/fixture", stateDir, { recursive: true })
  else {
    mkdirSync(stateDir, { mode: 0o700 })
    control(["bootstrap"])
  }
  execFileSync("/backend/danube", ["workers", "restrict"], {
    env: { ...env, DANUBE_STATE: stateDir, DANUBE_BACKEND: "/backend" },
  })
  copyFileSync(`${key}.pub`, `${stateDir}/guest-publisher.pub`)
  copyFileSync("/tmp/observer.pub", `${stateDir}/guest-observer.pub`)
  copyFileSync(manifest, `${stateDir}/guest-profile.json`)
  copyFileSync(`${manifest}.sig`, `${stateDir}/guest-profile.json.sig`)
  copyFileSync(`${state}/${next.installed.directory}/initrd`, `${home}/initrd`)
  retired()
  console.log(
    "KVM updates: publisher, validity, exact bytes, failed boot, rollback refusal, revocation and replacement",
  )
}

async function daemon(name) {
  const child = spawn(`/usr/bin/${name}`, ["-t", "60"], {
    cwd: home,
    env,
    stdio: ["ignore", "ignore", "pipe"],
  })
  daemons.push(child)
  // The watchdog kills a libvirt client mid-session. Keep the expected
  // socket-EOF diagnostics available for failures.
  child.diagnostics = ""
  child.stderr.on("data", (chunk) => {
    child.diagnostics = (child.diagnostics + chunk).slice(-4096)
  })
  const deadline = performance.now() + 5000
  while (!existsSync(`${home}/run/libvirt/${name}-sock`)) {
    assert.equal(child.exitCode, null, `${name} failed to start`)
    assert.ok(performance.now() < deadline, "Libvirt startup timeout")
    await delay(30)
  }
}

function retired() {
  // Inside the test PID namespace. A missing libvirt record alone is insufficient.
  for (const pid of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
    try {
      assert.doesNotMatch(readFileSync(`/proc/${pid}/comm`, "utf8"), /^qemu-system/)
    } catch (e) {
      if (e.code !== "ENOENT") throw e
    }
  }
  assert.ok(!readdirSync(home).some((n) => n.endsWith(".sock")))
}

const invoke = (...args) =>
  execFileSync("/agent", args, { cwd: home, env, timeout: 30000, encoding: "utf8", stdio: "pipe" })

async function loseHost(mode, phase) {
  const child = spawn("/agent", ["controlled", mode], {
    cwd: home,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  })
  const lines = createInterface({ input: child.stdout })
  const exit = once(child, "exit")
  let offer
  let stored
  try {
    const [frame] = await once(lines, "line", { signal: AbortSignal.timeout(10000) })
    offer = JSON.parse(frame)
    assert.equal(offer.phase, phase)
    assert.equal(offer.retired, false)
    assert.equal(offer.kernel, sha("/kernel"))
    assert.equal(offer.initrd, sha(`${home}/initrd`))
    assert.equal(offer.attempt === "", phase === "preparing" || phase === "ready")
    assert.equal(offer.digest === "", phase !== "accepted")
    stored = inspect()
    assert.deepEqual(stored.id, offer.control)
    assert.equal(stored.id.profile, sha(`${stateDir}/guest-profile.json`))
    if (mode === "handoff-loss") {
      assert.ok(stored.attempt)
      assert.equal(stored.boot, offer.boot)
    } else assert.equal(stored.attempt, offer.attempt)
    assert.equal(stored.digest, offer.digest)
    assert.equal(stored.retired, "")
    assert.equal(stored.observer, readFileSync("/tmp/observer.pub", "utf8").split(" ")[1])
    assert.equal(probe("retire", { id: stored.id, attempt: stored.attempt }), "Conflict")
    if (mode === "boot-loss") assert.throws(() => invoke("witness"), /Guest still held/)
    assert.equal(probe("reserve", { id: stored.id }).Probe[0].fresh, false)
    assert.equal(probe("reserve", { id: { ...stored.id, domain: randomUUID() } }), "Conflict")
    assert.throws(() => control(["backup", "/tmp/busy"]), /pending guest probe/)
    if (stored.attempt) {
      assert.equal(probe("ready", { id: stored.id, boot: stored.boot }).Probe[0].fresh, false)
      assert.equal(probe("ready", { id: stored.id, boot: randomUUID() }), "Conflict")
      assert.equal(probe("retire", { id: stored.id, attempt: "" }), "Conflict")
    }
    assert.throws(() => invoke("exchange"), /slot busy/)
    if (offer.attempt) assert.throws(() => invoke("cancel", offer.domain), /no longer cancellable/)
  } finally {
    child.kill("SIGKILL")
    await exit
    lines.close()
  }
  assert.equal(child.signalCode, "SIGKILL")
  assert.equal(inspect().id.domain, offer.domain)
  assert.throws(() => invoke("exchange"), /held probe slot/)
  assert.throws(() => invoke("recover", "wrong"), /Wrong recovery domain/)
  const path = `${home}/${offer.domain}.json`
  const bytes = readFileSync(path)
  try {
    writeFileSync(`${home}/current`, "")
    assert.throws(() => invoke("exchange"), /Invalid slot/)
    writeFileSync(`${home}/current`, offer.domain)
    writeFileSync(path, bytes.toString().replace(offer.initrd, "0".repeat(64)))
    assert.throws(() => invoke("recover", offer.domain), /Invalid offer journal/)
  } finally {
    writeFileSync(path, bytes)
  }
  if (mode === "assignment-loss") {
    // The local journal alone cannot retire the controller's offer.
    const channel = `${home}/leftover.sock`
    writeFileSync(channel, "")
    assert.throws(() => invoke("recover", offer.domain), /Guest channel remains/)
    assert.equal(JSON.parse(readFileSync(path)).offer.retired, true)
    assert.deepEqual(inspect(), stored)
    assert.throws(() => invoke("witness"), /no owner/)
    assert.throws(() => invoke("exchange"), /Guest channel remains/)
    rmSync(channel)
    console.log("KVM observer: leftover channel kept controller capacity occupied after local cleanup")
  }
  const receipt = JSON.parse(invoke("recover", offer.domain))
  assert.deepEqual(receipt, { ...offer, retired: true })
  assert.deepEqual(JSON.parse(invoke("recover", offer.domain)), receipt)
  assert.equal(inspect(), undefined)
  const closed = inspect(offer.domain)
  assert.ok(closed.retired)
  assert.equal(closed.attempt, stored.attempt)
  assert.equal(closed.digest, offer.digest)
  assert.equal(probe("retire", { id: closed.id, attempt: closed.attempt }), "Conflict")
  retired()
  console.log(`KVM ${mode}: recovered ${phase} after SIGKILL`)
}

function unassigned(domain) {
  const receipt = JSON.parse(invoke("recover", domain))
  assert.equal(receipt.retired, true)
  assert.equal(receipt.phase, "ready")
  assert.equal(receipt.attempt, "")
  assert.equal(receipt.digest, "")
  assert.equal(inspect(domain).attempt, "")
  assert.ok(inspect(domain).retired)
  assert.throws(() => invoke("cancel", domain), /no longer cancellable/)
  retired()
}

async function refuse() {
  const child = spawn("/agent", ["controlled", "cancel-boot"], { cwd: home, env, stdio: "pipe" })
  const lines = createInterface({ input: child.stdout })
  const exit = once(child, "exit")
  let diagnostics = ""
  child.stderr.on("data", (chunk) => {
    diagnostics += chunk
  })
  const [frame] = await once(lines, "line", { signal: AbortSignal.timeout(10000) })
  const offer = JSON.parse(frame)
  assert.equal(offer.phase, "preparing")
  assert.throws(() => invoke("cancel", "wrong"), /no longer cancellable/)
  invoke("cancel", offer.domain)
  assert.ok(inspect().cancelled)
  assert.equal(probe("ready", { id: offer.control, boot: randomUUID() }), "Conflict")
  assert.throws(() => invoke("exchange"), /slot busy/)
  child.stdin.end(offer.domain + "\n")
  assert.deepEqual(await exit, [1, null])
  assert.match(diagnostics, /Guest offer cancelled/)
  unassigned(offer.domain)
  assert.throws(() => invoke("controlled", "expire"), /Guest offer expired/)
  const expired = readFileSync(`${home}/current`, "utf8")
  assert.notEqual(expired, offer.domain)
  unassigned(expired)
  console.log("KVM cancellation during boot and late readiness: zero attempts, both guests retired")
}

async function wrongPeer() {
  const child = spawn("/agent", ["controlled", "wrong-peer"], { cwd: home, env, stdio: "pipe" })
  const exit = once(child, "exit")
  let diagnostics = ""
  child.stderr.on("data", (chunk) => {
    diagnostics += chunk
  })
  const [frame] = await once(createInterface({ input: child.stdout }), "line", {
    signal: AbortSignal.timeout(10000),
  })
  const offer = JSON.parse(frame)
  const socket = createConnection(`${home}/${offer.domain}.sock`)
  let bytes = 0
  socket.on("data", (data) => (bytes += data.length))
  const closed = once(socket, "close")
  assert.deepEqual(await exit, [1, null])
  await closed
  assert.equal(bytes, 0)
  assert.match(diagnostics, /Missing bounded emulator/)
  const record = inspect(offer.domain)
  assert.ok(record.retired)
  assert.equal(record.attempt, "")
  retired()
  console.log("KVM channel: unrelated process in the same scope refused before readiness")
}

function transfer() {
  const input = JSON.parse(readFileSync("/fixture/fixture.json"))
  const path = `${stateDir}/guest-input.json`
  const blob = `${stateDir}/objects/artifacts/${input.artifact.digest}`
  const bytes = readFileSync(blob)
  const { generation, profile } = inspect(readFileSync(`${home}/current`, "utf8")).id
  const id = { generation, domain: randomUUID(), profile, input }
  const pin = (g) => writeFileSync(path, JSON.stringify(g) + "\n")
  assert.equal(bytes.length, 32768)
  assert.equal(probe("reserve", { id }), "Conflict")
  // Even an operator pin must match the complete committed origin.
  const changed = { ...id, input: { ...input, attempt: randomUUID() } }
  pin(changed)
  assert.equal(probe("reserve", { id: changed }), "Conflict")
  pin(id)
  assert.equal(probe("reserve", { id: { ...id, domain: randomUUID() } }), "Conflict")
  const result = JSON.parse(invoke("controlled", "transfer"))
  const record = inspect(result.domain)
  assert.deepEqual(record.id, id)
  assert.ok(record.attempt && record.accepted && record.retired)
  assert.equal(result.digest, input.artifact.digest)
  assert.equal(record.digest, result.digest)
  assert.deepEqual(record.id.input, input)
  assert.match(readFileSync(`${home}/${result.domain}.console`, "utf8"), /Probe exit: 0\b/)
  const replay = probe("ready", { id: record.id, boot: record.boot }).Probe[0]
  assert.equal(replay.fresh, false)
  assert.equal(replay.payload, undefined)
  assert.throws(() => invoke("controlled", "transfer"), /Guest domain already used/)
  assert.deepEqual(JSON.parse(invoke("recover", result.domain)).control, record.id)
  assert.ok(!readFileSync(`${home}/${result.domain}.json`, "utf8").includes(bytes.toString("base64")))
  const expired = { ...id, domain: randomUUID() }
  pin(expired)
  const retention = control([
    "retention",
    input.run,
    input.job,
    "expire",
    input.artifact.digest,
    "0",
    "test",
  ])
  assert.equal(JSON.parse(retention).receipt.expired, true)
  assert.ok(existsSync(blob))
  assert.equal(probe("reserve", { id: expired }), "Conflict")
  rmSync(path)
  retired()
  console.log(
    "KVM transfer: verified 32768 binary bytes through the guest service; handoff replay withheld bytes",
  )
}

assert.equal(import.meta.filename, "/kvm.mjs", "Run bash checks/kvm.sh")
assert.notEqual(process.getuid(), 0)
mkdirSync(home, { mode: 0o700 })
mkdirSync(`${home}/run`, { mode: 0o700 })
try {
  image()
  updates()
  await daemon("virtlogd")
  await daemon("virtqemud")
  copyFileSync("/tmp/untrusted.pub", `${stateDir}/guest-observer.pub`)
  assert.throws(() => invoke("controlled", "exchange"), /observer differs/)
  assert.equal(inspect(), undefined)
  copyFileSync("/tmp/observer.pub", `${stateDir}/guest-observer.pub`)
  await wrongPeer()
  const seen = new Set()
  const artifacts = new Set()
  for (const mode of ["exchange", "disconnect", "stale", "watchdog", "restart", "exchange"]) {
    if (mode === "restart") {
      await refuse()
      await loseHost("boot-loss", "preparing")
      await loseHost("handoff-loss", "ready")
      await loseHost("assignment-loss", "assigned")
      await loseHost("result-loss", "accepted")
      continue
    }
    const args =
      mode === "stale" ? [mode, [...seen][0]] : mode === "exchange" ? ["controlled", mode] : [mode]
    const raw = execFileSync("/agent", args, {
      cwd: home,
      env,
      timeout: 30000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    })
    const result = JSON.parse(raw)
    assert.equal(result.mode, mode)
    assert.ok(!seen.has(result.boot))
    seen.add(result.boot)
    const output = readFileSync(`${home}/${result.domain}.console`, "utf8")
    if (mode === "exchange") {
      assert.match(output, /Probe exit: 0\b/)
      assert.match(result.digest, /^[a-f0-9]{64}$/)
      assert.ok(!artifacts.has(result.digest))
      const record = inspect(result.domain)
      assert.ok(record.retired && record.attempt && record.accepted)
      assert.equal(record.boot, result.boot)
      assert.equal(record.digest, result.digest)
      artifacts.add(result.digest)
    } else {
      assert.equal(result.digest, "")
      if (mode === "stale") assert.match(output, /Probe exit: 15\b/)
      else assert.doesNotMatch(output, /Probe exit:/)
    }
    retired()
    console.log(`KVM ${mode}: ready ${result.ready_ms} ms, retired ${result.retired_ms} ms`)
  }
  if (withInput) transfer()
  // The transfer lab now builds the data file and the pinned scratch
  // executable in separate runs. Probe attempts never create more runs.
  assert.equal(JSON.parse(control(["audit"])).runs, withInput ? 2 : 0)
  assert.equal(inspect(), undefined)
  console.log(
    "Passed: fresh KVM guests, private loopback Casket service, exact artifact, stale boot refusal, watchdog and auto-destruction",
  )
} catch (e) {
  for (const daemon of daemons) if (daemon.diagnostics) console.error(daemon.diagnostics)
  for (const name of readdirSync(home).filter((n) => n.endsWith(".console")))
    console.error(readFileSync(`${home}/${name}`, "utf8").slice(-1200))
  throw e
} finally {
  for (const child of daemons.reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const stopped = once(child, "exit")
    child.kill()
    await stopped
  }
}
