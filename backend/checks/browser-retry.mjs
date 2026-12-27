import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

export async function browserRetry({
  home,
  bin,
  port,
  origin,
  installation,
  key,
  login,
  json,
  check,
  run,
  active,
  drive,
  inspection,
}) {
  const person = "ada"
  const subject = {
    person,
    check,
    organization: { name: "north" },
    diagnostic: { job: "suite", access: inspection ? "inspection" : "status" },
    ...(inspection ? { invited_retry: true } : {}),
    installation,
    browser: origin,
  }
  const post = async (action, body, expected, token, scope, more = {}) => {
    const workspace = action === "workspace-retry"
    const path = workspace ? "/api/v1/check/retry" : `/dev/browser/${action}`
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: {
        origin,
        "sec-fetch-site": "same-origin",
        ...(workspace ? { "danube-web": "web-1", "danube-client": "browser" } : { "danube-browser": "check-v1" }),
        "content-type": "application/json",
        ...(token ? { cookie: token } : {}),
        ...(scope ? { "danube-scope": scope } : {}),
        ...more,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    })
    assert.equal(r.status, expected, `${action}: expected ${expected}, got ${r.status}`)
    assert.equal(r.headers.get("cache-control"), "no-store")
    if (expected >= 400) {
      for (const field of ["Danube-Scope", "Danube-Retry", "Set-Cookie"]) assert.ok(!r.headers.has(field))
      await r.body?.cancel()
    }
    return r
  }
  const path = join(home, "browser-request.json")
  const sign = (action, body, digest, privateKey = key) => {
    writeFileSync(path, JSON.stringify(body))
    const tail = digest ? ["--expect", digest, "--key", privateKey] : ["--plan"]
    return JSON.parse(
      execFileSync(bin, ["checks", action, origin, installation.id, person, path, ...tail], {
        cwd: home,
        env: { PATH: "/usr/bin", HOME: "/nonexistent", DANUBE_PORT: "auto", DANUBE_STATE: "/nonexistent" },
        encoding: "utf8",
        stdio: "pipe",
      }),
    )
  }
  const cookie = (r) => r.headers.get("set-cookie").split(";")[0]
  const enter = async (target) => {
    const challenge = await post("challenge", target, 200)
    const q = await challenge.json()
    const preview = sign("sign-browser", q)
    const response = await post(
      "sign-in",
      sign("sign-browser", q, preview.digest, login),
      200,
      cookie(challenge),
    )
    return { ...(await response.json()), token: cookie(response) }
  }
  const viewer = await enter(subject)
  const { token, scope } = viewer
  const status = async () => (await post("job", { kind: "status", run }, 200, token, scope)).json()
  assert.equal((await status()).state, "awaiting_retry")
  const request = () => ({
    login: viewer.login,
    scope,
    invitation: json("access", "invite", ...active.retry),
  })
  const prepare = (q, pin, k) => sign("sign-browser-retry", q, pin, k)
  const order = request()
  const preview = prepare(order)
  assert.deepEqual(preview.request, order)
  const digest = preview.digest
  assert.equal(
    digest,
    createHash("sha256")
      .update(`danube-browser-retry-v2\n${JSON.stringify(preview.request)}\n`)
      .digest("hex"),
  )
  assert.throws(() => prepare({ ...order, login: { ...subject, person: "other" } }))
  assert.throws(() => prepare({ ...order, login: { ...subject, diagnostic: undefined } }))
  assert.throws(() => prepare({ ...order, scope: "0".repeat(64) }, digest), /differs/)
  const signed = prepare(order, digest)
  assert.equal(signed.request.scope, scope)
  const retry = (body, code, extra) => post("retry", body, code, token, scope, extra)
  await post("retry", signed, 401, undefined, scope)
  await post("retry", signed, 412, token)
  await retry(signed, 403, { origin: "https://other.example.test" })
  await retry(signed, 403, { authorization: "Bearer bogus" })
  const second = await enter(subject)
  await post("retry", signed, 412, second.token, second.scope)
  await post("retry", signed, 401, second.token, scope)
  await post("sign-out", {}, 204, second.token, second.scope)
  const wrong = request()
  await retry(prepare(wrong, prepare(wrong).digest, login), 401)
  await retry(prepare(wrong, prepare(wrong).digest), 401)
  const different = request()
  const signature = execFileSync(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-validation-retry-v2", "-f", key],
    {
      input:
        JSON.stringify({
          installation,
          port: different.invitation.port,
          permission: different.invitation.permission,
          session: createHash("sha256").update(`danube-check-revocation-v1:${scope}`).digest("hex"),
          login: viewer.login,
        }) + "\n",
      encoding: "utf8",
    },
  )
  await retry({ request: different, signature }, 401)
  const loser = request()
  const conflict = prepare(loser, prepare(loser).digest)
  const workspace = (code, extra) => post("workspace-retry", signed, code, token, scope, extra)
  await workspace(403, { authorization: "Bearer bogus" })
  await workspace(403, { origin: "https://other.example.test" })
  const result = async (code, submit = workspace) => {
    const r = await submit(code)
    assert.equal(r.headers.get("Danube-Scope"), scope)
    assert.equal(r.headers.get("Danube-Retry"), digest)
    return r.json()
  }
  const ack = await result(201)
  assert.equal(ack.run, run)
  assert.equal(ack.attempt, active.attempt)
  // Both entry points must share a single immutable receipt.
  assert.deepEqual(await result(200, (code) => retry(signed, code)), ack)
  await retry(conflict, 409)
  assert.equal((await status()).state, "queued")
  drive()
  const final = await status()
  assert.equal(final.state, "finished")
  assert.equal(final.previous, active.attempt)
  assert.notEqual(final.attempt, active.attempt)
  assert.deepEqual(await result(200), ack)
  const events = json("access", "history", run).events
  assert.equal(events.find((e) => e.action === "retry").retry_method, "browser")
  assert.doesNotMatch(JSON.stringify(events), /"signature"|"challenge"|"session"/)
  assert.equal(events.filter((e) => e.action === "retry").length, 1)
  assert.deepEqual(
    events.filter((e) => e.permission.id === order.invitation.permission.id).map((e) => e.action),
    ["retry", "claim", "invite"],
  )
  await post("sign-out", {}, 204, token, scope)
  await retry(signed, 401)
  await workspace(401)
  console.log(
    "Passed: signed browser retry, exact session, separate keys, receipt replay, competing decision and sign-out",
  )
}
