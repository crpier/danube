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
  graph: {
    branch: "main",
    stages: [
      {
        label: "Build and test",
        nodes: [
          { id: "test", needs: [] },
          ...["frontend", "cli", "danube-controller", "danube-evaluate", "compiler"].map((id) => ({
            id,
            needs: [],
          })),
        ],
      },
      { label: "Browser", nodes: [{ id: "browser", needs: ["test"] }] },
      { label: "Package", nodes: [{ id: "package", needs: ["compiler", "browser"] }] },
      { label: "Integration", nodes: [{ id: "verify", needs: ["package"] }] },
    ],
  },
  jobs: [
    { job: "test", state: "finished", outcome: "succeeded" },
    ...["frontend", "cli", "danube-controller", "danube-evaluate"].map((job) => ({
      job,
      state: "finished",
      outcome: "succeeded",
    })),
    { job: "compiler", state: "finished", outcome: "failed" },
    { job: "browser", state: "finished", outcome: "succeeded" },
    ...["package", "verify"].map((job) => ({ job, state: "blocked", outcome: null })),
  ],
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
        const timing = request.headers()["danube-timing"]
        if (url.pathname.startsWith("/api/") && !timing) routes.push(url.pathname)
        if (url.pathname === "/api/v1/views/check") {
          const headers = await request.allHeaders()
          assert(!headers.cookie && !headers["danube-scope"] && !headers.authorization)
          assert.equal(request.method(), "GET")
          if (!live && timing)
            return route.fulfill({
              headers: { "Danube-Web": "web-1" },
              json: {
                run: timing,
                revision: 8,
                milliseconds: 979000,
                stages: [
                  { first: "test", milliseconds: 78000, active: false },
                  { first: "browser", milliseconds: 59000, active: false },
                ],
                jobs: result.jobs
                  .filter((j) => j.outcome)
                  .map((j, i) => ({
                    job: j.job,
                    milliseconds: i === 0 ? 76000 : j.job === "browser" ? 59000 : (i + 1) * 8000,
                    active: false,
                  })),
              },
            })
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
        await page.locator(".with-stages .stage-strip").first().waitFor()
        if (!live) {
          await page.locator(".strip-time").first().getByText("1m 18s").waitFor()
          const tabs = page.getByRole("navigation", { name: "Run source" })
          const visible = page.locator(".with-stages a:visible strong")
          for (const [label, expected] of [
            ["Main", ["#18"]],
            ["Pull requests", ["#17"]],
            ["Other branches", []],
            ["All runs", ["#18", "#17"]],
          ]) {
            const tab = tabs.getByText(label, { exact: false })
            await tab.click()
            await tabs.locator('a[aria-current="page"]').filter({ hasText: label }).waitFor()
            assert.deepEqual(await visible.allTextContents(), expected)
            assert.equal(await page.locator(".empty-runs").count(), expected.length ? 0 : 1)
            assert(await page.locator("main").evaluate((el) => el.scrollWidth <= el.clientWidth))
          }
          await page.getByText("Show jobs").click()
          await page.locator(".strip-jobs").first().getByText("1m 16s").waitFor()
          const expanded = page.locator(".expanded-runs a").first()
          assert.deepEqual(
            await expanded
              .locator(".strip-jobs")
              .evaluateAll((groups) => groups.map((g) => g.children.length)),
            [6, 1, 1, 1],
          )
          assert.equal(
            await expanded.locator('.history-job[data-status="failed"] .job-elapsed').innerText(),
            "48s",
          )
          assert.equal(await expanded.locator('.history-job[data-status="blocked"]').count(), 2)
          assert(
            await expanded
              .locator(".stage-stop,.history-job,.job-name")
              .evaluateAll((nodes) => nodes.every((el) => el.scrollWidth <= el.clientWidth)),
          )
          if (process.env.DANUBE_PREVIEW_DIR)
            await page.screenshot({ path: resolve(process.env.DANUBE_PREVIEW_DIR, `jobs-${width}.png`) })
          await page.getByText("Hide jobs").click()
        }
        assert(
          await page
            .locator(".with-stages a")
            .evaluateAll((nodes) => nodes.every((el) => el.scrollWidth <= el.clientWidth)),
        )
        if (!live) {
          assert.deepEqual(
            await page.locator(".with-stages a").first().locator(".strip-time").allTextContents(),
            ["1m 18s", "59s", "Blocked", "Blocked"],
          )
          if (process.env.DANUBE_PREVIEW_DIR)
            await page.screenshot({ path: resolve(process.env.DANUBE_PREVIEW_DIR, `strip-${width}.png`) })
        }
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
          await page.getByRole("status").filter({ hasText: "Checks unavailable" }).waitFor()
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
