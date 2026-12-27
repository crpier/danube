import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { interleaveCompilation } from "./compiler-race.mjs"
import { approvalService } from "./approval-service.mjs"

export async function delegatedTrial({
  file,
  env,
  cwd,
  cli,
  json,
  admin,
  git,
  sha,
  finish,
  serve,
  stop,
  update,
  org,
  initial,
  prior,
  tested,
  run,
  ask,
  sign,
  roster,
}) {
  const command = () => ["replace", "verify", prior, "--delegate-trial", roster()]
  const preview = () => json(...command(), "--plan")
  const approval = file("approval")
  const apply = (policy) => [...command(), "--expect", policy, "--approval", approval]
  const request = (person) => [...command(), "--request-review", run, person]
  const select = (person) => {
    const raw = cli(request(person))
    const packet = JSON.parse(raw)
    assert.equal(packet.definition, tested)
    assert.equal(packet.trial_reviewer.roster, roster())
    assert.equal(packet.from_trial.run, run)
    assert.equal(packet.trial_delegation, preview().policy)
    return { run, reviewer: person, signature: sign(raw, person) }
  }
  const save = (value) => writeFileSync(approval, JSON.stringify(value) + "\n", { mode: 0o600 })
  const first = preview()
  assert.equal(first.policy, sha(`danube-delegate-trial-v1:verify:${prior}:0:${roster()}`))
  assert.deepEqual(first.inputs, ["version"])
  assert.deepEqual(first.team, initial.trial_review_team)
  assert.deepEqual(first.evaluator, initial.evaluator)
  assert.deepEqual(first.prior, { registration: "verify", activation: prior })
  cli([...command().with(-1, sha("other")), "--plan"], /Stale trial delegation roster/)
  cli(request("manager"), /Ineligible trial reviewer/)
  cli(apply(first.policy).with(-1, "relative"), /Usage/)
  cli(apply(sha("different")), /differs from preview/)
  const before = select("maya")
  save(before)
  assert.equal(cli(apply(first.policy), 3), "")
  json("pause", "verify", prior)
  cli(apply(first.policy), /paused/)
  json("unpause", "verify", prior)
  cli(apply(first.policy), /differs from preview/)
  const second = preview()
  assert.equal(second.period, "2")
  assert.notEqual(first.policy, second.policy)
  cli(apply(second.policy), /trial review signature/)
  const ordinary = cli(ask("maya"))
  assert.equal(JSON.parse(ordinary).trial_delegation, undefined)
  save({ ...before, signature: sign(ordinary, "maya") })
  cli(apply(second.policy), /trial review signature/)
  const valid = select("maya")
  save({ ...valid, reviewer: "dev" })
  cli(apply(second.policy), /trial review signature/)
  save({ ...valid, input: "extra" })
  cli(apply(second.policy), /Invalid trial approval/)
  writeFileSync(approval, JSON.stringify(valid))
  cli(apply(second.policy), /canonical trial approval/)
  rmSync(approval)
  symlinkSync(file("missing"), approval)
  cli(apply(second.policy), /regular trial approval/)
  rmSync(approval)
  await serve()
  const { DANUBE_NATIVE_DIR, ...config } = env
  const service = (policy, error, code) =>
    approvalService(
      "delegate",
      "verify",
      cwd,
      config,
      {
        DANUBE_PRIOR: prior,
        DANUBE_ROSTER: roster(),
        DANUBE_POLICY: policy,
        DANUBE_APPROVAL: approval,
      },
      error,
      code,
    )
  service(second.policy, /Waiting for a signed trial approval/, 3)
  save(valid)
  service(second.policy, /Waiting for the exact trial commit/, 3)
  assert.equal(git("rev-parse", "HEAD"), initial.definition)
  git("commit", "--allow-empty", "-qm", "Diverge")
  cli(apply(second.policy), /continuity/)
  git("reset", "--hard", initial.definition)
  git("merge", "--ff-only", "feature")
  git("branch", "-D", "feature")
  const old = apply(second.policy)
  await interleaveCompilation({ cwd, env }, old, update, /trial review packet|trial review signature/)
  cli(old, /Stale trial delegation roster/)
  assert.equal(json("registration", "verify").activation, prior)
  org.members[1].teams = []
  update()
  const { policy } = preview()
  service(policy, /Ineligible trial reviewer/)
  const accepted = select("dev")
  save(accepted)
  const track = ["poll", "verify", "--track", `${prior}:team:${policy}`]
  const start = json(...track)
  assert.equal(start.event.activation, prior)
  assert.equal(finish(start.run).conclusion, "succeeded")
  const install = apply(policy)
  await interleaveCompilation(
    { cwd, env },
    install,
    () => git("commit", "--allow-empty", "-qm", "Move tip"),
    /branch changed/,
  )
  assert.equal(json("registration", "verify").activation, prior)
  cli(install, /continuity/)
  git("reset", "--hard", tested)
  const installed = service(policy)
  assert.notEqual(installed.activation, prior)
  assert.equal(JSON.parse(cli(["verdict", "verify", installed.activation, tested], 3)).state, "missing")
  await stop()
  await serve()
  assert.deepEqual(json(...install), installed)
  cli(track.with(-1, `${prior}:team:${second.policy}`), /Unexpected trial delegation/)
  cli(track.with(-1, `${prior}:team:`), /activation digest/)
  const check = json(...track)
  assert.equal(check.event.activation, installed.activation)
  assert.notEqual(check.run, start.run)
  assert.notEqual(check.run, run)
  assert.equal(finish(check.run).conclusion, "succeeded")
  assert.equal(json("registration", "verify", "--history").items[0].trial_delegation, policy)
  const diff = ["registration", "verify", "--diff", installed.activation]
  const after = json(...diff).after
  assert.equal(after.trial_delegation, policy)
  assert.equal(after.trial_review, accepted.signature)
  assert.equal(JSON.parse(after.trial_review_packet).trial_delegation, policy)
  save(valid)
  cli(install, /differs from delegated trial/)
  save(accepted)
  org.members[2].teams = []
  update()
  assert.deepEqual(json(...install), installed)
  const paused = json("pause", "verify", installed.activation)
  assert.deepEqual(json(...install), paused)
  json("unpause", "verify", installed.activation)
  await stop()
  const db = new DatabaseSync(file("state/danube.db"))
  const row = db
    .prepare("SELECT rowid,command FROM transitions WHERE run=? ORDER BY revision DESC LIMIT 1")
    .get(run)
  const change = db.prepare("UPDATE transitions SET command=? WHERE rowid=?")
  try {
    change.run("{}", row.rowid)
    assert.equal(json("status", run).conclusion, "succeeded")
    cli(track, /Tip history unavailable|controller/i)
    cli(install, /Cannot verify activation trial|controller/i)
  } finally {
    change.run(row.command, row.rowid)
    db.close()
  }
  const saved = readFileSync(file("state/registrations/verify"))
  const altered = JSON.parse(readFileSync(file(`state/objects/${installed.activation}`)))
  for (const swap of [second.policy, undefined]) {
    altered.trial_delegation = swap
    const raw = JSON.stringify(altered)
    const id = sha(raw)
    const path = file(`state/objects/${id}`)
    writeFileSync(path, raw, { flag: "wx" })
    try {
      writeFileSync(file("state/registrations/verify"), JSON.stringify({ activation: id, paused: false }))
      assert.throws(() => admin("audit"), /activation|registration/i)
      cli(track, /registration|delegation/i)
    } finally {
      writeFileSync(file("state/registrations/verify"), saved)
      rmSync(path)
    }
  }
  const archive = file("backup")
  const receipt = admin("backup", archive, "--history", "new") + "\n"
  writeFileSync(file("receipt"), receipt)
  env.DANUBE_STATE = file("restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  admin("restore", archive, "--receipt", file("receipt"), sha(receipt))
  cli(install, /differs from delegated trial/)
  rmSync(file("checkout/.git"), { recursive: true })
  rmSync(approval)
  admin("audit")
  assert.deepEqual(json(...diff).after, after)
  console.log(
    "Passed: delegated team trial selection, exact signed fast-forward, roster and tip races, fresh validation, restart and archived approval",
  )
}
