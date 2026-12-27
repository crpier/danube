import { host } from "./host.mjs"
import assert from "node:assert/strict"
import { connect } from "node:http2"
import { once } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import { cpus } from "node:os"

const clock = () => performance.timeOrigin + performance.now()
const activity = "/activity",
  detail = "/orgs/o1/runs/r190",
  log = "/orgs/o1/attempts/shardAttempt/logs"
const options = (path, accept = "application/json") => ({
  ":path": "/api/v1" + path,
  accept,
  "danube-web": "web-1",
  "danube-scope": "scope1",
  "x-lab": "direct",
})
async function api(client, path) {
  const req = client.request(options(path))
  let text = ""
  for await (const part of req) text += part
  return { at: clock(), view: JSON.parse(text) }
}
function stats(values) {
  const a = values.sort((a, b) => a - b)
  const q = (n) => Number(a[Math.ceil(a.length * n) - 1]?.toFixed(2))
  return { n: a.length, p50: q(0.5), p95: q(0.95), p99: q(0.99) }
}

// Instrument the delivered build from the outside. A MutationObserver records
// DOM results; requestAnimationFrame is a pre-paint sample, not presentation.
function measure() {
  const now = () => performance.timeOrigin + performance.now()
  const data = (window.samples = { decoded: {}, dom: {}, frame: {} })
  const parse = JSON.parse
  JSON.parse = function (...args) {
    const value = parse.apply(this, args)
    if (value?.type === "run.changed") data.decoded["r" + value.revision] = now()
    if (value?.type === "activity.changed") data.decoded["a" + value.revision] = now()
    if (value?.attemptId === "shardAttempt" && value.records?.length) data.decoded[value.next] = now()
    return value
  }
  const run = document.querySelector(".run-head .meta"),
    terminal = document.querySelector(".terminal")
  const row = document.querySelector('a[href="/orgs/o1/pipelines/extra0"]').parentElement
  const second = document.querySelector('a[href="/orgs/o1/pipelines/extra1"]').parentElement
  const group = document.querySelector(".graph .stage:last-child .node")
  const totals = document.querySelector(".feed-totals")
  let lastActivity = 1
  function record(key) {
    if (!data.decoded[key] || data.dom[key]) return
    data.dom[key] = now()
    requestAnimationFrame(() => {
      data.frame[key] = now()
    })
  }
  const observer = new MutationObserver(() => {
    const revision = Number(run.textContent.match(/Revision (\d+)/)?.[1])
    if (group.textContent.includes(`${revision % 2 ? 2 : 1} running`)) record("r" + revision)
    const active = Number(row.querySelector("b")?.textContent ?? 0)
    const other = Number(second.querySelector("b")?.textContent ?? 0)
    if (active && totals.textContent.includes(`${active + other + 3} active runs`)) {
      while (data.decoded["a" + (lastActivity + 1)]) lastActivity++
      if (active === ((lastActivity - 1) % 10) + 1 && other === (lastActivity - 1) % 2)
        record("a" + lastActivity)
    }
    record(terminal.lastElementChild?.firstElementChild?.textContent)
  })
  for (const node of [run, row, second, group, totals, terminal])
    observer.observe(node, { childList: true, subtree: true, characterData: true })
}
export async function pressure(browser, engine) {
  const h = await host(true),
    clients = [],
    errors = []
  const p = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1080 } })
  p.on("pageerror", (e) => errors.push(e.message))
  p.setDefaultTimeout(6000)
  const samples = Number(process.env.BATCHES ?? 100)
  try {
    await p.goto(h.url + detail + "/jobs/shard1/attempts/shardAttempt/logs")
    await p
      .locator(".feed-status")
      .getByText(/Activity live · Run live/)
      .waitFor()
    await p.locator(".terminal").waitFor()
    await p.getByLabel("Filter loaded output").fill("progress")
    await p.locator("aside [aria-label='Toggle validate-and-promote runs']").focus()
    assert.equal(await p.locator(".tree-line").count(), 50)
    assert.match(await p.locator(".filter h2").textContent(), /50 of 2000/)
    const session = engine === "chromium" ? await p.context().newCDPSession(p) : null
    async function size() {
      await session?.send("HeapProfiler.collectGarbage")
      return {
        elements: await p.locator("*").count(),
        heap: (await session?.send("Runtime.getHeapUsage"))?.usedSize,
      }
    }
    const client = async () => {
      const s = connect(h.url, { rejectUnauthorized: false })
      clients.push(s)
      await once(s, "connect")
      return s
    }
    const direct = await client()
    await api(direct, detail)
    // Nineteen transport consumers plus the measured browser.
    await Promise.all(
      Array.from({ length: 19 }, async () => {
        const s = await client()
        await Promise.all(
          [activity + "/events?after=w1", detail + "/events?after=suite6", log + "?after=l0"].map(
            async (path) => {
              const req = s.request(options(path, "text/event-stream"))
              req.resume()
              const [headers] = await once(req, "response")
              assert.equal(headers[":status"], 200)
            },
          ),
        )
      }),
    )
    for (const path of [activity, detail, log]) assert.equal(h.streams.get(path)?.size, 20)
    // Same machine, separate reduced-resolution performance clocks. Preserve
    // the smallest round-trip bracket instead of subtracting an assumed offset.
    const brackets = []
    for (let i = 0; i < 12; i++) {
      const start = clock()
      const browserTime = await p.evaluate(() => performance.timeOrigin + performance.now())
      brackets.push([browserTime - clock(), browserTime - start])
    }
    const bracket = brackets.sort(([a, b], [c, d]) => b - a - (d - c))[0]
    await p.evaluate(measure)
    const start = clock(),
      commits = {},
      reads = {},
      pending = [],
      sizes = []
    for (let i = 1; i <= samples; i++) {
      await delay(Math.max(0, start + i * 50 - clock()))
      const a = "a" + (i + 1),
        r = "r" + (i + 6),
        l = "l" + i * 25
      commits[a] = commits[r] = commits[l] = clock()
      h.tick(i)
      pending.push(
        api(direct, activity).then(({ at, view }) => {
          assert.equal(view.revision, i + 1)
          assert.equal(view.entities.find((x) => x.id === "extra0").activeRuns, (i % 10) + 1)
          reads[a] = at
        }),
        api(direct, detail).then(({ at, view }) => {
          assert.equal(view.revision, i + 6)
          assert.equal(view.runId, "r190")
          assert.equal(view.entities.filter((e) => e.state === "executing").length, i % 2 ? 2 : 1)
          reads[r] = at
        }),
      )
      if (i === 20 || i === Math.floor(samples / 2)) sizes.push(await size())
    }
    await Promise.all(pending)
    const seconds = (clock() - start) / 1000
    await p
      .locator(".line")
      .last()
      .getByText(`shard progress ${samples * 25}`, { exact: true })
      .waitFor()
    await p.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    )
    sizes.push(await size())
    const { dom, decoded, frame } = await p.evaluate(() => window.samples)
    const delta = (to, from, keys) =>
      stats(keys.filter((k) => k in to && k in from).map((k) => to[k] - from[k]))
    const missing = Object.keys(commits).filter((k) => !(k in dom))
    const output = {
      cpu: cpus()[0].model,
      seconds,
      bytes: h.state.bytes,
      sizes,
      missing: missing.length,
      bracket,
    }
    for (const name of ["activity", "run", "logs"]) {
      const keys = Object.keys(commits).filter((k) => k[0] === name[0])
      output[name] = {
        api: delta(reads, commits, keys),
        added: delta(dom, reads, keys),
        dom: delta(dom, commits, keys),
        decodedToDOM: delta(dom, decoded, keys),
        prepaint: delta(frame, commits, keys),
      }
    }
    console.log(JSON.stringify(output))
    assert.equal(await p.locator(".line").count(), Math.min(100, samples * 25))
    assert(
      await p.locator(".terminal").evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2),
    )
    assert(
      await p
        .locator("aside [aria-label='Toggle validate-and-promote runs']")
        .evaluate((el) => el === document.activeElement),
    )
    assert.equal(h.requests.filter((r) => r.isStream).length, 3)
    assert.deepEqual(errors, [])
    assert.deepEqual(missing, [])
    const feedback = await p.evaluate(async () => {
      const el = document.querySelector("aside [aria-label='Toggle validate-and-promote runs']")
      const values = []
      for (let i = 0; i < 30; i++) {
        await new Promise((resolve) => requestAnimationFrame(resolve))
        const start = performance.now()
        await new Promise((resolve) => {
          const observer = new MutationObserver(() => {
            observer.disconnect()
            values.push(performance.now() - start)
            resolve()
          })
          observer.observe(el, { attributes: true, attributeFilter: ["aria-expanded"] })
          el.click()
        })
      }
      return values
    })
    console.log("Local toggle to DOM, ms", stats(feedback))
    const before = clock()
    for (const res of h.streams.get(detail)) res.end()
    for (let i = 0; i < 100; i++) h.change(detail, [h.views.get(detail).entities[0]])
    await p.getByText(`Revision ${samples + 106}`, { exact: true }).waitFor()
    await p
      .locator(".feed-status")
      .getByText(/Activity live · Run live/)
      .waitFor()
    console.log("100-event resume to confirmed DOM, ms", Math.round(clock() - before))
    assert.equal(h.requests.filter((r) => r.path === detail + "/events").at(-1).after, "s-" + (samples + 6))
  } catch (e) {
    console.error(errors, h.requests.slice(-10), (await p.locator("body").innerText()).slice(-500))
    throw e
  } finally {
    for (const s of clients) s.destroy()
    await p.close()
    h.close()
  }
}
