import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  cpSync,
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
import { helperWorkspace } from "./toolchain.mjs"

const root = resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const home = mkdtempSync(join(tmpdir(), "danube-library-"))
const cwd = join(home, "checkout")
const scratch = join(home, "scratch")
const env = {
  PATH: "/usr/bin",
  HOME: home,
  TMPDIR: scratch,
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_STATE: join(home, "state"),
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
const hash = (s) => createHash("sha256").update(s).digest("hex")
const lib = join(cwd, "danube/lib/version.blood")
const flags = ["check", "--pipeline", "shared", "--input", "version"]
function cli(args, refusal) {
  const p = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: 60000 })
  if (p.error) throw p.error
  assert.equal(p.status, refusal ? 2 : 0, p.stderr)
  if (refusal) {
    assert.match(p.stderr, refusal)
    assert.equal(p.stdout, "")
  }
  assert.deepEqual(readdirSync(scratch), [])
  return p
}
try {
  mkdirSync(scratch)
  cpSync(join(root, "checks/repository"), cwd, { recursive: true })
  const v1 = readFileSync(lib, "utf8")
  const v2 = v1.replace("v1:", "v2:")
  const v3 = v2.replace("v2:", "v3:")
  // Only test the bundled, reviewed fixture natively. Repository sources
  // supplied to the CLI are always compiled in the offline Wasm sandbox.
  const trusted = join(home, "trusted")
  mkdirSync(join(trusted, "helpers"), { recursive: true })
  for (const name of ["flow", "sdk"]) cpSync(join(root, name), join(trusted, name), { recursive: true })
  copyFileSync(join(root, "compiler/helpers.template"), join(trusted, "helpers/package.blood"))
  helperWorkspace(root, trusted)
  for (const source of [v1, v2]) {
    writeFileSync(join(trusted, "helpers/version.blood"), source)
    execFileSync(
      join(env.DANUBE_BLOOD_DIR, "blood"),
      ["test", "helpers", "--engine", "native", "--release"],
      {
        cwd: trusted,
        env: { ...env, TMPDIR: home, BLOOD_NO_VERDICT_CACHE: "1", BLOOD_TOOLCHAIN_AUTO: "0" },
        timeout: 60000,
      },
    )
  }
  writeFileSync(join(cwd, "danube/lib/ignored.blood"), "invalid helper")
  writeFileSync(join(cwd, "danube/lib/package.blood"), "invalid manifest")
  git("init", "-q")
  git("add", ".")
  git("commit", "-qm", "Initial")
  const version = (text) => ["--library", `version@${hash(text)}`]
  const plan = (...args) => JSON.parse(cli([...flags, "--plan", ...args]).stdout)
  const local = plan("--library", "version")
  assert.deepEqual(local.libraries, [{ name: "version", digest: hash(v1), pinned: false }])
  const first = plan(...version(v1))
  assert.equal(first.module, local.module)
  assert.notEqual(first.source, local.source)
  assert.equal(first.libraries[0].pinned, true)
  cli([...flags, "--plan"], /Compilation failed/)
  cli([...flags, "--plan", ...version(v1), ...version(v1)], /Duplicate library/)
  cli([...flags, "--plan", "--library", "../file"], /Expected --library/)
  writeFileSync(lib, v2)
  git("add", "danube/lib/version.blood")
  const index = readFileSync(join(cwd, ".git/index"))
  writeFileSync(lib, v3)
  const staged = plan("--staged", ...version(v2))
  assert.equal(staged.choices[0].reason, "unknown_impact")
  assert.notEqual(staged.module, first.module)
  cli([...flags, "--staged", ...version(v3)], /digest mismatch/)
  cli([...flags, "--changed", ...version(v2)], /digest mismatch/)
  const run = cli([...flags, "--retain", "--staged", ...version(v2)])
  assert.equal(run.stdout, "v2:1.2.3\n")
  assert.equal(cli([...flags, "--changed", ...version(v3)]).stdout, "v3:1.2.3\n")
  const id = /Run: ([a-f0-9-]+)/.exec(run.stderr)[1]
  writeFileSync(lib, v3.replace("id: id.clone()", 'id: std.sys.Env.var("HOME") ?? "x"'))
  cli([...flags, "--plan", "--library", "version"], /Compilation failed/)
  rmSync(lib)
  symlinkSync("ignored.blood", lib)
  cli([...flags, "--plan", "--library", "version"], /Cannot read bounded file/)
  assert.deepEqual(plan("--staged", ...version(v2)), staged)
  assert.equal(cli(["resume", id]).stdout, "")
  assert.deepEqual(readFileSync(join(cwd, ".git/index")), index)
  console.log(
    "Passed: native helper tests, separate Blood package, digest pins, staged and working versions, ambient access refusal and retained replay",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
