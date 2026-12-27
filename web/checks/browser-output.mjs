// Optional private TLS extension. Only the test driver sees the worker,
// command launcher and signing key. The page uses a single scoped cookie.
import assert from "node:assert/strict"
import * as native from "../../backend/checks/native.mjs"
import { withBrowser } from "./browser-login.mjs"

function install() {
  const post = async (action, body, scope) => {
    const r = await fetch(`/dev/browser/${action}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Danube-Browser": "check-v1",
        ...(scope ? { "Danube-Scope": scope } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    })
    if (
      !r.ok ||
      r.headers.get("cache-control") !== "no-store" ||
      document.cookie ||
      (scope && r.headers.get("danube-scope") !== scope)
    )
      throw Error(`${action}: ${r.status}`)
    return r
  }
  window.read = async (q) => (await post(q.action, q.body, q.scope)).json()
  const subscribe = async (kind, body, scope, receive) => {
    const r = await post(`${kind}-events`, body, scope)
    const stream = r.body.pipeThrough(new TextDecoderStream()).getReader()
    return (async () => {
      let buffer = ""
      for (;;) {
        const { done, value } = await stream.read()
        if (done) throw Error("lost stream")
        buffer += value
        const parts = buffer.split(/\r?\n\r?\n/)
        buffer = parts.pop()
        for (const packet of parts) {
          if (packet.startsWith(":") || /^event: *view.current$/m.test(packet)) continue
          if (packet.match(/^event: *(.+)$/m)?.[1] !== `${kind}.snapshot`) throw Error("unexpected event")
          const current = JSON.parse(packet.match(/^data: *(.+)$/m)[1])
          if (receive(current)) {
            await stream.cancel()
            return
          }
        }
      }
    })()
  }
  window.start = ({ body, activity, scope }) => {
    window.samples = []
    window.revisions = []
    window.done = Promise.all([
      subscribe("activity", activity, scope, (snapshot) => {
        const row = snapshot.branches[0].latest
        if (row.run !== body.run || snapshot.branches[1].latest !== null) throw Error("wrong branch")
        window.revisions.push(row.revision)
        window.sidebar = snapshot
        return row.state === "succeeded"
      }),
      subscribe("output", body, scope, (current) => {
        const decoded = performance.now()
        if (current.run !== body.run || current.job !== body.job) throw Error("wrong scope")
        window.latest = current
        document.body.textContent = window.describe(current)
        window.samples.push({
          state: current.state,
          total: current.stdout.total,
          decoded: performance.timeOrigin + decoded,
          dom: performance.now() - decoded,
        })
        return current.state === "committed"
      }),
    ])
  }
  window.describe = (row) =>
    [row.state, row.stdout.total, row.stdout.records.at(-1)?.text, row.stderr.records.at(-1)?.text].join(
      " | ",
    )
}

export async function browserOutputTLS({ home, state, serve, stop, login, signChallenge, run, supervise }) {
  await withBrowser({ home, state, serve, stop }, async ({ page, origin }) => {
    await page.evaluate(install)
    const read = (action, body, scope) => page.evaluate((q) => window.read(q), { action, body, scope })
    const challenge = await read("challenge", { ...login, browser: origin })
    const { scope } = await read("sign-in", signChallenge(challenge))
    const body = { run, job: login.diagnostic.job }
    const activity = { organization: login.organization, follow: login.follow }
    await page.evaluate((q) => window.start(q), { body, activity, scope })
    await page.waitForFunction(() => window.sidebar && window.latest?.state === "waiting")
    assert.deepEqual(await page.evaluate(() => window.sidebar), await read("activity", activity, scope))
    const task = supervise()
    const id = await native.wait(() => native.byRun(run).find(native.started))
    const observer = native.previewTimes(id)
    const { source } = observer
    const captures = []
    const clip = { x: 0, y: 0, width: 900, height: 65 }
    try {
      for (const total of [2, 2003, 2004]) {
        await page.waitForFunction((n) => window.latest.stdout.total === n, total, { timeout: 10000 })
        const data = await read("output", body, scope)
        const reply = Date.now()
        assert.deepEqual(await page.evaluate(() => window.latest), data)
        const pixels = await page.screenshot({ clip })
        captures.push({ total, pixels, data, reply, at: Date.now() })
      }
      await Promise.all([task, page.evaluate(() => window.done)])
    } finally {
      observer.close()
    }
    const samples = await page.evaluate(() => window.samples)
    const revisions = await page.evaluate(() => window.revisions)
    assert.deepEqual(revisions, [1, 2, 3, 4])
    assert.deepEqual(await page.evaluate(() => window.sidebar), await read("activity", activity, scope))
    for (const { data, pixels } of captures) {
      await page.evaluate((row) => (document.body.textContent = window.describe(row)), data)
      assert.ok(pixels.equals(await page.screenshot({ clip })))
    }
    const arrivals = samples.filter((row) => row.total && row.state === "provisional")
    const times = arrivals
      .filter((row) => source.has(row.total))
      .map((row) => row.decoded - source.get(row.total))
      .sort((a, b) => a - b)
    assert.ok(times.length >= 15)
    assert.equal(samples.at(-1).state, "committed")
    assert.equal(captures.at(-1).data.stdout.records.at(-1).text, "last")
    console.log(
      JSON.stringify({
        exercise: "chromium-live-output",
        revisions,
        provisional: arrivals.length,
        observed: times.length,
        fileToDecodeP95Ms: Math.ceil(times[Math.ceil(times.length * 0.95) - 1]),
        maxDomMs: Math.max(...samples.map((s) => s.dom)),
        captures: captures.map(({ total, at, reply }) => ({
          total,
          afterDirectMs: at - reply,
          ...(source.has(total) ? { afterFileMs: Math.round(at - source.get(total)) } : {}),
        })),
      }),
    )
  })
}
