// Exercise the actual Blood evaluator. Tiny synthetic Wasm modules cover
// failure modes the reviewed Blood adapter will never deliberately emit.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
const cwd = mkdtempSync(join(tmpdir(), "danube-wasm-"))
const lib = process.env.DANUBE_WASMTIME_LIB
assert.ok(lib?.startsWith("/"), "Set DANUBE_WASMTIME_LIB to the Wasmtime 51.0.2 lib directory")
function isolated() {
  const observer = join(cwd, "observer")
  const module = join(cwd, "module")
  const compiler = process.env.DANUBE_BLOOD_DIR ? join(process.env.DANUBE_BLOOD_DIR, "blood") : "blood"
  execFileSync(compiler, ["build", "observer.main", "-o", observer], { cwd: root })
  const env = {
    PATH: "/usr/bin",
    HOME: cwd,
    TMPDIR: cwd,
    PRIVATE: "test",
    RAYON_NUM_THREADS: "128",
    MALLOC_ARENA_MAX: "64",
    DANUBE_EVALUATOR: observer,
    DANUBE_WASMTIME_LIB: lib,
    DANUBE_PIPELINE: module,
    DANUBE_STATE: join(cwd, "state"),
  }
  const refuse = (message) => {
    const result = spawnSync(join(root, "danube"), ["check", "--plan"], {
      input: "caller data",
      env,
      cwd,
      timeout: 10000,
      encoding: "utf8",
    })
    assert.equal(result.status, 2, result.stderr)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, message)
    assert.deepEqual(readdirSync(cwd).sort(), ["module", "observer"])
  }
  writeFileSync(module, "probe")
  refuse(/Verified isolated evaluator inventory/)
  env.DANUBE_EVALUATOR = join(root, "danube-evaluate")
  refuse(/Invalid Wasm module/)
  writeFileSync(module, fixture({ imported: true }))
  refuse(/import nothing/)
  writeFileSync(module, fixture({ pages: 65 }))
  refuse(/resource limits/)
  writeFileSync(module, Buffer.alloc(1048577))
  refuse(/limit 1 MiB/)
  rmSync(module)
  symlinkSync(join(root, "check.wasm"), module)
  refuse(/Cannot read Wasm/)
}
function evaluate(path, refusal, digest, answers, reason) {
  const args = digest ? [path, "--replay", digest] : [path]
  const invoke = (settings) =>
    spawnSync(join(root, "danube-evaluate"), args, {
      cwd,
      input: JSON.stringify(answers),
      env: { LD_LIBRARY_PATH: lib, ...settings },
      encoding: "utf8",
      timeout: 5000,
    })
  const p = invoke({})
  const concurrent = invoke({ RAYON_NUM_THREADS: "4", MALLOC_ARENA_MAX: "2" })
  if (p.error) throw p.error
  if (concurrent.error) throw concurrent.error
  for (const key of ["status", "signal", "stdout", "stderr"]) assert.equal(concurrent[key], p[key], key)
  assert.equal(p.status, refusal ? 1 : 0, `${p.signal ?? ""} ${p.stderr}`)
  if (!refusal) return JSON.parse(p.stdout)
  if (reason) {
    assert.deepEqual(JSON.parse(p.stdout), {
      module: digest,
      observations: createHash("sha256").update(JSON.stringify(answers)).digest("hex"),
      reason,
    })
  } else assert.equal(p.stdout, "")
  assert.match(p.stderr, refusal)
}

// All section sizes, vector lengths and function indices fit one byte.
const bytes = (s) => [...Buffer.from(s)]
const vec = (data) => [data.length, ...data]
const name = (s) => vec(bytes(s))
const section = (id, data) => [id, ...vec(data)]
const body = (ops) => vec([0, ...ops, 0x0b])
function fixture({ pages = 1, imported = false, alloc = [0x41, 1], plan = [0x41, 2] }) {
  const index = Number(imported)
  const binary = Buffer.from([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(1, [2, 0x60, 0, 0, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
    ...(imported ? section(2, [1, ...name("env"), ...name("external"), 0, 0]) : []),
    ...section(3, [3, 0, 1, 1]),
    ...section(5, [1, 0, pages]),
    ...section(7, [
      4,
      ...name("memory"),
      2,
      0,
      ...name("__wasm_call_ctors"),
      0,
      index,
      ...name("blood_alloc"),
      0,
      index + 1,
      ...name("danube_plan"),
      0,
      index + 2,
    ]),
    ...section(10, [3, ...body([]), ...body(alloc), ...body(plan)]),
  ])
  assert.ok(WebAssembly.validate(binary))
  return binary
}

try {
  isolated()
  const path = join(root, "check.wasm")
  const binary = readFileSync(path)
  const module = new WebAssembly.Module(binary)
  assert.deepEqual(WebAssembly.Module.imports(module), [])
  const first = evaluate(path)
  assert.equal(first.module, createHash("sha256").update(binary).digest("hex"))
  assert.deepEqual(first, evaluate(path))
  assert.deepEqual(first.plan.stages[1].tasks[0].dependencies, ["api", "web"])
  const bad = join(cwd, "bad.wasm")
  for (const [data, reason] of [
    [Buffer.from("not wasm"), /Invalid Wasm/],
    [Buffer.alloc(1048577), /limit 1 MiB/],
    [fixture({ imported: true }), /import nothing/],
    [fixture({ pages: 65 }), /resource limits/],
    [fixture({ plan: [0x00] }), /trapped/],
    [fixture({ plan: [0x03, 0x40, 0x0c, 0, 0x0b, 0x41, 1] }), /exhausted/],
    [fixture({ plan: [0x41, 0x7f] }), /plan length/],
    [fixture({ alloc: [0x41, 0x7f] }), /plan address/],
    [fixture({}), /Invalid plan JSON/],
  ]) {
    writeFileSync(bad, data)
    evaluate(bad, reason)
  }
  const guest = join(root, "fanout.wasm")
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(guest))), [])
  const start = evaluate(guest)
  assert.equal(start.plan.waiting, "discover")
  assert.equal(start.plan.messages.length, 1)
  const answer = { job: "discover", stdout: "web\napi\n" }
  const second = evaluate(guest, null, start.module, [answer])
  assert.equal(second.plan.waiting, "check-web")
  assert.deepEqual(second.plan.stages[0], start.plan.stages[0])
  assert.deepEqual(second.plan.messages[0], start.plan.messages[0])
  assert.deepEqual(second.plan.messages[1].fields, [{ name: "count", value: "2" }])
  const done = [answer, { job: "check-web", stdout: "web" }]
  const final = evaluate(guest, null, start.module, done)
  assert.deepEqual(final, evaluate(guest, null, start.module, done))
  assert.deepEqual(final.plan.reads, ["discover", "check-web"])
  assert.deepEqual(final.plan.messages.slice(0, 2), second.plan.messages)
  assert.deepEqual(final.plan.messages[2].fields, [{ name: "first", value: "web" }])
  assert.deepEqual(final.plan.stages.slice(0, 2), second.plan.stages)
  assert.equal(final.plan.waiting, undefined)
  evaluate(guest, /changed during replay/, first.module, done)
  evaluate(guest, /Invalid answer count/, start.module, [])
  evaluate(guest, /trial parameters/, start.module, { parameters: "[]", answers: [] })
  evaluate(guest, /trial parameters/, start.module, { parameters: "{}", answers: [], other: false })
  evaluate(guest, /trial parameters/, start.module, { parameters: "{}", answers: [] }, "invalid_proposal")
  evaluate(guest, /trial parameters/, start.module, { parameters: "{}", answers: done }, "invalid_proposal")
  evaluate(guest, /Invalid answer/, start.module, [{ job: "discover", stdout: "a".repeat(2049) }])
  evaluate(guest, /plan length/, start.module, done.toReversed(), "invalid_proposal")
  evaluate(
    guest,
    /divergent replay/,
    start.module,
    [...done, { job: "check-api", stdout: "api" }],
    "invalid_proposal",
  )
  evaluate(
    guest,
    /Invalid graph/,
    start.module,
    [{ job: "discover", stdout: "web\nweb\n" }],
    "invalid_proposal",
  )
  const overlap = fixture({ pages: 2 })
  writeFileSync(bad, overlap)
  evaluate(bad, /overlapping/, createHash("sha256").update(overlap).digest("hex"), done)
  console.log(
    "Passed: isolated evaluator inventory, serial and parallel compilation parity, import-free Blood guests, ordered replay and deterministic fan-out",
  )
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
