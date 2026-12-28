// Exercise the packaged dashboard entirely offline, including partial timing access.
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { chromium } from "playwright-core"
import { launchChromium } from "./chromium.mjs"
import { graph, history, jobs, latest, past, run, session, validator } from "./dashboard-fixture.mjs"

const items = history.items.slice(0, 3)
Object.assign(items[2].jobs[0].status, { state: "reused", attempt: null })
function decisions(row, ...values) {
  row.graph = structuredClone(row.graph)
  row.graph.stages.forEach((stage, i) => (stage.nodes[0].cache = values[i]))
}
decisions(items[1], "no_match", "disabled")
decisions(items[2], "reused", "inputs_changed")
const active = past(22, "active")
decisions(active, "inputs_changed", "dependency")
active.finished = ""
active.tip.state = "pending"
const published = {
  repository: graph.context.repository,
  pipeline: graph.context.pipeline,
  checks: items.map(({ tip, number, started, finished, graph, jobs, pull }) => ({
    subject: tip.subject,
    run: tip.run,
    state: tip.state,
    revision: tip.revision,
    number,
    started,
    finished,
    graph,
    pull,
    jobs: jobs.map(({ status: { job, state, outcome } }) => ({ job, state, outcome })),
  })),
}
// Only signed history includes reruns. Parent reuse is not a cache hit.
Object.assign(items[0].jobs[0].status, { state: "reused", attempt: null })
decisions(items[0], "reused_parent", "retry")
const browser = await launchChromium(chromium)
try {
  await Promise.all(
    [true, false].map(async (guest) => {
      const page = await browser.newPage({ viewport: { width: guest ? 360 : 1280, height: 900 } })
      page.setDefaultTimeout(7500)
      const errors = [],
        reads = []
      page.on("pageerror", (e) => errors.push(e.message))
      await page.route("**/*", (route) => {
        const request = route.request(),
          path = new URL(request.url()).pathname
        const respond = (json) =>
          route.fulfill({
            json,
            headers: {
              "Danube-Web": "web-1",
              "Danube-Login": "github",
              ...(!guest && { "Danube-Scope": "scope" }),
            },
          })
        if (path === "/api/v1/session")
          return guest
            ? route.fulfill({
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
            : respond(session)
        const body = path === "/api/v1/views/evidence" ? request.postDataJSON() : null
        const timing = request.headers()["danube-timing"] ?? body?.durations
        if (timing) {
          reads.push(timing)
          return respond({
            run: timing,
            revision: timing === "review" ? 2 : 3,
            milliseconds: timing === "retry" ? 20000 : 10000,
            stages: [],
          })
        }
        if (path === "/api/v1/views/check")
          return respond(
            guest
              ? published
              : {
                  directory: {
                    organization: { name: "example" },
                    registrations: [validator, graph.context.pulls[0].validator],
                  },
                  branches: [{ validator, latest }],
                },
          )
        if (body) return respond({ run, jobs, graph, history: { items: [active, ...items], before: 0 } })
        if (path === "/" || path === "/danube.svg" || path.startsWith("/assets/"))
          return route.fulfill({
            path: resolve("dist/controller", path === "/" ? "index.html" : path.slice(1)),
          })
        errors.push(path)
        return route.abort()
      })
      await page.goto("https://ci.example.org/")
      await page.locator(".pipeline-bar").getByText("All runs").click()
      const toggle = page.getByRole("button", { name: "Performance" })
      const summary = page.locator(".run-performance")
      assert.equal(await toggle.getAttribute("aria-expanded"), "false")
      await toggle.press("Enter")
      await summary.getByText("This page · 2 of 3 completed runs timed", { exact: true }).waitFor()
      assert.match(await summary.innerText(), /Median wall time\s+15s/)
      assert.match(await summary.innerText(), /#21 · 20s/)
      assert.match(await summary.innerText(), guest ? /1 of 6/ : /2 of 6/)
      assert.match(await summary.innerText(), /Cache hit rate\s+33\.3% · 1 of 3 eligible jobs/)
      if (process.env.DANUBE_PREVIEW_DIR)
        await page.screenshot({ path: resolve(process.env.DANUBE_PREVIEW_DIR, `performance-${guest}.png`) })
      assert(await page.locator("main").evaluate((el) => el.scrollWidth <= el.clientWidth))
      await page.locator(".run-sources").getByText("Pull requests").click()
      await summary.getByText("Timing unavailable").waitFor()
      assert.match(await summary.innerText(), /0 of 1 completed runs timed/)
      assert.match(await summary.innerText(), /1 of 2/)
      assert.match(await summary.innerText(), /Cache hit rate\s+50% · 1 of 2 eligible jobs/)
      assert.doesNotMatch(await summary.innerText(), /Median|#21/)
      await page.locator(".run-sources").getByText("Other branches").click()
      await summary.getByText(/No completed runs/).waitFor()
      await toggle.press("Space")
      await summary.waitFor({ state: "detached" })
      assert.deepEqual(reads.sort(), [...(guest ? [] : ["active"]), "retry", "review", run].sort())
      assert.deepEqual(errors, [])
    }),
  )
} finally {
  await browser.close()
}
