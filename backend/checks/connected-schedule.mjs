import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const server = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-daily-"))
const state = join(home, "state")
const cwd = join(home, "repo")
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
function cli(args, error) {
  const p = spawnSync(bin, args, opts)
  if (p.error) throw p.error
  assert.equal(
    p.status,
    error instanceof RegExp ? 2 : (error ?? 0),
    `${args.join(" ")}: ${p.stderr || p.stdout}`,
  )
  if (error instanceof RegExp) {
    assert.match(p.stderr, error)
    assert.equal(p.stdout, "")
    return
  }
  return p.stdout
}
const json = (...args) => JSON.parse(cli(args))
const admin = (...args) =>
  execFileSync(server, args, { ...opts, cwd: env.DANUBE_STATE, stdio: "pipe" }).trim()
const object = (id) => join(state, "objects", id)
const sha = (text) => createHash("sha256").update(text).digest("hex")
const entry = join(cwd, "danube/pipelines/nightly.blood")
const date = (ms) => new Date(ms).toISOString().replace(".000Z", "Z")
const intended = Math.floor(Date.now() / 60000) * 60000 - 5 * 60000
const hour = new Date(intended).getUTCHours()
const minute = new Date(intended).getUTCMinutes()
const cron = `${minute} ${hour} * * *`
const daily = `ci.daily("main",${hour},${minute})`
const source = (request, use = "describe()") => `namespace pipeline
pub fn describe() -> ci.Definition<ci.NoInput> {
    ci.Definition<ci.NoInput> { defaults:ci.NoInput {},fields:[],triggers:${request} }
}
pub fn run(mut plan: ci.Plan) needs { ci.Manual,ci.Results } fails { ci.ReadError } {
    let _ = ci.read_form(mut plan,${use})?
    let job = ci.Task { id:"night",label:"Nightly",files:["version"],script:"cat version" }
    plan.stages.push(ci.Stage { label:"First",tasks:[job] })
}`
const commit = (text) => {
  if (text === null) rmSync(entry)
  else writeFileSync(entry, text)
  git("add", ".")
  git("commit", "-qm", "Change schedule")
  return git("rev-parse", "HEAD")
}
const trial = ["trial", "catalog", "nightly", "--ref", "main"]
const args = ["--connection", "catalog", "--pipeline", "nightly", "--input", "version"]
const activate = ["activate", "required", ...args]
const pointer = join(state, "registrations/required")
try {
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  git("init", "-q", "-b", "main")
  writeFileSync(join(cwd, "version"), "one\n")
  commit(source('ci.daily("../main",1,2)'))
  const connect = ["connect", "--repository", "catalog", "main"]
  json(...connect, "--expect", json(...connect, "--plan").id)
  cli([...trial, "--describe"], /Invalid manual form/)
  commit(source('ci.daily("main",24,0)'))
  cli([...trial, "--describe"], /Invalid manual form/)
  commit(source('ci.on_push("side")'))
  assert.equal(json(...trial, "--describe").form.triggers.branch, "side")
  assert.equal(json(...trial, "--input", "version", "--plan").form.triggers.branch, "side")
  cli([...activate, "--plan"], /connected branch/)
  commit(
    source(
      'ci.on_push("main")',
      `ci.Definition<ci.NoInput> { defaults:ci.NoInput {},fields:[],triggers:${daily} }`,
    ),
  )
  cli([...activate, "--plan"], /description differs/)
  const approved = commit(source(daily))
  const form = json(...trial, "--describe").form
  assert.deepEqual(form, {
    defaults: "{}",
    fields: [],
    triggers: { branch: "main", daily: { hour, minute } },
  })
  cli([...trial, "--input", "version", "--parameters", "{}", "--plan"], /parameters/)
  assert.ok(!existsSync(pointer))
  assert.ok(!existsSync(join(state, "danube.db")))
  const preview = json(...activate, "--plan")
  const plan = preview.after
  assert.deepEqual(
    preview.next_utc,
    Array.from({ length: 5 }, (_, i) => date(intended + 86400000 * (i + 1))),
  )
  assert.equal(plan.cron, cron)
  assert.deepEqual(plan.form, form)
  assert.equal(plan.definition, approved)
  cli(["activate", "other", approved, "main", ...args.slice(2), "--plan"], /connection/)
  cli([...activate, "--cron", cron, "--plan"], /connection/)
  const { activation } = json(...activate, "--expect", plan.activation)
  const schedule = () => json("schedule", "required")
  assert.equal(schedule().due, null)
  assert.equal(schedule().next[0], date(intended + 86400000))
  assert.deepEqual(schedule().next, preview.next_utc)
  assert.equal(json("registration", "required", "--diff", activation).next_utc, undefined)
  // Change only the test installation's cursor. A new approved schedule
  // starts prospectively and never backfills its proposal period.
  const head = JSON.parse(readFileSync(pointer))
  writeFileSync(pointer, JSON.stringify({ ...head, since: date(intended - 60000) }))
  assert.equal(schedule().due, date(intended))
  const tick = ["tick", "required", activation]
  // An absent entry blocks a due start without consuming its minute.
  git("switch", "-qc", "remove")
  const missing = commit(null)
  git("update-ref", "refs/heads/main", missing, approved)
  cli(tick, /interrupted/)
  assert.deepEqual(json("occurrences", "required").items, [])
  git("update-ref", "refs/heads/main", approved, missing)
  git("switch", "-q", "main")
  writeFileSync(join(cwd, "version"), "two\n")
  const tip = commit(source('ci.on_push("main")'))
  const scheduled = json(...tick).latest
  assert.equal(scheduled.cron, cron)
  assert.equal(scheduled.intended, date(intended))
  assert.equal(scheduled.decision, "enqueued")
  assert.deepEqual(json(...tick).latest, scheduled)
  assert.equal(JSON.parse(cli(["verdict", "required", activation, tip], 3)).state, "missing")
  cli(["supervise", "--once"])
  const work = json("status", scheduled.run)
  assert.equal(work.checkout.subject, tip)
  assert.equal(work.checkout.definition, approved)
  assert.equal(work.checkout.intended, date(intended))
  assert.equal(cli(["logs", work.jobs[0].attempt]), "two\n")
  const replace = ["replace", "required", activation, ...args]
  const change = json(...replace, "--plan")
  assert.ok(change.changes.includes("schedule") && change.changes.includes("triggers"))
  assert.equal(change.after.cron, "")
  assert.equal(change.next_utc, undefined)
  assert.equal(schedule().cron, cron)
  // A rehashed activation cannot substitute a different schedule even
  // if the registration pointer and the cron syntax look valid.
  const original = readFileSync(pointer)
  const record = JSON.parse(readFileSync(object(activation)))
  const altered = JSON.stringify({ ...record, cron: `${minute} ${(hour + 1) % 24} * * *` })
  const bad = sha(altered)
  writeFileSync(object(bad), altered, { mode: 0o600 })
  writeFileSync(pointer, JSON.stringify({ ...head, activation: bad }))
  cli(["schedule", "required"], /conflict|schedule|calendar/i)
  assert.throws(() => admin("audit"), /Invalid activated template/)
  writeFileSync(pointer, original)
  rmSync(object(bad))
  const next = json(...replace, "--expect", change.after.activation)
  assert.equal(next.since, undefined)
  cli(tick, /Stale activation/)
  cli(["schedule", "required"], /No schedule/)
  assert.deepEqual(json("occurrences", "required").items, [scheduled])
  // The next activation is eligible on two named days. Check the
  // controller's calendar against independent UTC dates, including a gap.
  commit(source('ci.weekly("main",[.Sat,.Mon,.Sat],9,0)'))
  cli([...trial, "--describe"], /Invalid manual form/)
  const at = Math.floor(Date.now() / 60000) * 60000 - 2 * 60000
  const time = new Date(at)
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
  const days = [time.getUTCDay(), (time.getUTCDay() + 3) % 7].sort().reverse()
  const h = time.getUTCHours()
  const m = time.getUTCMinutes()
  const weekly = `ci.weekly("main",[.${names[days[0]]},.${names[days[1]]}],${h},${m})`
  const selected = commit(source(weekly))
  const proposal = replace.with(2, next.activation)
  const weeklyPlan = json(...proposal, "--plan")
  const rule = `${m} ${h} * * ${days[1]},${days[0]}`
  assert.equal(weeklyPlan.after.cron, rule)
  assert.deepEqual(weeklyPlan.after.form.triggers.weekly, {
    days: days.map((d) => names[d].toLowerCase()),
    hour: h,
    minute: m,
  })
  const upcoming = [3, 7, 10, 14, 17].map((n) => date(at + n * 86400000))
  assert.deepEqual(weeklyPlan.next_utc, upcoming)
  const enabled = json(...proposal, "--expect", weeklyPlan.after.activation)
  assert.equal(schedule().due, null)
  assert.deepEqual(schedule().next, upcoming)
  const weeklyTick = tick.with(2, enabled.activation)
  writeFileSync(pointer, JSON.stringify({ ...enabled, since: date(at - 60000) }))
  const approvedWeekly = JSON.parse(readFileSync(object(enabled.activation)))
  const forgery = JSON.stringify({ ...approvedWeekly, cron: `${m} ${h} * * ${days[0]}` })
  const wrong = sha(forgery)
  writeFileSync(object(wrong), forgery)
  writeFileSync(pointer, JSON.stringify({ ...enabled, activation: wrong, since: date(at - 60000) }))
  cli(weeklyTick.with(2, wrong), /conflict|schedule|calendar/i)
  assert.throws(() => admin("audit"), /Invalid activated template/)
  rmSync(object(wrong))
  writeFileSync(pointer, JSON.stringify({ ...enabled, since: date(at - 60000) }))
  const occurrence = json(...weeklyTick).latest
  assert.equal(occurrence.intended, date(at))
  assert.equal(occurrence.cron, rule)
  assert.equal(occurrence.decision, "enqueued")
  assert.deepEqual(json(...weeklyTick).latest, occurrence)
  cli(["supervise", "--once"])
  assert.equal(json("status", occurrence.run).conclusion, "succeeded")
  assert.equal(JSON.parse(cli(["verdict", "required", enabled.activation, selected], 3)).state, "missing")
  assert.deepEqual(json("occurrences", "required").items, [occurrence, scheduled])
  // Keep the new intended minute strictly after the prior activation's
  // decision, even if the two minutes straddle midnight.
  commit(source('ci.at_hours("main",[.Mon],[12,0,12],5)'))
  cli([...trial, "--describe"], /Invalid manual form/)
  const recent = at + 60000
  const firstHour = new Date(recent).getUTCHours()
  const offset = new Date(recent).getUTCMinutes()
  const hours = [firstHour, (firstHour + 16) % 24, (firstHour + 8) % 24]
  const dailyHours = `ci.at_hours("main",[.Mon,.Tue,.Wed,.Thu,.Fri,.Sat,.Sun],[${hours}],${offset})`
  const multiple = commit(source(dailyHours))
  const multiProposal = replace.with(2, enabled.activation)
  const multiPlan = json(...multiProposal, "--plan")
  const canonical = [...hours].sort((a, b) => a - b).join(",")
  assert.equal(multiPlan.after.cron, `${offset} ${canonical} * * *`)
  assert.deepEqual(multiPlan.after.form.triggers.at_hours.hours, hours)
  assert.ok(multiPlan.changes.includes("schedule") && multiPlan.changes.includes("triggers"))
  assert.deepEqual(
    multiPlan.next_utc,
    [1, 2, 3, 4, 5].map((n) => date(recent + n * 8 * 3600000)),
  )
  const multiHead = json(...multiProposal, "--expect", multiPlan.after.activation)
  assert.deepEqual(schedule().next, multiPlan.next_utc)
  assert.equal(schedule().due, null)
  const active = { ...multiHead, since: date(at) }
  const multiTick = tick.with(2, active.activation)
  const stored = JSON.parse(readFileSync(object(active.activation)))
  const reduced = JSON.stringify({ ...stored, cron: `${offset} ${firstHour} * * *` })
  const reducedId = sha(reduced)
  writeFileSync(object(reducedId), reduced)
  writeFileSync(pointer, JSON.stringify({ ...active, activation: reducedId }))
  cli(multiTick.with(2, reducedId), /conflict|schedule|calendar/i)
  assert.throws(() => admin("audit"), /Invalid activated template/)
  writeFileSync(pointer, JSON.stringify(active))
  rmSync(object(reducedId))
  assert.equal(schedule().due, date(recent))
  const started = json(...multiTick).latest
  assert.equal(started.intended, date(recent))
  assert.equal(started.cron, multiPlan.after.cron)
  assert.equal(started.decision, "enqueued")
  assert.deepEqual(json(...multiTick).latest, started)
  cli(["supervise", "--once"])
  assert.equal(json("status", started.run).conclusion, "succeeded")
  assert.equal(JSON.parse(cli(["verdict", "required", active.activation, multiple], 3)).state, "missing")
  const decisions = [started, occurrence, scheduled]
  assert.deepEqual(json("occurrences", "required").items, decisions)
  const archive = join(home, "archive")
  const manifest = admin("backup", archive)
  rmSync(cwd, { recursive: true })
  mkdirSync(cwd)
  env.DANUBE_STATE = join(home, "restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  admin("restore", archive, manifest)
  assert.deepEqual(json("occurrences", "required").items, decisions)
  assert.deepEqual(json("registration", "required", "--diff", active.activation).after, multiPlan.after)
  assert.deepEqual(json("registration", "required", "--diff", enabled.activation).after, weeklyPlan.after)
  assert.deepEqual(json("registration", "required", "--diff", next.activation).before.form, form)
  admin("audit")
  console.log(
    "Passed: pure trigger description, daily, weekly and multiple UTC hours, prospective activation, pinned schedule, replacement, tamper refusal and offline restore",
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
