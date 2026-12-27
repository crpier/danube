import assert from "node:assert/strict"
import { createHash } from "node:crypto"

export async function administer({ base, access, json, session, roster, signIn, request }) {
  const { login } = session
  const list = () => json("sessions", "list").sessions
  const id = (s) => createHash("sha256").update(`danube-check-revocation-v1:${s.scope}`).digest("hex")
  const first = list()
  assert.equal(first.length, 1)
  assert.equal(first[0].id, id(session))
  assert.deepEqual(first[0].login, login)
  assert.equal(first[0].roster, roster)
  assert.equal(first[0].expires, session.expires)
  assert.ok(Date.parse(first[0].last_read) >= Date.parse(first[0].signed_in))
  assert.ok(Date.parse(first[0].last_read) < Date.parse(first[0].expires))
  const second = await signIn()
  const sessions = list()
  assert.equal(sessions.length, 2)
  assert.equal(sessions[1].id, id(second))
  assert.equal(sessions[1].last_read, undefined)
  const raw = JSON.stringify(sessions)
  assert.doesNotMatch(raw, /secret|scope|bearer|challenge|key|signature/)
  for (const hidden of [
    session.secret,
    second.secret,
    session.scope,
    second.scope,
    access.worker,
    access.viewer,
  ])
    assert.ok(!raw.includes(hidden))

  const post = async (token, body, status, extra = {}) => {
    const response = await fetch(`${base}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...extra },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, status)
    if (status !== 403) assert.equal(response.headers.get("cache-control"), "no-store")
    await response.body?.cancel()
  }
  const revoke = { kind: "revoke", id: id(second) }
  for (const token of [access.viewer, session.secret, second.secret, id(session)]) {
    await post(token, { kind: "list" }, 401)
    await post(token, { kind: "history", before: 0 }, 401)
    await post(token, revoke, 401)
    await post(token, { kind: "revoke_person", person: { name: login.person } }, 401)
  }
  await post(access.worker, revoke, 403, { origin: new URL(base).origin })
  await post(access.worker, { kind: "history", before: -1 }, 400)
  await post(access.worker, { ...revoke, id: "x" }, 400)
  await post(access.worker, { ...revoke, person: login.person }, 400)
  await post(access.worker, { kind: "revoke_person", person: { name: "bad/name" } }, 400)
  assert.deepEqual(list(), sessions)
  await request("verdict", login.check, 401, { ...second, secret: id(second) })
  await request("verdict", login.check, 412, { ...second, scope: id(second) })
  // Discard the first response and repeat. No other session, including
  // one with the same member and check, should be affected.
  await post(access.worker, revoke, 200)
  assert.deepEqual(json("sessions", "revoke", id(second)), { sessions: [], revoked: id(second) })
  await request("verdict", login.check, 401, second)
  assert.deepEqual(list(), first)
  const { ended, ...original } = json("sessions", "history").sign_ins[0]
  assert.deepEqual(original, sessions[1])
  assert.equal(ended.reason, "revoke")
  assert.ok(Date.parse(ended.at) >= Date.parse(original.signed_in))
  assert.equal((await request("verdict", login.check, 200, session)).state, "pending")
}
