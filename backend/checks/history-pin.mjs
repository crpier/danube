import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { cpSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const sha = (data) => createHash("sha256").update(data).digest("hex")

// Keep the trusted digest in the caller, outside every copy of the state.
export function pinHistory(home, name, offline, previous = []) {
  const raw = offline("audit", "--history", ...previous)
  const data = JSON.parse(raw)
  assert.equal(data.format, "danube-history-v5")
  for (const list of [data.releases.reviews, data.releases.publications]) {
    const revisions = list.map((item) => item.revision)
    assert.deepEqual(revisions, [...new Set(revisions)].sort())
    for (const revision of revisions) assert.match(revision, /^[a-f0-9]{64}$/)
  }
  for (const pin of data.releases.publications) {
    assert.match(pin.checksum, /^[a-f0-9]{64}$/)
    assert.ok(pin.samples >= 0 && pin.samples <= 128 && (pin.samples === 0 || pin.verified))
  }
  assert.ok(data.reports.phases.length <= data.runs)
  for (const phase of data.reports.phases) assert.ok(["pending", "unknown", "confirmed"].includes(phase))
  if (data.reports.phases.length) assert.match(data.reports.checksum, /^[a-f0-9]{64}$/)
  else assert.equal(data.reports.checksum, "")
  assert.ok(data.notices.steps.length <= data.runs * 64)
  assert.ok(data.notices.acknowledged.length <= data.runs)
  if (data.notices.steps.length || data.notices.acknowledged.length) {
    assert.match(data.notices.checksum, /^[a-f0-9]{64}$/)
  } else assert.equal(data.notices.checksum, "")
  assert.deepEqual(data.sources.activations, [...new Set(data.sources.activations)].sort())
  for (const id of data.sources.activations) assert.match(id, /^[a-f0-9]{64}$/)
  assert.equal(data.sources.periods.length, data.sources.activations.length)
  for (const counter of data.sources.periods) assert.match(counter, /^(0|[1-9]\d*)$/)
  assert.ok(data.guests.seq <= 4096)
  for (const head of [
    data.guests,
    data.sources.pushes,
    data.sources.deliveries,
    data.sources.occurrences,
  ]) {
    assert.ok(head.seq >= 0)
    if (head.seq === 0) assert.equal(head.checksum, "")
    else assert.match(head.checksum, /^[a-f0-9]{64}$/)
  }
  assert.ok(data.fleet.seq >= 1)
  assert.match(data.fleet.checksum, /^[a-f0-9]{64}$/)
  const path = join(home, name + ".json")
  const text = JSON.stringify(data) + "\n"
  assert.equal(raw.trim(), text.trim())
  writeFileSync(path, text, { mode: 0o600 })
  return { data, args: [path, sha(text)] }
}

export function compareHistory({ home, state, current, select, offline, held }) {
  const { data, args } = pinHistory(home, "after-upgrade", offline)
  assert.equal(data.sign_ins.seq, 2)
  assert.equal(data.session_ends.seq, 2)
  assert.equal(data.job_access.seq, 4)
  assert.equal(data.runs, 1)
  assert.deepEqual(data.custody, [1])
  assert.ok(!JSON.stringify(data).includes(held.attempt))
  const check = (...args) => offline("audit", "--history", ...args)
  assert.deepEqual(JSON.parse(check(...args)), data)
  const fourth = { ...data, format: "danube-history-v4" }
  delete fourth.notices
  delete fourth.reports
  delete fourth.releases
  const v4 = JSON.stringify(fourth) + "\n"
  const guest = join(home, "guest-prefix.json")
  writeFileSync(guest, v4)
  assert.deepEqual(JSON.parse(check(guest, sha(v4))), data)
  const third = { ...fourth, format: "danube-history-v3" }
  delete third.guests
  const v3 = JSON.stringify(third) + "\n"
  const source = join(home, "source-history.json")
  writeFileSync(source, v3)
  assert.deepEqual(JSON.parse(check(source, sha(v3))), data)
  const second = { ...third, format: "danube-history-v2" }
  delete second.sources
  const v2 = JSON.stringify(second) + "\n"
  const earlier = join(home, "fleet-only.json")
  writeFileSync(earlier, v2)
  assert.deepEqual(JSON.parse(check(earlier, sha(v2))), data)
  const legacy = { ...second, format: "danube-history-v1" }
  delete legacy.fleet
  delete legacy.retirements
  const original = JSON.stringify(legacy) + "\n"
  const prior = join(home, "legacy.json")
  writeFileSync(prior, original)
  assert.deepEqual(JSON.parse(check(prior, sha(original))), data)
  assert.throws(() => check(args[0], "0".repeat(64)), /History digest mismatch/)
  const link = join(home, "link")
  symlinkSync(args[0], link)
  assert.throws(() => check(link, args[1]), /unsafe file/)
  // These are valid counts, but the restored installation has no such prefix.
  for (const seq of [1025, 4096]) {
    const raw = JSON.stringify({ ...data, guests: { seq, checksum: "b".repeat(64) } }) + "\n"
    const path = join(home, "ahead.json")
    writeFileSync(path, raw)
    assert.throws(() => check(path, sha(raw)), /History divergence: guest observations/)
  }
  for (const raw of [
    JSON.stringify(data),
    JSON.stringify({ ...data, unknown: true }) + "\n",
    JSON.stringify({ ...data, custody: [1025] }) + "\n",
    JSON.stringify({ ...data, format: "future" }) + "\n",
    JSON.stringify({ ...data, format: "danube-history-v1" }) + "\n",
    JSON.stringify({ ...data, format: "danube-history-v2" }) + "\n",
    JSON.stringify({ ...data, format: "danube-history-v3" }) + "\n",
    JSON.stringify({ ...data, format: "danube-history-v4" }) + "\n",
    JSON.stringify({ ...data, notices: undefined }) + "\n",
    JSON.stringify({ ...data, reports: undefined }) + "\n",
    JSON.stringify({ ...data, releases: undefined }) + "\n",
    JSON.stringify({ ...data, reports: { checksum: "c".repeat(64), phases: ["unsent"] } }) + "\n",
    JSON.stringify({ ...data, notices: { ...data.notices, steps: [{ state: "unknown", attempts: 0 }] } }) +
      "\n",
    JSON.stringify({ ...data, guests: undefined }) + "\n",
    JSON.stringify({ ...data, guests: { seq: 4097, checksum: "b".repeat(64) } }) + "\n",
    JSON.stringify({ ...data, guests: { seq: 0, checksum: "b".repeat(64) } }) + "\n",
    JSON.stringify({ ...data, sources: undefined }) + "\n",
    JSON.stringify({
      ...data,
      sources: { ...data.sources, activations: ["d".repeat(64), "d".repeat(64)], periods: ["0", "0"] },
    }) + "\n",
    JSON.stringify({
      ...data,
      sources: { ...data.sources, activations: ["d".repeat(64)], periods: [] },
    }) + "\n",
    JSON.stringify({
      ...data,
      sources: { ...data.sources, pushes: { seq: 4097, checksum: "b".repeat(64) } },
    }) + "\n",
    JSON.stringify({ ...data, fleet: undefined }) + "\n",
    JSON.stringify({ ...data, fleet: { ...data.fleet, seq: 0 } }) + "\n",
    JSON.stringify({ ...data, retirements: "invalid" }) + "\n",
  ]) {
    const path = join(home, "invalid.json")
    writeFileSync(path, raw)
    assert.throws(() => check(path, sha(raw)), /Invalid history/)
  }
  // Each fork must pass the ordinary audit. Only the independently
  // retained prefix reveals the loss or change.
  for (const kind of ["access", "hold", "ending"]) {
    const fork = join(home, `rewrite-${kind}`)
    cpSync(state, fork, { recursive: true })
    select(current, fork)
    const db = new DatabaseSync(join(fork, "danube.db"))
    if (kind === "hold") {
      const { run, job, attempt, digest } = db.prepare("SELECT * FROM custody").get()
      db.exec("UPDATE custody SET history='[]'")
      db.prepare("UPDATE custody_heads SET checksum=?").run(
        sha(`danube-custody-v1:${run}:${job}:${attempt}:${digest}:[]`),
      )
    } else if (kind === "access") {
      // An equally long, semantically legal series of reads.
      db.exec(
        `UPDATE access_events SET body=replace(body,'"action":"status"','"action":"search"') WHERE seq=3`,
      )
      let checksum = ""
      let previous = ""
      for (const row of db.prepare("SELECT seq,body FROM access_events ORDER BY seq").all()) {
        previous = checksum
        checksum = sha(`danube-job-access-v1:${row.seq}:${previous}:${row.body}`)
      }
      db.prepare("UPDATE access_head SET previous=?,checksum=?").run(previous, checksum)
    } else {
      db.exec("DELETE FROM session_ends WHERE seq=2")
      db.exec("UPDATE session_end_head SET seq=1,checksum=(SELECT checksum FROM session_ends WHERE seq=1)")
    }
    db.close()
    offline("audit")
    assert.throws(() => check(...args), /History divergence/)
  }
  select(current, state)
  return args
}
