import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { newPublicKey } from "./login-keys.mjs"
import { pinHistory } from "./history-pin.mjs"

export async function trialReview({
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
  const key = join(home, "owner")
  const other = join(home, "other")
  const pub = newPublicKey(key)
  const alternate = newPublicKey(other)
  const proof = join(home, "review.sig")
  const sign = (raw, file = key, purpose = "danube-trial-review-v1") =>
    execFileSync("/usr/bin/ssh-keygen", ["-Y", "sign", "-q", "-n", purpose, "-f", file], {
      input: raw,
      encoding: "utf8",
    })
  const enable = ["activate", "verify", "--connection", "catalog", "--input", "version"]
  const policy = ["--trial-review-key", key + ".pub"]
  const setup = [...enable, ...policy]
  cli([...setup, ...policy, "--plan"], /one --trial-review-key/)
  cli([...setup, "--branch-queue", "latest", "--plan"], /Trial review requires/)
  cli([...setup.with(4, "--fixed"), "--plan"], /Trial review requires/)
  const initial = json(...setup, "--plan").after
  assert.equal(initial.trial_review_key, pub)
  assert.equal(initial.trial_review, undefined)
  cli([...enable, "--expect", initial.activation], /differs from preview/)
  const { activation: previous } = json(...setup, "--expect", initial.activation)
  git("switch", "-qc", "feature")
  const entry = "danube/pipelines/check.blood"
  write(entry, readFileSync(join(cwd, entry), "utf8").replace("Read version", "Proposed read"))
  const tested = commit()
  const trial = ["trial", "catalog", "check", "--ref", "feature", "--input", "version"]
  const plan = json(...trial, "--plan")
  const { run } = json(...trial, "--expect", plan.source)
  assert.equal(finish(run).conclusion, "succeeded")
  git("switch", "-q", "main")
  git("merge", "--no-ff", "-qm", "Integrate", "feature")
  git("branch", "-D", "feature")
  const replace = ["replace", "verify", previous, "--connection", "catalog", "--from-trial", run]
  const request = [...replace, "--request-review"]
  const review = [...replace, "--review", proof]
  cli([...replace, "--plan"], /--request-review/)
  cli([...replace, "--expect", sha("unsigned")], /--request-review/)
  cli([...replace, ...policy, "--plan"], /--from-trial/)
  cli([...review, "--request-review"], /--from-trial/)
  const original = cli(request)
  const packet = JSON.parse(original)
  assert.equal(original, JSON.stringify(packet) + "\n")
  assert.ok(!original.includes(home))
  assert.ok(!original.includes("1.2.3"))
  assert.deepEqual(packet.inputs, [{ path: "version", digest: sha("1.2.3\n") }])
  assert.equal(packet.entry_digest, sha(`${entry}\0${readFileSync(join(cwd, entry), "utf8")}`))
  assert.deepEqual(packet.libraries, [])
  assert.match(packet.initial_plan, /^[a-f0-9]{64}$/)
  assert.equal(packet.image, initial.image)
  assert.equal(packet.worker, initial.worker)
  assert.equal(packet.registration, "verify")
  assert.equal(packet.reviewer, pub)
  assert.equal(packet.previous, previous)
  assert.equal(packet.prior_period, "0")
  assert.equal(packet.connection, initial.connection)
  assert.equal(packet.definition, git("rev-parse", "HEAD"))
  assert.equal(packet.from_trial.run, run)
  assert.equal(packet.from_trial.source, plan.source)
  assert.equal(packet.from_trial.trial.commit, tested)
  assert.match(packet.proposal, /^[a-f0-9]{64}$/)
  for (const bad of [
    sign(original, other),
    sign(original, key, "danube-review-v1"),
    sign(original.trim()),
    sign(JSON.stringify({ ...packet, inputs: [] }) + "\n"),
    "invalid",
  ]) {
    writeFileSync(proof, bad)
    cli([...review, "--plan"], /trial review signature/)
  }
  writeFileSync(proof, sign(original))
  const signed = json(...review, "--plan").after
  assert.equal(signed.trial_review_packet, original)
  assert.equal(signed.module, packet.module)
  assert.deepEqual(signed.evaluator, packet.evaluator)
  assert.notEqual(signed.activation, packet.proposal)
  cli([...review, "--expect", packet.proposal], /differs from preview/)
  json("pause", "verify", previous)
  cli(request, /paused registration/)
  json("unpause", "verify", previous)
  cli([...review, "--expect", signed.activation], /trial review signature/)
  const resumed = cli(request)
  assert.equal(JSON.parse(resumed).prior_period, "2")
  writeFileSync(proof, sign(resumed))
  write("unrelated", "new commit\n")
  const subject = commit()
  cli([...review, "--plan"], /trial review signature/)
  assert.equal(json("registration", "verify").activation, previous)
  const raw = cli(request)
  const signature = sign(raw)
  writeFileSync(proof, signature)
  const approved = json(...review, "--plan").after
  assert.equal(approved.definition, subject)
  assert.equal(approved.trial_review_packet, raw)
  assert.equal(approved.trial_review, signature)
  const apply = [...review, "--expect", approved.activation]
  writeFileSync(proof, sign(resumed))
  cli(apply, /trial review signature/)
  writeFileSync(proof, signature)
  await serve()
  json(...apply)
  await stop()
  cli(apply, /Stale activation/)
  const pointer = join(state, "registrations/verify")
  const saved = readFileSync(pointer)
  const record = JSON.parse(readFileSync(join(state, "objects", approved.activation)))
  const template = JSON.parse(readFileSync(join(state, "objects", approved.snapshot)))
  assert.equal(sha(JSON.stringify(template.plan)), JSON.parse(raw).initial_plan)
  const unsigned = { ...record }
  delete unsigned.trial_review
  assert.equal(sha(JSON.stringify(unsigned)), JSON.parse(raw).proposal)
  const substitute = { ...unsigned, trial_review_key: alternate }
  const fake = { ...JSON.parse(raw), reviewer: alternate, proposal: sha(JSON.stringify(substitute)) }
  const forged = { ...substitute, trial_review: sign(JSON.stringify(fake) + "\n", other) }
  const stripped = { ...unsigned }
  delete stripped.trial_review_key
  for (const altered of [
    unsigned,
    stripped,
    forged,
    { ...record, trial_review: sign(resumed) },
    { ...record, prior_period: "4" },
  ]) {
    const text = JSON.stringify(altered)
    const activation = sha(text)
    const file = join(state, "objects", activation)
    writeFileSync(file, text, { flag: "wx", mode: 0o600 })
    try {
      writeFileSync(pointer, JSON.stringify({ activation, paused: false }))
      assert.throws(() => admin("audit"), /trial|activation/i)
      cli(["registration", "verify", "--diff", activation], /review|mismatch/i)
      cli(["replace", "verify", activation, ...enable.slice(2), "--plan"], /review|mismatch/i)
      cli(["poll", "verify"], /conflict|invalid|mismatch/i)
      cli(["poll", "verify", "--track", `${previous}:${activation}`], /review|mismatch/i)
      cli(["verdict", "verify", activation, subject], /establish|mismatch/i)
    } finally {
      writeFileSync(pointer, saved)
      rmSync(file)
    }
  }
  assert.equal(json("doctor").controller.runs, 1)
  const tracked = json("poll", "verify", "--track", approved.activation)
  const pair = ["poll", "verify", "--track", `${previous}:${approved.activation}`]
  assert.deepEqual(json(...pair), tracked)
  assert.notEqual(tracked.run, run)
  assert.equal(finish(tracked.run).conclusion, "succeeded")
  assert.equal(json("poll", "verify", "--tip", approved.activation).coverage.verdict.run, tracked.run)
  const rotate = ["replace", "verify", approved.activation, ...enable.slice(2)]
  const changed = json(...rotate, "--plan")
  assert.ok(changed.changes.includes("trial_review_key"))
  assert.equal(changed.after.trial_review_key, undefined)
  json(...rotate, "--expect", changed.after.activation)
  cli(pair, /Stale activation/)
  cli(pair.with(-1, `${approved.activation}:${changed.after.activation}`), /pinned trial reviewer/)
  cli(request.with(2, changed.after.activation), /No trial review key/)
  rmSync(join(cwd, ".git"), { recursive: true })
  for (const file of [key, key + ".pub", other, other + ".pub", proof]) rmSync(file)
  const diff = ["registration", "verify", "--diff", approved.activation]
  assert.deepEqual(json(...diff).after, approved)
  const pin = pinHistory(home, "trial-reviews", admin)
  const archive = join(home, "backup")
  const digest = admin("backup", archive)
  env.DANUBE_STATE = join(home, "restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  admin("restore", archive, digest, "--history", ...pin.args)
  admin("audit")
  assert.deepEqual(json(...diff).after, approved)
  assert.equal(
    json("registration", "verify", "--trials", approved.activation, "--run", run).items[0].archived,
    true,
  )
  console.log(
    "Passed: signed trial replacement, independent approval, stale period and tip refusal, signature verification, revocation and pinned restore",
  )
}
