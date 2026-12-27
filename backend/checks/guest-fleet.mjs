// Use the same single-slot worker through independent qualifications.
// The first preparation is lost; the next route gets a fresh failure streak
// but must still account for the original reservation.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { meter } from "./metrics.mjs"

async function checkSharedSlot(ctl, state, env) {
  const metrics = meter(env.HOME)
  const server = spawn(ctl, ["serve"], {
    cwd: state,
    env: { ...env, DANUBE_METRICS_FILE: metrics.file },
    stdio: ["ignore", "pipe", "inherit"],
  })
  const exit = once(server, "exit")
  try {
    const [base] = await once(createInterface({ input: server.stdout }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    const sample = await metrics.get(base)
    assert.equal(sample.danube_approved_slots, 1)
    assert.equal(sample.danube_guest_cleanup, 1)
    assert.equal(sample.danube_guest_slot_held, 1)
  } finally {
    server.kill()
    await exit
  }
}

export async function checkFleetPreparations({
  json,
  guest,
  run,
  cli,
  ctl,
  worker,
  state,
  env,
  result,
  args,
  install,
  send,
  sign,
}) {
  const { generation } = result.id
  const cancel = (runId) => run(cli, ["cancel", runId])
  const reserve = (id) => send({ Probe: { 0: { kind: "reserve", id } } })
  const qualify = () => {
    const grantFile = join(state, "guest-scratch.json")
    writeFileSync(grantFile, JSON.stringify({ ...result.id, domain: randomUUID() }) + "\n")
    return guest("probe", worker, "1", "--scratch", grantFile).id.domain
  }
  const options = ["--fleet-preparations", "7", "3600"]
  const limit = { count: 7, seconds: 3600, scope: "fleet" }
  const north = ["--project-preparations", "north", "2", "1800"]
  const south = ["--project-preparations", "south", "5", "1200"]
  const project = { count: 2, seconds: 1800, project: "north" }
  const first = guest("allow", qualify(), generation, "8", ...options)
  const budget = (t) => json("workers", "budget", t.pin)
  const enqueue = (t, key) => json(...args.with(-1, t.pin), "--enqueue", "--key", key).run
  const retire = (offer) => {
    const close = { kind: "retire", id: offer.id, attempt: "", signature: sign(offer) }
    assert.ok(send({ Probe: { 0: close } }).Probe[0].offer.retired)
  }
  assert.deepEqual(budget(first).preparations, { limit, used: 0 })
  const lost = enqueue(first, "fleet-lost")
  const id = guest("grant", lost)
  install(id)
  const original = reserve(id).Probe[0].offer
  assert.deepEqual(original.boot_policy.preparations, { limit, used: 0 })
  retire(original)
  assert.equal(budget(first).boot_failures.failures, 1)
  json("workers", "withdraw", generation, "9", first.pin)
  cancel(lost)
  const domain = qualify()
  const allow = (...flags) => guest("allow", domain, generation, "10", ...flags)
  for (const flags of [[], ["--preparations", "4", "3600"], ["--fleet-preparations", "5", "3600"]]) {
    assert.throws(() => allow(...flags), /policy conflict/)
  }
  for (const flags of [
    ["--preparations", "4", "3600", ...north],
    [...options, ...north.with(1, "bad/name")],
    [...options, ...north.with(2, "01")],
    [...options, ...north.with(3, "3601")],
  ]) {
    assert.throws(() => allow(...flags), /Usage:/)
  }
  const next = allow(...options, ...north)
  assert.equal(budget(next).boot_failures, undefined)
  assert.deepEqual(budget(next).preparations, { limit, used: 1 })
  assert.deepEqual(budget(next).project_preparations, { limit: project, used: 0 })
  const a = enqueue(next, "fleet-cancel")
  const wait = enqueue(next, "project-wait")
  const pending = guest("grant", wait)
  const sharedDomain = qualify()
  const share = (...flags) => guest("allow", sharedDomain, generation, "11", ...options, ...flags)
  assert.throws(() => share(...north), /policy conflict/)
  const shared = share(...south)
  assert.equal(next.daemon, shared.daemon)
  assert.notEqual(next.pin, shared.pin)
  const northRun = enqueue(next, "north-success")
  install(guest("grant", northRun))
  const northDone = guest("probe", worker, "1", "--job", join(state, "guest-job.json"))
  assert.ok(northDone.accepted && northDone.retired)
  assert.equal(northDone.boot_policy.qualification, domain)
  const retry = enqueue(shared, "south-boot")
  const boot = guest("grant", retry)
  const again = guest("grant", retry)
  install(boot)
  const failed = reserve(boot).Probe[0].offer
  assert.equal(failed.boot_policy.qualification, sharedDomain)
  assert.equal(budget(next).free, 0)
  assert.equal(budget(next).preparing, undefined)
  install(pending)
  assert.equal(reserve(pending), "Conflict")
  retire(failed)
  const streak = budget(shared).boot_failures
  assert.equal(streak.failures, 1)
  assert.equal(budget(next).boot_failures, undefined)
  assert.equal(budget(next).free, 1)
  assert.deepEqual(
    guest("batch", "120", "--ready", next.pin, "8").grants.map((g) => g.work.run),
    [a],
  )
  const cancelled = guest("grant", a)
  install(cancelled)
  const offer = reserve(cancelled).Probe[0].offer
  assert.equal(offer.boot_policy.prior_failures, 0)
  assert.equal(offer.boot_policy.qualification, domain)
  assert.deepEqual(offer.boot_policy.preparations, { limit, used: 3 })
  assert.deepEqual(offer.boot_policy.project_preparations, { limit: project, used: 1 })
  assert.equal(reserve(cancelled).Probe[0].fresh, false)
  assert.equal(budget(next).project_preparations.used, 2)
  cancel(a)
  await checkSharedSlot(ctl, state, env)
  await delay(Math.max(0, Date.parse(streak.retry_at) - Date.now() + 10))
  install(again)
  assert.equal(budget(shared).free, 0)
  assert.equal(json("queue").ready.find((row) => row.run === retry).state, "capacity")
  assert.equal(reserve(again), "Conflict")
  retire(guest("inspect", cancelled.domain))
  assert.equal(budget(next).preparations.used, 4)
  assert.deepEqual(budget(shared).boot_failures, streak)
  assert.equal(budget(shared).free, 1)
  const success = guest("probe", worker, "1", "--job", join(state, "guest-job.json"))
  assert.ok(success.accepted && success.retired)
  assert.equal(success.boot_policy.prior_failures, 1)
  assert.equal(success.boot_policy.project_preparations.used, 1)
  assert.equal(budget(shared).boot_failures, undefined)
  assert.equal(budget(next).preparations.used, 5)
  const blocked = budget(next)
  assert.equal(blocked.free, 0)
  assert.equal(Date.parse(blocked.project_preparations.retry_at) - Date.parse(northDone.reserved), 1800000)
  assert.equal(json("queue").ready.find((row) => row.run === wait).state, "preparation_limit")
  assert.throws(() => guest("batch", "120", "--ready", next.pin, "8"), /preparation limit/)
  install(pending)
  assert.equal(reserve(pending), "Conflict")
  assert.equal(guest("inspect", pending.domain), null)
  cancel(wait)
  run(ctl, ["audit"])
  // A release at the second assignment's sequence still occupies the
  // physical slot at that decision, even on a different worker pin.
  const records = new DatabaseSync(join(state, "danube.db"))
  const row = records.prepare("SELECT reserved,released FROM reservations WHERE run=?")
  const release = records.prepare("UPDATE reservations SET released=? WHERE run=?")
  const originalRelease = row.get(northRun).released
  try {
    release.run(row.get(retry).reserved, northRun)
    assert.throws(() => run(ctl, ["audit"]), /Database error/)
  } finally {
    release.run(originalRelease, northRun)
    records.close()
  }
  json("workers", "withdraw", generation, "12", shared.pin)
  assert.deepEqual(budget(next).project_preparations, blocked.project_preparations)
  console.log(
    JSON.stringify({
      exercise: "guest-projects",
      northRun,
      southRun: retry,
      sharedSlots: 1,
      priorFailures: success.boot_policy.prior_failures,
    }),
  )
  const db = new DatabaseSync(join(state, "danube.db"))
  const body = db.prepare("SELECT body FROM guest_probes WHERE domain=?").get(cancelled.domain).body
  const change = (text) =>
    db
      .prepare("UPDATE guest_probes SET body=?,checksum=? WHERE domain=?")
      .run(text, createHash("sha256").update(text).digest("hex"), cancelled.domain)
  try {
    for (const edit of [
      (policy) => (policy.preparations.used = 0),
      (policy) => (policy.project_preparations.limit.project = "south"),
      (policy) => (policy.qualification = sharedDomain),
      (policy) => delete policy.project_preparations,
    ]) {
      const row = JSON.parse(body)
      edit(row.offer.boot_policy)
      row.retirement = sign({ ...row.offer, retired: "" })
      change(JSON.stringify(row))
      assert.throws(() => run(ctl, ["audit"]), /Database error/)
    }
  } finally {
    change(body)
    db.close()
  }
  const replace = (old, revision, flags) => {
    json("workers", "withdraw", generation, String(revision), old.pin)
    const domain = qualify()
    const approve = (...policy) =>
      guest("allow", domain, generation, String(revision + 1), ...options, ...policy)
    assert.throws(() => approve(), /policy conflict/)
    assert.throws(() => approve(...north.with(2, "3")), /policy conflict/)
    assert.throws(() => approve(...north.with(3, "1200")), /policy conflict/)
    return approve(...flags)
  }
  const other = replace(next, 13, south)
  assert.equal(budget(other).project_preparations.used, 2)
  const d = enqueue(other, "south-cancel")
  const id2 = guest("grant", d)
  install(id2)
  assert.equal(reserve(id2).Probe[0].offer.boot_policy.project_preparations.used, 2)
  cancel(d)
  retire(guest("inspect", id2.domain))
  const back = replace(other, 15, north)
  assert.deepEqual(budget(back).project_preparations, blocked.project_preparations)
  assert.equal(budget(back).preparations.used, 6)
  const held = enqueue(back, "north-wait")
  assert.throws(() => guest("grant", held), /preparation limit/)
  cancel(held)
  const last = replace(back, 17, south)
  assert.equal(budget(last).project_preparations.used, 3)
  const b = enqueue(last, "fleet-success")
  const c = enqueue(last, "fleet-wait")
  const later = guest("grant", c)
  assert.deepEqual(
    guest("batch", "120", "--ready", last.pin, "8").grants.map((g) => g.work.run),
    [b],
  )
  install(guest("grant", b))
  const done = guest("probe", worker, "1", "--job", join(state, "guest-job.json"))
  assert.ok(done.accepted && done.retired)
  assert.deepEqual(done.boot_policy.preparations, { limit, used: 6 })
  assert.equal(done.boot_policy.project_preparations.used, 3)
  assert.equal(budget(last).project_preparations.used, 4)
  const full = budget(last).preparations
  assert.equal(full.used, 7)
  assert.equal(Date.parse(full.retry_at) - Date.parse(original.reserved), 3600000)
  assert.equal(json("queue").ready.find((row) => row.run === c).state, "preparation_limit")
  install(later)
  assert.equal(reserve(later), "Conflict")
  cancel(c)
  console.log("Guest jobs: fleet and project preparation charges survived withdrawal and replacement")
}
