import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { interleaveCompilation } from "./compiler-race.mjs"
import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const home = mkdtempSync(join(tmpdir(), "danube-race-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), name)
  env[name] = process.env[name]
}
const opts = { env, cwd, timeout: 60000, encoding: "utf8" }
const git = (...args) =>
  execFileSync(
    "/usr/bin/git",
    ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args],
    opts,
  ).trim()
const entry = join(cwd, "danube/pipelines/check.blood")
function commit(text) {
  if (text) writeFileSync(entry, text)
  git("add", ".")
  git("commit", "-qm", "fixture")
  return git("rev-parse", "HEAD")
}
function cli(args, error, lock = false) {
  const p = lock
    ? spawnSync("/usr/bin/flock", ["-x", join(state, "locks/source-policy"), bin, ...args], opts)
    : spawnSync(bin, args, opts)
  if (p.error) throw p.error
  assert.equal(p.status, error ? 2 : 0, p.stderr || p.stdout)
  if (error) {
    assert.match(p.stderr, error)
    assert.equal(p.stdout, "")
    return
  }
  if (args[0] === "cancel") return
  return JSON.parse(p.stdout)
}

const interleave = (...args) => interleaveCompilation(opts, ...args)

try {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  git("init", "-q", "-b", "main")
  const source = readFileSync(entry, "utf8")
  writeFileSync(join(cwd, "version"), "1.2.3\n")
  const first = commit()
  const connect = ["connect", "--repository", "catalog", "main"]
  cli([...connect, "--expect", cli([...connect, "--plan"]).id])
  const grants = ["--connection", "catalog", "--input", "version"]
  const enable = ["activate", "required", ...grants]
  const preview = (args) => cli([...args, "--plan"]).after
  const confirm = (args, p) => [...args, "--expect", p.activation]
  const head = () => cli(["registration", "required"])
  const history = () => cli(["registration", "required", "--history"]).items.map((x) => x.activation)
  const initial = preview(enable)
  assert.deepEqual(cli(["trial", "catalog", "check", "--history"]).items, [])
  const create = confirm(enable, initial)
  await interleave(
    create,
    () => assert.equal(cli(create).activation, initial.activation),
    /already registered/,
  )
  const delivery = ["deliver", "required", "first", initial.activation, first]
  const idle = cli(["registration", "required", "--trials", initial.activation])
  assert.deepEqual(idle.items, [])
  assert.equal(idle.baseline.definition, first)
  assert.deepEqual(cli(["registration", "required", "--previews", initial.activation]), idle)
  assert.deepEqual(cli(["registration", "required", "--tips", initial.activation]), {
    items: [],
    before: null,
  })
  assert.ok(!existsSync(join(state, "danube.db")))
  const tracked = cli(["poll", "required", "--track", initial.activation])
  const receipt = cli(delivery)
  assert.equal(receipt.run, tracked.run)
  assert.equal(cli(["poll", "required"]).receipt.run, receipt.run)
  cli(["cancel", receipt.run])
  const replace = ["replace", "required", initial.activation, ...grants]
  const middle = commit(source.replace("Read version", "Middle"))
  const before = preview(replace)
  assert.equal(before.definition, middle)
  assert.equal(before.prior_period, "0")
  await interleave(
    confirm(replace, before),
    () => {
      assert.deepEqual(cli(delivery), receipt)
      assert.equal(cli(["poll", "required", "--plan"]).checkout.definition, first)
      cli(["pause", "required", initial.activation])
      cli(["unpause", "required", initial.activation])
    },
    /Registration changed/,
  )
  assert.equal(head().resumes, 1)
  cli(confirm(replace, before), /differs from preview/)
  assert.ok(!existsSync(join(state, "objects", before.activation)))
  cli(["pause", "required", initial.activation])
  const paused = preview(replace)
  assert.equal(paused.prior_period, "3")
  cli(["unpause", "required", initial.activation])
  cli(confirm(replace, paused), /differs from preview/)
  const older = preview(replace)
  assert.equal(older.prior_period, "4")
  assert.equal(older.snapshot, before.snapshot)
  const pending = confirm(replace, older)
  await interleave(pending, () => assert.equal(head().activation, initial.activation))
  assert.deepEqual(history(), [initial.activation])
  // Force failure between durable object staging and pointer publication.
  cli(pending, /source-policy/, true)
  assert.ok(existsSync(join(state, "objects", older.activation)))
  assert.deepEqual(history(), [initial.activation])
  cli(["registration", "required", "--diff", older.activation], /activation/i)
  cli(["registration", "required", "--trials", older.activation], /history unavailable/)
  cli(["registration", "required", "--previews", older.activation], /history unavailable/)
  let newer
  await interleave(
    [...replace, "--plan"],
    () => {
      newer = commit(source.replace("Read version", "Newer"))
    },
    /branch changed/,
  )
  git("update-ref", "refs/heads/main", middle, newer)
  let latest
  await interleave(
    pending,
    () => {
      git("update-ref", "refs/heads/main", newer, middle)
      latest = preview(replace)
      assert.equal(latest.definition, newer)
      assert.equal(cli(confirm(replace, latest)).activation, latest.activation)
    },
    /Registration changed/,
  )
  assert.deepEqual(history(), [latest.activation, initial.activation])
  assert.equal(cli(["registration", "required", "--history"]).items[0].prior_period, "4")
  assert.equal(cli(["registration", "required", "--diff", latest.activation]).after.prior_period, "4")
  assert.deepEqual(cli(["registration", "required", "--tips", initial.activation]).items, [tracked])
  assert.deepEqual(cli(["registration", "required", "--tips", latest.activation]).items, [])
  cli(["poll", "required", "--track", initial.activation], /Stale activation/)
  assert.deepEqual(cli(delivery), receipt)
  const explain = cli(["delivery", "required", "first", "--explain"])
  assert.equal(explain.current.activation, latest.activation)
  assert.equal(explain.definition, first)
  assert.equal(explain.result.conclusion, "cancelled")
  const push = ["deliver", "required", "newer", latest.activation, newer]
  const admitted = cli(push)
  assert.deepEqual(cli(push), admitted)
  assert.equal(cli(["poll", "required"]).receipt.run, admitted.run)
  cli(["cancel", admitted.run])
  const proposed = ["replace", "required", latest.activation, ...grants]
  const preRemoval = preview(proposed)
  let renamed
  await interleave(
    confirm(proposed, preRemoval),
    () => {
      renameSync(entry, join(cwd, "danube/pipelines/renamed.blood"))
      renamed = commit()
      cli(["poll", "required"], /interrupted/)
      cli(["poll", "required", "--track", latest.activation], /interrupted.*suspended/)
      git("update-ref", "refs/heads/main", newer, renamed)
    },
    /Registration changed/,
  )
  assert.equal(head().suspension.interrupted, renamed)
  assert.equal(head().activation, latest.activation)
  assert.deepEqual(cli(push), admitted)
  git("update-ref", "refs/heads/main", renamed, newer)
  const missing = cli(["registration", "required", "--entry"])
  assert.equal(missing.entry.state, "missing")
  assert.equal(missing.entry.interrupted, renamed)
  cli(["poll", "required"], /paused/)
  cli(["replace", "required", latest.activation, ...grants, "--pipeline", "renamed", "--plan"], /entry/)
  const separate = ["activate", "renamed", ...grants, "--pipeline", "renamed"]
  const next = preview(separate)
  assert.equal(next.previous, "")
  cli(confirm(separate, next))
  assert.deepEqual(history(), [latest.activation, initial.activation])
  assert.equal(cli(["poll", "renamed", "--plan"]).checkout.definition, renamed)
  const health = cli(["doctor"]).controller
  assert.equal(health.runs, 2)
  assert.equal(health.deliveries, 3)
  execFileSync(join(root, "danube-controller"), ["audit"], { ...opts, cwd: state })
  console.log(
    "Passed: overlapping connected activations, pause and resume, interrupted staging, stale branch, redelivery and independent rename",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
