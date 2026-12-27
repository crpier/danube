import assert from "node:assert/strict"
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pinHistory } from "./history-pin.mjs"
import { meter } from "./metrics.mjs"

// Work on a stopped copy. Populate both journals up to the penultimate
// decision with no-run receipts; let the real controller fill each one.
export async function sourceLimits({
  home,
  state,
  env,
  cli,
  json,
  offline,
  base,
  activation,
  skipped,
  date,
  serve,
  stop,
  post,
}) {
  const copy = join(home, "limits")
  cpSync(state, copy, { recursive: true })
  env.DANUBE_STATE = copy
  const database = join(copy, "danube.db")
  const db = new DatabaseSync(database)
  const insert = db.prepare("INSERT INTO deliveries(registration,delivery,event,observed) VALUES(?,?,?,?)")
  const occurrence = db.prepare("INSERT INTO occurrences(registration,instant,record) VALUES(?,?,?)")
  const subject = "c".repeat(40)
  const event = { id: { registration: "nightly", delivery: "" }, activation, subject }
  const day = 86400000
  const now = Date.parse(skipped.intended)
  db.exec("BEGIN")
  for (let i = 1; i < 16384; i++) {
    event.id.delivery = `source-${i}`
    insert.run("nightly", event.id.delivery, JSON.stringify(event), base)
    if (i === 16383) continue
    const instant = now - (16384 - i) * day
    const intended = date(instant)
    const record = { ...skipped, first_due: intended, intended, decided: date(instant + 3600000) }
    occurrence.run(skipped.name, BigInt(instant) * 1000000n, JSON.stringify(record))
  }
  db.exec("COMMIT")
  db.close()
  const last = ["deliver", "nightly", "last", activation, subject]
  const accepted = json(...last)
  assert.equal(accepted.run, null)
  assert.deepEqual(json(...last), accepted)
  const tick = ["tick", "nightly", activation]
  const scheduled = json(...tick).latest
  assert.ok(scheduled.run)
  assert.deepEqual(json(...tick).latest, scheduled)
  cli(["supervise", "--once"])
  const head = json("doctor").controller
  assert.equal(head.deliveries, 16384)
  assert.equal(head.occurrences, 16384)
  assert.equal(head.runs, 1)

  cli(["deliver", "nightly", "overflow", activation, base], /delivery history full/i)
  cli(["delivery", "nightly", "overflow"], /Unknown/)
  const due = Date.now() - 3 * 60000
  const cron = `${new Date(due).getUTCMinutes()} ${new Date(due).getUTCHours()} * * *`
  const other = json("activate", "extra", base, "main", "--input", "version", "--cron", cron)
  const cursor = join(copy, "registrations/extra")
  const earlier = date(Math.floor(due / 60000) * 60000 - 60000)
  writeFileSync(cursor, JSON.stringify({ ...other, since: earlier }))
  const pending = json("schedule", "extra")
  assert.ok(pending.due)
  cli(["tick", "extra", other.activation], /schedule history full/i)
  assert.deepEqual(json("schedule", "extra"), pending)
  assert.equal(json("doctor").controller.runs, 1)
  const monitoring = meter(home)
  env.DANUBE_METRICS_FILE = monitoring.file
  const values = await monitoring.get(await serve())
  assert.equal(values.danube_delivery_decisions_remaining, 0)
  assert.equal(values.danube_schedule_decisions_remaining, 0)
  event.id.delivery = "another"
  assert.equal((await post("deliveries", { event, observed: base, admission: null })).status, 507)
  assert.deepEqual(json(...last), accepted)
  cli(["deliver", "nightly", "overflow", activation, base], /delivery history full/i)
  cli(["tick", "extra", other.activation], /schedule history full/i)
  assert.equal(json("doctor").controller.runs, 1)
  await stop()
  delete env.DANUBE_PORT
  delete env.DANUBE_METRICS_FILE
  const pin = pinHistory(home, "limits-pin", offline)
  const { sources } = pin.data
  assert.equal(sources.deliveries.seq, 16384)
  assert.equal(sources.occurrences.seq, 16384)
  const archive = join(home, "limits-archive")
  const digest = offline("backup", archive).trim()
  env.DANUBE_STATE = join(home, "limits-restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  offline("restore", archive, digest, "--history", ...pin.args)
  const restored = pinHistory(home, "limits-recovered", offline, pin.args).data
  assert.deepEqual(restored.sources.deliveries, sources.deliveries)
  assert.deepEqual(restored.sources.occurrences, sources.occurrences)
  assert.deepEqual(json("delivery", "nightly", "last"), accepted)
  assert.deepEqual(json("schedule", "nightly").latest, scheduled)
  env.DANUBE_STATE = copy
  // Corruption on either last page, and records outside the positive
  // rowid walk, must not be hidden by the page boundary.
  const change = (sql) => {
    const tamper = new DatabaseSync(database)
    tamper.exec(sql)
    tamper.close()
  }
  change("UPDATE occurrences SET instant=1 WHERE rowid=16384")
  assert.throws(() => offline("audit"))
  change(
    `UPDATE occurrences SET instant=${BigInt(Date.parse(scheduled.intended)) * 1000000n} WHERE rowid=16384`,
  )
  change("UPDATE deliveries SET rowid=0 WHERE rowid=1")
  assert.throws(() => offline("audit"))
  change("UPDATE deliveries SET rowid=1 WHERE rowid=0")
  offline("audit")
  change("UPDATE deliveries SET observed='bad' WHERE rowid=16384")
  assert.throws(() => offline("audit"))
  env.DANUBE_STATE = state
  console.log(
    "Passed: last delivery and scheduled occurrence, full journal replay, refused overflow and final-page audit",
  )
}
