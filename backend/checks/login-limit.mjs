import assert from "node:assert/strict"

// Use malformed requests so this exercises the admission limits without
// filling either in-memory table or depending on the caller's membership.
export async function checkLoginLimit({ base, request, login, session, expected, json }) {
  for (const route of ["challenge", "sign-in"]) {
    let limited = false
    for (let i = 0; i < 64; i++) {
      const response = await fetch(`${base}/checks/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ person: `unknown-${i}` }),
        signal: AbortSignal.timeout(5000),
      })
      await response.body?.cancel()
      assert.equal(response.headers.get("cache-control"), "no-store")
      if (response.status === 429) {
        assert.equal(response.headers.get("retry-after"), "1")
        limited = true
        break
      }
      assert.equal(response.status, 400)
    }
    assert.ok(limited, route)
    assert.deepEqual(await request("verdict", login.check, 200, session), expected)
    if (route === "challenge") await request("sign-in", {}, 400)
  }
  assert.equal(json("sessions", "list").sessions.length, 1)
  await request("sign-out", login.check, 204, session)
  assert.deepEqual(json("sessions", "list"), { sessions: [] })
}
