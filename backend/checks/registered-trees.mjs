import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

const root = resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-registration-trees-"))
const app = join(home, "app")
const defs = join(home, "validators")
const state = join(home, "state")
const env = {
  HOME: home,
  PATH: "/usr/bin",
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
const git = (cwd, ...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim()
function commit(cwd) {
  git(cwd, "add", "-A")
  git(cwd, "commit", "-qm", "fixture")
  return git(cwd, "rev-parse", "HEAD")
}
const sha = (text) => createHash("sha256").update(text).digest("hex")
function cli(args, error) {
  const p = spawnSync(join(root, "danube"), args, { cwd: app, env, timeout: 60000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, error ? 2 : 0, `${args.join(" ")}: ${p.stderr}`)
  if (error) {
    assert.match(p.stderr, error)
    assert.equal(p.stdout, "")
  }
  return p.stdout
}
const json = (...args) => JSON.parse(cli(args))
const write = (cwd, name, text) => {
  mkdirSync(resolve(cwd, name, ".."), { recursive: true })
  writeFileSync(join(cwd, name), text)
}
const read = (id) => JSON.parse(readFileSync(join(state, "objects", id)))
const commitCommand = (cmd) =>
  JSON.parse(
    execFileSync(join(root, "danube-controller"), ["stdio"], {
      env,
      cwd: state,
      input: JSON.stringify({ Commit: { 0: cmd } }),
    }),
  )
try {
  for (const [cwd, format] of [
    [app, "sha1"],
    [defs, "sha256"],
  ]) {
    mkdirSync(cwd)
    git(cwd, "init", "-q", "-b", "main", `--object-format=${format}`)
  }
  const script = 'test ! -e tools/other; cat tools/prefix src/* > "$DANUBE_ARTIFACT"\n'
  write(defs, "tools/read.sh", script)
  write(defs, "tools/prefix", "checked:")
  write(
    defs,
    "danube/pipelines/check.blood",
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"First",tasks:[ci.Task {
        id:"package",label:"Package",trees:["tools","src"],script:"sh -eu tools/read.sh",artifact:"package"
    }] })
}`,
  )
  const definition = commit(defs)
  write(app, "tools/read.sh", "exit 5")
  write(app, "tools/other", "never copied")
  write(app, "src/old", "one")
  const first = commit(app)
  const args = [
    "activate",
    "branches",
    definition,
    "main",
    "--definitions",
    defs,
    "--fixed-tree",
    "tools",
    "--tree",
    "src",
  ]
  cli([...args, "--fixed", "src/old", "--plan"], /Overlapping/)
  cli([...args, "--tree", "unused", "--plan"], /exactly match/)
  cli([...args.slice(0, -2), "--fixed-tree", "src", "--plan"], /1 to 64/)
  const preview = json(...args, "--plan").after
  const moving = { files: [], project_trees: ["src", "tools"] }
  const pin = sha(`danube-project-inputs-v1\n${JSON.stringify(moving)}`)
  const reviewed = [...args.slice(0, 6), "--project-inputs", pin]
  cli(reviewed, /--plan then --expect/)
  cli([...reviewed, "--fixed-tree", "tools", "--plan"], /without other source grants/)
  assert.deepEqual(
    json(...reviewed, "--plan").after,
    json(...args.slice(0, 6), "--project-trees", "src", "tools", "--plan").after,
  )
  assert.deepEqual(preview.trees, [
    { root: "tools", paths: ["tools/prefix", "tools/read.sh"] },
    { root: "src", paths: [] },
  ])
  assert.deepEqual(
    preview.files.map((f) => f.fixed),
    [true, true],
  )
  assert.equal(preview.files[1].digest, sha(script))
  const { activation } = json(...args, "--expect", preview.activation)
  // Exercise the full snapshot byte budget in a SHA-256 application, with
  // empty files, embedded newlines and identical blobs at different paths.
  const wide = join(home, "wide")
  mkdirSync(wide)
  git(wide, "init", "-q", "-b", "main", "--object-format=sha256")
  for (let i = 0; i < 62; i++) {
    const size = i < 15 ? 8192 : i === 15 ? 8192 - Buffer.byteLength(script + "checked:") : 0
    write(wide, `src/f${i}`, "a\n".repeat(4096).slice(0, size))
  }
  const wideCommit = commit(wide)
  const wideCli = (...args) =>
    JSON.parse(execFileSync(join(root, "danube"), args, { cwd: wide, env, timeout: 60000 }))
  const wideActivation = wideCli("activate", "large", ...args.slice(2))
  const large = wideCli("poll", "large")
  assert.equal(large.inputs.length, 62)
  assert.equal(large.checkout.subject, wideCommit)
  assert.equal(large.checkout.activation, wideActivation.activation)
  cli(["cancel", large.receipt.run])
  const replacement = ["replace", "branches", activation, ...args.slice(2)]
  replacement[replacement.indexOf("--fixed-tree")] = "--tree"
  assert.deepEqual(json(...replacement, "--plan").changes, ["files"])
  // The definition and application use different Git object formats.
  // A fixed binary directory keeps its original bytes even after both
  // repositories disappear. A moving one must match the admitted commit.
  const prefix = Buffer.from([0, 0xff, 10])
  const payload = Buffer.from([0x80, 10, 0, 0xfe])
  write(defs, "tools/prefix", prefix)
  const frozen = commit(defs)
  write(wide, "src/f0", payload)
  const subject = commit(wide)
  const rawArgs = [
    "activate",
    "binary",
    frozen,
    "main",
    "--definitions",
    defs,
    "--fixed-binary-tree",
    "tools",
    "--binary-tree",
    "src",
  ]
  env.DANUBE_LOCAL_BUDGET = "build"
  const rawPlan = wideCli(...rawArgs, "--plan").after
  assert.equal(rawPlan.files[0].digest, sha(prefix))
  assert.equal(rawPlan.files[1].digest, sha(script))
  wideCli(...rawArgs, "--expect", rawPlan.activation)
  const binary = wideCli("poll", "binary")
  assert.equal(binary.checkout.subject, subject)
  const rawSnap = read(binary.source)
  assert.equal(rawSnap.files.find((f) => f.name === "src/f0").base64, payload.toString("base64"))
  rmSync(wide, { recursive: true })
  rmSync(defs, { recursive: true })
  cli(["supervise", "--once"])
  const rawStatus = json("status", binary.receipt.run)
  assert.equal(rawStatus.conclusion, "succeeded", JSON.stringify(rawStatus))
  const product = rawStatus.jobs[0].artifact
  const { candidate: rawCandidate } = json(
    "candidate",
    "create",
    "--import",
    "bin",
    binary.receipt.run,
    "package",
    product.digest,
  )
  const materials = json("provenance", "statement", rawCandidate, "bin").predicate.buildDefinition
    .resolvedDependencies
  assert.equal(materials.find((d) => d.name === "fixed/tools/prefix").digest.sha256, sha(prefix))
  assert.equal(materials.find((d) => d.name === "input/src/f0").digest.sha256, sha(payload))
  delete env.DANUBE_LOCAL_BUDGET
  const one = json("poll", "branches")
  assert.equal(one.checkout.subject, first)
  assert.deepEqual(one.inputs, ["src/old"])
  assert.deepEqual(one.fixed, ["tools/prefix", "tools/read.sh"])
  rmSync(join(app, "src/old"))
  write(app, "src/b", "second")
  write(app, "src/a", "first")
  const next = commit(app)
  write(app, "src/a", "uncommitted")
  const two = json("poll", "branches", "--plan")
  assert.deepEqual(two.trees[1].paths, ["src/a", "src/b"])
  assert.deepEqual(two.inputs, ["src/a", "src/b"])
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const firstCommand = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(one.receipt.run).command,
  )
  db.close()
  const proposed = read(one.source)
  proposed.base = next
  proposed.checkout = two.checkout
  proposed.trees = two.trees
  proposed.files.pop()
  proposed.files.push({ name: "src/a", text: "first" }, { name: "src/b", text: "second" })
  assert.equal(sha(JSON.stringify(proposed)), two.source)
  // These valid template substitutions all disagree with the actual tree.
  for (const change of [
    (s) => (s.files.at(-1).text = "SECOND"),
    (s) => {
      s.files.pop()
      s.trees[1].paths.pop()
    },
    (s) => {
      s.files.push({ name: "src/c", text: "" })
      s.trees[1].paths.push("src/c")
    },
  ]) {
    const snapshot = structuredClone(proposed)
    change(snapshot)
    const raw = JSON.stringify(snapshot)
    const source = sha(raw)
    write(state, `objects/${source}`, raw)
    const admission = structuredClone(firstCommand)
    admission.source = source
    admission.key = `poll-${sha(`${activation}:${next}`)}`
    admission.graph.checkout = two.checkout
    assert.equal(commitCommand(admission), "Conflict")
    rmSync(join(state, "objects", source))
  }
  const delivered = json("deliver", "branches", "second", activation, next)
  assert.equal(delivered.run, json("poll", "branches").receipt.run)
  symlinkSync("../tools/read.sh", join(app, "src/link"))
  commit(app)
  cli(["poll", "branches"], /regular staged file/)
  rmSync(join(app, "src"), { recursive: true })
  commit(app)
  cli(["poll", "branches"], /1 to 64/)
  rmSync(app, { recursive: true })
  mkdirSync(app)
  cli(["supervise", "--once"])
  assert.equal(json("status", one.receipt.run).jobs[0].artifact.digest, sha("checked:one"))

  // Keep the run and its admission command consistent while substituting
  // the retained object. Historical registration checks must still apply.
  const redirect = (source) => {
    const db = new DatabaseSync(join(state, "danube.db"))
    db.prepare("UPDATE runs SET source=? WHERE id=?").run(source, delivered.run)
    db.prepare(
      "UPDATE transitions SET command=json_set(command,'$.source',?) WHERE run=? AND revision=1",
    ).run(source, delivered.run)
    db.close()
  }
  assert.deepEqual(commitCommand(firstCommand).Replayed[0], one.receipt)
  const assign = { kind: "assign", key: "guard", run: delivered.run, revision: 1, job: "package" }
  for (const [mutate, error] of [
    [(s) => (s.files[0].text = "substituted"), /differs from activated/],
    [(s) => s.trees[0].paths.pop(), /differs from activated/],
    [(s) => (s.trees[1].root = "tools"), /validation directory/],
    [(s) => (s.trees[1].paths[1] = "src2/b"), /Outside validation/],
    [(s) => (s.trees[1].paths[1] = "src/a/child"), /Conflicting validation/],
    [(s) => (s.trees[1].untracked = ["src/a"]), /validation directory/],
    [(s) => s.files.push({ name: "other", text: "extra" }), /Changed validation inputs/],
  ]) {
    const snap = read(two.source)
    mutate(snap)
    const raw = JSON.stringify(snap)
    const id = sha(raw)
    write(state, `objects/${id}`, raw)
    redirect(id)
    assert.deepEqual(commitCommand(assign), "Conflict")
    cli(["verdict", "branches", activation, next], /verdict|conflict/i)
    cli(["resume", delivered.run], error)
    cli(["supervise", "--once"], /Retained source unavailable/)
    assert.equal(json("status", delivered.run).jobs[0].state, "source_blocked")
    assert.equal(json("status", delivered.run).revision, 1)
    redirect(two.source)
    rmSync(join(state, "objects", id))
  }
  const assigned = commitCommand(assign).Accepted[0]
  const snapshotPath = join(state, "objects", two.source)
  const bytes = readFileSync(snapshotPath)
  rmSync(snapshotPath)
  assert.deepEqual(commitCommand(assign).Replayed[0], assigned)
  assert.equal(
    commitCommand({
      kind: "bind",
      key: "missing-source",
      run: delivered.run,
      attempt: assigned.attempt,
      container: "a".repeat(64),
    }),
    "Conflict",
  )
  writeFileSync(snapshotPath, bytes, { mode: 0o600 })
  cli(["supervise", "--once"])
  const digest = sha("checked:firstsecond")
  assert.equal(json("status", delivered.run).jobs[0].attempt, assigned.attempt)
  assert.equal(json("status", delivered.run).jobs[0].artifact.digest, digest)
  assert.equal(json("verdict", "branches", activation, next).state, "succeeded")
  const substituted = read(two.source)
  substituted.files[0].text = "substituted"
  const raw = JSON.stringify(substituted)
  const id = sha(raw)
  write(state, `objects/${id}`, raw)
  redirect(id)
  cli(["verdict", "branches", activation, next], /verdict|conflict/i)
  const audit = spawnSync(join(root, "danube-controller"), ["audit"], { cwd: state, env, encoding: "utf8" })
  assert.equal(audit.status, 1)
  assert.match(audit.stderr, /Git snapshot differs/)
  redirect(two.source)
  rmSync(join(state, "objects", id))
  const { candidate } = json("candidate", "create", "--import", "app", delivered.run, "package", digest)
  const statement = json("provenance", "statement", candidate, "app")
  const deps = statement.predicate.buildDefinition.resolvedDependencies
  for (const [name, value] of [
    ["fixed/tools/read.sh", script],
    ["input/src/a", "first"],
    ["input/src/b", "second"],
  ]) {
    assert.equal(deps.find((d) => d.name === name).digest.sha256, sha(value))
  }
  assert.deepEqual(json("registration", "branches", "--diff", activation).after, preview)
  execFileSync(join(root, "danube-controller"), ["audit"], { env, cwd: state })
  console.log(
    "Passed: managed directory activation, frozen tools, branch additions and deletions, exact capture checks, checkout-free execution and per-file provenance",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
