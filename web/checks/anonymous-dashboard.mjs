import { chromium } from "playwright-core"
import { launchChromium } from "./chromium.mjs"
import { resolve } from "node:path"
import assert from "node:assert/strict"
const live = process.argv.includes("--live")
const origin = live ? "https://danube.crispier.me" : "https://ci.example.org"
const result = {
  subject: { registration: "self", activation: "e".repeat(64), commit: "a".repeat(40) },
  number: 18,
  run: "run-18",
  revision: 8,
  pull: 0,
  state: "failed",
  started: "2026-12-27T13:42:00.000000001Z",
  finished: "2026-12-27T13:58:19Z",
  graph: { branch: "main", stages: [{ label: "Checks", nodes: [{ id: "test", needs: [] }] }] },
  jobs: [{ job: "test", state: "finished", outcome: "failed" }],
}
const board = {
  repository: "example/project",
  pipeline: "project",
  checks: [
    result,
    { ...result, subject: { ...result.subject, commit: "b".repeat(40) }, number: 17, run: "run-17", pull: 1 },
  ],
}
const browser = await launchChromium(chromium)
try {
  await Promise.all(
    (live ? [390, 1440] : [390, 768, 1440, 2132]).map(async (width) => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" })
      const errors = []
      const routes = []
      page.on("pageerror", (e) => errors.push(e.message))
      page.setDefaultTimeout(7500)
      const path = "/"
      await page.addInitScript(
        (theme) => localStorage.setItem("danube.theme", theme),
        width === 1440 ? "Light" : width === 768 ? "Dark" : "Blood",
      )
      if (!live) await page.context().addCookies([{ name: "fixture", value: "not-public", url: origin }])
      let invalid = false
      await page.route(`${origin}/**`, async (route) => {
        const request = route.request(),
          url = new URL(request.url())
        if (url.pathname.startsWith("/api/")) routes.push(url.pathname)
        if (url.pathname === "/api/v1/views/check") {
          const headers = await request.allHeaders()
          assert(!headers.cookie && !headers["danube-scope"] && !headers.authorization)
          assert.equal(request.method(), "GET")
          if (!live)
            return route.fulfill({
              headers: { "Danube-Web": "web-1" },
              json: invalid ? { ...board, extra: "private" } : board,
            })
        }
        if (live) return route.continue()
        if (url.pathname === "/api/v1/session")
          return route.fulfill({
            status: 401,
            headers: { "Danube-Login": "github", "Danube-Public": "status" },
            json: {
              status: 401,
              code: "sign_in_required",
              title: "Sign in required",
              type: "about:blank",
              requestId: "fixture",
            },
          })
        return route.fulfill({
          path: resolve(
            "dist/controller",
            url.pathname.startsWith("/assets/") || url.pathname === "/danube.svg"
              ? url.pathname.slice(1)
              : "index.html",
          ),
        })
      })
      await page.goto(origin + path)
      try {
        const cards = page.locator(".live-dashboard .pipeline-entry")
        await cards.first().waitFor()
        await page.locator(".job-links a").first().waitFor()
        assert.equal(await page.locator('[aria-label="My account"],.retry-link,[href="/public"]').count(), 0)
        if (!live && process.env.DANUBE_PREVIEW_DIR)
          await page.screenshot({
            path: resolve(process.env.DANUBE_PREVIEW_DIR, `overview-guest-${width}.png`),
          })
        await cards.getByText("All runs").click()
        await page.locator(".past-runs a").first().waitFor()
        assert.equal(new URL(page.url()).hash, "#runs/self")
        const count = await page.locator(".past-runs a").count()
        assert(count >= 2)
        await page.locator(".past-runs a").nth(1).click()
        await page.locator(".graph .node").first().click()
        await page.locator(".inspector").waitFor()
        assert.deepEqual(routes, ["/api/v1/session", "/api/v1/views/check"])
        await page.reload()
        await page.locator(".inspector").waitFor()
        assert.equal(await page.locator(".inspector button:not(.dismiss)").count(), 0)
        await page.locator(".inspector .dismiss").click()
        await page.locator(".history-back").click()
        await page.locator(".past-runs a").first().click()
        await page.locator(".graph .node").first().waitFor()
        assert.match(new URL(page.url()).hash, /^#check\/self\//)
        assert.deepEqual(routes, [
          "/api/v1/session",
          "/api/v1/views/check",
          "/api/v1/session",
          "/api/v1/views/check",
        ])
        await page.getByRole("link", { name: "Sign in" }).click()
        await page.getByRole("link", { name: "Continue with GitHub" }).waitFor()
        if (!live) {
          invalid = true
          await page.goto(origin + "/")
          await page.getByRole("status").filter({hasText:"Checks unavailable"}).waitFor()
          assert.equal(await cards.count(), 0)
        }
        assert.deepEqual(errors, [])
        console.log(width, path, count, "shared overview, history, deep links, sign in, isolation passed")
      } catch (e) {
        console.error(errors, routes, await page.locator("h1").allTextContents())
        throw e
      }
    }),
  )
} finally {
  await browser.close()
}
