import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"

// The signed operation reaches every check in the same directory context.
// The host operator can end all of one person's check access in one call.
export async function checkSignOut({
  json,
  proof,
  request,
  login,
  key,
  readArgs,
  bin,
  cwd,
  env,
  expected,
}) {
  const { check, person } = login
  const signIn = async (target) => request("sign-in", await proof(target))
  const other = { ...login, check: { ...check, commit: "a".repeat(40) } }
  const first = await signIn(login)
  const second = await signIn(other)
  const pending = await proof(other)
  const history = json("sessions", "history")
  const signOut = () => proof(login, key, "danube-check-sign-out-all-v1")
  await request("sign-out-all", await proof(login), 401)
  await request("sign-in", await signOut(), 401)
  const wrong = await proof(login, `${key}-signing`, "danube-check-sign-out-all-v1")
  await request("sign-out-all", wrong, 401)
  const end = await signOut()
  await request("sign-out-all", end, 400, first)
  assert.deepEqual(await request("verdict", check, 200, first), expected)
  await request("sign-out-all", end, 204)
  assert.deepEqual(json("sessions", "list"), { sessions: [] })
  await request("sign-in", pending, 401)
  await request("verdict", check, 401, first)
  await request("verdict", other.check, 401, second)
  const verify = (before, count, reason) => {
    const after = json("sessions", "history")
    const at = after.sign_ins[0].ended.at
    for (const row of after.sign_ins.slice(0, count)) {
      assert.equal(row.ended.reason, reason)
      assert.equal(row.ended.at, at)
      assert.ok(Date.parse(row.ended.at) >= Date.parse(row.signed_in))
      delete row.ended
    }
    assert.deepEqual(after, before)
  }
  verify(history, 2, "sign_out_all")
  const extra = await signIn(other)
  const live = await signIn(login)
  await request("sign-out-all", end, 401)
  assert.deepEqual(await request("verdict", check, 200, live), expected)
  const args = [...readArgs(check.commit), "--sign-out-all"]
  const cli = (...flags) =>
    execFileSync(bin, [...args, ...flags], { cwd, env, encoding: "utf8", stdio: "pipe", timeout: 10000 })
  assert.throws(() => cli("--wait", "1"), /Usage/)
  const sessions = (...flags) =>
    JSON.parse(
      execFileSync(bin, [...readArgs(check.commit), ...flags], {
        cwd,
        env,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 10000,
      }),
    )
  const listed = sessions("--sessions")
  assert.deepEqual(listed, json("sessions", "list"))
  assert.equal(listed.sessions.length, 2)
  assert.throws(() => sessions("--revoke-session", "invalid"), /Usage/)
  const id = listed.sessions[0].id
  assert.deepEqual(sessions("--revoke-session", id), { sessions: [], revoked: id })
  assert.deepEqual(sessions("--sessions").sessions, listed.sessions.slice(1))
  await request("verdict", other.check, 401, extra)
  const before = json("sessions", "history")
  assert.equal(cli(), "")
  verify(before, 1, "sign_out_all")
  await request("verdict", check, 401, live)
  const active = await signIn(login)
  const beforeOperator = await proof(other)
  assert.throws(() => json("sessions", "revoke-person", "bad/name"), /Usage/)
  const revoke = (id) =>
    assert.deepEqual(json("sessions", "revoke-person", id), { sessions: [], revoked_person: { name: id } })
  revoke("other")
  assert.deepEqual(await request("verdict", check, 200, active), expected)
  const snapshot = json("sessions", "history")
  revoke(person)
  revoke(person)
  verify(snapshot, 1, "revoke_person")
  await request("verdict", check, 401, active)
  await request("sign-in", beforeOperator, 401)
  assert.deepEqual(json("sessions", "list"), { sessions: [] })
}
