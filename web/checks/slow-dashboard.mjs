// Exercise the packaged app, never a user profile or an external server.
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { chromium } from "playwright-core"
import { launchChromium } from "./chromium.mjs"
import { validator, run, latest, jobs, graph, past, session } from "./dashboard-fixture.mjs"
const origin = "https://danube.invalid"
const items = [past(20, run), ...Array.from({ length: 7 }, (_, i) => past(19 - i, `past-${i}`, i + 1))]
const guest = {
  repository: "example/project",
  pipeline: "project",
  checks: items.map((r) => ({
    number: r.number,
    started: r.started,
    finished: r.finished,
    pull: r.pull,
    graph: r.graph,
    run: r.tip.run,
    subject: r.tip.subject,
    revision: 3,
    state: "failed",
    jobs: r.jobs.map(({ status: { job, state, outcome } }) => ({ job, state, outcome })),
  })),
}
const headers = { "Danube-Web": "web-1", "Danube-Login": "github", "Danube-Scope": "scope" }
const anonymous = {
  status: 401,
  headers: { "Danube-Login": "github", "Danube-Public": "status" },
  json: {
    status: 401,
    code: "sign_in_required",
    title: "Sign in required",
    type: "about:blank",
    requestId: "sample",
  },
}
function timing(id) {
  return {
    run: id,
    revision: 3,
    milliseconds: 984000,
    stages: [
      { first: "build", milliseconds: id === run ? 63000 : 21000, active: false },
      { first: "test", milliseconds: 900000, active: false },
    ],
    jobs: [
      { job: "build", milliseconds: 18000, active: false },
      { job: "test", milliseconds: 810000, active: false },
    ],
  }
}
async function exercise(browser, width) {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    serviceWorkers: "block",
    reducedMotion: width === 390 ? "reduce" : "no-preference",
  })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  let signed = false,
    broken = false,
    expired = false
  const errors = [],
    calls = [],
    aborts = []
  const active = { guest: 0, time: 0 },
    peak = { guest: 0, time: 0 }
  let racing = false,
    denied = true
  page.on("pageerror", (e) => errors.push(e.stack ?? e.message))
  await page.addInitScript(() => {
    const send = window.fetch
    window.cancelled = []
    // Record distinct painted loading states, not intermediate DOM mutations.
    window.paint = { phases: [], waves: [], all: 0 }
    function sample() {
      const paint = window.paint
      const phase = document.querySelector(".job-links a")
        ? "ready"
        : document.querySelector(".pipeline-entry")
          ? "partial"
          : document.querySelector(".live-dashboard")
            ? "dashboard"
            : document.querySelector("h1")?.innerText
      if (phase && paint.phases.at(-1) !== phase) paint.phases.push(phase)
      const nodes = [...document.querySelectorAll(".with-stages a")]
      if (nodes.length) {
        const timed = nodes.filter((n) =>
          /\ds/.test(n.querySelector(".job-elapsed, .strip-time")?.textContent ?? ""),
        )
        paint.all = timed.length
        const count = timed.filter((el) => el.getBoundingClientRect().top < innerHeight).length
        if (paint.waves.at(-1) !== count) paint.waves.push(count)
      }
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    window.fetch = (url, init) => {
      const body = init?.body && JSON.parse(init.body)
      const abort = () => window.cancelled.push(body?.durations || body?.read?.kind || String(url))
      init?.signal?.addEventListener("abort", abort)
      return send(url, init).finally(() => init?.signal?.removeEventListener("abort", abort))
    }
  })
  await context.route("**/*", async (route) => {
    const req = route.request(),
      u = new URL(req.url()),
      path = u.pathname
    const fail = () => {
      errors.push(req.method() + " " + u.origin + path)
      return route.abort()
    }
    if (u.origin !== origin) return fail()
    const respond = async (tag, ms, res) => {
      calls.push(tag)
      const pool = tag.split(":")[0]
      const measured = !racing && tag.includes(":")
      if (measured) peak[pool] = Math.max(peak[pool], ++active[pool])
      await delay(ms)
      if (measured) active[pool]--
      if (!page.isClosed())
        await route.fulfill(res).catch((e) => {
          if (!page.isClosed()) errors.push(e.message)
        })
    }
    const ok = (tag, ms, json) => respond(tag, ms, { json, headers })
    if (path === "/" || path === "/danube.svg" || /^\/assets\/[a-zA-Z0-9._-]+$/.test(path))
      return respond("asset", 90, {
        path: resolve("dist/controller", path === "/" ? "index.html" : path.slice(1)),
      })
    if (path === "/auth/github/start")
      return respond("github", 1100, { status: 302, headers: { location: origin + "/auth/github/callback" } })
    if (path === "/auth/github/callback") {
      if (denied) {
        denied = false
        return respond("denied", 400, { status: 302, headers: { location: origin + "/#github-denied" } })
      }
      signed = true
      return respond("callback", 400, { status: 302, headers: { location: origin + "/#github-return" } })
    }
    if (path === "/api/v1/session")
      return signed ? ok("session", 450, session) : respond("session", 450, anonymous)
    const body = req.postDataJSON() ?? {}
    if (path === "/api/v1/views/check" && req.method() === "GET") {
      const id = req.headers()["danube-timing"]
      return respond(id ? "guest:" + id : "guest", id ? (id === "past-6" ? 2600 : 1100) : 600, {
        json: id ? timing(id) : guest,
        headers: { "Danube-Web": "web-1" },
      })
    }
    if (!signed || req.headers()["danube-scope"] !== "scope") return fail()
    if (path === "/api/v1/session/sign-out") {
      assert.deepEqual(body, width === 390 ? { all: true } : {})
      await respond("logout", 600, { status: 204, headers })
      signed = false
      return
    }
    if (path === "/api/v1/views/check")
      return ok("poll", 550, {
        directory: { organization: { name: "example" }, registrations: [validator] },
        branches: [{ validator, latest }],
      })
    if (path !== "/api/v1/views/evidence") return fail()
    if (body.durations)
      return ok(
        "time:" + body.durations,
        860 + 70 * (items.findIndex((i) => i.tip.run === body.durations) % 4),
        timing(body.durations),
      )
    if (body.read.kind === "jobs")
      return ok("jobs", 700, {
        run,
        jobs,
        graph,
        history: body.before ? { items: [past(12, "older", 9)], before: 0 } : { items, before: 13 },
      })
    if (body.read.kind === "tests")
      return ok("tests", 1800, {
        coverage: "complete",
        policy: { role: "required", format: "json" },
        cases: [{ name: "slow case", result: "passed" }],
      })
    if (body.read.kind === "logs") {
      if (expired) {
        signed = false
        return respond("expired", 400, anonymous)
      }
      if (broken) return respond("failure", 600, { status: 503, body: "" })
      return ok("logs", 850, {
        run,
        job: body.job,
        attemptId: body.read.window.attempt,
        service: null,
        after: null,
        next: "end",
        records: [{ id: "stdout-1", stream: "stdout", text: "synthetic output" }],
        earlier: false,
        more: false,
        state: "complete",
      })
    }
    return fail()
  })
  const click = (text) => page.getByText(text, { exact: true }).first().click()
  const summary = { width }
  const start = Date.now()
  try {
    await page.goto(origin + "/")
    await page.locator(".job-links a").first().waitFor()
    summary.guestReady = Date.now() - start
    await click("All runs")
    await page.locator(".with-stages a").first().waitFor()
    const begin = Date.now()
    await click("Show jobs")
    await page.locator(".history-job").first().waitFor()
    summary.expand = Date.now() - begin
    await page.getByLabel("Toggle theme").click()
    assert(await page.locator("html").evaluate((el) => el.classList.contains("night")))
    if (width === 390) {
      await page.getByLabel("Open navigation").click()
      await page.getByLabel("Close navigation").click()
    }
    await page.locator(".strip-jobs").first().getByText("18s").waitFor()
    // Even when the last response is much later, usable rows are not withheld indefinitely.
    assert(await page.locator(".strip-jobs").last().locator("[data-pending]").count())
    await page.locator(".strip-jobs").last().getByText("13m 30s").waitFor()
    summary.guestHistory = Date.now() - begin
    for (const id of items.map((row) => row.tip.run))
      assert.equal(calls.filter((s) => s === `guest:${id}`).length, 1)
    const last = page.locator(".with-stages a").last()
    await last.scrollIntoViewIfNeeded()
    const offset = await page.locator("main").evaluate((el) => el.scrollTop)
    assert(offset > 0)
    racing = true
    await last.click()
    await page.locator(".graph .node").first().waitFor()
    await page.goBack()
    await page.getByText("Hide jobs").waitFor()
    await page.waitForFunction((y) => Math.abs(document.querySelector("main").scrollTop - y) < 2, offset)
    await click("Sign in")
    racing = false
    await click("Continue with GitHub")
    await page.getByText(/GitHub sign-in didn’t finish/).waitFor()
    await click("Continue with GitHub")
    await page.locator('[aria-label="My account"]').waitFor()
    await page.locator(".job-links a").first().waitFor()
    await page.waitForFunction(() => window.paint.phases.includes("ready"))
    summary.initial = await page.evaluate(() => window.paint.phases)
    assert.deepEqual(summary.initial, ["dashboard", "ready"])
    await click("All runs")
    await page.locator(".with-stages a").first().waitFor()
    const at = Date.now()
    await page.locator(".strip-time").last().getByText("15m 0s").waitFor()
    summary.signedHistory = Date.now() - at
    await page.waitForFunction(() => window.paint.all === 8)
    summary.waves = await page.evaluate(() => window.paint.waves)
    const visible = await page
      .locator(".with-stages a")
      .evaluateAll((nodes) => nodes.filter((el) => el.getBoundingClientRect().top < innerHeight).length)
    assert(visible > 0)
    assert.equal(calls.filter((s) => s === "logs" || s === "tests").length, 0)
    await page.locator(".with-stages a").first().click()
    const geometry = () =>
      page.evaluate(() =>
        [
          ...document.querySelectorAll(".node,.run-head .source-links,.run-head .meta span[title],.stage h2"),
        ].map((el) => {
          const r = el.getBoundingClientRect()
          return [r.left, r.top + document.querySelector("main").scrollTop, r.height]
        }),
      )
    await page.locator(".graph .node").last().waitFor()
    const beforeTiming = await geometry()
    await page.locator(".graph .node").last().click()
    await click("Test report")
    await page.getByText("Test report", { exact: true }).waitFor()
    await delay(200)
    summary.busy = await page.locator(".inspector").innerText()
    assert.match(summary.busy, /Loading test report/)
    await page.keyboard.press("Escape")
    await page.locator(".inspector").waitFor({ state: "detached" })
    await page.waitForFunction(() => document.activeElement?.matches(".node"))
    await page.locator(".graph .node").first().click()
    await page.locator(".stage-time").first().waitFor()
    summary.moved = (await geometry()).filter((pos, i) =>
      pos.some((v, j) => Math.abs(v - beforeTiming[i]?.[j]) > 1),
    ).length
    await delay(1050)
    assert(
      !(await page
        .locator(".inspector")
        .innerText()
        .then((s) => s.includes("slow case"))),
    )
    assert.equal(
      calls.filter((s) => s === `time:${run}`).length,
      2,
      "one history and one detail request despite three inspector changes",
    )
    // A cold list must not wait on the slowest visible row, or repaint per packet.
    // Closely spaced replies paint as a group. A warm return below must paint once.
    assert.equal(summary.waves[0], 0)
    assert.equal(summary.waves.at(-1), visible)
    assert(summary.waves.length <= 4 && summary.waves[1] >= 2)
    assert.equal(summary.moved, 0)
    assert.deepEqual(peak, { guest: 2, time: 3 })
    for (const id of items.map((row) => row.tip.run)) {
      assert.equal(calls.filter((s) => s === `time:${id}`).length, id === run ? 2 : 1)
    }
    summary.peak = peak
    broken = true
    await click("Attempt logs")
    await page.getByText("Logs unavailable").waitFor()
    broken = false
    await click("Retry")
    await page.getByText("Loading logs…").waitFor()
    assert.equal(await page.getByText("Logs unavailable").count(), 0)
    await page.getByText(/synthetic output/).waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Attempt logs")
    aborts.push(...(await page.evaluate(() => window.cancelled)))
    summary.cancelled = aborts
    assert(aborts.includes("tests"))
    // Go back while a selected run is still loading, then choose another one.
    racing = true
    await page.locator(".inspector .dismiss").click()
    await page.evaluate(() => {
      window.paint.waves = []
    })
    const reads = calls.filter((s) => s.startsWith("time:")).length
    await page.locator(".history-back").click()
    await page.waitForFunction(() => window.paint.waves.length > 0)
    assert.deepEqual(await page.evaluate(() => window.paint.waves), [visible])
    assert.equal(await page.locator(".with-stages [data-pending]").count(), 0)
    assert.equal(calls.filter((s) => s.startsWith("time:")).length, reads)
    await click("Show jobs")
    const tabs = page.locator(".run-sources")
    const jobReads = calls.filter((s) => s === "jobs").length
    for (const [label, count] of [
      ["Pull requests", 7],
      ["Main", 1],
      ["All runs", 8],
    ]) {
      const tab = tabs.getByText(label)
      await tab.focus()
      await page.keyboard.press("Enter")
      await tabs.locator('[aria-current="page"]').filter({ hasText: label }).waitFor()
      assert.equal(await page.locator(".expanded-runs a:visible").count(), count)
      assert.equal(await page.locator(".expanded-runs [data-pending]").count(), 0)
      assert(await tab.evaluate((el) => document.activeElement === el))
    }
    assert.equal(calls.filter((s) => s === "jobs").length, jobReads)
    await click("Older runs")
    await page.locator(".paging-placeholder").waitFor()
    await page.getByText("#12", { exact: true }).waitFor()
    await page.getByText("Hide jobs").waitFor()
    await click("Newest runs")
    await page.getByText("#20", { exact: true }).waitFor()
    assert.equal(await page.locator(".expanded-runs a").count(), 8)
    assert.equal(await page.locator(".with-stages [data-pending]").count(), 0)
    await delay(250)
    assert.equal(calls.filter((s) => s.startsWith("time:") && s !== "time:older").length, reads)
    await page.locator(".with-stages a").nth(1).click()
    await page.getByText("Loading timings…").waitFor()
    await page.goBack()
    await page.locator(".with-stages a").first().click()
    await page.locator(".stage-time").first().getByText("1m 3s").waitFor()
    assert.equal(await page.locator(".strip-time").count(), 0)
    assert((await page.evaluate(() => window.cancelled)).includes("past-0"))
    await page.locator(".graph .node").first().click()
    await click("Attempt logs")
    await page.getByText(/synthetic output/).waitFor()
    expired = true
    await click("Attempt logs")
    await page.locator('[aria-label="My account"]').waitFor({ state: "detached" })
    await page.getByText("Status only").waitFor()
    await page.getByText("Sign in again", { exact: true }).waitFor()
    assert.equal(await page.getByText(/synthetic output/).count(), 0)
    await click("Sign in again")
    await click("Continue with GitHub")
    await page.getByLabel("My account").click()
    if (width === 390) page.once("dialog", (d) => d.accept())
    await click(width === 390 ? "Sign out on all devices" : "Sign out")
    await page.getByText("Signing out…").waitFor()
    assert.equal(await page.locator("dialog[open] .button:disabled").count(), 2)
    await page.getByText("Continue with GitHub").waitFor()
    assert.equal(calls.filter((tag) => tag === "logout").length, 1)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ summary, calls: calls.filter((s) => s !== "asset") }))
  } catch (e) {
    console.error(width, errors, calls, (await page.locator("body").innerText()).slice(0, 420))
    throw e
  } finally {
    await context.close()
  }
}
const browser = await launchChromium(chromium)
try {
  await Promise.all([390, 1440].map((w) => exercise(browser, w)))
} finally {
  await browser.close()
}
