import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { interleaveCompilation } from "./compiler-race.mjs"
import { approvalService } from "./approval-service.mjs"
import { newPublicKey } from "./login-keys.mjs"
import { delegatedTrial } from "./delegated-trial.mjs"

export async function trialTeam({
  home,
  state,
  cwd,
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
  env,
}) {
  const file = (id) => join(home, id)
  const save = (path, body) => writeFileSync(path, JSON.stringify(body), { mode: 0o600 })
  const apply = (...args) => json(...args, "--expect", json(...args, "--plan").digest)
  const reviewers = ["maya", "dev"]
  const members = ["manager", ...reviewers].map((id) => ({
    id,
    active: true,
    kind: "person",
    key: newPublicKey(file(id)),
    ...(id === "manager" ? { teams: ["maintainers"] } : {}),
  }))
  const team = { name: "maintainers" }
  const org = {
    id: { name: "north" },
    registrations: ["verify"],
    members: members.map(({ id }) => ({
      person: { name: id },
      period: 1,
      active: true,
      teams: [id === "manager" ? "admins" : "maintainers"],
    })),
    membership_team: { name: "admins" },
    managed_teams: [{ team }],
  }
  const input = { observed: new Date().toISOString(), members, check_organizations: [org] }
  const roster = file("roster.json")
  save(roster, input)
  const custodians = ["left", "right"]
  const keys = custodians.flatMap((id) => {
    newPublicKey(file(id))
    return [id, file(`${id}.pub`)]
  })
  const request = json("recovery", "request", "new", roster, "setup", ...keys)
  const { installation } = request.request
  const packet = file("recovery.json")
  save(packet, request)
  const signed = custodians.map((id) => {
    const args = ["recovery", "sign", installation.id, id, packet]
    const proof = json(...args, "--expect", json(...args, "--plan").digest, "--key", file(id))
    const path = file(`${id}.json`)
    save(path, proof)
    return path
  })
  let head = apply("recovery", "apply", packet, ...signed)
  const update = () => {
    input.observed = new Date().toISOString()
    save(roster, input)
    head = apply("roster", "set", head.revision, roster)
  }
  const base = ["activate", "verify", "--connection", "catalog", "--input", "version"]
  const policy = ["--trial-review-team", "north", "maintainers"]
  const setup = [...base, ...policy]
  for (const bad of [setup.with(1, "other"), setup.with(-1, "admins"), setup.with(-2, "south")])
    cli([...bad, "--plan"], /managed trial review team/)
  cli([...setup, ...policy, "--plan"], /one --trial-review-team/)
  cli([...setup, "--trial-review-key", file("maya.pub"), "--plan"], /one --trial-review-key/)
  const initial = json(...setup, "--plan").after
  assert.deepEqual(initial.trial_review_team, { installation, organization: org.id, team })
  assert.equal(initial.trial_reviewer, undefined)
  const prior = json(...setup, "--expect", initial.activation).activation
  git("switch", "-qc", "feature")
  const entry = "danube/pipelines/check.blood"
  write(entry, readFileSync(join(cwd, entry), "utf8").replace("Read version", "Team review"))
  const tested = commit()
  const trial = ["trial", "catalog", "check", "--ref", "feature", "--input", "version"]
  const { run } = json(...trial, "--expect", json(...trial, "--plan").source)
  assert.equal(finish(run).conclusion, "succeeded")
  git("switch", "-q", "main")
  const replace = ["replace", "verify", prior, "--connection", "catalog", "--from-trial", run]
  const prefix = [...replace, "--fast-forward"]
  const ask = (id) => [...prefix, "--reviewer", id, "--request-review"]
  const signature = file("review.sig")
  const review = (id) => [...prefix, "--reviewer", id, "--review", signature]
  const sign = (raw, id) =>
    execFileSync(
      "/usr/bin/ssh-keygen",
      ["-Y", "sign", "-q", "-n", "danube-trial-review-v1", "-f", file(id)],
      { input: raw, encoding: "utf8" },
    )
  if (process.argv.includes("--delegate")) {
    return delegatedTrial({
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
      roster: () => head.revision,
    })
  }
  cli([...prefix, "--request-review"], /--reviewer PERSON/)
  cli(ask("manager"), /Ineligible trial reviewer/)
  const first = cli(ask("maya"))
  const proposed = JSON.parse(first)
  assert.deepEqual(proposed.trial_review_team, initial.trial_review_team)
  assert.equal(proposed.reviewer, members[1].key)
  assert.deepEqual(proposed.trial_reviewer.signer, {
    person: { name: "maya" },
    period: 1,
    team,
    key: members[1].key,
  })
  assert.equal(proposed.trial_reviewer.roster, head.revision)
  assert.equal(Date.parse(proposed.trial_reviewer.expires), Date.parse(input.observed) + 86400000)
  writeFileSync(signature, sign(first, "maya"))
  cli([...review("dev"), "--plan"], /trial review signature/)
  const stale = json(...review("maya"), "--plan").after
  const attempt = [...review("maya"), "--expect", stale.activation]
  cli(attempt, 3)
  git("merge", "--ff-only", "feature")
  await serve()
  // Even when the selected person stays eligible, a later observation
  // invalidates the signed packet prepared against the earlier directory.
  await interleaveCompilation({ cwd, env }, attempt, update, /trial review signature/)
  assert.equal(json("registration", "verify").activation, prior)
  org.members[1].teams = []
  update()
  cli(attempt, /Ineligible trial reviewer/)
  const raw = cli(ask("dev"))
  assert.equal(cli([...replace, "--reviewer", "dev", "--request-review"]), raw)
  writeFileSync(signature, sign(raw, "dev"))
  const approved = json(...review("dev"), "--plan").after
  assert.equal(approved.definition, tested)
  assert.equal(approved.trial_reviewer.roster, head.revision)
  assert.equal(approved.trial_review_packet, raw)
  const install = [...review("dev"), "--expect", approved.activation]
  const { DANUBE_NATIVE_DIR, ...config } = env
  const service = (person, error) =>
    approvalService(
      "team-adopt",
      "verify",
      cwd,
      config,
      {
        DANUBE_PROJECT: "catalog",
        DANUBE_PRIOR: prior,
        DANUBE_TRIAL: run,
        DANUBE_REVIEWER: person,
        DANUBE_SIGNATURE: signature,
        DANUBE_EXPECT: approved.activation,
      },
      error,
    )
  service("maya", /Ineligible trial reviewer/)
  const installed = service("dev")
  org.members[2].teams = []
  update()
  assert.deepEqual(json(...install), installed)
  service("maya", /differs from signed trial/)
  await stop()
  const pointer = join(state, "registrations/verify")
  const saved = readFileSync(pointer)
  const record = JSON.parse(readFileSync(join(state, "objects", approved.activation)))
  const diff = ["registration", "verify", "--diff", approved.activation]
  // Re-sign a packet with the actual reviewer's key after assigning it
  // to a genuine roster revision which no longer authorized the reviewer.
  const altered = structuredClone(record)
  delete altered.trial_review
  altered.trial_reviewer.roster = head.revision
  const forgery = {
    ...JSON.parse(raw),
    trial_reviewer: altered.trial_reviewer,
    proposal: sha(JSON.stringify(altered)),
  }
  const forged = {
    ...record,
    trial_reviewer: altered.trial_reviewer,
    trial_review: sign(JSON.stringify(forgery) + "\n", "dev"),
  }
  const text = JSON.stringify(forged)
  const fake = sha(text)
  const path = join(state, "objects", fake)
  writeFileSync(path, text, { flag: "wx", mode: 0o600 })
  try {
    save(pointer, { activation: fake, paused: false })
    assert.throws(() => admin("audit"), /activation trial reviewer/i)
    cli(diff.with(-1, fake), /historical trial reviewer/)
    cli(["poll", "verify"], /conflict|invalid|mismatch/i)
  } finally {
    writeFileSync(pointer, saved)
    rmSync(path)
  }
  const tracked = json("poll", "verify", "--track", `${prior}:${approved.activation}`)
  assert.notEqual(tracked.run, run)
  assert.equal(finish(tracked.run).conclusion, "succeeded")
  const history = json("registration", "verify", "--history")
  assert.deepEqual(history.items[0].trial_reviewer, approved.trial_reviewer)
  const next = [...replace.with(2, approved.activation), "--reviewer", "dev", "--request-review"]
  cli(next, /Ineligible trial reviewer/)
  json("roster", "suspend", head.revision)
  cli(next, /live guarded/)
  assert.deepEqual(json(...diff).after, approved)
  const explicit = ["replace", "verify", approved.activation, ...base.slice(2)]
  assert.ok(json(...explicit, "--plan").changes.includes("trial_review_team"))
  const archive = file("backup")
  const receipt = admin("backup", archive, "--history", "new") + "\n"
  const evidence = file("receipt")
  writeFileSync(evidence, receipt)
  env.DANUBE_STATE = file("restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  admin("restore", archive, "--receipt", evidence, sha(receipt))
  rmSync(join(cwd, ".git"), { recursive: true })
  admin("audit")
  assert.deepEqual(json(...diff).after, approved)
  console.log(
    "Passed: managed trial team, roster change during compilation, withdrawal, signed replacement, replay and historical membership after restore",
  )
}
