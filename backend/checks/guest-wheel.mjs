// One signed build profile with fresh boots for every attempt.
// Compare the wheel to an independent offline build of the synthetic module.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { checkGuestTiming, recoverResult, wheelMeasurement } from "./guest-result.mjs"
import { installWheel, wheelInput } from "./guest-wheel-profile.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-wheel-vm-"))
const state = join(home, "state")
const worker = join(home, "worker")
const project = join(home, "project")
const uv = join(process.env.DANUBE_NATIVE_DIR, "python/usr/local/bin/uv")
const modules = process.argv[2] === "--files"
const spec = wheelInput(modules)
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of [
  "DANUBE_BLOOD_DIR",
  "DANUBE_RUST_LIB",
  "DANUBE_WASMTIME_LIB",
  "DANUBE_NATIVE_DIR",
  "DANUBE_VM_PREFIX",
]) {
  if (process.env[name]) env[name] = process.env[name]
}
const call = (bin, args, input, cwd = home, encoding = "utf8") =>
  execFileSync(bin, args, { cwd, env, input, encoding, stdio: "pipe", timeout: 60000 })
const cli = (...args) => call(join(root, "danube"), args)
const json = (...args) => JSON.parse(cli(...args))
const guest = (...args) => json("guest", ...args)
const ctl = (...args) => call(join(root, "danube-controller"), args, undefined, env.DANUBE_STATE)
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")
const pipeline = join(home, "danube/pipelines/check.blood")
const plan = (task) =>
  writeFileSync(
    pipeline,
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ${task}
    plan.stages.push(ci.Stage { label:"Build", tasks:[task] })
}`,
  )
const download = (run) => call(join(root, "danube"), ["artifact", run, "build"], undefined, home, null)
try {
  mkdirSync(join(home, "danube/pipelines"), { recursive: true })
  mkdirSync(join(project, "src/app"), { recursive: true })
  copyFileSync(join(import.meta.dirname, "guest-wheel.toml"), join(project, "pyproject.toml"))
  spec.stage(project)
  plan(spec.capture("source", ["module.py"], "cat module.py"))
  call("/usr/bin/git", ["init", "-q"])
  call("/usr/bin/git", ["add", "danube"])
  call("/usr/bin/git", [
    "-c",
    "user.name=Tests",
    "-c",
    "user.email=tests@example.test",
    "commit",
    "-qm",
    "Build",
  ])
  const inputs = []
  for (const version of ["one", "two"]) {
    // Force the second response across multiple pipe reads.
    const comment =
      version === "one" ? "" : Array.from({ length: 125 }, (_, i) => hash(`line-${i}`)).join("")
    const module = `raise RuntimeError("building must not import this module")\nVERSION = "${version}"\n# ${comment}\n`
    writeFileSync(join(home, "module.py"), module)
    const run = json("check", "--input", "module.py", "--enqueue").run
    cli("supervise", "--once")
    const digest = hash(spec.bytes(module))
    assert.equal(json("status", run).jobs[0].artifact.digest, digest)
    writeFileSync(join(project, "src/app/__init__.py"), module)
    const out = join(home, version)
    mkdirSync(out)
    const name = call(uv, ["build-backend", "build-wheel", out], undefined, project).trim()
    assert.equal(name, "app-1.2.3-py3-none-any.whl")
    const expected = readFileSync(join(out, name))
    if (version === "two") assert.ok(expected.length > 4096)
    inputs.push({
      args: [run, "source", digest],
      expected,
      product: { digest: hash(expected), bytes: expected.length },
    })
  }
  assert.notDeepEqual(inputs[0].product, inputs[1].product)
  // A legal, incompressible input whose archive exceeds the transfer cap.
  const random = Buffer.from(Array.from({ length: 1024 }, (_, i) => hash(`block-${i}`)).join(""), "hex")
  const large = random.subarray(0, 32768 - (spec.bytes(random).length - random.length))
  const largeDigest = hash(spec.bytes(large))
  const pieces = large.toString("base64").match(/.{1,8192}/g)
  const files = pieces.map((_, i) => `part${i}`)
  for (const [i, name] of files.entries()) writeFileSync(join(home, name), pieces[i])
  plan(spec.capture("source", files, `cat ${files.join(" ")} | base64 -d`))
  const source = json("check", ...files.flatMap((f) => ["--input", f]), "--enqueue").run
  cli("supervise", "--once")
  assert.deepEqual(json("status", source).jobs[0].artifact, { digest: largeDigest, bytes: 32768 })
  writeFileSync(join(project, "src/app/__init__.py"), large)
  const largeName = call(uv, ["build-backend", "build-wheel", home], undefined, project).trim()
  assert.equal(largeName, "app-1.2.3-py3-none-any.whl")
  const oversized = readFileSync(join(home, largeName))
  assert.ok(oversized.length > 32768)
  for (const f of [...files, largeName]) rmSync(join(home, f))
  rmSync(project, { recursive: true })
  rmSync(join(home, "module.py"))
  delete env.DANUBE_NATIVE_DIR
  const { generation } = json("workers", "restrict")
  const profile = installWheel({
    home,
    state,
    worker,
    env,
    guest,
    source: process.argv[modules ? 3 : 2],
    files: modules,
  })
  const propose = (flag) => cli("guest", "propose", worker, "1", flag, ...inputs[0].args)
  assert.throws(() => propose("--sqlite"), /signed guest profile/)
  assert.throws(() => propose(modules ? "--wheel" : "--wheel-files"), /signed guest profile/)
  const path = join(state, spec.grant)
  writeFileSync(path, propose(spec.flag))
  assert.throws(() => guest("probe", worker, "1", "--input", path), /Unexpected guest grant/)
  const qualification = guest("probe", worker, "1", spec.flag, path)
  assert.ok(qualification.accepted && qualification.retired)
  assert.deepEqual(qualification.product, inputs[0].product)
  assert.ok(!existsSync(join(state, "objects/artifacts", qualification.product.digest)))
  const route = guest("allow", qualification.id.domain, generation, "0")
  assert.equal(route.guest.service, spec.service)
  const check = (args, ...flags) => json("check", "--import", "probe", ...args, ...flags)
  if (modules) {
    plan(spec.task.replace("helper.py", "other.py"))
    assert.throws(() => check(inputs[0].args, "--guest", route.pin, "--enqueue"))
    plan(wheelInput(false).task)
    assert.throws(() => check(inputs[0].args, "--guest", route.pin, "--enqueue"))
  }
  plan(spec.task)
  assert.throws(() => check(inputs[0].args, "--plan"), /approved --guest/)
  for (const input of inputs) {
    const options = ["--guest", route.pin]
    const preview = check(input.args, ...options, "--plan")
    input.run = check(input.args, ...options, "--enqueue", "--expect", preview.source).run
  }
  const enqueue = (args) => check(args, "--guest", route.pin, "--enqueue").run
  const cancelled = enqueue(inputs[0].args)
  const overflow = enqueue([source, "source", largeDigest])
  rmSync(pipeline)
  const boots = new Set([qualification.boot])
  for (const [i, { run, expected, product }] of inputs.entries()) {
    const grant = join(state, "guest-job.json")
    const job = guest("grant", run)
    assert.equal(job.service, spec.service)
    assert.deepEqual(job.input.members, spec.members)
    if (modules) {
      const altered = structuredClone(job)
      altered.domain = randomUUID()
      altered.input.members[2] = "other.py"
      writeFileSync(grant, JSON.stringify(altered) + "\n")
      assert.throws(() => guest("probe", worker, "1", "--job", grant), /refused guest offer|409/)
      assert.equal(guest("inspect", altered.domain), null)
    }
    writeFileSync(grant, JSON.stringify(job) + "\n")
    const status = () => json("status", run)
    const timings = () => json("timings", run)
    assert.equal(timings().guest, undefined)
    await recoverResult({
      root,
      home,
      state,
      worker,
      env,
      job,
      grant,
      guest,
      status,
      timings,
      delivered: i === 1,
    })
    inputs[i].timing = timings().guest
    assert.deepEqual(json("timings", run, "--estimates").guest, inputs[i].timing)
    const done = guest("inspect", job.domain)
    assert.ok(done.accepted && done.retired)
    assert.deepEqual(done.product, product)
    assert.equal(done.digest, wheelMeasurement(job, done.attempt, product))
    assert.deepEqual(status().jobs[0].artifact, product)
    assert.deepEqual(download(run), expected)
    boots.add(done.boot)
  }
  assert.equal(boots.size, 3)
  const grant = join(state, "guest-job.json")
  const job = guest("grant", cancelled)
  writeFileSync(grant, JSON.stringify(job) + "\n")
  const status = () => json("status", cancelled)
  const free = () => json("workers", "budget", route.pin).free
  const cancel = () => {
    cli("cancel", cancelled)
    assert.equal(free(), 0)
  }
  await recoverResult({
    root,
    home,
    state,
    worker,
    env,
    job,
    grant,
    guest,
    status,
    timings: () => json("timings", cancelled),
    delivered: false,
    cancel,
  })
  assert.deepEqual(guest("inspect", job.domain).product, inputs[0].product)
  assert.ok(!status().jobs[0].artifact)
  assert.throws(() => download(cancelled), /No accepted artifact/)
  assert.equal(free(), 1)
  const tooBig = guest("grant", overflow)
  writeFileSync(grant, JSON.stringify(tooBig) + "\n")
  assert.throws(() => guest("probe", worker, "1", "--job", grant), /Guest reserved/)
  const rejected = guest("inspect", tooBig.domain)
  assert.ok(rejected.attempt && rejected.retired && !rejected.accepted && !rejected.product)
  checkGuestTiming(json("timings", overflow), rejected)
  assert.equal(json("status", overflow).conclusion, "failed")
  assert.ok(!existsSync(join(state, "objects/artifacts", hash(oversized))))
  assert.equal(free(), 1)
  ctl("audit")
  const first = inputs[0]
  // Keep the correct bytes, command, report, measurement and checksum.
  // A signature for another boot cannot establish this product's origin.
  const db = new DatabaseSync(join(state, "danube.db"))
  try {
    const records = db.prepare("SELECT domain,body FROM guest_probes WHERE held=0 ORDER BY seq").all()
    const builds = records.filter((r) => {
      const { offer } = JSON.parse(r.body)
      return offer.id.work && offer.product
    })
    assert.equal(builds.length, 3)
    assert.equal(JSON.parse(builds[0].body).offer.id.work.run, first.run)
    assert.equal(records[0].domain, qualification.id.domain)
    const update = db.prepare("UPDATE guest_probes SET body=?,checksum=? WHERE domain=?")
    for (const original of [builds[0], records[0]]) {
      for (const field of ["readiness", "result", "retirement", "usage"]) {
        const record = JSON.parse(original.body)
        if (field === "usage") record.offer.usage.cpu_us += 1
        else record[field] = JSON.parse(builds[1].body)[field]
        const replace = (body) => update.run(body, hash(body), original.domain)
        replace(JSON.stringify(record))
        try {
          assert.throws(() => json("timings", first.run), /Database error/)
          assert.throws(() => download(first.run), /Database error/)
          assert.throws(() => ctl("audit"), /Database error/)
        } finally {
          replace(original.body)
        }
      }
    }
    assert.deepEqual(download(first.run), first.expected)
  } finally {
    db.close()
  }
  assert.throws(
    () => cli("candidate", "create", "--import", "dist", first.run, "build", first.product.digest),
    /restricted to operator export/,
  )
  const stored = join(state, "objects/artifacts", first.product.digest)
  writeFileSync(stored, first.expected.subarray(1))
  assert.throws(() => ctl("audit"), /Invalid stored artifact/)
  assert.throws(() => download(first.run), /digest mismatch/)
  writeFileSync(stored, first.expected)
  const archive = join(home, "archive")
  const [producer, jobName, inputDigest] = first.args
  ctl("retention", producer, jobName, "expire", inputDigest, "0", "test")
  const inputPlan = JSON.parse(ctl("prune", inputDigest))
  ctl("prune", inputDigest, "--expect", inputPlan.generation)
  assert.ok(!existsSync(join(state, "objects/artifacts", inputDigest)))
  assert.deepEqual(download(first.run), first.expected)
  const digest = ctl("backup", archive).trim()
  const change = (action, rev) =>
    ctl("retention", first.run, "build", action, first.product.digest, rev, "test")
  change("hold", "0")
  assert.throws(() => change("expire", "1"), /held/)
  change("release", "1")
  change("expire", "2")
  assert.throws(() => download(first.run), /expired/)
  const prune = JSON.parse(ctl("prune", first.product.digest))
  ctl("prune", first.product.digest, "--expect", prune.generation)
  assert.ok(!existsSync(stored))
  ctl("audit")
  env.DANUBE_STATE = join(home, "restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  ctl("restore", archive, digest)
  ctl("audit")
  for (const { run, expected, timing } of inputs) {
    assert.deepEqual(download(run), expected)
    assert.deepEqual(json("timings", run).guest, timing)
  }
  console.log(
    JSON.stringify({
      exercise: modules ? "guest-wheel-files" : "guest-wheel",
      initrd: profile.initrd,
      builds: inputs.map(({ run, product, timing }) => ({ run, product, timing })),
    }),
  )
  console.log(
    "Passed: disposable uv builds, signed recovery before and after commit, cancellation, overflow, pruning and restore",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
