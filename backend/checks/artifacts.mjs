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
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"

const root = resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const home = mkdtempSync(join(tmpdir(), "danube-artifacts-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
const env = {
  PATH: "/usr/bin",
  HOME: home,
  TMPDIR: home,
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
  })
const write = (name, data) => writeFileSync(join(cwd, name), data)
const cli = (args, code = 0, extra = {}) => {
  const proc = spawnSync(bin, args, { cwd, env: { ...env, ...extra }, timeout: 60000 })
  if (proc.error) throw proc.error
  assert.equal(proc.status, code, `${args.join(" ")}: ${proc.stderr}`)
  if (code === 2) assert.equal(proc.stdout.length, 0)
  return proc
}
const select = ["--pipeline", "package"]
const files = ["src/message.txt", "tools/pack.sh", "tests/expected.txt"]
const grants = files.flatMap((name) => ["--input", name])
const check = ["check", ...select, ...grants]
const status = (id) => JSON.parse(cli(["status", id]).stdout)
const runId = (proc) => /^Run: ([0-9a-f-]+)/m.exec(proc.stderr.toString())[1]
let worker
try {
  cpSync(join(root, "checks/repository"), cwd, { recursive: true })
  git("init", "-q")
  git("add", ".")
  git("commit", "-qm", "Initial")
  const message = "Literal: $(exit 11) $HOME `date` \t' \"\nπ\n"
  write(files[0], message)
  write(files[2], message)
  git("add", ".")
  write(files[0], "Working file\n")
  const index = readFileSync(join(cwd, ".git/index"))
  assert.match(cli(["check", ...select, "--plan"], 2).stderr.toString(), /not explicitly allowed/)
  const targeted = JSON.parse(cli(["run", "inspect", ...select, "--plan", ...grants.slice(0, 4)]).stdout)
  assert.deepEqual(
    targeted.choices.map((c) => c.reason),
    ["prerequisite", "skipped", "named"],
  )
  const staged = JSON.parse(cli([...check, "--plan", "--staged"]).stdout)
  assert.deepEqual(
    staged.choices.map((c) => c.reason),
    ["input", "input", "downstream"],
  )
  assert.match(cli(check, 2, { DANUBE_PORT: "1" }).stderr.toString(), /Missing local state/)
  assert.ok(!existsSync(state))

  worker = spawn(bin, [...check, "--retain", "--staged"], { cwd, env })
  const closed = once(worker, "close")
  const lines = createInterface({ input: worker.stderr })
  const next = async () => (await once(lines, "line", { signal: AbortSignal.timeout(60000) }))[0]
  const admission = await next()
  assert.match(admission, /^Run: /)
  const id = admission.slice(5)
  assert.equal(await next(), "pack: exit 0")
  worker.kill("SIGKILL")
  assert.deepEqual(await closed, [null, "SIGKILL"])
  const before = status(id)
  assert.equal(before.source, staged.source)
  const bytes = Buffer.concat([Buffer.from([0, 255]), Buffer.from(message)])
  const digest = createHash("sha256").update(bytes).digest("hex")
  assert.deepEqual(before.jobs[0].artifact, { digest, bytes: bytes.length })
  assert.equal(cli(["logs", before.jobs[0].attempt]).stdout.toString(), "packed\n")
  const path = join(state, "objects/artifacts", digest)
  assert.deepEqual(readFileSync(path), bytes)
  writeFileSync(path, "corrupt")
  assert.match(cli(["artifact", id, "pack"], 2).stderr.toString(), /digest mismatch/)
  assert.match(cli(["resume", id], 2).stderr.toString(), /digest mismatch/)
  assert.deepEqual(status(id), before)
  writeFileSync(path, bytes)
  const resumed = cli(["resume", id])
  assert.deepEqual(resumed.stdout.toString().trim().split("\n").sort(), ["inspected", "verified"])
  assert.deepEqual(cli(["artifact", id, "pack"]).stdout, bytes)
  // Packaging consumes only the accepted bytes. This binary fixture is
  // deliberately opaque: no component of the packer should execute it.
  const pack = ["pack", id, "pack", digest]
  const verify = ["verify-image", ...pack.slice(1), "image"]
  const image = join(cwd, "image")
  write("Dockerfile", "FROM scratch\nRUN false\n")
  cli(["pack", id, "pack", "0".repeat(64), "image"], 2)
  cli([...pack, "../image"], 2)
  assert.ok(!existsSync(image))
  const receipt = JSON.parse(cli([...pack, "image"]).stdout)
  assert.equal(receipt.producer.attempt, before.jobs[0].attempt)
  assert.equal(receipt.producer.artifact.digest, digest)
  assert.deepEqual(JSON.parse(cli(verify, 0, { DANUBE_NATIVE_DIR: undefined }).stdout), receipt)
  assert.deepEqual(JSON.parse(cli([...pack, "again"]).stdout), receipt)
  cli([...pack, "image"], 2)
  mkdirSync(join(cwd, "empty"))
  cli([...pack, "empty"], 2)
  assert.deepEqual(readdirSync(join(cwd, "empty")), [])
  symlinkSync("absent", join(cwd, "dangling"))
  cli([...pack, "dangling"], 2)
  assert.equal(readlinkSync(join(cwd, "dangling")), "absent")
  assert.ok(!existsSync(join(cwd, "absent")))
  for (const dir of [state, join(state, "objects"), env.DANUBE_NATIVE_DIR]) {
    const refused = spawnSync(bin, [...pack, "refused"], { cwd: dir, env })
    assert.equal(refused.status, 2)
    assert.match(refused.stderr.toString(), /outside Danube state/)
    assert.ok(!existsSync(join(dir, "refused")))
  }
  const builders = [1, 2].map(() => spawn(bin, [...pack, "race"], { cwd, env }))
  const built = await Promise.all(builders.map((p) => once(p, "close")))
  assert.deepEqual(built.map(([code]) => code).sort(), [0, 2])
  assert.deepEqual(JSON.parse(cli([...verify.slice(0, -1), "race"]).stdout), receipt)
  assert.equal(statSync(join(cwd, "race")).mode & 0o777, 0o700)
  assert.deepEqual(
    readdirSync(cwd).filter((name) => name.startsWith(".danube-image-")),
    [],
  )
  const blob = (key) => join(image, "blobs/sha256", receipt[key].slice(7))
  assert.deepEqual(execFileSync("tar", ["-xOf", blob("layer"), "app"]), bytes)
  if (process.env.DANUBE_ORAS) {
    const raw = execFileSync(process.env.DANUBE_ORAS, [
      "manifest",
      "fetch",
      "--oci-layout",
      `${image}:local`,
    ])
    assert.deepEqual(raw, readFileSync(blob("manifest")))
  }
  for (const file of [join(image, "index.json"), ...["layer", "manifest", "config"].map(blob)]) {
    const original = readFileSync(file)
    writeFileSync(file, Buffer.concat([original, Buffer.from(" ")]))
    cli(verify, 2)
    writeFileSync(file, original)
  }
  write("image/extra", "extra")
  cli(verify, 2)
  rmSync(join(image, "extra"))
  assert.deepEqual(JSON.parse(cli(verify).stdout), receipt)
  const save = ["artifact", id, "pack", "--out"]
  const output = join(cwd, "result.bin")
  for (const name of ["../out", "/tmp/bad", "src/out", ".env", "-option"]) cli([...save, name], 2)
  cli([...save, "result.bin", "--sha256", "0".repeat(64)], 2)
  assert.ok(!existsSync(output))
  symlinkSync("src/message.txt", output)
  cli([...save, "result.bin"], 2)
  rmSync(output)
  const exporters = [1, 2].map(() => spawn(bin, [...save, "result.bin", "--sha256", digest], { cwd, env }))
  const exits = await Promise.all(exporters.map((p) => once(p, "close")))
  assert.deepEqual(exits.map((e) => e[0]).sort(), [0, 2])
  assert.deepEqual(readFileSync(output), bytes)
  assert.equal(statSync(output).mode & 0o777, 0o600)
  writeFileSync(output, "developer edit")
  cli([...save, "result.bin"], 2)
  assert.equal(readFileSync(output, "utf8"), "developer edit")
  assert.deepEqual(readFileSync(path), bytes)
  assert.deepEqual(status(id).jobs[0], before.jobs[0])
  assert.equal(status(id).conclusion, "succeeded")
  cli(["artifact", id, "verify"], 2)
  assert.deepEqual(index, readFileSync(join(cwd, ".git/index")))
  assert.equal(readFileSync(join(cwd, files[0]), "utf8"), "Working file\n")
  const run = ["run", "pack", ...select, ...grants.slice(0, 4)]
  write(files[1], 'head -c 32768 /dev/zero > "$DANUBE_ARTIFACT"\n')
  const full = runId(cli(run))
  assert.deepEqual(cli(["artifact", full, "pack"]).stdout, Buffer.alloc(32768))
  const maximum = [full, "pack", status(full).jobs[0].artifact.digest, "maximum"]
  const maxReceipt = JSON.parse(cli(["pack", ...maximum]).stdout)
  assert.deepEqual(JSON.parse(cli(["verify-image", ...maximum]).stdout), maxReceipt)
  for (const script of [
    'head -c 32769 /dev/zero > "$DANUBE_ARTIFACT"',
    'ln -s /etc/passwd "$DANUBE_ARTIFACT"',
    "true",
  ]) {
    write(files[1], script)
    const failed = cli(check, 1)
    assert.match(failed.stderr.toString(), /Expected a regular artifact/)
    const summary = status(runId(failed))
    assert.equal(summary.jobs[0].artifact, undefined)
    assert.equal(summary.jobs[1].state, "blocked")
    assert.equal(summary.jobs[2].state, "blocked")
  }
  rmSync(join(cwd, "src"), { recursive: true })
  symlinkSync("tests", join(cwd, "src"))
  assert.match(cli([...run, "--plan"], 2).stderr.toString(), /real input directory/)
  assert.deepEqual(JSON.parse(cli([...check, "--plan", "--staged"]).stdout), staged)
  console.log(
    "Passed: nested Git inputs, workspace separation, binary custody, verified bpack image, corrupted transfer refusal, exact recovery, bounded outputs",
  )
} finally {
  if (worker && worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL")
  rmSync(home, { recursive: true, force: true })
}
