import assert from "node:assert/strict"
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export async function trackedPaths({
  home,
  cwd,
  state,
  env,
  cli,
  json,
  admin,
  git,
  write,
  commit,
  sha,
  finish,
  serve,
  stop,
  request,
}) {
  const name = "optional"
  const file = "danube/pipelines/check.blood"
  const program = (paths) => `namespace pipeline
pub fn describe() -> ci.Definition<ci.NoInput> {
    ci.Definition<ci.NoInput> { defaults:ci.NoInput {},fields:[],triggers:ci.on_changes("main",${JSON.stringify(paths)}) }
}
pub fn run(mut plan: ci.Plan) needs { ci.Manual,ci.Results } fails { ci.ReadError } {
    let _ = ci.read_form(mut plan,describe())?
    let job = ci.Task { id:"read",label:"Read",files:["version","tests/expected.txt"],trees:["src","tools"],
        script:"cmp tests/expected.txt src/message.txt && cat version" }
    plan.stages.push(ci.Stage { label:"First",tasks:[job] })
}`
  const activate = [
    "activate",
    name,
    "--connection",
    "catalog",
    "--input",
    "version",
    "--tree",
    "src",
    "--fixed",
    "tests/expected.txt",
    "--fixed-tree",
    "tools",
  ]
  const describe = ["trial", "catalog", "check", "--ref", "main", "--describe"]
  write(file, program(["src", "src/message.txt"]))
  commit()
  cli(describe, /Invalid manual form/)
  write(file, program(["src"]))
  commit()
  cli([...activate, "--plan"], /Tracked paths/)
  const paths = ["version", "src"]
  write(file, program(paths))
  const approved = commit()
  const preview = json(...activate, "--plan").after
  assert.deepEqual(preview.form, json(...describe).form)
  assert.deepEqual(preview.form.triggers, { branch: "main", paths })
  const { activation } = json(...activate, "--expect", preview.activation)
  const track = () => json("poll", name, "--track", activation)
  const page = () => json("registration", name, "--tips", activation)
  const explain = (receipt) => json("delivery", name, receipt.event.id.delivery, "--explain")
  const coverage = (code) => JSON.parse(cli(["poll", name, "--tip", activation], code)).coverage
  const first = track()
  assert.equal(first.event.subject, approved)
  assert.equal(first.event.tip.paths.changed, null)
  const entries = [
    { path: "version", mode: "100644", object: git("rev-parse", "HEAD:version") },
    { path: "src", mode: "040000", object: git("rev-parse", "HEAD:src") },
  ]
  assert.deepEqual(first.event.tip.paths.entries, entries)
  assert.equal(finish(first.run).conclusion, "succeeded")
  write("unrelated", "docs")
  write("tests/expected.txt", "branch edit")
  write("tools/pack.sh", "exit 1")
  write(file, program(["version"]))
  const docs = commit()
  await serve()
  const candidate = (subject, previous, sequence, observed) => ({
    event: {
      id: { registration: name, delivery: `tip.${activation}.${String(sequence).padStart(5, "0")}` },
      activation,
      subject,
      tip: {
        sequence,
        previous,
        resumes: 0,
        generation: "",
        paths: { entries: observed, changed: [] },
      },
    },
    observed: subject,
    admission: null,
  })
  const route = (body) => request("/deliveries", body)
  const body = candidate(docs, approved, 2, entries)
  assert.equal((await route(candidate(docs, approved, 2, entries.slice(1)))).status, 409)
  assert.equal((await route(candidate(docs, approved, 2, entries.toReversed()))).status, 409)
  assert.equal(
    (await route(candidate(docs, approved, 2, entries.with(0, { ...entries[0], mode: "100755" })))).status,
    409,
  )
  assert.equal((await route(candidate(docs, docs, 2, entries))).status, 409)
  assert.deepEqual(page().items, [first])
  const responses = await Promise.all([route(body), route(body)])
  assert.deepEqual(
    responses.map((r) => r.status),
    [200, 200],
  )
  const skipped = await responses[0].json()
  assert.deepEqual(skipped, await responses[1].json())
  assert.deepEqual(skipped, track())
  assert.equal(skipped.run, null)
  assert.deepEqual(skipped.event.tip.paths.changed, [])
  assert.match(skipped.event.tip.paths.checksum, /^[0-9a-f]{64}$/)
  assert.equal(explain(skipped).reason, "paths_unchanged")
  assert.equal(explain(skipped).result, null)
  assert.equal(coverage(3).verdict.state, "missing")
  assert.deepEqual(coverage(3).tracked, skipped)
  assert.equal(json("doctor").controller.runs, 1)
  // An independent poll can still check this commit. Its validation can
  // never turn a filtered observation into an admission receipt.
  const manual = json("poll", name).receipt.run
  assert.equal(coverage(3).verdict.run, manual)
  assert.deepEqual(coverage(3).tracked, skipped)
  assert.equal(finish(manual).conclusion, "succeeded")
  assert.deepEqual(coverage(0).tracked, skipped)
  await stop()
  assert.deepEqual(track(), skipped)
  write("src/new", "added")
  const changed = commit()
  await serve()
  // A stale vector would match the prior row. A freshly read vector is
  // authentic but cannot be used to claim that these tips are equal.
  const changedEntries = entries.with(1, { ...entries[1], object: git("rev-parse", "HEAD:src") })
  for (const vector of [entries, changedEntries]) {
    assert.equal((await route(candidate(changed, docs, 3, vector))).status, 409)
  }
  assert.deepEqual(page().items, [skipped, first])
  const tree = track()
  assert.deepEqual(tree.event.tip.paths.entries, changedEntries)
  assert.deepEqual(tree.event.tip.paths.changed, ["src"])
  assert.equal(finish(tree.run).conclusion, "succeeded")
  assert.deepEqual(await (await route(body)).json(), skipped)
  await stop()
  chmodSync(join(cwd, "version"), 0o755)
  commit()
  const executable = track()
  assert.equal(executable.event.tip.paths.entries[0].mode, "100755")
  assert.deepEqual(executable.event.tip.paths.changed, ["version"])
  assert.equal(finish(executable.run).conclusion, "succeeded")
  rmSync(join(cwd, "version"))
  commit()
  cli(["poll", name, "--track", activation], /tracked input paths/)
  symlinkSync("src/message.txt", join(cwd, "version"))
  commit()
  cli(["poll", name, "--track", activation], /tracked input paths/)
  assert.equal(page().items.length, 4)
  rmSync(join(cwd, "version"))
  write("version", "2.0.0\n")
  commit()
  const version = track()
  assert.equal(version.event.tip.previous, executable.event.subject)
  assert.equal(finish(version.run).conclusion, "succeeded")
  write("unrelated", "again")
  commit()
  const later = track()
  assert.equal(later.run, null)
  json("pause", name, activation)
  json("unpause", name, activation)
  const resumed = track()
  assert.equal(resumed.event.tip.resumes, 1)
  assert.equal(resumed.event.tip.paths.changed, null)
  assert.equal(finish(resumed.run).conclusion, "succeeded")
  git("update-ref", "refs/heads/main", version.event.subject)
  const back = track()
  assert.equal(back.run, null)
  assert.equal(coverage(0).verdict.run, version.run)
  assert.deepEqual(coverage(0).tracked, back)
  const history = page()
  assert.equal(history.items.length, 8)
  const db = new DatabaseSync(join(state, "danube.db"))
  const update = db.prepare("UPDATE deliveries SET event=? WHERE delivery=?")
  const key = skipped.event.id.delivery
  const saved = db.prepare("SELECT event FROM deliveries WHERE delivery=?").get(key).event
  const damaged = JSON.parse(saved)
  damaged.tip.paths.entries[1].object = changedEntries[1].object
  update.run(JSON.stringify(damaged), key)
  assert.throws(() => admin("audit"))
  cli(["delivery", name, key, "--explain"], /Database error/)
  update.run(saved, key)
  db.close()
  const archive = join(home, "path-archive")
  const receipt = admin("backup", archive, "--history", "new") + "\n"
  const pin = join(home, "path-receipt")
  writeFileSync(pin, receipt, { mode: 0o600 })
  rmSync(cwd, { recursive: true })
  mkdirSync(cwd)
  env.DANUBE_STATE = join(home, "path-restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  admin("restore", archive, "--receipt", pin, sha(receipt))
  assert.deepEqual(page(), history)
  assert.equal(explain(first).result.archived, true)
  assert.equal(explain(skipped).reason, "paths_unchanged")
  admin("audit")
  console.log(
    "Passed: connected path tracking, independent Git evidence, filtered receipts, required coverage, resume, corruption and checkout-free restore",
  )
}
