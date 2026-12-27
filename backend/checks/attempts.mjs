import * as native from "./native.mjs"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Drive isolated forced-command processes with no driver, checkout or
// controller. Reconstruct the on-disk boundaries on either side of calls
// to the dedicated development runtime.
const bin = join(process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, ".."), "danube")
const runtime = process.env.DANUBE_NATIVE_DIR
assert.ok(runtime?.startsWith("/"))
const dir = mkdtempSync(join(tmpdir(), "danube-journal-"))
const env = { HOME: dir, PATH: "/usr/bin" }
let enrollmentDir = dir
const admin = (...args) =>
  JSON.parse(execFileSync(bin, ["worker-admin", enrollmentDir, ...args], { env, cwd: dir }))
const hash = (s) => createHash("sha256").update(s).digest("hex")
let worker
try {
  const init = admin("init", runtime, "--slots", "1")
  worker = init.id
  const call = (op, code = 0, version = 6) => {
    const input = JSON.stringify({ version, worker, image: init.image, op })
    const p = spawnSync(bin, ["worker", runtime, enrollmentDir], {
      cwd: dir,
      env: { ...env, SSH_ORIGINAL_COMMAND: `danube-worker-v${version}` },
      input,
      encoding: "utf8",
      timeout: 35000,
    })
    assert.equal(p.status, code, `${input.slice(0, 512)}: ${p.stderr}`)
    if (code) {
      assert.equal(p.stdout, "")
      return
    }
    const reply = JSON.parse(p.stdout)
    assert.equal(reply.request, hash(input))
    return reply.answer
  }
  const run = randomUUID()
  const attempt = randomUUID()
  const source = hash(run)
  const a = {
    job: "check",
    attempt,
    name: `danube-${run}-${attempt}`,
    script: "printf 'unique-check-message'",
    args: [""],
    recover: false,
    source,
    container: "",
    files: [],
    exporting: false,
  }
  const prepare = (patch = {}, code = 0) =>
    call({ Prepare: { run, assignment: { ...a, ...patch } } }, code)?.Prepared["0"]
  const close = (bound, request = "", code = 0) => call({ CloseUnbound: { bound, request } }, code)
  const record = () => admin("attempt", attempt)
  const path = join(dir, `attempt-${attempt}.json`)
  const persist = (r) => writeFileSync(path, JSON.stringify({ record: r, digest: hash(JSON.stringify(r)) }))
  prepare({ budget: "build" }, 2)
  prepare({ files: ["input", `@${hash("file")}`] }, 2)
  const block = Buffer.alloc(524288, 0xab)
  const other = Buffer.alloc(524288, 0xef)
  const parts = [block.toString("base64"), other.toString("base64")]
  const files = ["a", `@${hash(block)}`, "inline", "AA==", "b", `@${hash(other)}`]
  call({ Prepare: { run, assignment: { ...a, files }, products: parts } }, 2)
  assert.equal(admin("status").held, undefined)
  const first = prepare()
  assert.deepEqual(admin("status").held, [attempt])
  assert.match(first, /^[0-9a-f]{64}$/)
  const prepared = record()
  assert.equal(prepared.phase, "prepared")
  assert.equal(prepared.worker, worker)
  assert.equal(prepared.bound.container, first)
  assert.ok(!readFileSync(path, "utf8").includes("unique-check-message"))
  assert.equal(hash(JSON.stringify(native.request(first).assignment)), prepared.request)
  const time = (ms) => new Date(ms).toISOString().replace(/\.?0+Z$/, "Z")
  const launch = ({ run, attempt, container }) => ({
    run,
    attempt,
    container,
    revision: 3,
    issued: time(Date.now() - 100),
  })
  const start = (bound, code = 0, changes = {}) =>
    call({ Start: { bound, lease: { ...launch(bound), ...changes } } }, code)
  const lost = { ...prepared, phase: "preparing", bound: { ...prepared.bound, container: "" } }
  persist(lost)
  prepare({}, 2)
  prepare({ recover: true, script: "echo changed" }, 2)
  assert.equal(prepare({ recover: true }), first)
  assert.deepEqual(record(), prepared)
  assert.equal(prepare({ recover: true }), first)
  start({ ...prepared.bound, source: hash("wrong") }, 2)
  // The worker checks the enrollment against the original preparation
  // before spending the launch, even if its identity and slots still match.
  const enrollment = join(dir, "enrollment.json")
  const original = readFileSync(enrollment)
  try {
    writeFileSync(enrollment, JSON.stringify({ ...JSON.parse(original), budget: "build" }))
    start(prepared.bound, 2)
    assert.deepEqual(record(), prepared)
    assert.equal(native.state(first), "created")
  } finally {
    writeFileSync(enrollment, original)
  }
  // The ID binds all execution inputs. Even a well-formed replacement
  // must be refused without consuming the launch.
  for (const change of [
    { script: "false" },
    { args: ["different"] },
    { exporting: true },
    { files: ["other", "YQ=="] },
  ]) {
    const restore = native.alter(first, (s) => ({ ...s, assignment: { ...s.assignment, ...change } }))
    try {
      start(prepared.bound, 2)
      assert.deepEqual(record(), prepared)
      assert.equal(native.state(first), "created")
    } finally {
      restore()
    }
  }
  call({ Discard: { 0: prepared.bound } })
  assert.equal(record().phase, "discarded")
  assert.deepEqual(admin("status"), init)
  assert.deepEqual(native.byWorker(worker), [])
  prepare({ recover: true, exporting: true }, 2)
  const second = prepare({ recover: true })
  assert.notEqual(first, second)
  const secondRecord = record()
  const b = secondRecord.bound
  start(prepared.bound, 2)
  call("Probe", 2, 5)
  assert.equal(call("Probe").Available[0].sample_ns, undefined)
  assert.ok(call("TimedProbe").Available[0].sample_ns > 0)
  call({ Start: { 0: b } }, 2)
  for (const changes of [
    { issued: time(Date.now() - 30000) },
    { issued: time(Date.now() + 60000) },
    { issued: "bad" },
    { attempt: "other" },
    { run: "other" },
    { container: first },
    { revision: 2 },
  ])
    start(b, 2, changes)
  assert.deepEqual(record(), secondRecord)
  assert.deepEqual(admin("status").held, [attempt])
  assert.equal(native.state(second), "created")
  // A crash after journaling start but before Casket even receives it
  // must still prohibit a repeat, even if Casket says "created".
  persist({ ...secondRecord, phase: "start_issued", start_issued: true })
  start(b, 2)
  prepare({ recover: true }, 2)
  call({ Discard: { 0: b } }, 2)
  assert.equal(native.state(second), "created")
  call({ Remove: { bound: b, prepared: true } })
  assert.equal(record().phase, "retired")
  call({ ConfirmUnstarted: { bound: b, request: secondRecord.request } }, 2)
  prepare({ recover: true }, 2)
  // New logical attempt. Lose the journal, corrupt it, and verify that
  // neither a label nor a controller-supplied ID can replace the record.
  const next = randomUUID()
  a.attempt = next
  a.name = `danube-${run}-${next}`
  const third = prepare()
  const live = admin("attempt", next)
  const nextPath = join(dir, `attempt-${next}.json`)
  const raw = readFileSync(nextPath, "utf8")
  rmSync(nextPath)
  call("Probe", 2)
  prepare({ recover: true }, 2)
  prepare({}, 2)
  start(live.bound, 2)
  writeFileSync(nextPath, raw.replace(live.request, hash("corrupt")))
  start(live.bound, 2)
  writeFileSync(nextPath, raw)
  const lease = launch(live.bound)
  start(live.bound, 0, lease)
  start(live.bound, 2)
  close(live.bound, live.request, 2)
  const collect = { bound: live.bound, exporting: false, testing: false }
  call({ Collect: { ...collect, testing: true } }, 2)
  call({ Collect: { ...collect, exporting: true } }, 2)
  assert.equal(call({ Collect: collect }).Completed.report.stdout, "unique-check-message")
  for (const name of ["result", "launch", "consumed"]) {
    const file = join(runtime, "attempts", third, name)
    const original = readFileSync(file, "utf8")
    writeFileSync(
      file,
      name === "result" ? original.replace("unique-check-message", "modified") : "changed",
    )
    call({ Collect: collect }, 2)
    call({ Remove: { bound: live.bound, prepared: false } }, 2)
    start(live.bound, 2)
    assert.deepEqual(admin("status").held, [next])
    writeFileSync(file, original)
  }
  const resultPath = join(runtime, "attempts", third, "result")
  const originalExit = readFileSync(resultPath)
  rmSync(resultPath)
  call({ Collect: collect }, 2)
  start(live.bound, 2)
  assert.deepEqual(admin("status").held, [next])
  writeFileSync(resultPath, originalExit)
  assert.equal(call({ Collect: collect }).Completed.report.stdout, "unique-check-message")
  const issued = admin("attempt", next)
  assert.deepEqual(issued.launch, lease)
  const locate = { Locate: { bound: live.bound, request: live.request } }
  native.erase(third)
  call(locate, 2)
  assert.equal(call("Probe").Available[0].free, 0)
  assert.deepEqual(admin("status").held, [next])
  const different = randomUUID()
  prepare({ attempt: different, name: `danube-${run}-${different}` }, 2)
  const draining = admin("drain", worker, "1")
  assert.deepEqual(draining.held, [next])
  assert.deepEqual(admin("enable", worker, "2").held, [next])
  const removing = { ...issued, phase: "removing" }
  writeFileSync(nextPath, JSON.stringify({ record: removing, digest: hash(JSON.stringify(removing)) }))
  assert.equal(call(locate), "Absent")
  assert.equal(admin("attempt", next).phase, "retired")
  assert.equal(call("Probe").Available[0].free, 1)
  assert.deepEqual(admin("status"), { ...init, revision: 3 })
  prepare({ recover: true }, 2)
  assert.equal(call(locate), "Absent")
  close(live.bound, live.request, 2)
  // Cancellation can reach the host before delivery, after an unacknowledged
  // create, or after a temporary discard. Each path closes permanently.
  for (const phase of ["undelivered", "preparing", "prepared", "discarded"]) {
    const attempt = randomUUID()
    const binding = { run, attempt, source, container: "" }
    const task = { attempt, name: `danube-${run}-${attempt}` }
    let request = ""
    if (phase !== "undelivered") {
      const container = prepare(task)
      const r = admin("attempt", attempt)
      request = r.request
      close(binding, hash("changed"), 2)
      assert.deepEqual(admin("status").held, [attempt])
      if (phase === "preparing") {
        r.phase = "preparing"
        r.bound.container = ""
        writeFileSync(
          join(dir, `attempt-${attempt}.json`),
          JSON.stringify({ record: r, digest: hash(JSON.stringify(r)) }),
        )
      } else if (phase === "discarded") {
        call({ Discard: { 0: r.bound } })
      } else {
        binding.container = container
      }
    }
    assert.equal(close(binding, request), "Ok")
    const closed = admin("attempt", attempt)
    assert.equal(closed.phase, "closed")
    assert.equal(closed.start_issued, false)
    assert.equal(close(binding, request), "Ok")
    close({ ...binding, source: hash("other") }, request, 2)
    prepare(task, 2)
    prepare({ ...task, recover: true }, 2)
    assert.deepEqual(admin("attempt", attempt), closed)
    assert.equal(call("Probe").Available[0].free, 1)
  }
  enrollmentDir = mkdtempSync(join(dir, "expanded-"))
  worker = admin("init", runtime, "--slots", "1", "--budget", "build-artifacts").id
  const staged = { ...a, files }
  const product = (products, code = 2, assignment = staged) =>
    call({ Prepare: { run, assignment, products } }, code)
  for (const bad of [
    [],
    parts.slice(1),
    parts.toReversed(),
    [parts[0], parts[0]],
    [...parts, "AA=="],
    ["?", parts[1]],
  ])
    product(bad)
  const over = Buffer.concat([other, Buffer.of(1)])
  product([parts[0], over.toString("base64")], 2, { ...staged, files: files.with(-1, `@${hash(over)}`) })
  assert.equal(admin("status").held, undefined)
  assert.deepEqual(native.byWorker(worker), [])
  const sandbox = product(parts, 0).Prepared[0]
  const attemptRecord = admin("attempt", staged.attempt)
  assert.equal(attemptRecord.bound.container, sandbox)
  assert.equal(product(parts, 0, { ...staged, recover: true }).Prepared[0], sandbox)
  product(parts.toReversed(), 2, { ...staged, recover: true })
  const pathFor = (file) => join(runtime, "attempts", sandbox, file)
  assert.deepEqual(readFileSync(pathFor("input0")), block)
  assert.deepEqual(readFileSync(pathFor("input2")), other)
  assert.equal(statSync(pathFor("input2")).mode & 0o777, 0o444)
  assert.ok(statSync(pathFor("request")).size < 4096)
  assert.deepEqual(native.request(sandbox).assignment.files, files)
  // Change an equal-size copy between preparation and launch. The scratch
  // check must prevent execution of the otherwise successful script.
  chmodSync(pathFor("input2"), 0o600)
  writeFileSync(pathFor("input2"), block)
  chmodSync(pathFor("input2"), 0o444)
  const bound = attemptRecord.bound
  start(bound)
  const report = call({ Collect: { bound, exporting: false, testing: false } }).Completed.report
  assert.equal(report.code, 125, JSON.stringify(report))
  assert.match(report.stderr, /Build input digest mismatch/)
  assert.equal(report.stdout, "")
  call({ Remove: { bound, prepared: false } })
  assert.equal(admin("status").held, undefined)
  assert.deepEqual(native.byWorker(worker), [])
  console.log(
    "Passed: journal and slot holds, missing containers, lost replies, unbound closure, launch and collection scope, 1 MiB product ordering, recovery, size and digest enforcement",
  )
} finally {
  if (worker) {
    native.erase(...native.byWorker(worker))
  }
  rmSync(dir, { recursive: true, force: true })
}
