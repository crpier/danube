import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

// Run after the original checks have finished and their definitions and
// upstream checkout have both been removed. Only the local mirror remains.
export function refreshBase({
  call,
  env,
  controller,
  git,
  repo,
  input,
  record,
  pair,
  activation,
  pr,
  queue,
  head,
  bad,
  cancelled,
  pullRun,
}) {
  const state = env.DANUBE_STATE
  const refresh = ["refresh-base", "review", pr]
  const plan = [...refresh, "--plan"]
  const unchanged = () => assert.equal(call(["registration", "review"]).activation, pr)
  assert.match(call(["refresh-base", "private", activation, "--plan"], 2), /pull request or merge queue/)
  for (const flags of [[], ["--expect"], ["--plan", "extra"], ["--expect", "wrong"]]) {
    assert.match(call([...refresh, ...flags], 2), /Usage:/)
  }
  call(["pause", "review", pr])
  const tip = ["pushes", "review", pr, "--tip"]
  assert.match(call(tip, 2, "refresh-pull-ok"), /paused/)
  assert.match(call(plan, 2, "refresh-pull-base"), /paused/)
  assert.equal(readFileSync(record, "utf8"), "")
  call(["unpause", "review", pr])
  assert.equal(call(tip, 0, "refresh-pull-ok").coverage.tracked, undefined)
  assert.match(call(plan, 2, "refresh-pull-ok"), /unchanged/)
  const file = join(input, "pr")
  const value = JSON.parse(readFileSync(file))
  assert.equal(value.base.sha, cancelled)
  value.base.sha = bad
  writeFileSync(
    join(input, "pause"),
    JSON.stringify({ bin: join(env.DANUBE_BACKEND, "danube"), state, activation: pr }),
  )
  assert.match(call(tip, 2, "refresh-pull-interrupted"), /changed during GitHub observation/)
  writeFileSync(file, JSON.stringify(value))
  for (const mode of ["closed", "fork", "retarget", "broad", "revoke", "invalid"]) {
    call(plan, 2, `refresh-pull-${mode}`)
    assert.ok(readFileSync(record, "utf8").endsWith("installation/token\n"))
    unchanged()
  }
  const preview = call(plan, 0, "refresh-pull-ok")
  assert.ok(readFileSync(record, "utf8").endsWith("repositories/465/pulls/42\ninstallation/token\n"))
  assert.equal(preview.changes.length, 1)
  const first = preview.after.activation
  assert.notEqual(first, pr)
  const prior = String(2 * call(["registration", "review"]).resumes)
  assert.deepEqual(preview.after, {
    ...preview.before,
    previous: pr,
    activation: first,
    prior_period: prior,
    github: { ...preview.before.github, pull_request: { number: 42, base: bad } },
  })
  const apply = [...refresh, "--expect", first]
  assert.match(call(apply, 2, "refresh-pull-base"), /differs from preview/)
  unchanged()
  const interrupted = call(apply, 2, "refresh-pull-interrupted")
  const error = join(dirname(record), "pause-error")
  if (existsSync(error)) throw new Error(readFileSync(error, "utf8"))
  assert.match(interrupted, /changed during GitHub observation/)
  unchanged()
  assert.match(call(apply, 2, "refresh-pull-ok"), /differs from preview/)
  unchanged()
  const freshPlan = call(plan, 0, "refresh-pull-ok")
  const next = freshPlan.after.activation
  assert.notEqual(next, first)
  assert.deepEqual(freshPlan.after, {
    ...preview.after,
    activation: next,
    prior_period: String(Number(prior) + 2),
  })
  assert.equal(call(apply.with(-1, next), 0, "refresh-pull-ok").activation, next)
  assert.match(call(tip, 2, "refresh-pull-ok"), /Stale activation/)
  assert.match(call(apply, 2, "refresh-pull-ok"), /Stale activation/)
  assert.equal(readFileSync(record, "utf8"), "")
  assert.deepEqual(call(["registration", "review", "--diff", next]).after, freshPlan.after)
  for (const name of [`github-app-${next}.pem`, `github-check-${next}.pem`, `github-${next}.key`]) {
    assert.ok(!existsSync(join(state, name)))
  }
  assert.equal(call(["verdict", "review", next, head], 3).state, "missing")
  git(repo, "update-ref", `refs/danube/github/${next}`, head)
  assert.match(call(["poll", "review"], 2, "refresh-pull-ok"), /conflict/i)
  writeFileSync(
    join(state, `github-app-${next}.pem`),
    pair.privateKey.export({ format: "pem", type: "pkcs1" }),
    { mode: 0o600 },
  )
  assert.match(call(["poll", "review"], 2, "refresh-pull-base"), /conflict/i)
  const fresh = call(["poll", "review"], 0, "refresh-pull-ok")
  assert.equal(fresh.checkout.subject, head)
  assert.equal(fresh.checkout.pull_request.base, bad)
  assert.notEqual(fresh.receipt.run, pullRun.receipt.run)
  execFileSync(join(env.DANUBE_BACKEND, "danube"), ["cancel", fresh.receipt.run], { cwd: repo, env })
  const target = ["refresh-base", "queue", queue]
  assert.match(call([...target, "--plan"], 2, "queue-ok"), /unchanged/)
  const proposed = call([...target, "--plan"], 0, "queue-base")
  assert.equal(proposed.after.github.queue_base, "a".repeat(40))
  assert.equal(proposed.after.snapshot, proposed.before.snapshot)
  assert.equal(proposed.after.previous, queue)
  assert.equal(proposed.after.prior_period, String(2 * (call(["registration", "queue"]).resumes ?? 0)))
  const id = proposed.after.activation
  assert.equal(call([...target, "--expect", id], 0, "queue-base").activation, id)
  assert.ok(
    readFileSync(record, "utf8").endsWith("repositories/465/git/ref/heads/main\ninstallation/token\n"),
  )
  assert.deepEqual(call(["pushes", "queue", id]), { pending: [] })
  assert.equal(call(["verdict", "queue", id, head, "--merge-group", "pr-2"], 3).state, "missing")
  execFileSync(controller, ["audit"], { env, cwd: state })
}
