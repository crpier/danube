import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { helperWorkspace } from "./toolchain.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const home = mkdtempSync(join(tmpdir(), "danube-shared-"))
const provider = join(home, "provider")
const api = join(home, "api")
const web = join(home, "web")
const env = {
  HOME: home,
  PATH: "/usr/bin",
  TMPDIR: home,
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_STATE: join(home, "state"),
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const git = (cwd, ...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim()
const commit = (cwd, msg) => {
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", msg)
  return git(cwd, "rev-parse", "HEAD")
}
const cli = (cwd, args, refusal) => {
  const p = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, refusal ? 2 : 0, p.stderr)
  if (refusal) assert.match(p.stderr, refusal)
  return p.stdout
}
const pin = (commit) => cli(provider, ["library-pin", "version", commit])
const storeDir = join(home, "published")
const publish = (commit, refusal) =>
  cli(provider, ["library-pin", "version", commit, "--publish", storeDir], refusal)
const published = (packet) => join(storeDir, JSON.parse(packet).digest)
const location = (cwd) => join(cwd, "danube/lib/version.pin")
const lib = join(provider, "danube/lib/version.blood")
const options = ["--pipeline", "shared", "--input", "version", "--shared", "version", provider]
const plan = (cwd, ...scope) => JSON.parse(cli(cwd, ["check", ...options, ...scope, "--plan"]))
const publisher = join(home, "publisher")
const other = join(home, "other")
const signed = [...options.slice(0, -3), "--signed-shared", "version", provider, `${publisher}.pub`]
const packaged = [...options.slice(0, -3), "--published", "version", storeDir, `${publisher}.pub`]
// This native test executes only the two trusted fixture sources. Ordinary
// Danube consumers compile the signed helper in the offline Wasm sandbox.
function testFixture(packet) {
  const dir = join(home, "test-" + JSON.parse(packet).digest)
  mkdirSync(join(dir, "helpers"), { recursive: true })
  for (const pkg of ["flow", "sdk"]) cpSync(join(root, pkg), join(dir, pkg), { recursive: true })
  helperWorkspace(root, dir)
  cpSync(join(root, "compiler/helpers.template"), join(dir, "helpers/package.blood"))
  cpSync(published(packet), join(dir, "helpers/version.blood"))
  const result = execFileSync(
    join(env.DANUBE_BLOOD_DIR, "blood"),
    ["test", "helpers", "--engine", "native", "--release"],
    {
      cwd: dir,
      env: { ...env, BLOOD_NO_VERDICT_CACHE: "1", BLOOD_TOOLCHAIN_AUTO: "0" },
      encoding: "utf8",
      timeout: 120000,
    },
  )
  assert.match(result, /executed=1 passed=1/)
}
const sign = (raw, namespace = "danube-library-pin-v1") =>
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", namespace, "-f", publisher], {
    input: raw,
    encoding: "utf8",
  })
const controller = (verb, input) =>
  execFileSync(join(root, "danube-controller"), [verb], {
    cwd: env.DANUBE_STATE,
    env,
    input,
    stdio: "pipe",
    encoding: "utf8",
  })
const obj = (id) => join(env.DANUBE_STATE, "objects", id)
const store = (value) => {
  const raw = JSON.stringify(value)
  const id = createHash("sha256").update(raw).digest("hex")
  writeFileSync(obj(id), raw, { flag: "wx" })
  return id
}
try {
  mkdirSync(join(provider, "danube/lib"), { recursive: true })
  git(provider, "init", "-q", "-b", "main")
  const source = readFileSync(join(import.meta.dirname, "repository/danube/lib/version.blood"), "utf8")
  writeFileSync(lib, source)
  const one = commit(provider, "First helper")
  git(provider, "tag", "v1", one)
  writeFileSync(lib, source.replace("v1:", "v2:"))
  const two = commit(provider, "Second helper")
  git(provider, "tag", "v2", two)
  const v1 = pin(one),
    v2 = pin(two)
  assert.equal(publish(one), v1)
  assert.equal(publish(two), v2)
  assert.equal(publish(one), v1)
  assert.equal(readFileSync(published(v1), "utf8"), source)
  assert.equal(readFileSync(published(v2), "utf8"), source.replace("v1:", "v2:"))
  testFixture(v1)
  testFixture(v2)
  for (const key of [publisher, other]) {
    execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key])
  }
  const sig1 = sign(v1)
  const sig2 = sign(v2)
  const key = readFileSync(`${publisher}.pub`, "utf8").split(" ")[1]
  assert.equal(JSON.parse(v1).digest, createHash("sha256").update(source).digest("hex"))
  cli(provider, ["library-pin", "version", "v1"], /complete library commit/)
  rmSync(lib)
  symlinkSync("other.blood", lib)
  const unsafe = commit(provider, "Symlink")
  cli(provider, ["library-pin", "version", unsafe], /regular staged file/)
  for (const cwd of [api, web]) {
    cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
    git(cwd, "init", "-q", "-b", "main")
    writeFileSync(join(cwd, "danube/lib/version.blood"), "never use local fallback")
    writeFileSync(location(cwd), cwd === api ? v1 : v2)
    writeFileSync(`${location(cwd)}.sig`, cwd === api ? sig1 : sig2)
    commit(cwd, "Pin library")
  }
  const initial = git(api, "rev-parse", "HEAD")
  assert.deepEqual(plan(api).libraries, [{ ...JSON.parse(v1), pinned: true }])
  assert.deepEqual(plan(web).libraries, [{ ...JSON.parse(v2), pinned: true }])
  assert.equal(cli(api, ["check", ...options]), "v1:1.2.3\n")
  assert.equal(cli(web, ["check", ...options]), "v2:1.2.3\n")
  const preview = (cwd, ...scope) => JSON.parse(cli(cwd, ["check", ...signed, ...scope, "--plan"]))
  const first = preview(api)
  assert.deepEqual(first.libraries[0].publisher, { key, signature: sig1 })
  assert.equal(first.module, plan(api).module)
  assert.notEqual(first.source, plan(api).source)
  assert.ok(!JSON.stringify(first).includes(home))
  cli(api, ["check", ...signed.slice(0, -1), `${other}.pub`, "--plan"], /Invalid library signature/)
  const signature = `${location(api)}.sig`
  for (const bad of [sig2, sign(v1, "danube-review-v1")]) {
    writeFileSync(signature, bad)
    cli(api, ["check", ...signed, "--plan"], /Invalid library signature/)
  }
  rmSync(signature)
  cli(api, ["check", ...signed, "--plan"], /Cannot read bounded file/)
  symlinkSync(`${location(web)}.sig`, signature)
  cli(api, ["check", ...signed, "--plan"], /Cannot read bounded file/)
  rmSync(signature)
  writeFileSync(signature, sig1)
  writeFileSync(location(api), v1.trim())
  cli(api, ["check", ...signed, "--plan"], /canonical library pin/)
  writeFileSync(location(api), v2)
  cli(api, ["check", ...signed, "--plan"], /Invalid library signature/)
  writeFileSync(signature, sig2)
  git(api, "add", "danube/lib/version.pin", "danube/lib/version.pin.sig")
  const index = readFileSync(join(api, ".git/index"))
  writeFileSync(location(api), v1)
  writeFileSync(signature, sig1)
  assert.deepEqual(preview(api, "--staged").libraries[0].publisher, { key, signature: sig2 })
  assert.deepEqual(preview(api), first)
  const staged = plan(api, "--staged")
  assert.equal(staged.libraries[0].commit, two)
  assert.equal(staged.choices[0].reason, "unknown_impact")
  assert.equal(plan(api).libraries[0].commit, one)
  assert.deepEqual(JSON.parse(cli(api, ["check", ...packaged, "--plan"])), first)
  assert.deepEqual(
    JSON.parse(cli(api, ["check", ...packaged, "--staged", "--plan"])),
    preview(api, "--staged"),
  )
  cli(api, ["check", ...packaged.slice(0, -1), `${other}.pub`, "--plan"], /Invalid library signature/)
  writeFileSync(published(v1), "changed")
  cli(api, ["check", ...packaged, "--plan"], /digest mismatch/)
  publish(one, /digest mismatch/)
  assert.equal(readFileSync(published(v1), "utf8"), "changed")
  rmSync(published(v1))
  symlinkSync(lib, published(v1))
  cli(api, ["check", ...packaged, "--plan"], /Cannot read bounded file/)
  rmSync(published(v1))
  assert.equal(publish(one), v1)
  const wrong = { ...JSON.parse(v1), commit: two }
  writeFileSync(location(api), JSON.stringify(wrong))
  cli(api, ["check", ...options, "--plan"], /digest mismatch/)
  writeFileSync(location(api), JSON.stringify({ ...wrong, root: "/tmp" }))
  cli(api, ["check", ...options, "--plan"], /Invalid library pin/)
  writeFileSync(location(api), v2)
  cli(
    api,
    ["check", ...options.slice(0, -2), `version@${JSON.parse(v1).digest}`, provider, "--plan"],
    /digest mismatch/,
  )
  cli(api, ["check", ...options, "--library", "version", "--plan"], /Duplicate library/)
  assert.deepEqual(readFileSync(join(api, ".git/index")), index)
  writeFileSync(signature, sig2)
  commit(api, "Propose a new pin")
  const activate = ["activate", "shared", initial, "main", ...signed]
  const proposal = JSON.parse(cli(api, [...activate, "--plan"])).after
  assert.deepEqual(proposal.libraries, first.libraries)
  const second = preview(web)
  rmSync(provider, { recursive: true })
  cli(api, [...activate.slice(0, 4), ...packaged, "--expect", proposal.activation])
  const queued = JSON.parse(cli(web, ["check", ...packaged, "--enqueue", "--expect", second.source]))
  const db = new DatabaseSync(join(env.DANUBE_STATE, "danube.db"), { readOnly: true })
  const cmd = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(queued.run).command,
  )
  db.close()
  const snap = JSON.parse(readFileSync(obj(cmd.source)))
  snap.libraries[0].publisher.signature = sig1
  cmd.source = store(snap)
  cmd.key = "wrong-library"
  assert.equal(JSON.parse(controller("stdio", JSON.stringify({ Commit: { 0: cmd } }))), "Conflict")
  rmSync(obj(cmd.source))
  rmSync(`${publisher}.pub`)
  rmSync(publisher)
  rmSync(storeDir, { recursive: true })
  cli(web, ["supervise", "--once"])
  const built = JSON.parse(cli(web, ["status", queued.run]))
  assert.equal(cli(web, ["logs", built.jobs[0].attempt]).trim(), "v2:1.2.3")
  const poll = JSON.parse(cli(api, ["poll", "shared"]))
  assert.equal(poll.libraries[0].commit, one)
  rmSync(api, { recursive: true })
  cli(web, ["supervise", "--once"])
  const done = JSON.parse(cli(web, ["status", poll.receipt.run]))
  assert.equal(done.conclusion, "succeeded")
  assert.equal(cli(web, ["logs", done.jobs[0].attempt]).trim(), "v1:1.2.3")
  controller("audit")
  const pointer = join(env.DANUBE_STATE, "registrations/shared")
  const original = readFileSync(pointer)
  const reg = JSON.parse(readFileSync(obj(proposal.activation)))
  const template = JSON.parse(readFileSync(obj(reg.snapshot)))
  template.libraries[0].publisher.signature = sig2
  reg.snapshot = store(template)
  const activation = store(reg)
  try {
    writeFileSync(pointer, JSON.stringify({ activation, paused: false }))
    assert.throws(() => controller("audit"), /Invalid retained library signature/)
  } finally {
    writeFileSync(pointer, original)
    rmSync(obj(activation))
    rmSync(obj(reg.snapshot))
  }
  controller("audit")
  if (process.env.DANUBE_TEST_BUNDLE) {
    console.log(
      JSON.stringify({
        exercise: "helpers",
        pins: [JSON.parse(v1), JSON.parse(v2)],
        nativeTests: 2,
        consumers: [
          { run: poll.receipt.run, source: done.source, output: "v1:1.2.3" },
          { run: queued.run, source: built.source, output: "v2:1.2.3" },
        ],
      }),
    )
  }
  console.log(
    "Passed: two published helpers with native tests, signed offline consumers, staged pins, independent admission and audit after removing provider, store and key",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
