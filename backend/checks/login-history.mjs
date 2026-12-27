import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const hash = (text) => createHash("sha256").update(text).digest("hex")
const id = (session) => hash(`danube-check-revocation-v1:${session.scope}`)

export async function collectLogins({ json, signIn, request, login, prior }) {
  const history = (...cursor) => json("sessions", "history", ...cursor)
  let page = history()
  assert.equal(page.sign_ins[0].id, id(prior))
  assert.ok(page.sign_ins.every((entry) => entry.login.person === login.person))
  const rows = page.sign_ins
  const count = 18 - rows.length
  for (let i = rows.length; i < 18; i++) {
    const session = await signIn()
    const entry = json("sessions", "list").sessions.find((entry) => entry.id === id(session))
    assert.ok(entry)
    rows.unshift(entry)
    await request("sign-out", login.check, 204, session)
  }
  page = history()
  for (const [i, row] of page.sign_ins.slice(0, count).entries()) {
    assert.equal(row.ended.reason, "sign_out")
    assert.ok(Date.parse(row.ended.at) >= Date.parse(row.signed_in))
    rows[i].ended = row.ended
  }
  assert.deepEqual(page, { sign_ins: rows.slice(0, 16), before: 3 })
  const next = history(String(page.before))
  assert.deepEqual(next, { sign_ins: rows.slice(16) })
  assert.doesNotMatch(JSON.stringify(rows), /last_read|secret|scope|bearer|challenge|key|signature/)
  const extra = await signIn()
  assert.deepEqual(history(String(page.before)), next)
  assert.equal(history().sign_ins[0].id, id(extra))
  assert.throws(() => history("-1"), /Usage/)
  return history()
}

export function auditLogins(directory, offline, session) {
  const path = join(directory, "danube.db")
  const change = (fn) => {
    const db = new DatabaseSync(path)
    try {
      return fn(db)
    } finally {
      db.close()
    }
  }
  const last = change((db) => db.prepare("SELECT * FROM check_logins ORDER BY seq DESC LIMIT 1").get())
  assert.equal(last.id, id(session))
  assert.ok(!last.body.includes(session.scope) && !last.body.includes(session.secret))
  const audit = () => offline(directory, "audit")
  const write = (body) => {
    const checksum = hash(`danube-check-history-v1:${last.seq}:${last.previous}:${body}`)
    change((db) => {
      db.prepare("UPDATE check_logins SET body=?,checksum=? WHERE seq=?").run(body, checksum, last.seq)
      db.prepare("UPDATE login_head SET checksum=?").run(checksum)
    })
  }
  // Keep the journal chain and head consistent. The check is valid for
  // this reader, but the retained proof covers a different commit.
  const record = JSON.parse(last.body)
  if (session.login?.browser) {
    assert.deepEqual(record.session.login, session.login)
    const changed = structuredClone(record)
    changed.session.login.browser = "https://other.example.test"
    write(JSON.stringify(changed))
    assert.throws(audit, /Invalid check login signature/)
    if (session.login.watch) {
      changed.session.login.browser = session.login.browser
      changed.session.login.watch[0].commit = "d".repeat(40)
      write(JSON.stringify(changed))
      assert.throws(audit, /Invalid check login signature/)
      delete changed.session.login.watch
    } else if (session.login.follow) {
      changed.session.login.browser = session.login.browser
      changed.session.login.follow.reverse()
      write(JSON.stringify(changed))
      assert.throws(audit, /Invalid check login signature/)
      changed.session.login.follow.reverse()
      if (session.login.capacity) {
        delete changed.session.login.capacity
        write(JSON.stringify(changed))
        assert.throws(audit, /Invalid check login signature/)
      }
      if (session.login.work) {
        delete changed.session.login.work
        write(JSON.stringify(changed))
        assert.throws(audit, /Invalid check login signature/)
      }
      if (session.login.directory) {
        delete changed.session.login.directory
        write(JSON.stringify(changed))
        assert.throws(audit, /Invalid check login signature/)
        changed.session.login = structuredClone(session.login)
      }
      changed.session.login.check.commit = "d".repeat(40)
      write(JSON.stringify(changed))
      assert.throws(audit, /Invalid check login signature/)
      delete changed.session.login.check
      delete changed.session.login.diagnostic
    } else delete changed.session.login.browser
    write(JSON.stringify(changed))
    assert.throws(audit, /Invalid check login signature/)
    write(last.body)
    audit()
    return
  }
  if (record.session.membership_period) {
    const changed = structuredClone(record)
    changed.session.membership_period++
    write(JSON.stringify(changed))
    assert.throws(audit, /Wrong historical membership period/)
  }
  record.session.login.check.commit = "d".repeat(40)
  write(JSON.stringify(record))
  assert.throws(audit, /Invalid check login signature/)
  write(last.body)
  audit()
  // Keep the entire ending chain consistent, including its head.
  // The new signature is for sign-in and must fail bulk sign-out.
  const ends = change((db) => db.prepare("SELECT * FROM session_ends ORDER BY seq").all())
  const bulk = ends.find((row) => JSON.parse(row.body).ended.reason === "sign_out_all")
  const selected = ends.find((row) => JSON.parse(row.body).ended.reason === "sign_out_one")
  assert.ok(bulk)
  assert.ok(selected)
  assert.equal(ends.at(-1).id, last.id)
  assert.doesNotMatch(JSON.stringify(ends), /secret|scope|bearer/)
  const replace = (body, target = bulk) =>
    change((db) => {
      let previous = ""
      for (const row of ends) {
        const text = row === target ? body : row.body
        const checksum = hash(`danube-session-end-v1:${row.seq}:${previous}:${text}`)
        db.prepare("UPDATE session_ends SET body=?,previous=?,checksum=? WHERE seq=?").run(
          text,
          previous,
          checksum,
          row.seq,
        )
        previous = checksum
      }
      db.prepare("UPDATE session_end_head SET checksum=?").run(previous)
    })
  const changed = JSON.parse(bulk.body)
  changed.proof.signature = record.signature
  replace(JSON.stringify(changed))
  assert.throws(audit, /Invalid bulk sign-out signature/)
  replace(bulk.body)
  audit()
  const altered = JSON.parse(selected.body)
  altered.proof.signature = JSON.parse(bulk.body).proof.signature
  replace(JSON.stringify(altered), selected)
  assert.throws(audit, /Invalid selected sign-out signature/)
  replace(selected.body, selected)
  audit()
  const tail = ends.at(-1)
  change((db) => db.prepare("DELETE FROM session_ends WHERE seq=?").run(tail.seq))
  assert.throws(audit, /Database error/)
  change((db) =>
    db
      .prepare("INSERT INTO session_ends(seq,id,body,previous,checksum) VALUES(?,?,?,?,?)")
      .run(tail.seq, tail.id, tail.body, tail.previous, tail.checksum),
  )
  audit()
  change((db) => {
    db.exec("PRAGMA foreign_keys=OFF")
    db.prepare("DELETE FROM check_logins WHERE seq=?").run(last.seq)
  })
  assert.throws(audit, /Database error/)
}
