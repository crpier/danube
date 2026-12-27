import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import * as native from "./native.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const server = join(root, "danube-controller")
const bin = join(root, "danube")
const home = mkdtempSync(join(tmpdir(), "danube-early-"))
const state = join(home, "state")
const cwd = join(home, "repo")
const env = {
  HOME: home,
  PATH: "/usr/bin",
  TMPDIR: home,
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const key of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[key]?.startsWith("/"))
  env[key] = process.env[key]
}
const hash = (data) => createHash("sha256").update(data).digest("hex")
const cli = (...args) => execFileSync(bin, args, { cwd, env, stdio: "pipe", timeout: 60000 })
const json = (...args) => JSON.parse(cli(...args))
const control = (dir, ...args) =>
  execFileSync(server, args, { cwd: dir, env, encoding: "utf8", timeout: 60000 }).trim()
const refuse = (...args) => {
  const p = spawnSync(server, args, { cwd: state, env, encoding: "utf8", timeout: 60000 })
  assert.equal(p.status, 1, p.stderr)
  assert.equal(p.stdout, "")
  assert.doesNotMatch(p.stderr, /installation may resume/)
  return p.stderr
}
const online = process.argv[2] === "--live"
const pinned = online || process.argv[2] === "--pin-artifacts"
const backup = (path) =>
  online && serving
    ? ["backup", path, "--live"]
    : ["backup", path, "--early-resume", ...(pinned ? ["--pin-artifacts"] : [])]
const manifest = (path) => join(path, "manifest.json")
async function capture(dir, action, previous, failure) {
  const args = backup(dir)
  if (previous) args.push("--history", ...previous)
  const child = spawn(server, args, { cwd: state, env })
  const done = once(child, "close")
  let output = ""
  child.stdout.on("data", (chunk) => (output += chunk))
  try {
    const errors = []
    const lines = createInterface({ input: child.stderr })
    lines.on("line", (line) => errors.push(line))
    const [ready] = await once(lines, "line", {
      signal: AbortSignal.timeout(30000),
    })
    assert.equal(ready, "Snapshot captured; installation may resume. Backup incomplete.")
    assert.ok(child.kill("SIGSTOP"))
    assert.equal(output, "")
    assert.ok(!existsSync(manifest(dir)))
    if (!action) {
      child.kill("SIGKILL")
      assert.deepEqual(await done, [null, "SIGKILL"])
      assert.ok(!existsSync(manifest(dir)))
      assert.equal(output, "")
      return
    }
    await action()
    assert.ok(!existsSync(manifest(dir)))
    child.kill("SIGCONT")
    if (failure) {
      assert.deepEqual(await done, [1, null])
      assert.match(errors.join("\n"), failure)
      assert.ok(!existsSync(manifest(dir)))
      assert.equal(output, "")
      return
    }
    assert.deepEqual(await done, [0, null])
    if (previous) {
      const receipt = JSON.parse(output)
      assert.equal(receipt.manifest, hash(readFileSync(manifest(dir))))
      assert.equal(receipt.previous, previous[1])
      assert.equal(receipt.history, hash(receipt.record))
      return receipt
    }
    assert.equal(output, `${hash(readFileSync(manifest(dir)))}\n`)
    return output.trim()
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL")
      await done
    }
  }
}

// Two real receipts exceed the entire in-memory snapshot budget. Include
// additional unreferenced objects to exercise descriptor accounting.
async function prepareBulk() {
  const dir = join(state, "objects/artifacts")
  const synthetic = []
  for (let i = 0; i < 128; i++) {
    const data = Buffer.from(`extra-${i}`)
    const file = join(dir, hash(data))
    writeFileSync(file, data, { mode: 0o600, flag: "wx" })
    synthetic.push(file)
  }
  const full = join(home, "too-many")
  assert.match(refuse(...backup(full)), /pin more than 128 artifacts/)
  assert.deepEqual(readdirSync(full), [])
  rmSync(synthetic.pop())
  const maximum = join(home, "maximum")
  assert.equal(control(state, ...backup(maximum)), hash(readFileSync(manifest(maximum))))
  for (const file of synthetic) rmSync(file)
  const size = 32 * 1048576
  const jobs = ["left", "right"]
  const tasks = jobs.map(
    (id, i) => String.raw`ci.Task { id:"${id}",label:"Build ${id}",artifact:"data",
      script:r#"{ head -c ${size - 1} /dev/zero; printf '${i}'; } > "$DANUBE_ARTIFACT""# }`,
  )
  writeFileSync(
    join(cwd, "danube/pipelines/bulk.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Build",tasks:[${tasks.join(",")}] })
}`,
  )
  env.DANUBE_LOCAL_BUDGET = "bulk-build"
  const { run } = json("check", "--pipeline", "bulk", "--enqueue")
  cli("supervise", "--once")
  delete env.DANUBE_LOCAL_BUDGET
  const result = json("status", run)
  assert.equal(result.conclusion, "succeeded")
  const products = jobs.map((job, i) => {
    const bytes = Buffer.alloc(size)
    bytes[size - 1] = 48 + i
    const digest = hash(bytes)
    assert.deepEqual(result.jobs[i].artifact, { digest, bytes: size })
    return { run, job, digest, path: join(dir, digest) }
  })
  assert.match(refuse("backup", join(home, "memory"), "--early-resume"), /64 MiB total/)
  const edited = products[0].path
  const original = readFileSync(edited)
  const changed = Buffer.from(original)
  changed[0] ^= 1
  try {
    await capture(
      join(home, "changed"),
      () => writeFileSync(edited, changed),
      null,
      /Pinned backup artifact changed/,
    )
  } finally {
    writeFileSync(edited, original)
  }
  return products
}

let serving, driver, later
async function start() {
  serving = spawn(server, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  await once(createInterface({ input: serving.stdout }), "line", { signal: AbortSignal.timeout(5000) })
  env.DANUBE_PORT = "auto"
}
async function stop() {
  if (serving && serving.exitCode === null && serving.signalCode === null) {
    const done = once(serving, "exit")
    serving.kill("SIGKILL")
    await done
  }
  serving = undefined
  delete env.DANUBE_PORT
}
try {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  const { run } = json(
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
  )
  if (online) {
    assert.match(refuse("backup", join(home, "stopped"), "--live"), /requires a running server/)
    await start()
  }
  assert.match(refuse(...backup(join(home, "busy"))), /active runs/)
  if (online) await stop()
  cli("supervise", "--once")
  const bytes = cli("artifact", run, "pack")
  const digest = hash(bytes)
  const plain = join(home, "plain")
  assert.equal(control(state, ...backup(plain)), hash(readFileSync(manifest(plain))))
  const live = join(state, "objects/artifacts", digest)
  const alias = join(home, "alias")
  symlinkSync(state, alias)
  assert.match(refuse(...backup(join(alias, "nested"))), /outside controller state|without symlinks/)
  assert.ok(!existsSync(join(state, "nested")))
  const objects = []
  for (let i = 0; i < 64; i++) {
    const data = Buffer.alloc(1048576, i)
    const path = join(state, "objects", hash(data))
    writeFileSync(path, data, { mode: 0o600 })
    objects.push(path)
  }
  const oversized = join(home, "oversized")
  assert.match(refuse(...backup(oversized)), /64 MiB total/)
  assert.deepEqual(readdirSync(oversized), [])
  for (const path of objects.splice(16)) rmSync(path)
  const killed = join(home, "killed")
  await capture(killed)
  assert.match(refuse(...backup(killed)), /new directory/)
  assert.deepEqual(cli("artifact", run, "pack"), bytes)
  const products = pinned ? await prepareBulk() : []
  const saved = join(home, "saved")
  const trusted = `${control(state, "audit", "--history")}\n`
  const path = join(home, "previous.json")
  writeFileSync(path, trusted, { mode: 0o600 })
  let connection
  if (online) {
    await start()
    connection = readFileSync(join(state, ".connection.json"))
    const name = join(state, "locks", "backup-checkpoint")
    rmSync(name, { force: true })
    symlinkSync(path, name)
    assert.match(refuse(...backup(join(home, "alias-request"))), /Unsafe live checkpoint/)
    assert.equal(readFileSync(path, "utf8"), trusted)
    rmSync(name)
    // A previous client may have died while the writer was unavailable.
    // A stale request and a pre-existing reply must never supply a checkpoint.
    const nonce = "a".repeat(64)
    writeFileSync(name, nonce, { mode: 0o600 })
    const stale = join(state, `backup-checkpoint-${nonce}`)
    mkdirSync(stale, { mode: 0o700 })
    writeFileSync(join(stale, "reply"), "0".repeat(64))
    const timeout = join(home, "timeout")
    assert.ok(serving.kill("SIGSTOP"))
    try {
      assert.match(refuse(...backup(timeout)), /checkpoint timed out/)
      assert.ok(!existsSync(timeout))
    } finally {
      serving.kill("SIGCONT")
    }
    await capture(join(home, "live-killed"))
    assert.notEqual(readFileSync(name, "utf8"), nonce)
    assert.equal(readFileSync(join(stale, "reply"), "utf8"), "0".repeat(64))
    rmSync(stale, { recursive: true })
    // Checkpoint must include a decision made through the live writer after startup.
    assert.deepEqual(json("holds", run, "pack", "add", digest, "0", "archive").holds, ["archive"])
    assert.match(refuse("backup", join(home, "offline")), /ownership/)
  }
  const receipt = await capture(saved, async () => {
    rmSync(path)
    if (online) {
      assert.deepEqual(readFileSync(join(state, ".connection.json")), connection)
      assert.deepEqual(json("holds", run, "pack", "remove", digest, "1", "archive").holds, [])
      // Start new work while archive writing is suspended. The frozen
      // database must exclude the new binding, its result and its bytes.
      writeFileSync(
        join(cwd, "danube/pipelines/after.blood"),
        `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"New work",tasks:[
        ci.Task { id:"new",label:"After capture",artifact:"payload",script:r#"sleep 4; printf later > "$DANUBE_ARTIFACT""# }
    ] })
}`,
      )
      later = json("check", "--pipeline", "after", "--enqueue").run
      driver = spawn(bin, ["supervise", "--once"], { cwd, env, stdio: ["ignore", "ignore", "inherit"] })
      await native.wait(() => {
        assert.equal(driver.exitCode, null)
        return native.byRun(later).some(native.started)
      })
      execFileSync("/usr/bin/flock", ["-x", "-w", "5", state, "/usr/bin/kill", "-STOP", String(driver.pid)])
      assert.equal(json("status", later).jobs[0].state, "running")
    } else {
      await start()
      assert.match(refuse(...backup(join(home, "blocked"))), /ownership/)
    }
    assert.equal(json("expire-artifact", run, "pack", digest, online ? "2" : "0", "cleanup").expired, true)
    const preview = json("prune-artifact", digest)
    assert.equal(preview.live, 0)
    assert.equal(json("prune-artifact", digest, "--expect", preview.generation).present, false)
    assert.ok(!existsSync(live))
    for (const item of products) {
      assert.equal(json("expire-artifact", item.run, item.job, item.digest, "0", "cleanup").expired, true)
      const { generation } = json("prune-artifact", item.digest)
      assert.equal(json("prune-artifact", item.digest, "--expect", generation).present, false)
      assert.ok(!existsSync(item.path))
    }
    // A replacement name must not supply a byte to the archive.
    if (pinned) writeFileSync(products[0].path, "unrelated", { mode: 0o600, flag: "wx" })
    for (const name of readdirSync(saved).filter((name) => /^part-\d+$/.test(name))) {
      assert.notEqual(hash(readFileSync(join(saved, name))), digest)
    }
  }, [path, hash(trusted)])
  if (online) {
    assert.equal(json("status", later).jobs[0].state, "running")
    const finished = once(driver, "exit", { signal: AbortSignal.timeout(30000) })
    driver.kill("SIGCONT")
    assert.deepEqual(await finished, [0, null])
    assert.equal(json("status", later).conclusion, "succeeded")
    assert.equal(cli("artifact", later, "new").toString(), "later")
    assert.notEqual(receipt.record, trusted)
    assert.deepEqual(readFileSync(join(state, ".connection.json")), connection)
    assert.ok(!readdirSync(state).some((name) => name.startsWith("backup-checkpoint-")))
  } else assert.equal(receipt.record, trusted)
  const checksum = receipt.manifest
  if (pinned) rmSync(products[0].path)
  const info = JSON.parse(control(home, "inspect-backup", saved, checksum))
  if (pinned) assert.ok(info.bytes > 64 * 1048576)
  const archive = JSON.parse(readFileSync(manifest(saved)))
  const index = archive.parts.findIndex((p) => p.area === "artifact" && p.name === digest)
  assert.ok(index > 0)
  assert.deepEqual(readFileSync(join(saved, `part-${index}`)), bytes)
  const copy = join(home, "restored")
  mkdirSync(copy, { mode: 0o700 })
  const trustedReceipt = `${JSON.stringify(receipt)}\n`
  writeFileSync(path, trustedReceipt, { mode: 0o600 })
  const recovery = JSON.parse(control(copy, "restore", saved, "--receipt", path, hash(trustedReceipt)))
  assert.equal(recovery.history, receipt.history)
  control(copy, "audit")
  for (const item of products) {
    assert.equal(hash(readFileSync(join(copy, "objects/artifacts", item.digest))), item.digest)
  }
  assert.deepEqual(readFileSync(join(copy, "objects/artifacts", digest)), bytes)
  const db = new DatabaseSync(join(copy, "danube.db"), { readOnly: true })
  try {
    if (online) {
      assert.equal(db.prepare("SELECT count(*) AS n FROM runs WHERE id=?").get(later).n, 0)
      assert.ok(!existsSync(join(copy, "objects/artifacts", hash("later"))))
    }
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok")
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [])
  } finally {
    db.close()
  }
  assert.equal(json("holds", run, "pack").expired, true)
  delete env.DANUBE_PORT
  env.DANUBE_STATE = copy
  assert.equal(json("holds", run, "pack").expired, false)
  if (online) assert.deepEqual(json("holds", run, "pack").holds, ["archive"])
  assert.deepEqual(cli("artifact", run, "pack"), bytes)
  console.log(
    JSON.stringify({
      exercise: online ? "live-backup" : pinned ? "pinned-backup" : "early-backup",
      checksum,
      later,
      parts: info.parts,
      bytes: info.bytes,
      digest,
    }),
  )
} finally {
  if (driver && driver.exitCode === null && !driver.signalCode) {
    const done = once(driver, "exit")
    driver.kill("SIGKILL")
    await done
  }
  if (later) native.erase(...native.byRun(later))
  await stop()
  rmSync(home, { recursive: true, force: true })
}
