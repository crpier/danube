import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { userInfo } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { setImmediate } from "node:timers/promises"
import { byRun, erase } from "./native.mjs"
import { sshWorker } from "./ssh-worker.mjs"
import { upgradeEffects } from "./upgrade-effects.mjs"
import { memberGrants } from "./member-grants.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const ctl = join(root, "danube-controller")
const runtime = process.env.DANUBE_NATIVE_DIR
const source = readFileSync(join(import.meta.dirname, "file-set.blood"), "utf8")
const tree = readFileSync(join(import.meta.dirname, "tree-set.blood"), "utf8")
const home = mkdtempSync(join(userInfo().homedir, ".danube-files-"))
const state = join(home, "state")
const cwd = join(home, "repo")
const entry = join(cwd, "danube/pipelines/check.blood")
const hash = (data) => createHash("sha256").update(data).digest("hex")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  DANUBE_NATIVE_DIR: runtime,
  DANUBE_LOCAL_BUDGET: "build",
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB"])
  env[name] = process.env[name]
const runs = []
const cli = (...args) => execFileSync(bin, args, { env, cwd, timeout: 60000, stdio: "pipe" })
const json = (...args) => JSON.parse(cli(...args))
const refuse = (...args) => {
  const p = spawnSync(bin, args, { env, cwd, timeout: 60000, encoding: "utf8" })
  assert.equal(p.status, 2, p.stderr)
  assert.equal(p.stdout, "")
  return p.stderr
}
const submit = (...args) => {
  const { run } = json(...args, "--enqueue")
  runs.push(run)
  return run
}
const finish = (run, expected = "succeeded") => {
  cli("supervise", "--once")
  const status = json("status", run)
  assert.deepEqual(byRun(run), [])
  if (status.conclusion !== expected) {
    for (const job of status.jobs) if (job.attempt) console.error(String(cli("logs", job.attempt)))
    assert.fail(JSON.stringify(status))
  }
  return status
}
const write = (s) => writeFileSync(entry, s)
const contents = Buffer.alloc(65536)
contents[0] = 255
const files = [
  ["app.bin", contents],
  ["empty", Buffer.alloc(0)],
  ["version.txt", Buffer.from("1.0\n")],
]
const parts = [Buffer.from("danube-files-v1\n")]
const members = []
for (const [name, data] of files) {
  parts.push(Buffer.from(`${name}:${data.length}:${hash(data)}\n`))
  members.push({ name, offset: Buffer.concat(parts).length, bytes: data.length, digest: hash(data) })
  parts.push(data)
}
const packed = Buffer.concat(parts)
const receipt = { digest: hash(packed), bytes: packed.length }
const leaves = [
  ["bin/tool", "executable", Buffer.from("echo ready\n")],
  ["data/blank", "file", Buffer.alloc(0)],
  ["data/pkg/app.bin", "file", contents],
  ["data/pkg/version", "file", Buffer.from("1.0\n")],
  ["empty/", "directory", Buffer.alloc(0)],
]
const treeParts = [Buffer.from("danube-tree-v1\n")]
const manifest = leaves.map(([name, kind, data]) => {
  const digest = hash(data)
  treeParts.push(Buffer.from(`${name}:${kind}:${data.length}:${digest}\n`))
  const offset = Buffer.concat(treeParts).length
  treeParts.push(data)
  return { name, kind, offset, bytes: data.length, digest }
})
const treeData = Buffer.concat(treeParts)
const treeReceipt = { digest: hash(treeData), bytes: treeData.length }
const exported = (name, preserve = false) => {
  const dir = join(cwd, name)
  assert.deepEqual(readdirSync(dir).sort(), ["bin", "data", "empty"])
  assert.deepEqual(readdirSync(join(dir, "data/pkg")).sort(), ["app.bin", "version"])
  for (const path of ["", "bin", "data", "data/pkg", "empty"]) {
    const stat = lstatSync(join(dir, path))
    assert.ok(stat.isDirectory())
    assert.equal(stat.mode & 0o7777, 0o700)
  }
  for (const [path, kind, data] of leaves) {
    const file = join(dir, path)
    if (kind === "directory") {
      assert.deepEqual(readdirSync(file), [])
      continue
    }
    const stat = lstatSync(file)
    assert.ok(stat.isFile() && stat.nlink === 1)
    assert.equal(stat.mode & 0o7777, preserve && kind === "executable" ? 0o700 : 0o600)
    assert.deepEqual(readFileSync(file), data)
  }
}
let sshd
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  for (const invalid of [
    '"../outside"',
    '"same","same"',
    '"z","a"',
    '"sub/../name"',
    '"dir","dir-a","dir/file"',
    '"dir/","dir/file"',
    '"a//b"',
    '"a/.hidden"',
  ]) {
    write(source.replace('"app.bin","empty","version.txt"', invalid))
    refuse("check", "--plan")
  }
  for (const broken of ["true", "ln -s app.bin empty", "ln app.bin empty", "mkdir empty"]) {
    write(source.replace("touch empty", broken))
    const failed = finish(submit("check"), "failed")
    assert.equal(failed.jobs[0].artifact, undefined)
    const invalid = broken === "ln app.bin empty" ? "app.bin" : "empty"
    assert.equal(
      String(cli("logs", failed.jobs[0].attempt)),
      `Missing or invalid artifact file: ${invalid}\n`,
    )
    assert.equal(failed.jobs[1].state, "blocked")
    assert.equal(failed.jobs[1].attempt, null)
  }
  write(source)
  const run = submit("check")
  const original = finish(run)
  assert.deepEqual(original.jobs[0].artifact, receipt)
  assert.deepEqual(
    original.jobs[0].artifact_files,
    members.map((m) => m.name),
  )
  assert.match(refuse("pack", run, "pack", receipt.digest, "image"), /single executable blob/)
  const get = ["artifact", run, "pack"]
  assert.deepEqual(cli(...get), packed)
  assert.deepEqual(json(...get, "--list"), members)
  assert.equal(cli(...get, "--out-dir", "flat", "--sha256", receipt.digest).length, 0)
  assert.deepEqual(
    readdirSync(join(cwd, "flat")).sort(),
    files.map(([name]) => name),
  )
  for (const [name, data] of files) assert.deepEqual(readFileSync(join(cwd, "flat", name)), data)
  for (const [name, data] of files) assert.deepEqual(cli(...get, "--member", name), data)
  assert.match(refuse(...get, "--member", "extra"), /Unknown artifact member/)
  const out = [...get, "--member", "app.bin", "--out", "export.bin", "--sha256"]
  assert.match(refuse(...out, receipt.digest), /Unexpected artifact digest/)
  cli(...out, hash(contents))
  assert.deepEqual(readFileSync(join(cwd, "export.bin")), contents)
  refuse(...out, hash(contents))
  const repeat = submit("rerun", run, "--job", "verify")
  const reusedFile = join(state, "objects/artifacts", receipt.digest)
  upgradeEffects(
    ctl,
    state,
    {
      products: { imports: 0, shared: 0, reused_jobs: 1, produced: 0 },
      refusal: /Unavailable imported or reused inputs/,
    },
    () => writeFileSync(reusedFile, packed.subarray(0, -1)),
    () => writeFileSync(reusedFile, packed),
  )
  const linked = finish(repeat)
  assert.equal(linked.jobs[0].reused_attempt, original.jobs[0].attempt)
  assert.deepEqual(json("artifact", linked.run, "pack", "--list"), members)
  // A correct outer checksum cannot attest to a different member or
  // missing bytes. Submit the same report through the controller API.
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const report = JSON.parse(
    db
      .prepare("SELECT command FROM transitions WHERE run=? AND attempt=? ORDER BY revision DESC LIMIT 1")
      .get(run, original.jobs[0].attempt).command,
  )
  db.close()
  const manual = submit("run", "pack")
  const commit = (cmd) =>
    JSON.parse(
      execFileSync(ctl, ["stdio"], {
        cwd: state,
        env,
        input: JSON.stringify({ Commit: { 0: { ...cmd, run: manual } } }),
      }),
    )
  const { attempt } = commit({ kind: "assign", job: "pack", key: "claim", revision: 1 }).Accepted[0]
  assert.ok(commit({ kind: "bind", attempt, key: "bind", container: "c".repeat(64) }).Accepted)
  const damaged = Buffer.from(packed)
  damaged[members[0].offset] ^= 1
  for (const data of [damaged, packed.subarray(0, -1), Buffer.concat([packed, Buffer.from("x")])]) {
    const artifact = { digest: hash(data), bytes: data.length }
    writeFileSync(join(state, "objects/artifacts", artifact.digest), data, { mode: 0o600 })
    assert.equal(
      commit({ ...report, key: "result", attempt, result: { ...report.result, artifact } }),
      "Conflict",
    )
    assert.equal(json("status", manual).revision, 3)
  }
  assert.ok(commit({ ...report, key: "result", attempt }).Accepted)
  assert.ok(commit({ ...report, key: "result", attempt }).Replayed)
  for (const [command, invalid] of [
    ["mv data elsewhere; ln -s elsewhere data", "data/blank"],
    ["mv data/pkg data/store; ln -s store data/pkg", "data/pkg/app.bin"],
    ["rm data/pkg/version; ln -s ../blank data/pkg/version", "data/pkg/version"],
    ["ln data/pkg/version other", "data/pkg/version"],
    ["touch empty/.hidden", "empty/"],
    ["rmdir empty; ln -s bin empty", "empty/"],
    ["rm data/blank; mkfifo data/blank", "data/blank"],
  ]) {
    write(tree.replace("echo unrelated > data/pkg/extra", command))
    const failed = finish(submit("check"), "failed")
    assert.equal(failed.jobs[0].artifact, undefined)
    assert.equal(failed.jobs[1].attempt, null)
    assert.equal(
      String(cli("logs", failed.jobs[0].attempt)),
      `Missing or invalid artifact file: ${invalid}\n`,
    )
  }
  write(tree)
  const directory = submit("check")
  const built = finish(directory)
  assert.deepEqual(built.jobs[0].artifact, treeReceipt)
  const treeGet = ["artifact", directory, "pack"]
  assert.deepEqual(cli(...treeGet), treeData)
  assert.deepEqual(json(...treeGet, "--list"), manifest)
  const output = (name) => ["--out-dir", name, "--sha256", treeReceipt.digest]
  const compare = (name) => [...treeGet, "--compare-dir", name, "--sha256", treeReceipt.digest]
  const same = { missing: [], changed: [], executable: [], extra: [] }
  const diff = (args, expected) => {
    const p = spawnSync(bin, args, { env, cwd, timeout: 30000, encoding: "utf8" })
    assert.equal(p.status, 3, p.stderr)
    assert.deepEqual(JSON.parse(p.stdout), { ...same, ...expected })
  }
  for (const name of ["../unsafe", "nested/name", ".hidden", "-option", "/absolute"]) {
    assert.match(refuse(...treeGet, ...output(name)), /visible directory/)
  }
  assert.match(refuse(...treeGet, "--out-dir", "tree"), /Usage/)
  assert.match(refuse(...treeGet, ...output("tree"), "--unknown"), /Usage/)
  assert.match(refuse(...treeGet, "--member", "bin/tool", ...output("tree")), /Usage/)
  assert.match(
    refuse(...treeGet, ...output("tree").with(3, manifest[0].digest)),
    /Unexpected artifact digest/,
  )
  const object = join(state, "objects/artifacts", treeReceipt.digest)
  writeFileSync(object, treeData.subarray(0, -1))
  try {
    refuse(...treeGet, ...output("tree"))
    refuse(...compare("flat"))
  } finally {
    writeFileSync(object, treeData)
  }
  assert.ok(!existsSync(join(cwd, "tree")))
  mkdirSync(join(cwd, "occupied"))
  symlinkSync("absent", join(cwd, "dangling"))
  symlinkSync("occupied", join(cwd, "linked"))
  for (const name of ["occupied", "dangling", "linked", "export.bin"]) {
    assert.match(refuse(...treeGet, ...output(name)), /expected a new directory/)
  }
  assert.deepEqual(readdirSync(join(cwd, "occupied")), [])
  assert.equal(readlinkSync(join(cwd, "dangling")), "absent")
  assert.equal(readlinkSync(join(cwd, "linked")), "occupied")
  assert.match(refuse(...compare("linked")), /real artifact directory/)
  assert.match(refuse(...compare("occupied").with(-1, receipt.digest)), /Unexpected artifact digest/)
  diff(compare("occupied"), { missing: ["bin", "data", "empty"] })
  assert.deepEqual(readFileSync(join(cwd, "export.bin")), contents)
  assert.equal(cli(...treeGet, ...output("tree")).length, 0)
  exported("tree")
  assert.deepEqual(json(...compare("tree")), same)
  diff([...compare("tree"), "--preserve-executables"], { executable: ["bin/tool"] })
  writeFileSync(join(cwd, "tree/bin/tool"), "local edit")
  refuse(...treeGet, ...output("tree"), "--preserve-executables")
  assert.equal(readFileSync(join(cwd, "tree/bin/tool"), "utf8"), "local edit")
  const inside = (...parts) => join(cwd, "tree", ...parts)
  rmSync(inside("data/blank"))
  writeFileSync(inside("data/pkg/version"), "2.0\n")
  writeFileSync(inside("empty/.private"), "private")
  symlinkSync("absent", inside("empty/unrelated"))
  mkdirSync(inside("other"))
  const edits = {
    missing: ["data/blank"],
    changed: ["bin/tool", "data/pkg/version"],
    extra: [
      { directory: ".", count: 1 },
      { directory: "empty", count: 2 },
    ],
  }
  diff(compare("tree"), edits)
  assert.equal(readFileSync(inside("data/pkg/version"), "utf8"), "2.0\n")
  assert.equal(readFileSync(inside("empty/.private"), "utf8"), "private")
  linkSync(inside("data/pkg/app.bin"), inside("data/blank"))
  assert.match(refuse(...compare("tree")), /single-link regular/)
  rmSync(inside("data"), { recursive: true })
  symlinkSync("../flat", inside("data"))
  assert.match(refuse(...compare("tree")), /real artifact directory/)
  rmSync(inside("data"))
  diff(compare("tree"), { ...edits, missing: ["data"], changed: ["bin/tool"] })
  // Both readers can obtain the same verified bytes concurrently over
  // HTTP. Only one can publish the directory, even with different modes.
  const server = spawn(ctl, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  const closed = once(server, "exit")
  try {
    await once(createInterface({ input: server.stdout }), "line", { signal: AbortSignal.timeout(5000) })
    const results = await Promise.all(
      [[], ["--preserve-executables"]].map(async (flags) => {
        const child = spawn(bin, [...treeGet, ...output("race"), ...flags], {
          cwd,
          env: { ...env, DANUBE_PORT: "auto" },
        })
        let stderr = ""
        child.stderr.on("data", (chunk) => (stderr += chunk))
        const [code] = await once(child, "close")
        if (code !== 0) assert.match(stderr, /expected a new directory/)
        return code
      }),
    )
    assert.deepEqual([...results].sort(), [0, 2])
    exported("race", results[1] === 0)
  } finally {
    server.kill("SIGKILL")
    await closed
  }
  assert.deepEqual(
    readdirSync(cwd).filter((name) => name.startsWith(".danube-export-")),
    [],
  )
  for (const [name, kind, data] of leaves) {
    if (kind === "directory") assert.match(refuse(...treeGet, "--member", name), /regular artifact member/)
    else assert.deepEqual(cli(...treeGet, "--member", name), data)
  }
  refuse(...treeGet, "--member", "data/pkg/app.bin", "--out", "data/app.bin")
  assert.match(refuse(...treeGet, "--member", "data/pkg/extra"), /Unknown artifact member/)
  const reused = finish(submit("rerun", directory, "--job", "verify"))
  assert.equal(reused.jobs[0].reused_attempt, built.jobs[0].attempt)
  assert.deepEqual(json("artifact", reused.run, "pack", "--list"), manifest)
  cli("artifact", reused.run, "pack", ...output("reused"), "--preserve-executables")
  exported("reused", true)
  assert.deepEqual(json(...compare("reused"), "--preserve-executables"), same)
  write(tree.replaceAll("65535", "524288"))
  const large = finish(submit("run", "pack"))
  write(source)
  delete env.DANUBE_LOCAL_BUDGET
  delete env.DANUBE_NATIVE_DIR
  const dir = join(home, "client")
  const supervisor = join(home, "worker")
  for (const path of [dir, supervisor]) mkdirSync(path, { mode: 0o700 })
  const worker = json(
    "worker-admin",
    supervisor,
    "init",
    runtime,
    "--slots",
    "1",
    "--budget",
    "build-artifacts",
  ).id
  sshd = await sshWorker({ bin, runtime, supervisor, home, dir, worker, log: () => {} })
  env.DANUBE_WORKER_DIR = dir
  const remote = submit("check")
  assert.deepEqual(finish(remote).jobs[0].artifact, receipt)
  // Synchronous CLI runs block the fixture's sshd stderr reader.
  // Drain it between batches so the next connection can log in.
  await setImmediate()
  write(tree)
  assert.deepEqual(finish(submit("check")).jobs[0].artifact, treeReceipt)
  const paths = manifest.map(({ name }) => name)
  const treeConsumer = tree
    .replace(/    let package = [\s\S]*?    let verify = /, "    let verify = ")
    .replace("ci.file_set(package)", `ci.imported_files("upstream",${JSON.stringify(paths)})`)
    .replace(/    plan.stages.push.*tasks:\[package\].*\n/, "")
  const treeGrant = ["--import", "upstream", directory, "pack", treeReceipt.digest]
  write(treeConsumer)
  finish(submit("check", ...treeGrant))
  write(treeConsumer.replace('"empty/"', '"empty"'))
  assert.match(refuse("check", ...treeGrant, "--enqueue"), /does not match the declared files/)
  await setImmediate()
  const hold = ["holds", remote, "pack"]
  assert.deepEqual(json(...hold, "add", receipt.digest, "0", "test").holds, ["test"])
  assert.deepEqual(json("holds", run, "pack").holds, [])
  const consumer = source
    .replace(/    let package = [\s\S]*?    let verify = /, "    let verify = ")
    .replace("ci.file_set(package)", 'ci.imported_files("upstream",["app.bin","empty","version.txt"])')
    .replace(/    plan.stages.push.*tasks:\[package\].*\n/, "")
  write(consumer)
  const grant = ["--import", "upstream", run, "pack", receipt.digest]
  const imported = submit("check", ...grant)
  finish(imported)
  const candidate = json("candidate", "create", ...grant)
  assert.deepEqual(
    candidate.components[0].members,
    members.map((m) => m.name),
  )
  // A later pass may use the same receipt, but cannot reinterpret its bytes.
  const dynamic = consumer.replace(
    "tasks:[verify] })",
    `tasks:[verify.clone()] })
    let _ = ci.value(mut plan,ci.stdout(verify))?
    let later = ci.Task { id:"later",label:"Later",script:"test -s files/app.bin",
        mounts:[ci.materialize_files(ci.imported_files("upstream",["app.bin","empty","version.txt"]),"files")] }
    plan.stages.push(ci.Stage { label:"Later",tasks:[later] })`,
  )
  write(dynamic)
  const expanded = finish(submit("check", ...grant))
  assert.deepEqual(
    expanded.jobs.map((j) => j.id),
    ["verify", "later"],
  )
  write(dynamic.replace(',"version.txt"]),"files"', ']),"files"'))
  const rejected = finish(submit("check", ...grant), "failed")
  assert.equal(rejected.rejection.reason, "input_denied")
  assert.deepEqual(
    rejected.jobs.map((j) => j.id),
    ["verify"],
  )
  write(consumer.replace('"empty",', ""))
  const mismatch = ["check", ...grant]
  for (const flag of ["--plan", "--enqueue"]) {
    assert.match(refuse(...mismatch, flag), /does not match the declared files/)
  }
  write(
    consumer.replace(
      /ci\.materialize_files\(ci\.imported_files\(.+?\),/,
      'ci.materialize(ci.imported("upstream"),',
    ),
  )
  assert.match(refuse(...mismatch, "--enqueue"), /does not match the declared files/)
  assert.deepEqual(json("queue").ready, [])
  const offline = (...args) => execFileSync(ctl, args, { env, cwd: env.DANUBE_STATE, encoding: "utf8" })
  assert.deepEqual(JSON.parse(offline("retention", run, "pack")).candidates, [candidate.candidate])
  assert.deepEqual(json(...hold, "remove", receipt.digest, "1", "test").holds, [])
  offline("retention", remote, "pack", "expire", receipt.digest, "2", "test")
  assert.match(refuse("artifact", remote, "pack", "--member", "empty"), /expired/)
  assert.match(refuse("artifact", remote, "pack", "--list"), /expired/)
  assert.match(
    refuse("artifact", remote, "pack", "--out-dir", "expired", "--sha256", receipt.digest),
    /expired/,
  )
  assert.ok(!existsSync(join(cwd, "expired")))
  assert.deepEqual(cli(...get, "--member", "app.bin"), contents)
  await memberGrants({
    home,
    state,
    cwd,
    ctl,
    bin,
    env,
    original,
    large,
    linked,
    expired: json("status", remote),
    hash,
  })
  const archive = join(home, "archive")
  const checksum = offline("backup", archive).trim()
  env.DANUBE_STATE = join(home, "restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  offline("restore", archive, checksum)
  offline("audit")
  assert.deepEqual(json(...treeGet, "--list"), manifest)
  assert.deepEqual(cli(...treeGet, "--member", "data/pkg/app.bin"), contents)
  cli(...treeGet, ...output("restored"))
  exported("restored")
  assert.deepEqual(json(...get, "--list"), members)
  assert.deepEqual(json("candidate", "show", candidate.candidate), candidate)
  assert.match(refuse("artifact", remote, "pack", "--list"), /expired/)
  console.log(
    JSON.stringify({ exercise: "file-set", run, remote, imported, receipt, directory, treeReceipt }),
  )
} finally {
  await sshd?.stop()
  for (const id of runs) erase(...byRun(id))
  rmSync(home, { recursive: true, force: true })
}
