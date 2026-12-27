import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// The recipient still owns the correct challenge key. The server must
// also establish that this key was enrolled through an intact history.
export async function checkEnrollmentProof({ state, json, prove, request }) {
  const { record } = json("roster", "show")
  const head = join(state, "roster.json")
  const pointer = readFileSync(head)
  const prior = join(state, "objects", record.previous)
  const data = readFileSync(prior)
  const other = JSON.parse(data)
  assert.notEqual(other.enrollment.invitation.person.name, record.enrollment.invitation.person.name)
  const denied = async () => {
    await request("sign-in", await prove(), 401)
    assert.deepEqual(json("sessions", "list"), { sessions: [] })
    assert.deepEqual(json("sessions", "history"), { sign_ins: [] })
  }
  try {
    rmSync(prior)
    await denied()
  } finally {
    writeFileSync(prior, data)
  }
  const changed = structuredClone(record)
  changed.enrollment.signature = other.enrollment.signature
  const raw = JSON.stringify(changed)
  const revision = createHash("sha256").update(raw).digest("hex")
  const path = join(state, "objects", revision)
  try {
    writeFileSync(path, raw, { flag: "wx" })
    writeFileSync(head, JSON.stringify({ ...JSON.parse(pointer), revision }))
    assert.deepEqual(json("roster", "show").record, changed)
    await denied()
  } finally {
    writeFileSync(head, pointer)
    rmSync(path, { force: true })
  }
}
