import { chromium, firefox, webkit } from "playwright-core"
import { launchChromium } from "./chromium.mjs"
import assert from "node:assert/strict"
import { host } from "./host.mjs"
import { pressure } from "./pressure.mjs"
import { setTimeout as delay } from "node:timers/promises"

const run = "/orgs/o1/runs/r184"
async function exercise(browser, slow, name) {
  const h = await host()
  const p = await browser.newPage({
    ignoreHTTPSErrors: true,
    hasTouch: true,
    viewport: { width: 1440, height: 940 },
  })
  const errors = []
  p.setDefaultTimeout(6000)
  p.on("pageerror", (e) => errors.push(String(e)))
  p.on("console", (m) => {
    if (/Content.Security.Policy|Refused to|unsafe-eval/i.test(m.text())) errors.push(m.text())
  })
  const button = (name) => p.getByRole("button", { name, exact: true })
  const live = () =>
    p
      .locator(".feed-status")
      .getByText(/Activity live · Run live/)
      .waitFor()
  const count = (path) => h.requests.filter((r) => r.path === path).length
  const see = (text) => p.getByText(text, { exact: false }).first().waitFor()
  try {
    const shell = await p.goto(h.url + "/orgs/o1/pipelines/p1")
    assert.equal(shell.headers()["cache-control"], "no-cache")
    assert.match(shell.headers()["content-security-policy"], /connect-src 'self'/)
    const asset = await p.locator("script[src]").getAttribute("src")
    const r = await p.request.get(h.url + asset)
    assert.match(r.headers()["cache-control"], /immutable/)
    for (const url of ["/api/v1/missing", "/assets/missing.js", "/manifest.json", "/setup", "/recovery"]) {
      const missing = await p.request.get(h.url + url, { headers: { accept: "text/html" } })
      assert(missing.status() >= 400 && !missing.headers()["content-type"]?.includes("text/html"))
    }
    await see("Activity live")
    const mark = await p.locator(".brand img").evaluate(async (img) => {
      await img.decode()
      return img.getAttribute("src")
    })
    assert.equal(mark, "/danube.svg")
    assert.equal(await p.locator('link[rel="icon"]').getAttribute("href"), mark)
    const track = p.getByRole("progressbar", { name: /acceptance/ }).first()
    await track.waitFor()
    const reads = count("/views/runs")
    const initial = Number(await track.getAttribute("aria-valuenow"))
    await p.waitForFunction(
      (n) => Number(document.querySelector(".trace-progress")?.getAttribute("aria-valuenow")) > n,
      initial,
    )
    assert.equal(count("/views/runs"), reads)
    assert.equal(count(run), 0)
    assert.equal(count("/orgs/o1/runs/r190"), 0)
    await p.locator(`.trace-row[href="${run}"]`).click()
    await live()
    await see("Expected 200, got 503")
    if (name === "chromium") {
      await p.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
      assert(
        await p
          .locator('.node[aria-expanded="true"]')
          .evaluate((el) => getComputedStyle(el).borderStyle === "double"),
      )
      assert.match(await p.locator(".graph").ariaSnapshot(), /Depends on build\[api\], build\[web\]/)
    }
    assert(!h.requests.some((r) => r.path.endsWith("/logs")))
    await button("Retry attempt").focus()
    await p.keyboard.press("Enter")
    await button("Confirm retry attempt").waitFor()
    await p.keyboard.press("Escape")
    assert(await button("Retry attempt").evaluate((el) => el === document.activeElement))
    if (name === "chromium") {
      assert.equal(await button("Retry attempt").evaluate((el) => getComputedStyle(el).outlineWidth), "3px")
      await p.emulateMedia({ forcedColors: "none", reducedMotion: "no-preference" })
    }
    await p.getByRole("link", { name: "Tests", exact: true }).click()
    await see("Report · Complete")
    assert(!h.requests.some((r) => r.path.endsWith("/logs")))
    await p.getByRole("link", { name: "View logs", exact: true }).click()
    await p.locator(".line").last().waitFor()
    const logs = "/orgs/o1/attempts/aw1/logs"
    await p.waitForFunction(() => document.querySelector(".terminal")?.textContent.includes("Expected 200"))
    await p.getByRole("button", { name: "Pause following" }).waitFor()
    for (let i = 0; i < 50 && !h.streams.get(logs)?.size; i++) await delay(20)
    assert.equal(h.streams.get(logs)?.size, 1)
    h.broadcast(logs, "event: logs.revoked\ndata: {}\n\n")
    await see("Logs unavailable")
    assert.equal(await p.locator(".terminal").count(), 0)
    await p.getByRole("link", { name: "Details", exact: true }).click()
    await button("Retry attempt").waitFor()
    assert.equal(count(run + "/events"), 1)
    assert.equal(count("/activity/events"), 1)
    await button("Retry attempt").click()
    await button("Confirm retry attempt").click()
    await see("Confirmation pending")
    await see("Attempt 2 reserved")
    await button("Check receipt").click()
    await see("cmd7")
    assert.equal(count("/orgs/o1/jobs/jw/retry"), 1)
    assert.equal(count("/orgs/o1/commands/lookup"), 1)
    await p.getByRole("link", { name: /^Approvals/ }).click()
    await see("Commerce")
    await p.locator("aside a[href='" + run + "']").click()
    await live()
    assert.equal(count("/activity/events"), 1)
    assert.equal(count("/orgs/o1/approvals/p9/events"), 1)
    for (const width of [640, 320]) {
      await p.setViewportSize({ width, height: 680 })
      assert(await p.evaluate(() => document.querySelector("main").scrollWidth <= innerWidth))
    }
    await button("Open navigation").tap()
    await button("Close navigation").tap()
    assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await p.setViewportSize({ width: 1440, height: 940 })
    if (slow) {
      h.state.buffer = true
      for (const res of h.streams.get("/activity")) res.end()
      await see("Activity disconnected")
      await p.locator(".notice").filter({ hasText: "Activity stale" }).waitFor({ timeout: 16000 })
      await p
        .locator(".feed-status")
        .getByText(/Run live/)
        .waitFor()
      assert.equal(count(run + "/events"), 2)
      await p
        .locator(".feed-status")
        .getByText(/Polling/)
        .waitFor({ timeout: 16000 })
      h.state.buffer = false
      await p
        .locator(".feed-status")
        .getByText(/Activity live · Run live/)
        .waitFor({ timeout: 15000 })
    } else {
      h.state.faults = 2
      for (const res of h.streams.get("/activity")) res.end()
      await p
        .locator(".feed-status")
        .getByText(/Polling/)
        .waitFor()
      assert(h.requests.filter((r) => r.path === "/activity/events").every((r) => r.after === "w1"))
      await button("Polling · Feed status").click()
      await see("Activity · Live Polling")
      await p.keyboard.press("Escape")
    }
    await h.narrow()
    await see("Run status")
    await live()
    assert.equal(await p.locator(".graph,.inspector,.server,.terminal").count(), 0)
    assert(
      !/checkout\.spec|cmd7|Commerce|Administration|worker-2/.test(await p.locator("body").innerText()),
    )
    assert.equal(count("/session"), 2)
    await p.evaluate(() => document.dispatchEvent(new Event("freeze")))
    assert.equal(await p.locator("#root").innerText(), "")
    await p.evaluate(() => document.dispatchEvent(new Event("resume")))
    await live()
    await see("Run status")
    assert.equal(count("/session"), 3)
    assert.equal(count("/orgs/o1/jobs/jw/retry"), 1)
    assert.deepEqual(errors, [])
    await p.close()
    await delay(100)
    for (const [path, set] of h.streams) assert.equal(set.size, 0, path)
  } catch (e) {
    console.error(
      errors,
      h.requests.slice(-12),
      await p
        .locator("body")
        .innerText({ timeout: 1000 })
        .catch(() => ""),
    )
    throw e
  } finally {
    if (!p.isClosed()) await p.close()
    h.close()
  }
}
for (const name of (process.env.ENGINES ?? "chromium").split(",")) {
  const browser = name === "chromium" ? await launchChromium(chromium) : await { firefox, webkit }[name].launch()
  try {
    console.log(name, browser.version())
    if (!process.argv.includes("--load-only")) {
      await exercise(browser, process.argv.includes("--buffer"), name)
      console.log(
        "Controller package, navigation, lost reply, fallback, permission reduction and cleanup passed",
      )
    }
    if (!process.argv.includes("--flow-only")) await pressure(browser, name)
  } finally {
    await browser.close()
  }
}
