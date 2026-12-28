// Real controller, disposable native worker, synthetic GitHub identity.
import assert from "node:assert/strict"
import { chmodSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export async function manualBuilds({ a, b, binding, activation, registration, first, state, json, cli, commit, restart, url }) {
  const route = "check/build"
  const request = async (device, body, status, path = route, headers = {}) => {
    const r = await fetch(`${url()}/api/v1/${path}`, {
      method: "POST",
      headers: {
        Origin: binding.login.browser, "Sec-Fetch-Site": "same-origin", "Danube-Web": "web-1",
        "Danube-Client": "browser", "Danube-Scope": device.scope, "Content-Type": "application/json",
        Cookie: `__Host-danube-check=${device.token}`, ...headers,
      },
      body: JSON.stringify(body),
    })
    assert.equal(r.status, status, `${path}: ${r.status}`)
    assert.equal(r.headers.get("cache-control"), "no-store")
    if (r.ok) {
      assert.equal(r.headers.get("danube-scope"), device.scope)
      return r.json()
    }
    await r.body?.cancel()
  }
  const validator = { registration, activation }
  const subject = { ...validator, commit: first }
  const policy = join(state, "dashboard-builds.json")
  const grant = { user: binding.user, installation: binding.login.installation.id, generation: "initial",
    roster: binding.roster, validator, worker: "", jobs: ["verify"] }
  const enable = (change = {}) => writeFileSync(policy, JSON.stringify({ ...grant, ...change }), { mode: 0o600 })
  const { run } = json("poll", registration).receipt
  const page = (device = a) => request(device, { subject, job: "", overview: true, read: { kind: "jobs", run } }, 200, "views/evidence")
  const finish = () => cli("supervise", "--once")
  enable()
  assert.equal((await page()).build, undefined)
  finish()
  const original = json("status", run)
  assert.equal(original.conclusion, "succeeded")
  const { build } = await page()
  assert.deepEqual(build.jobs, ["verify"])
  const body = { subject, run, key: build.key, job: "" }
  const other = { ...body, key: (await page(b)).build.key }
  await request(a, body, 403, route, { Origin: "https://elsewhere.test" })
  await request(a, body, 401, route, { Cookie: "" })
  await request(a, body, 412, route, { "Danube-Scope": b.scope })
  await request(b, body, 409)
  await request(a, { ...body, job: "core" }, 403)
  await request(a, { ...body, source: original.source }, 400)
  await request(a, { ...body, subject: { ...subject, commit: "a".repeat(40) } }, 409)
  rmSync(policy)
  assert.equal((await page()).build, undefined)
  await request(a, body, 403)
  for (const edit of [{ user: 124 }, { roster: "a".repeat(64) }, { worker: "b".repeat(64) }, { jobs: ["unknown"] }]) {
    enable(edit)
    await request(a, body, 403)
  }
  enable()
  chmodSync(policy, 0o644)
  await request(a, body, 403)
  chmodSync(policy, 0o600)
  const [receipt, duplicate] = await Promise.all([request(a, body, 200), request(a, body, 200)])
  assert.deepEqual(receipt, duplicate)
  assert.equal(receipt.parent, run)
  assert.notEqual(receipt.run, run)
  assert.equal((await page()).build, undefined)
  await request(b, other, 409)
  await request(a, { ...body, job: "verify" }, 409)
  await restart()
  assert.deepEqual(await request(a, body, 200), receipt)
  finish()
  const child = json("status", receipt.run)
  assert.equal(child.parent, run)
  assert.equal(child.source, original.source)
  assert.equal(child.conclusion, "succeeded")
  assert.ok(child.jobs.every((j, i) => j.attempt && j.attempt !== original.jobs[i].attempt))
  const next = (await page()).build
  assert.notEqual(next.key, body.key)
  await request(b, other, 409)
  const selected = await request(a, { ...body, key: next.key, job: "verify" }, 200)
  finish()
  const rebuilt = json("status", selected.run)
  assert.equal(rebuilt.conclusion, "succeeded")
  assert.equal(rebuilt.jobs[0].reused_attempt, original.jobs[0].attempt)
  assert.ok(rebuilt.jobs[1].attempt && rebuilt.jobs[1].attempt !== original.jobs[1].attempt)
  assert.deepEqual(json("status", run), original)
  const stale = { ...body, key: (await page()).build.key }
  commit("2.0.0")
  json("poll", registration)
  await request(a, stale, 409)
  assert.equal(json("runs").runs.length, 4)
  finish()
  await restart()
  console.log("Passed: scoped manual builds, concurrent deduplication, selective jobs, revocation, restart and stale tip refusal")
}
