import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as inventory from "./native.mjs"

// A tiny static Linux AMD64 fixture. No shell or dynamic linker. Confirm
// the OCI user and the absence of the ordinary Alpine runtime, then print.
const program = `
  .global _start
  .text
_start:
  mov $102, %eax
  syscall
  cmp $65534, %eax
  jne failed
  mov $104, %eax
  syscall
  cmp $65534, %eax
  jne failed
  mov $21, %eax
  lea shell(%rip), %rdi
  xor %esi, %esi
  syscall
  cmp $-2, %rax
  jne failed
  mov $1, %eax
  mov $1, %edi
  lea message(%rip), %rsi
  mov $8, %edx
  syscall
  xor %edi, %edi
  jmp finish
failed:
  mov $9, %edi
finish:
  mov $60, %eax
  syscall
shell: .asciz "/bin/sh"
message: .ascii "scratch\\n"
`
const sha = (data) => createHash("sha256").update(data).digest("hex")

export function executable(cwd, variant = "ok") {
  const fixture = {
    ok: program,
    checked: program.replace("scratch\\n", "checked\\n"),
    noisy: program.replace("mov $8, %edx", "mov $2049, %edx").concat("  .fill 2041,1,65\n"),
    timeout: program.replace("xor %edi, %edi", "mov $34, %eax\n  syscall"),
  }[variant]
  execFileSync("/usr/bin/as", ["-o", "app.o"], { cwd, input: fixture })
  execFileSync("/usr/bin/ld", ["-static", "-s", "-z", "noseparate-code", "-o", "app", "app.o"], { cwd })
  const app = readFileSync(join(cwd, "app"))
  assert.ok(app.length < 6144)
  for (const name of ["app", "app.o"]) rmSync(join(cwd, name))
  return app
}

export function smoke(cwd, cli, native, detailed = false, consumer = {}, variant = "ok") {
  const builder = join(cwd, "builder")
  const pipeline = (name, body) =>
    writeFileSync(
      join(cwd, `danube/pipelines/${name}.blood`),
      `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ${body}
    plan.stages.push(ci.Stage { label:"Image", tasks:[task] })
}`,
    )
  mkdirSync(builder, { mode: 0o700 })
  for (const dir of ["scratch", "attempts"]) mkdirSync(join(builder, dir), { mode: 0o700 })
  for (const file of ["bpack", "bpack.sha256"]) copyFileSync(join(native, file), join(builder, file))
  const bulk = variant === "bulk"
  const app = executable(cwd, bulk ? "ok" : variant)
  const payload = bulk ? Buffer.alloc(32 * 1024 * 1024) : app
  if (bulk) {
    app.copy(payload)
    payload[payload.length - 1] = 90
  }
  writeFileSync(join(cwd, "app.txt"), app.toString("base64"))
  pipeline(
    "binary",
    `ci.Task { id:"build", label:"Fixture", files:["app.txt"], artifact:"app",
    script:r#"base64 -d app.txt > "$DANUBE_ARTIFACT"${
      bulk ? `\nhead -c ${payload.length - app.length - 1} /dev/zero >> "$DANUBE_ARTIFACT"\nprintf Z >> "$DANUBE_ARTIFACT"` : ""
    }"# }`,
  )
  const enqueue = (args, env = {}) => JSON.parse(cli([...args, "--enqueue"], 0, env).stdout).run
  const status = (run) => JSON.parse(cli(["status", run]).stdout)
  const origin = enqueue(["check", "--pipeline", "binary", "--input", "app.txt"])
  cli(["supervise", "--once"])
  assert.deepEqual(status(origin).jobs[0].artifact, { digest: sha(payload), bytes: payload.length })
  const spec = [origin, "build", sha(payload)]
  const packed = JSON.parse(cli(["pack", ...spec, "layout"], 0, { DANUBE_NATIVE_DIR: builder }).stdout)
  rmSync(builder, { recursive: true })
  rmSync(join(cwd, "app.txt"))
  const { manifest, index } = packed
  if (bulk) {
    const verify = ["verify-image", ...spec, "layout"]
    assert.deepEqual(JSON.parse(cli(verify).stdout), packed)
    assert.match(cli([...verify, "--guest-line", "scratch"], 2).stderr, /Guest program input exceeds/)
    const layer = readFileSync(join(cwd, "layout/blobs/sha256", packed.layer.slice(7)))
    assert.equal(layer.length, payload.length + 1536)
    assert.deepEqual(layer.subarray(512, 512 + payload.length), payload)
    assert.equal(`sha256:${sha(layer)}`, packed.layer)
  }
  assert.equal(index, `sha256:${sha(readFileSync(join(cwd, "layout/index.json")))}`)
  const define = (m, i) =>
    pipeline("smoke", `ci.scratch_check("probe","Probe",ci.imported("binary"),"${m}","${i}")`)
  const use = ["check", "--pipeline", "smoke"]
  const args = [...use, "--scratch", "binary", ...spec, "layout"]
  if (detailed) {
    define(index, manifest)
    assert.match(cli(args, 2, consumer).stderr, /pin mismatch/)
    define(manifest, index)
    assert.match(cli([...use, "--import", "binary", ...spec], 2, consumer).stderr, /--scratch/)
    const blob = join(cwd, "layout/blobs/sha256", packed.layer.slice(7))
    const original = readFileSync(blob)
    writeFileSync(blob, Buffer.alloc(original.length))
    assert.match(cli(args, 2, consumer).stderr, /digest mismatch|differs/)
    writeFileSync(blob, original)
  }
  let run
  if (bulk) {
    // Neither a project definition nor the ambient Wasm module may
    // override the fixed command. The only input grant is the executable.
    pipeline("smoke", "this is not valid Blood")
    const isolated = { ...consumer, DANUBE_PIPELINE: "/nonexistent.wasm" }
    const command = ["smoke", "binary", ...spec, "layout"]
    assert.match(cli(command, 2, isolated).stderr, /Usage/)
    assert.match(cli([...command, "--plan", "--input", "extra"], 2, isolated).stderr, /Usage/)
    const plan = JSON.parse(cli([...command, "--plan"], 0, isolated).stdout)
    assert.deepEqual(plan.images, [{ manifest, index }])
    assert.deepEqual(plan.imports, [{ ...packed.producer, alias: "binary" }])
    assert.deepEqual(plan.choices.map((choice) => choice.job), ["probe"])
    const confirm = [...command, "--expect", plan.source]
    assert.match(cli(confirm.with(1, "other"), 2, isolated).stderr, /differs from preview/)
    if (consumer.DANUBE_NATIVE_DIR)
      assert.match(cli(confirm, 2, { ...isolated, DANUBE_LOCAL_BUDGET: "build" }).stderr, /worker input budget/)
    const submit = [...confirm, "--enqueue", "--key", "smoke-once"]
    run = JSON.parse(cli(submit, 0, isolated).stdout).run
    assert.equal(JSON.parse(cli(submit, 0, isolated).stdout).run, run)
  } else {
    define(manifest, index)
    const plan = JSON.parse(cli([...args, "--plan"], 0, consumer).stdout)
    assert.deepEqual(plan.images, [{ manifest, index }])
    run = enqueue([...args, "--expect", plan.source], consumer)
  }
  rmSync(join(cwd, "layout"), { recursive: true })
  rmSync(join(cwd, "danube/pipelines/smoke.blood"))
  if (variant === "timeout") return run
  cli(["supervise", "--once"], 0, consumer)
  const result = status(run)
  const job = result.jobs[0]
  assert.deepEqual(job.scratch, { manifest, index })
  if (variant === "noisy") {
    assert.equal(result.conclusion, "failed")
    assert.equal(job.exit_code, 125)
    assert.equal(cli(["logs", job.attempt]).stdout.trim(), "Scratch output exceeded 2048 bytes")
    return job
  }
  const logs = cli(["logs", job.attempt]).stdout.trim()
  assert.equal(result.conclusion, "succeeded", JSON.stringify({ job, logs }))
  assert.equal(logs, "scratch")
  assert.equal(job.memory, "no_kill")
  assert.equal(job.artifact, undefined)
  if (bulk) console.log({ origin, run, attempt: job.attempt, bytes: payload.length, manifest })
  if (detailed) {
    const again = enqueue(["rerun", run], consumer)
    cli(["supervise", "--once"], 0, consumer)
    const rerun = status(again)
    assert.equal(rerun.parent, run)
    assert.equal(rerun.conclusion, "succeeded")
    assert.deepEqual(rerun.jobs[0].scratch, job.scratch)
    assert.notEqual(rerun.jobs[0].attempt, job.attempt)
  }
  return job
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(import.meta.dirname, "..")
  const cwd = mkdtempSync(join(tmpdir(), "danube-image-"))
  const env = {
    PATH: "/usr/bin",
    TMPDIR: cwd,
    HOME: cwd,
    DANUBE_STATE: join(cwd, "state"),
    DANUBE_BACKEND: root,
    DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  }
  for (const key of ["DANUBE_NATIVE_DIR", "DANUBE_BLOOD_DIR", "DANUBE_WASMTIME_LIB", "DANUBE_RUST_LIB"])
    env[key] = process.env[key]
  const cli = (args, code = 0, extra = {}) => {
    const p = spawnSync(join(root, "danube"), args, {
      cwd,
      env: { ...env, ...extra },
      timeout: 60000,
      encoding: "utf8",
    })
    if (p.error) throw p.error
    assert.equal(p.status, code, `${args.join(" ")}: ${p.stderr}`)
    return p
  }
  try {
    mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
    execFileSync("/usr/bin/git", ["init", "-q"], { cwd, env })
    const runtime = process.env.DANUBE_TEST_CONSUMER ?? env.DANUBE_NATIVE_DIR
    if (process.argv.includes("--bulk")) {
      env.DANUBE_LOCAL_BUDGET = "bulk-build"
      smoke(cwd, cli, env.DANUBE_NATIVE_DIR, true, { DANUBE_NATIVE_DIR: runtime }, "bulk")
      delete env.DANUBE_LOCAL_BUDGET
    }
    smoke(cwd, cli, env.DANUBE_NATIVE_DIR, true, { DANUBE_NATIVE_DIR: runtime })
    smoke(cwd, cli, env.DANUBE_NATIVE_DIR, false, { DANUBE_NATIVE_DIR: runtime }, "noisy")
    const run = smoke(cwd, cli, env.DANUBE_NATIVE_DIR, false, {}, "timeout")
    const driver = spawn(join(root, "danube"), ["supervise", "--once"], { cwd, env })
    const exit = once(driver, "exit")
    try {
      const id = await inventory.wait(() => inventory.byRun(run).find(inventory.started))
      const { attempt } = inventory.request(id).assignment
      driver.kill("SIGKILL")
      await exit
      // The assignment is already bound. Recovery can verify the exact
      // request on the original worker even with a missing imported ELF.
      const { imports, source } = JSON.parse(cli(["status", run]).stdout)
      const snapshot = join(env.DANUBE_STATE, "objects", source)
      const capture = readFileSync(snapshot)
      rmSync(snapshot)
      const product = join(env.DANUBE_STATE, "objects/artifacts", imports[0].artifact.digest)
      const bytes = readFileSync(product)
      rmSync(product)
      assert.equal(JSON.parse(cli(["queue"]).stdout).ready.find((row) => row.run === run).state, "bound")
      const start = Date.now()
      await inventory.wait(() => inventory.state(id) === "exited")
      assert.ok(Date.now() - start < 20000)
      const path = join(env.DANUBE_NATIVE_DIR, "attempts", id)
      const raw = readFileSync(join(path, "result"))
      const launch = readFileSync(join(path, "consumed"), "utf8")
      const { record } = JSON.parse(raw)
      assert.equal(record.code, 125)
      assert.match(record.stderr, /timed out/)
      for (const scratch of [undefined, { ...record.scratch, index: `sha256:${"0".repeat(64)}` }]) {
        const altered = { ...record, scratch }
        writeFileSync(
          join(path, "result"),
          JSON.stringify({
            record: altered,
            digest: sha(`${launch}:${JSON.stringify(altered)}`),
          }),
        )
        assert.match(cli(["supervise", "--once"], 2).stderr, /image mismatch/)
      }
      writeFileSync(join(path, "result"), raw)
      const journal = join(env.DANUBE_STATE, "locks", `cleanup-${attempt}`)
      const intent = readFileSync(journal)
      rmSync(journal)
      assert.match(cli(["supervise", "--once"], 2).stderr, /Missing bound attempt journal/)
      writeFileSync(journal, JSON.stringify({ ...JSON.parse(intent), request: "0".repeat(64) }))
      assert.match(cli(["supervise", "--once"], 2).stderr, /assignment mismatch/)
      writeFileSync(journal, intent)
      assert.match(cli(["supervise", "--once"]).stderr, /Collection only:/)
      writeFileSync(snapshot, capture, { mode: 0o600 })
      writeFileSync(product, bytes, { mode: 0o600 })
      const result = JSON.parse(cli(["status", run]).stdout)
      assert.equal(result.conclusion, "failed")
      assert.equal(result.jobs[0].attempt, attempt)
      assert.deepEqual(result.jobs[0].scratch, record.scratch)
      assert.deepEqual(inventory.byRun(run), [])
    } finally {
      if (driver.exitCode === null && driver.signalCode === null) driver.kill("SIGKILL")
      await exit
      inventory.erase(...inventory.byRun(run))
    }
    execFileSync(join(root, "danube-controller"), ["audit"], { cwd: env.DANUBE_STATE, env })
    console.log(
      "Passed: isolated bpack, scratch pins, custody, removed builder and layout, native execution, output bounds, timeout, lost driver, changed evidence, rerun and audit",
    )
  } finally {
    rmSync(cwd, { force: true, recursive: true })
  }
}
