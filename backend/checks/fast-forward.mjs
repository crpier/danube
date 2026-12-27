import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { approvalService } from "./approval-service.mjs"
import { interleaveCompilation } from "./compiler-race.mjs"
import { pinHistory } from "./history-pin.mjs"
import { newPublicKey } from "./login-keys.mjs"

export async function fastForward({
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
  initial,
}) {
  const key = join(home, "owner")
  const pub = newPublicKey(key)
  const proof = join(home, "approved trial.sig")
  const sign = (raw) =>
    execFileSync("/usr/bin/ssh-keygen", ["-Y", "sign", "-q", "-n", "danube-trial-review-v1", "-f", key], {
      input: raw,
      encoding: "utf8",
    })
  const setup = [
    "activate",
    "verify",
    "--connection",
    "catalog",
    "--input",
    "version",
    "--trial-review-key",
    key + ".pub",
  ]
  const prior = json(...setup, "--plan").after.activation
  json(...setup, "--expect", prior)
  git("switch", "-qc", "feature")
  const entry = "danube/pipelines/check.blood"
  write(entry, readFileSync(join(cwd, entry), "utf8").replace("Read version", "Candidate version"))
  const tested = commit()
  const trial = ["trial", "catalog", "check", "--ref", "feature", "--input", "version"]
  const plan = json(...trial, "--plan")
  const { run } = json(...trial, "--expect", plan.source)
  const replace = ["replace", "verify", prior, "--connection", "catalog", "--from-trial", run]
  const forward = [...replace, "--fast-forward"]
  const request = [...forward, "--request-review"]
  const preview = [...forward, "--review", proof, "--plan"]
  cli(request, /successful trial/)
  assert.equal(finish(run).conclusion, "succeeded")
  cli([...replace, "--request-review"], /must be integrated/)
  cli([...forward, "--plan"], /--from-trial/)
  cli(["activate", "other", ...request.slice(3)], /--from-trial/)
  git("commit", "--allow-empty", "-qm", "Further change")
  cli(request, /Trial branch changed/)
  git("reset", "--hard", tested)
  git("switch", "-q", "main")
  git("commit", "--allow-empty", "-qm", "Diverge")
  cli(request, /continuity/)
  git("reset", "--hard", initial)
  const original = cli(request)
  const packet = JSON.parse(original)
  assert.equal(packet.definition, tested)
  assert.equal(packet.from_trial.run, run)
  assert.equal(packet.reviewer, pub)
  assert.equal(packet.previous, prior)
  writeFileSync(proof, sign(original))
  const planned = json(...preview)
  await serve()
  await interleaveCompilation(
    { env, cwd },
    preview,
    () => git("update-ref", "refs/heads/feature", initial, tested),
    /current trial branch/,
  )
  git("update-ref", "refs/heads/feature", tested, initial)
  await interleaveCompilation(
    { env, cwd },
    request,
    () => git("update-ref", "refs/heads/main", tested, initial),
    /branch changed during activation/,
  )
  git("update-ref", "refs/heads/main", initial, tested)
  await stop()
  assert.equal(planned.fast_forward_from, initial)
  assert.equal(planned.after.trial_review_packet, original)
  assert.equal(existsSync(join(state, "objects", planned.after.activation)), false)
  assert.equal(json("registration", "verify").activation, prior)
  json("pause", "verify", prior)
  cli(request, /paused registration/)
  json("unpause", "verify", prior)
  cli(preview, /trial review signature/)
  const raw = cli(request)
  assert.equal(JSON.parse(raw).prior_period, "2")
  const signature = sign(raw)
  writeFileSync(proof, signature)
  const { after } = json(...preview)
  assert.notEqual(after.activation, planned.after.activation)
  const pair = ["poll", "verify", "--track", `${prior}:${after.activation}`]
  for (const bad of [`${prior}:`, `${prior}:${prior}`, `${pair[3]}:${prior}`, `bad:${prior}`]) {
    cli(pair.with(-1, bad), /activation digest/)
  }
  const { DANUBE_NATIVE_DIR, ...config } = env
  const service = (refusal, values = {}, status) =>
    approvalService(
      "adopt",
      "verify",
      cwd,
      { ...config, DANUBE_PORT: "auto" },
      {
        DANUBE_PROJECT: "catalog",
        DANUBE_PRIOR: prior,
        DANUBE_TRIAL: run,
        DANUBE_SIGNATURE: proof,
        DANUBE_EXPECT: after.activation,
        ...values,
      },
      refusal,
      status,
    )
  await serve()
  service(/Waiting for the exact trial commit/, {}, 3)
  assert.equal(json("registration", "verify").activation, prior)
  assert.equal(git("rev-parse", "HEAD"), initial)
  git("merge", "--ff-only", "feature")
  git("branch", "-D", "feature")
  git("commit", "--allow-empty", "-qm", "Already past the approved tip")
  service(/cannot fast-forward/)
  git("reset", "--hard", tested)
  assert.equal(cli([...replace, "--request-review"]), raw)
  assert.deepEqual(json(...preview).after, after)
  service(/differs from preview/, { DANUBE_EXPECT: sha("different") })
  writeFileSync(proof, sign(original))
  service(/trial review signature/)
  writeFileSync(proof, signature)
  assert.equal(json("registration", "verify").activation, prior)
  const apply = [...forward, "--review", proof, "--expect", after.activation]
  await interleaveCompilation(
    { env, cwd },
    apply,
    () => git("update-ref", "refs/heads/main", initial, tested),
    /branch changed during activation/,
  )
  assert.equal(json("registration", "verify").activation, prior)
  assert.ok(existsSync(join(state, "objects", after.activation)))
  // The staged successor is present but still unreachable. Observe the
  // predecessor, including after the branch moves to the approved commit.
  git("update-ref", "refs/heads/main", tested, initial)
  const old = json(...pair)
  assert.equal(old.event.activation, prior)
  assert.equal(old.event.subject, tested)
  assert.equal(old.event.tip.sequence, 1)
  assert.equal(finish(old.run).conclusion, "succeeded")
  const installed = service()
  assert.equal(installed.activation, after.activation)
  assert.equal(installed.paused, false)
  await stop()
  await serve()
  assert.deepEqual(service(), installed)
  writeFileSync(proof, sign(original))
  service(/differs from signed trial/)
  writeFileSync(proof, signature)
  const paused = json("pause", "verify", after.activation)
  assert.deepEqual(service(), paused)
  assert.equal(json("registration", "verify").paused, true)
  cli(pair, /paused/)
  json("unpause", "verify", after.activation)
  assert.equal(json("doctor").controller.runs, 2)
  assert.equal(JSON.parse(cli(["verdict", "verify", after.activation, tested], 3)).state, "missing")
  cli(pair.with(-1, `${sha("other")}:${after.activation}`), /direct signed/)
  cli(pair.with(-1, `${prior}:${planned.after.activation}`), /Stale activation/)
  cli(pair.with(-1, prior), /Stale activation/)
  const check = json(...pair)
  assert.equal(check.event.activation, after.activation)
  assert.equal(check.event.tip.sequence, 1)
  assert.equal(check.event.tip.resumes, 1)
  assert.notEqual(check.run, old.run)
  assert.notEqual(check.run, run)
  assert.deepEqual(json("poll", "verify", "--track", after.activation), check)
  assert.deepEqual(json("registration", "verify", "--tips", prior).items, [old])
  assert.equal(finish(check.run).conclusion, "succeeded")
  await stop()
  const pin = pinHistory(home, "forward", admin)
  const archive = join(home, "backup")
  const digest = admin("backup", archive)
  env.DANUBE_STATE = join(home, "recovered")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  admin("restore", archive, digest, "--history", ...pin.args)
  cli([...forward, "--review", proof, "--expect", after.activation], /recovery generation/)
  cli(pair, /paused/)
  rmSync(join(cwd, ".git"), { recursive: true })
  rmSync(proof)
  const diff = json("registration", "verify", "--diff", after.activation)
  assert.deepEqual(diff.after, after)
  assert.equal(diff.fast_forward_from, undefined)
  admin("audit")
  console.log(
    "Passed: signed fast-forward preview, exact tip adoption, pause and restart recovery, separate check and pinned restore",
  )
}
