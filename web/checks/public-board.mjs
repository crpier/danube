import { chromium } from "playwright-core"
import { launchChromium } from "./chromium.mjs"
import { resolve } from "node:path"
import assert from "node:assert/strict"
const live = process.argv.includes("--live")
const origin = live ? "https://danube.crispier.me" : "https://ci.example.org"
const result = {
  commit: "a".repeat(40),
  branch: "main",
  pull: 0,
  check: 123,
  state: "failed",
  started: "2026-12-27T13:42:00.000000001Z",
  milliseconds: 979000,
  passed: 5,
  failed: 2,
  blocked: 2,
  cancelled: 0,
}
const board = {
  repository: "example/project",
  pipeline: "project",
  checks: [
    result,
    {
      ...result,
      commit: "b".repeat(40),
      pull: 7,
      check: 124,
      state: "succeeded",
      passed: 9,
      failed: 0,
      blocked: 0,
    },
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
      const path = width === 390 || width === 768 ? "/public" : "/"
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
        if (url.pathname === "/api/v1/public/status") {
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
        const cards = page.locator(".public-results article")
        await cards.first().waitFor()
        assert.deepEqual(
          routes,
          path === "/public" ? ["/api/v1/public/status"] : ["/api/v1/session", "/api/v1/public/status"],
        )
        const count = await cards.count()
        assert(
          await page.evaluate(() =>
            [
              document.documentElement,
              document.querySelector("main"),
              ...document.querySelectorAll("article"),
            ].every((el) => el.scrollWidth <= el.clientWidth),
          ),
        )
        assert.equal(await page.locator(".job-links,.inspector,.live-dashboard").count(), 0)
        if (!live && process.env.DANUBE_PREVIEW_DIR)
          await page.screenshot({ path: resolve(process.env.DANUBE_PREVIEW_DIR, `board-${width}.png`) })
        await page.getByText("Pull requests", { exact: true }).click()
        assert((await cards.count()) > 0 && (await cards.count()) < count)
        await page.getByText("Branches", { exact: true }).click()
        await cards.first().getByText("main").waitFor()
        await page.getByRole("link", { name: "Sign in" }).click()
        await page.getByRole("link", { name: "Continue with GitHub" }).waitFor()
        if (!live) {
          invalid = true
          await page.goto(origin + "/public")
          await page.getByText("Public checks unavailable", { exact: false }).waitFor()
          assert.equal(await cards.count(), 0)
        }
        assert.deepEqual(errors, [])
        console.log(width, path, count, "public checks, filters, sign in, isolation passed")
      } catch (e) {
        console.error(errors, routes, await page.locator("h1").allTextContents())
        throw e
      }
    }),
  )
} finally {
  await browser.close()
}
