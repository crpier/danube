import { publishedChecks } from "../src/validation-values.ts"
import { chromium } from "playwright-core"
import { launchChromium } from "./chromium.mjs"
import { readFile } from "node:fs/promises"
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
      { label: "Browser", nodes: [{ id: "browser", needs: ["test"], cache: "reused_output" }] },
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
    { job: "browser", state: "reused", outcome: "succeeded" },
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
for (const extra of [{ attempt: "private" }, { previous: "private" }, { outcome: "failed" }]) {
  const jobs = result.jobs.map((j) => (j.state === "reused" ? { ...j, ...extra } : j))
  assert(!publishedChecks.safeParse({ ...board, checks: [{ ...result, jobs }] }).success)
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
      let published = board
      let deployments = false
      let reads = 0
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
                ],
                jobs: result.jobs
                  .filter((j) => j.state === "finished")
                  .map((j, i) => ({
                    job: j.job,
                    milliseconds: i === 0 ? 76000 : (i + 1) * 8000,
                    active: false,
                  })),
              },
            })
          if (!live)
            return route.fulfill({
              headers: { "Danube-Web": "web-1" },
              json: invalid ? { ...board, extra: "private" } : published,
            })
        }
        if (live) return route.continue()
        if (url.pathname === "/deployments.json") {
          reads++
          const headers = await request.allHeaders()
          assert(!headers.cookie && !headers.authorization && !headers["danube-scope"])
          const current = "c".repeat(40)
          return route.fulfill({
            json: {
              version: 1,
              current,
              events: [
                {
                  commit: "d".repeat(40),
                  current,
                  state: "rolled_back",
                  kind: "workspace",
                  at: "2026-03-02T10:00:00Z",
                },
                { commit: current, current, state: "deployed", kind: "full", at: "2026-03-01T10:00:00Z" },
              ],
            },
          })
        }
        if (deployments && url.pathname === "/") {
          const html = await readFile("dist/controller/index.html", "utf8")
          return route.fulfill({
            contentType: "text/html",
            body: html.replace("</head>", '<meta name="danube-deployments" content="1"></head>'),
          })
        }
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
        assert.equal(await page.locator(".build-actions").count(), 0)
        await page.locator(".job-links a").first().waitFor()
        assert.equal(await page.locator('[aria-label="My account"],.retry-link,[href="/public"]').count(), 0)
        if (!live) await cards.getByRole("link", { name: "browser: Reused" }).waitFor()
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
          assert.equal(await expanded.locator('[data-status="reused"] .job-elapsed').innerText(), "Reused")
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
            ["1m 18s", "Reused", "Blocked", "Blocked"],
          )
          if (process.env.DANUBE_PREVIEW_DIR)
            await page.screenshot({ path: resolve(process.env.DANUBE_PREVIEW_DIR, `strip-${width}.png`) })
        }
        assert.match(new URL(page.url()).hash, live ? /^#runs\/self(?:-v2)?$/ : /^#runs\/self$/)
        const count = await page.locator(".past-runs a").count()
        assert(count >= 2)
        await page.locator(".past-runs a").nth(1).click()
        const node = page.locator(".graph .node")
        await (live ? node.first() : node.filter({ hasText: "Reused" })).click()
        await page.locator(".inspector").waitFor()
        assert.deepEqual(routes, ["/api/v1/session", "/api/v1/views/check"])
        await page.reload()
        await page.locator(".inspector").waitFor()
        assert.equal(await page.locator(".inspector button:not(.dismiss)").count(), 0)
        if (!live) {
          assert.match(await page.locator(".inspector").innerText(), /output matched.*did not run here/)
          if (process.env.DANUBE_PREVIEW_DIR)
            await page.locator(".inspector").screenshot({
              path: resolve(process.env.DANUBE_PREVIEW_DIR, `hit-${width}.png`),
            })
          assert.equal(await node.filter({ hasText: "Reused" }).locator(".job-time").count(), 0)
        }
        await page.locator(".inspector .dismiss").click()
        await page.locator(".history-back").click()
        await page.locator(".past-runs a").first().click()
        await page.locator(".graph .node").first().waitFor()
        assert.match(new URL(page.url()).hash, live ? /^#check\/self(?:-v2)?\// : /^#check\/self\//)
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
          invalid = false
          const self = { ...board, repository: "crpier/danube", pipeline: "danube" }
          for (const fixture of [
            self,
            { ...self, repository: "example/danube" },
            { ...self, pipeline: "other" },
          ]) {
            published = fixture
            await page.reload()
            await cards.first().waitFor()
            assert.equal(reads, 0)
            deployments = true
          }
          published = self
          await page.reload()
          const trigger = cards.getByRole("button", { name: "Live cccccccc" })
          await trigger.click()
          const history = page.getByRole("dialog", { name: "Deployment history" })
          await history.waitFor()
          assert.equal(reads, 1)
          assert.match(
            await history.innerText(),
            /Rolled back dddddddd to cccccccc[^]*Workspace[^]*Deployed cccccccc[^]*Full/,
          )
          assert(await history.evaluate((el) => el.scrollWidth <= el.clientWidth))
          await page.keyboard.press("Escape")
          await history.waitFor({ state: "hidden" })
          assert(await trigger.evaluate((el) => el === document.activeElement))
          await trigger.click()
          await history.getByRole("button", { name: "Close" }).click()
          await history.waitFor({ state: "hidden" })
          published = {
            ...self,
            checks: self.checks.map((row) => ({
              ...row,
              subject: { ...row.subject, registration: "self-v2", activation: "f".repeat(64) },
            })),
          }
          await page.goto(origin + "/#runs/self/source/main")
          await page.reload()
          await page.locator(".with-stages a:visible").first().click()
          await page.locator(".history-back").waitFor()
          assert.match(new URL(page.url()).hash, /^#check\/self-v2\/f{64}\/a{40}\/source\/main$/)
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
