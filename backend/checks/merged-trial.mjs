import assert from "node:assert/strict"
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export async function mergedTrial({
  cwd,
  env,
  state,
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
}) {
  const entry = "danube/pipelines/shared.blood"
  const helper = "danube/lib/version.blood"
  const read = (file) => readFileSync(join(cwd, file), "utf8")
  const original = read(entry)
  const library = read(helper)
  const bind = ["--connection", "catalog", "--pipeline", "shared", "--library", "version"]
  const activate = (name, ...options) => {
    const args = ["activate", name, ...bind, ...options]
    return json(...args, "--expect", json(...args, "--plan").after.activation).activation
  }
  const base = activate("verify", "--input", "version")
  const fixed = activate("fixed", "--fixed", "version")
  const initial = git("rev-parse", "HEAD")
  const database = join(state, "danube.db")
  cli(
    ["activate", "other", "--connection", "catalog", "--from-trial", "missing", "--plan"],
    /No admitted trial/,
  )
  assert.deepEqual(json("trial", "catalog", "shared", "--history", "--run", "missing").items, [])
  assert.deepEqual(json("registration", "verify", "--trials", base, "--key", "missing").items, [])
  const firstTip = JSON.parse(cli(["poll", "verify", "--tip", base], 3))
  assert.equal(firstTip.coverage.verdict.state, "missing")
  assert.equal(firstTip.coverage.verdict.subject.commit, initial)
  assert.equal(existsSync(database), false)
  git("switch", "-qc", "feature")
  write(helper, library.replace("v1:", "v2:"))
  write("version", "2.0.0\n")
  const tested = commit()
  const trial = [
    "trial",
    "catalog",
    "shared",
    "--ref",
    "feature",
    "--library",
    `version@${sha(read(helper))}`,
    "--input",
    "version",
  ]
  const plan = json(...trial, "--plan")
  const { run } = json(...trial, "--expect", plan.source)
  const result = finish(run)
  assert.equal(result.conclusion, "succeeded")
  const replace = ["replace", "verify", base, "--connection", "catalog", "--from-trial", run]
  const head = () => json("registration", "verify").activation
  git("switch", "-q", "main")
  cli([...replace, "--plan"], /must be integrated/)
  git("merge", "--ff-only", "feature")
  git("branch", "-D", "feature")
  cli([...replace.with(1, "fixed").with(2, fixed), "--plan"], /policy change/)
  const first = json(...replace, "--plan").after
  assert.equal(first.definition, tested)
  assert.equal(first.from_trial.revision, result.revision)
  assert.equal(first.from_trial.source, plan.source)
  assert.equal(first.from_trial.run, run)
  assert.equal(first.libraries[0].pinned, true)
  assert.equal(first.prior_period, "0")
  assert.equal(head(), base)
  const apply = [...replace, "--expect", first.activation]
  write(helper, library)
  commit()
  const differentHelper = git("rev-parse", "HEAD")
  cli(apply, /Library digest mismatch/)
  write(helper, library.replace("v1:", "v2:"))
  write(entry, original.replace("Shared", "Different"))
  commit()
  cli(apply, /inputs differ from trial/)
  write(entry, original)
  const latest = commit()
  cli(apply, /differs from preview/)
  const proposal = json(...replace, "--plan")
  assert.equal(proposal.after.definition, latest)
  json("pause", "verify", base)
  cli([...replace, "--plan"], /paused registration/)
  json("unpause", "verify", base)
  cli([...replace, "--expect", proposal.after.activation], /differs from preview/)
  assert.equal(head(), base)
  const approved = json(...replace, "--plan").after
  assert.equal(approved.prior_period, "2")
  assert.equal(approved.previous, base)
  await serve()
  json(...replace, "--expect", approved.activation)
  await stop()
  assert.equal(head(), approved.activation)
  const pointer = join(state, "registrations/verify")
  const saved = readFileSync(pointer)
  const raw = readFileSync(join(state, "objects", approved.activation))
  const incomplete = join(state, "..", "no-trials")
  mkdirSync(incomplete, { mode: 0o700 })
  for (const dir of ["objects", "registrations", "connections"]) {
    cpSync(join(state, dir), join(incomplete, dir), { recursive: true })
  }
  env.DANUBE_STATE = incomplete
  try {
    cli(["registration", "verify", "--trials", approved.activation], /Missing activation trial history/)
    cli(["poll", "verify"], /Missing activation trial history/)
    assert.equal(existsSync(join(incomplete, "danube.db")), false)
  } finally {
    env.DANUBE_STATE = state
  }
  // An unchanged run projection and activation cannot vouch for a broken
  // trial journal. Check the controller path with no CLI review in flight.
  const db = new DatabaseSync(database)
  const update = db.prepare("UPDATE transitions SET command=? WHERE run=? AND revision=2")
  const { command } = db.prepare("SELECT command FROM transitions WHERE run=? AND revision=2").get(run)
  try {
    update.run("{}", run)
    cli(["poll", "verify"], /conflict|invalid|unavailable/i)
  } finally {
    update.run(command, run)
    db.close()
  }
  // Rehash a complete, internally consistent activation at a different
  // definition. Only an independent read of Git can distinguish these.
  const unrelated = git(
    "commit-tree",
    `${tested}^{tree}`,
    "-p",
    initial,
    "-m",
    "Same files, unrelated history",
  )
  for (const definition of [unrelated, differentHelper]) {
    const record = JSON.parse(raw)
    const sample = JSON.parse(readFileSync(join(state, "objects", approved.snapshot)))
    record.definition = sample.base = definition
    const template = JSON.stringify(sample)
    record.snapshot = sha(template)
    const altered = JSON.stringify(record)
    const activation = sha(altered)
    const path = join(state, "objects", activation)
    const snapshot = join(state, "objects", record.snapshot)
    writeFileSync(snapshot, template, { mode: 0o600, flag: "wx" })
    writeFileSync(path, altered, { mode: 0o600, flag: "wx" })
    git("update-ref", "refs/heads/main", definition, latest)
    try {
      writeFileSync(pointer, JSON.stringify({ activation, paused: false }))
      assert.equal(json("poll", "verify", "--plan").checkout.subject, definition)
      cli(["poll", "verify"], /conflict/i)
    } finally {
      git("update-ref", "refs/heads/main", latest, definition)
      writeFileSync(pointer, saved)
      rmSync(path)
      rmSync(snapshot)
    }
  }
  assert.equal(json("doctor").controller.runs, 1)
  for (const change of [
    (link) => (link.run = "missing"),
    (link) => link.revision++,
    (link) => (link.source = sha("other")),
    (link) => (link.trial.branch = "other"),
  ]) {
    const record = JSON.parse(raw)
    change(record.from_trial)
    const altered = JSON.stringify(record)
    const activation = sha(altered)
    const path = join(state, "objects", activation)
    try {
      writeFileSync(path, altered, { mode: 0o600, flag: "wx" })
      writeFileSync(pointer, JSON.stringify({ activation, paused: false }))
      assert.throws(() => admin("audit"), /trial|template/i)
      cli(["poll", "verify"], /conflict|invalid|unavailable/i)
    } finally {
      writeFileSync(pointer, saved)
      rmSync(path)
    }
  }
  admin("audit")
  const verdict = ["verdict", "verify", approved.activation, latest]
  assert.equal(JSON.parse(cli(verdict, 3)).state, "missing")
  const fresh = json("poll", "verify", "--track", approved.activation)
  assert.notEqual(fresh.run, run)
  assert.equal(finish(fresh.run).conclusion, "succeeded")
  assert.equal(json(...verdict).run, fresh.run)
  const tip = ["poll", "verify", "--tip", approved.activation]
  assert.deepEqual(json(...tip).coverage.tracked, fresh)
  write("version", "3.0.0\n")
  const moved = commit()
  const later = json("poll", "verify")
  assert.equal(later.checkout.subject, moved)
  assert.equal(later.checkout.definition, latest)
  const laterWork = finish(later.receipt.run)
  assert.equal(laterWork.conclusion, "succeeded")
  assert.equal(json(...tip).coverage.tracked, undefined)
  assert.equal(cli(["logs", laterWork.jobs[0].attempt]).trim(), "v2:3.0.0")
  write("version", "2.0.0\n")
  rmSync(join(cwd, entry))
  commit()
  write(entry, original)
  commit()
  cli([...replace.with(2, approved.activation), "--plan"], /interrupted entry/)
  assert.equal(head(), approved.activation)
  rmSync(join(cwd, ".git"), { recursive: true })
  admin("audit")
  assert.deepEqual(json("registration", "verify", "--diff", approved.activation).after, approved)
  console.log(
    "Passed: reviewed merged trial, policy preservation, approval races, independent check and offline evidence",
  )
}
