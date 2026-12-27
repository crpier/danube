// Separate publisher and observer in a private, disposable installation.
// The executable differs from the built-in probe and fills the 32 KiB grant.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { executable } from "./scratch.mjs"

const root = resolve(import.meta.dirname, "..")
const cwd = mkdtempSync(join(tmpdir(), "danube-program-"))
const state = join(cwd, "state")
const worker = join(cwd, "worker")
const source = join(cwd, "source")
const pin = join(cwd, "program.json")
const observer = join(worker, "observer")
const publisher = join(cwd, "publisher")
const env = {
  HOME: cwd,
  TMPDIR: cwd,
  PATH: "/usr/bin",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of [
  "DANUBE_VM_PREFIX",
  "DANUBE_WASMTIME_LIB",
  "DANUBE_NATIVE_DIR",
  "DANUBE_RUST_LIB",
  "DANUBE_BLOOD_DIR",
]) {
  if (process.env[name]) env[name] = process.env[name]
}
const run = (bin, args, input, dir = cwd) =>
  execFileSync(bin, args, { cwd: dir, env, input, stdio: "pipe", encoding: "utf8", timeout: 60000 })
const cli = (...args) => run(join(root, "danube"), args)
const json = (...args) => JSON.parse(cli(...args))
const guest = (...args) => json("guest", ...args)
const ctl = (args, input) => run(join(root, "danube-controller"), args, input, state)
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")
const packet = (data) => JSON.stringify(data) + "\n"
const at = (delta) =>
  new Date(Math.floor(Date.now() / 1000 + delta) * 1000).toISOString().replace(".000Z", "Z")
const write = (filename, bytes) => writeFileSync(filename, bytes, { mode: 0o600 })
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  const pipeline = join(cwd, "danube/pipelines/check.blood")
  const build = `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"build", label:"Application", files:["app.txt"], artifact:"app",
        script:r#"base64 -d app.txt > "$DANUBE_ARTIFACT"
truncate -s 32768 "$DANUBE_ARTIFACT""# }
    plan.stages.push(ci.Stage { label:"Build", tasks:[task] })
}`
  write(pipeline, build)
  const bytes = Buffer.alloc(32768)
  const app = executable(cwd, "checked")
  app.copy(bytes)
  write(join(cwd, "app.txt"), app.toString("base64"))
  run("/usr/bin/git", ["init", "-q"])
  run("/usr/bin/git", ["add", "danube", "app.txt"])
  run("/usr/bin/git", [
    "-c",
    "user.name=Tests",
    "-c",
    "user.email=tests@example.test",
    "commit",
    "-qm",
    "Build",
  ])
  const origin = json("check", "--input", "app.txt", "--enqueue").run
  cli("supervise", "--once")
  const spec = [origin, "build", hash(bytes), "layout"]
  const packed = json("pack", ...spec)
  const line = "checked"
  const image = { manifest: packed.manifest, index: packed.index }
  const program = { artifact: packed.producer.artifact, image, line }
  const raw = cli("verify-image", ...spec, "--guest-line", line)
  assert.equal(raw, packet(program))
  assert.throws(() => cli("verify-image", ...spec, "--guest-line", "bad\nline"), /guest output token/)
  write(pin, raw)
  const assemble = (dir) => {
    env.GUEST_PROGRAM = pin
    env.OUT = dir
    run("/usr/bin/bash", [join(root, "native/guest.sh")])
    delete env.GUEST_PROGRAM
    delete env.OUT
  }
  assemble(source)
  const wrong = join(cwd, "wrong")
  write(pin, packet({ ...program, line: "other" }))
  assemble(wrong)
  delete env.DANUBE_NATIVE_DIR
  const { generation } = json("workers", "restrict")
  const key = (name) => run("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", name])
  key(publisher)
  guest("init", worker, publisher + ".pub")
  key(observer)
  copyFileSync(observer + ".pub", join(state, "guest-observer.pub"))
  copyFileSync(publisher + ".pub", join(state, "guest-publisher.pub"))
  const manifest = () => cli("guest", "manifest", source, "1", at(-60), at(3600), "--program", pin)
  const sign = (text, dir = source) => {
    const signature = run(
      "/usr/bin/ssh-keygen",
      ["-q", "-Y", "sign", "-n", "danube-guest-bundle-v1", "-f", publisher],
      text,
    )
    for (const path of [join(dir, "manifest.json"), join(state, "guest-profile.json")]) {
      write(path, text)
      write(path + ".sig", signature)
    }
  }
  write(pin, raw.trim())
  assert.throws(manifest, /canonical guest program/)
  write(pin, packet({ ...program, line: "other" }))
  sign(manifest())
  assert.throws(() => guest("install", worker, "0", source), /qualification failed/)
  assert.equal(guest("status", worker).serial, 0)
  write(pin, raw)
  const good = manifest()
  sign(good)
  assert.deepEqual(guest("install", worker, "0", source).installed.bundle.program, program)
  const scope = {
    host_boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    observer: readFileSync(observer + ".pub", "utf8").split(" ")[1],
    revision: 1,
  }
  const propose = (...args) => cli("guest", "propose", worker, "1", ...args)
  assert.throws(() => propose("--scratch", ...spec.with(2, hash("wrong"))), /matching the digest/)
  assert.throws(() => propose("--scratch", ...spec.with(3, "missing")), /Missing image directory/)
  const data = JSON.parse(propose("--input", ...spec.slice(0, 3)))
  assert.equal(data.scratch, undefined)
  assert.equal(data.line, undefined)
  const proposed = propose("--scratch", ...spec)
  const id = {
    generation,
    domain: JSON.parse(proposed).domain,
    profile: hash(good),
    input: { ...packed.producer, alias: "probe" },
    scope,
    scratch: image,
    line,
  }
  assert.equal(proposed, packet(id))
  assert.notEqual(id.domain, data.domain)
  assert.deepEqual(data.input, id.input)
  assert.equal(guest("inspect"), null)
  const grant = join(state, "guest-scratch.json")
  const probe = () => guest("probe", worker, "1", "--scratch", grant)
  for (const bad of [
    { ...id, line: "other" },
    { ...id, scratch: { ...image, index: "sha256:" + hash("different") } },
  ]) {
    write(grant, packet(bad))
    assert.throws(probe, /differs from signed program/)
    assert.equal(
      JSON.parse(ctl(["stdio"], JSON.stringify({ Probe: { 0: { kind: "reserve", id: bad } } }))),
      "Conflict",
    )
    assert.equal(guest("inspect", id.domain), null)
  }
  write(grant, packet(id))
  const qualified = probe()
  assert.equal(qualified.digest, hash(hash(qualified.attempt) + "checked\n"))
  const route = guest("allow", id.domain, generation, "0", "--preparations", "1", "30")
  assert.deepEqual(route.guest.program, program)
  write(
    pipeline,
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.scratch_check("smoke","Disposable smoke",ci.imported("probe"),"${image.manifest}","${image.index}")
    plan.stages.push(ci.Stage { label:"Image", tasks:[task] })
}`,
  )
  const job = json("check", "--scratch", "probe", ...spec, "--guest", route.pin, "--enqueue").run
  rmSync(join(cwd, "layout"), { recursive: true })
  rmSync(pipeline)
  const jobFile = join(state, "guest-job.json")
  const proposal = cli("guest", "grant", job)
  assert.equal(JSON.parse(proposal).line, line)
  write(jobFile, proposal)
  const done = guest("probe", worker, "1", "--job", jobFile)
  assert.ok(done.accepted && done.retired)
  assert.equal(done.digest, hash(hash(done.attempt) + "checked\n"))
  assert.equal(cli("logs", done.attempt), "checked\n")
  assert.equal(json("status", job).conclusion, "succeeded")
  assert.deepEqual(guest("recover", worker, done.id.domain), done)
  // Both the manifest and initrd name the same wrong output. A guest
  // reporting the expected value without verifying real stdout would pass.
  json("workers", "withdraw", generation, "1", route.pin)
  write(pin, packet({ ...program, line: "other" }))
  const mismatch = cli("guest", "manifest", wrong, "2", at(-60), at(3600), "--program", pin)
  sign(mismatch, wrong)
  guest("install", worker, "1", wrong)
  const failed = { ...id, domain: randomUUID(), profile: hash(mismatch), line: "other" }
  write(grant, packet(failed))
  assert.throws(() => guest("probe", worker, "2", "--scratch", grant), /Guest reserved/)
  const observed = guest("inspect", failed.domain)
  assert.ok(observed.attempt && observed.retired && !observed.accepted && !observed.digest)
  assert.throws(() => guest("allow", failed.domain, generation, "2"), /retired scoped scratch/)
  ctl(["audit"])
  const archive = join(cwd, "archive")
  const checksum = ctl(["backup", archive]).trim()
  const restored = join(cwd, "restored")
  mkdirSync(restored, { mode: 0o700 })
  run(join(root, "danube-controller"), ["restore", archive, checksum], undefined, restored)
  env.DANUBE_STATE = restored
  assert.deepEqual(guest("inspect", done.id.domain), done)
  assert.equal(cli("logs", done.attempt), "checked\n")
  assert.throws(() => propose("--input", ...spec.slice(0, 3)), /current nonempty artifact/)
  console.log(
    "Passed: publisher-pinned 32 KiB scratch job, mismatched cold boot, exact grant, output, recovery and audit",
  )
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
