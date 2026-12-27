import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { join } from "node:path"
import { pinHistory } from "./history-pin.mjs"

const hash = (s) => createHash("sha256").update(s).digest("hex")

// The final standalone probe has no assignment in the run journal.
// Check the entire observed prefix independently of the controller.
export function guestHistory(home, state, offline, before) {
  const { args, data } = pinHistory(home, "guest-history", offline, before.args)
  const db = new DatabaseSync(join(state, "danube.db"))
  try {
    const rows = db.prepare("SELECT * FROM guest_probes ORDER BY seq").all()
    assert.ok(rows.length > before.data.guests.seq)
    let sum = ""
    for (const row of rows) {
      assert.equal(row.held, 0)
      assert.equal(hash(row.body), row.checksum)
      sum = hash(`danube-guest-history-v1:${row.seq}:${sum}:${row.checksum}`)
    }
    assert.deepEqual(data.guests, { seq: rows.length, checksum: sum })
    const last = rows.at(-1)
    const record = JSON.parse(last.body)
    assert.equal(record.offer.id.work, undefined)
    const compare = () => {
      offline("audit")
      assert.throws(() => offline("audit", "--history", ...args), /History divergence: guest/)
    }
    // The controller records disposal time after validating the observer's
    // signature. A later time on the last record can pass ordinary audit.
    const later = Math.floor(Date.parse(record.offer.retired) / 1000) + 1
    record.offer.retired = new Date(later * 1000).toISOString().replace(".000Z", "Z")
    const changed = JSON.stringify(record)
    db.prepare("UPDATE guest_probes SET body=?,checksum=? WHERE seq=?").run(
      changed,
      hash(changed),
      last.seq,
    )
    compare()
    db.prepare("DELETE FROM guest_probes WHERE seq=?").run(last.seq)
    compare()
    db.prepare(
      `INSERT INTO guest_probes(seq,domain,generation,boot,held,body,checksum,observer)
       VALUES(?,?,?,?,?,?,?,?)`,
    ).run(
      last.seq,
      last.domain,
      last.generation,
      last.boot,
      last.held,
      last.body,
      last.checksum,
      last.observer,
    )
    assert.deepEqual(JSON.parse(offline("audit", "--history", ...args)), data)
  } finally {
    db.close()
  }
  console.log("Guest history: detected missing final probe and changed controller retirement time")
  return args
}
