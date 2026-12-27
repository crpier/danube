import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

// Keep the checked commit fixed while changing its tag object. The
// operator's review, isolated Git transfer and API read must all agree.
export function appTag({ call, git, repo, source, input, state, record, key, activate, app, head, bin }) {
  const name = "versions/v1"
  const reference = `refs/tags/${name}`
  const annotate = (message) => git(source, "tag", "-fa", name, "-m", message, head)
  annotate("approved")
  const object = git(source, "rev-parse", reference)
  git(repo, "fetch", "--no-tags", source, `${reference}:${reference}`)
  const args = ["activate", "tagged", activate[2], "--tag", reference, ...activate.slice(4), ...app]
  const plan = call([...args, "--plan"]).after
  assert.deepEqual(plan.tag, { reference, object, commit: head })
  const { activation } = call([...args, "--expect", plan.activation])
  const mirror = `refs/danube/github/${activation}`
  const poll = ["poll", "tagged", "--fetch", activation]
  const verdict = ["verdict", "tagged", activation, head]
  assert.match(call(poll, 2, "tag-ok"), /private RSA key/)
  const privateKey = join(state, `github-app-${activation}.pem`)
  writeFileSync(privateKey, readFileSync(key), { mode: 0o600 })
  for (const flags of [["--watch"], ["--next"]]) {
    assert.match(call(["pushes", "tagged", activation, ...flags], 2, "tag-ok"), /explicit poll/)
    assert.equal(readFileSync(record, "utf8"), "")
  }
  git(repo, "update-ref", reference, head)
  assert.match(call(poll, 2, "lost"), /revocation unconfirmed/)
  assert.equal(git(repo, "for-each-ref", mirror), "")
  annotate("replacement")
  assert.match(call(poll, 2, "tag-ok"), /Git tag changed/)
  assert.ok(!readFileSync(record, "utf8").includes("git/ref/"))
  assert.notEqual(git(repo, "rev-parse", mirror), object)
  assert.equal(git(repo, "rev-parse", `${mirror}^{commit}`), head)
  git(source, "update-ref", reference, object)
  writeFileSync(join(input, "tag"), object)
  const endpoint = "repositories/465/git/ref/tags/versions/v1"
  const requests = () => readFileSync(record, "utf8").trim().split("\n")
  const tip = ["pushes", "tagged", activation, "--tip"]
  const missing = call(tip, 3, "tag-ok").coverage
  assert.deepEqual(missing.tag, { approved: plan.tag, latest: null })
  assert.equal(missing.verdict.state, "missing")
  assert.equal(requests().filter((p) => p === "installation/token").length, 1)
  assert.notEqual(git(repo, "rev-parse", mirror), object)
  writeFileSync(join(input, "pause"), JSON.stringify({ bin, state, activation, registration: "tagged" }))
  assert.match(call(tip, 2, "tag-interrupted"), /changed during GitHub observation/)
  for (const mode of ["missing", "object", "kind", "repository", "ref", "revoke"]) {
    call(tip, 2, `tag-${mode}`)
    assert.deepEqual(requests().slice(-2), [endpoint, "installation/token"])
    assert.match(call(poll, 2, `tag-${mode}`), /conflict/i)
    assert.deepEqual(requests().slice(-2), [endpoint, "installation/token"])
    assert.equal(call(verdict, 3).state, "missing")
  }
  const accepted = call([...poll, "--expect", head], 0, "tag-ok")
  assert.deepEqual(requests().slice(-2), [endpoint, "installation/token"])
  assert.equal(requests().filter((p) => p === "installation/token").length, 2)
  assert.deepEqual(accepted.checkout.tag, plan.tag)
  assert.equal(git(repo, "rev-parse", mirror), object)
  assert.equal(git(repo, "rev-parse", reference), head)
  assert.equal(call(["poll", "tagged"], 0, "tag-missing").receipt.run, accepted.receipt.run)
  assert.equal(readFileSync(record, "utf8"), "")
  assert.equal(call(tip, 3, "tag-ok").coverage.verdict.run, accepted.receipt.run)
  return { activation, verdict, run: accepted.receipt.run, pin: plan.tag, tip }
}

// The provider reports the exact same tag object again. Keep the prior
// verdict and webhook history, but require a new operator decision and run.
export function recreateTag({
  call,
  env,
  bin,
  controller,
  git,
  repo,
  source,
  input,
  record,
  tagged,
  head,
  key,
  offline,
}) {
  const state = env.DANUBE_STATE
  const prior = tagged.activation
  const latest = (id = prior) => call(["pushes", "tagged", id, "--history"]).items[0].push
  const create = (id = prior) => {
    call([id, "intake", "tag-create"], 0, "tag-ok", true)
    return latest(id)
  }
  const replace = (p) => [
    "replace",
    "tagged",
    p.event.activation,
    "--from-tag-creation",
    p.event.id.delivery,
  ]
  const plan = (p) => [...replace(p), "--plan"]
  const apply = (p, id) => [...replace(p), "--expect", id]
  const deleted = latest()
  assert.equal(deleted.tag.action, "deleted")
  assert.match(call(plan(deleted), 2, "tag-ok"), /latest unforced creation/)
  assert.equal(readFileSync(record, "utf8"), "")
  const first = create()
  assert.equal(call(tagged.verdict).run, tagged.run)
  const stale = call(plan(first), 0, "tag-ok").after.activation
  assert.equal(call(apply(first, stale), 0, "tag-newer", true), true)
  const p = latest()
  assert.notEqual(p.event.id.delivery, first.event.id.delivery)
  assert.match(call(apply(first, stale), 2, "tag-ok"), /latest unforced creation/)
  assert.equal(readFileSync(record, "utf8"), "")
  for (const mode of ["tag-object", "tag-kind", "tag-revoke"]) call(plan(p), 2, mode)
  const interrupted = call(plan(p), 0, "tag-ok").after.activation
  writeFileSync(
    join(input, "pause"),
    JSON.stringify({ bin, state, registration: "tagged", activation: prior }),
  )
  assert.match(call(apply(p, interrupted), 2, "tag-interrupted"), /changed during GitHub observation/)
  assert.match(call(apply(p, interrupted), 2, "tag-ok"), /differs from preview/)
  const review = call(plan(p), 0, "tag-ok")
  const next = review.after.activation
  const creation = {
    delivery: p.event.id.delivery,
    receipt: createHash("sha256")
      .update(`danube-tag-creation-v1:${JSON.stringify(p)}`)
      .digest("hex"),
  }
  assert.deepEqual(review.changes, ["tag_creation"])
  assert.deepEqual(review.after, {
    ...review.before,
    activation: next,
    previous: prior,
    from_tag_creation: creation,
    prior_period: String(2 * call(["registration", "tagged"]).resumes),
  })
  assert.equal(call(apply(p, next), 0, "tag-ok").activation, next)
  assert.match(call(apply(p, next), 2, "tag-ok"), /Stale activation/)
  const history = ["registration", "tagged", "--history"]
  assert.deepEqual(call(history).items[0].from_tag_creation, creation)
  assert.deepEqual(call(["registration", "tagged", "--diff", next]).after, review.after)
  assert.deepEqual(latest(), p)
  assert.ok(!existsSync(join(state, `github-${next}.key`)))
  const verdict = ["verdict", "tagged", next, head]
  assert.equal(call(verdict, 3).state, "missing")
  const poll = ["poll", "tagged", "--fetch", next]
  assert.match(call(poll, 2, "tag-ok"), /private RSA key/)
  writeFileSync(join(state, `github-app-${next}.pem`), readFileSync(key), { mode: 0o600 })
  mkdirSync(source)
  git(source, "init", "-q", "-b", "main")
  git(
    source,
    "fetch",
    "--no-tags",
    "--update-shallow",
    repo,
    `refs/danube/github/${prior}:${tagged.pin.reference}`,
  )
  assert.equal(git(source, "rev-parse", tagged.pin.reference), tagged.pin.object)
  assert.match(call(poll, 2, "tag-object"), /conflict/i)
  const fresh = call(poll, 0, "tag-ok")
  assert.notEqual(fresh.receipt.run, tagged.run)
  assert.deepEqual(fresh.checkout.tag, tagged.pin)
  assert.equal(call(poll, 0, "tag-ok").receipt.run, fresh.receipt.run)
  execFileSync(bin, ["supervise", "--once"], { env, cwd: repo })
  assert.equal(call(verdict).run, fresh.receipt.run)
  offline("audit")
  const db = new DatabaseSync(join(state, "danube.db"))
  try {
    const rewrite = db.prepare("UPDATE github_pushes SET record=?,checksum=?,payload=? WHERE delivery=?")
    const save = (item) => {
      const raw = JSON.stringify(item)
      assert.equal(
        rewrite.run(raw, createHash("sha256").update(raw).digest("hex"), item.payload, creation.delivery)
          .changes,
        1,
      )
    }
    save({ ...p, payload: "9".repeat(64) })
    assert.match(call(history, 2), /receipt changed/)
    call(verdict, 2)
    assert.throws(() => offline("audit"))
    save(p)
  } finally {
    db.close()
  }
  offline("audit")
  // Later intake leaves a committed check intact. It fences the next
  // approval if it arrives before the corresponding admission commits.
  const install = (id) =>
    writeFileSync(join(state, `github-${id}.key`), randomBytes(32).toString("hex"), { mode: 0o600 })
  install(next)
  const again = create(next)
  assert.equal(call(poll, 0, "tag-ok").receipt.run, fresh.receipt.run)
  const pending = call(plan(again), 0, "tag-ok").after.activation
  assert.equal(call(apply(again, pending), 0, "tag-ok").activation, pending)
  install(pending)
  writeFileSync(join(state, `github-app-${pending}.pem`), readFileSync(key), { mode: 0o600 })
  const third = create(pending)
  assert.match(call(["poll", "tagged", "--fetch", pending], 2, "tag-ok"), /conflict/i)
  assert.equal(call(["verdict", "tagged", pending, head], 3).state, "missing")
  assert.equal(call(history).items.length, 3)
  const archive = join(env.HOME, "created-archive")
  const digest = offline("backup", archive).trim()
  const restored = join(env.HOME, "created-restore")
  mkdirSync(restored, { mode: 0o700 })
  const { generation } = JSON.parse(
    execFileSync(controller, ["restore", archive, digest], { cwd: restored, env }),
  )
  execFileSync(controller, ["audit"], { cwd: restored, env })
  execFileSync(bin, ["unpause", "tagged", pending, "--recovery", generation], {
    env: { ...env, DANUBE_STATE: restored },
    cwd: repo,
  })
  env.DANUBE_STATE = restored
  try {
    assert.match(call(plan(third), 2, "tag-ok"), /latest unforced creation/)
    assert.equal(readFileSync(record, "utf8"), "")
    assert.equal(call(history).items.length, 3)
  } finally {
    env.DANUBE_STATE = state
  }
  console.log(
    JSON.stringify({
      exercise: "github-tag-creation",
      prior: tagged.run,
      fresh: fresh.receipt.run,
      creation,
    }),
  )
}
