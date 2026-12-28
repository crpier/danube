import { chromium } from "playwright-core"
import { launchChromium } from "./chromium.mjs"
import { resolve } from "node:path"
import assert from "node:assert/strict"
import { latestJobs, runDurations } from "../src/validation-values.ts"

const validator = { registration: "ci", activation: "a".repeat(64) }
const subject = { ...validator, commit: "b".repeat(40) }
const run = "test-run"
const latest = {
  subject,
  run,
  state: "failed",
  source: "c".repeat(64),
  definition: "d".repeat(40),
  revision: 3,
}
const jobs = ["build", "test"].map((job) => ({
  access: "inspection",
  status: {
    job,
    run,
    attempt: job + "-1",
    previous: null,
    state: "finished",
    outcome: job === "build" ? "succeeded" : "failed",
  },
}))
const pull = { registration: "pr-1-" + "e".repeat(64), activation: "e".repeat(64) }
const context = {
  tracked: true,
  pipeline: "project",
  title: "Merge pull request #1 from example/ci-improvements",
  repository: "example/project",
  revision: 3,
  pulls: [{ validator: pull, number: 1 }],
  started: "2026-12-27T13:42:00.000000001Z",
  finished: "2026-12-27T13:58:24Z",
}
const graph = {
  context,
  branch: "main",
  stages: [
    { label: "Build", nodes: [{ id: "build", needs: [] }] },
    { label: "Verify", nodes: [{ id: "test", needs: ["build"] }] },
  ],
}
const past = (number, id, pr = 0, retry = false) => ({
  number,
  started: context.started,
  finished: context.finished,
  retry,
  branch: "main",
  pull: pr,
  tip: { ...latest, run: id, subject: pr ? { ...pull, commit: "d".repeat(40) } : subject },
  jobs: jobs.map((j) => ({ status: { ...j.status, run: id }, access: "status" })),
  graph: { branch: "main", stages: graph.stages },
})
const history = {
  items: [past(21, "retry", 0, true), past(20, run), past(19, "review", 1), past(18, "review-old", 1)],
  before: 18,
}
assert(
  !latestJobs.safeParse({
    run,
    jobs,
    graph,
    history: { ...history, items: [history.items[0], history.items[0]] },
  }).success,
)
assert(!latestJobs.safeParse({ run, jobs: jobs.slice(1), graph }).success)
assert(!latestJobs.safeParse({ run, jobs, graph: { ...graph, stages: [...graph.stages].reverse() } }).success)
for (const repository of [
  "example/..",
  "example/.",
  "https://bad.example/repo",
  "org/repo#tag",
  "example/abc/def",
]) {
  assert(
    !latestJobs.safeParse({ run, jobs, graph: { ...graph, context: { ...context, repository } } }).success,
  )
}
const session = {
  signedView: "branches",
  inspectLatest: true,
  follow: [validator],
  installationId: "installation",
  generation: "initial",
  actorId: "dev",
  clientId: "client",
  organizations: [{ id: "example", name: "example" }],
  requirements: [],
  resources: [],
}
const interval = { job: "build", milliseconds: 48000, active: false }
assert(
  !runDurations.safeParse({ run, revision: 3, milliseconds: 984000, stages: [], jobs: [interval, interval] })
    .success,
)
const browser = await launchChromium(chromium)
try {
  await Promise.all(
    [390, 1000, 1440, 2458].map(async (width) => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" })
      page.setDefaultTimeout(5000)
      await page.addInitScript(
        (theme) => localStorage.setItem("danube.theme", theme),
        width === 1440 ? "Light" : width === 1000 ? "Dark" : "Blood",
      )
      const errors = []
      page.on("pageerror", (e) => errors.push(e.message))
      let changed = false
      await page.route("**/*", (route) => {
        const request = route.request(),
          path = new URL(request.url()).pathname
        const respond = (json) =>
          route.fulfill({
            json,
            headers: { "Danube-Web": "web-1", "Danube-Scope": "scope", "Danube-Login": "github" },
          })
        if (path === "/api/v1/session") return respond(session)
        if (path === "/api/v1/views/check")
          return respond({
            directory: {
              organization: { name: "example" },
              registrations: [
                validator,
                { registration: "pr-1-" + "e".repeat(64), activation: "e".repeat(64) },
              ],
            },
            branches: [
              {
                validator,
                latest: changed
                  ? { ...latest, run: "next", subject: { ...subject, commit: "f".repeat(40) } }
                  : latest,
              },
            ],
          })
        if (path === "/api/v1/views/evidence") {
          const body = request.postDataJSON()
          if (changed)
            return route.fulfill({
              status: 409,
              headers: { "Danube-Web": "web-1", "Danube-Scope": "scope" },
              json: {},
            })
          assert.deepEqual(body.subject, subject)
          if (body.durations) assert.equal(body.job_times, true)
          if (body.durations)
            return respond({
              run: body.durations,
              revision: 3,
              milliseconds: 984000,
              jobs: [interval, { job: "test", milliseconds: 873000, active: false }],
              stages: [
                { first: "build", milliseconds: 63000, active: false },
                { first: "test", milliseconds: 900000, active: false },
              ],
            })
          if (body.read.kind === "jobs")
            return respond({
              run,
              jobs,
              graph,
              history: body.before ? { items: [past(17, "earlier", 1)], before: 0 } : history,
            })
          assert.equal(body.job, "test")
          return respond({
            coverage: "complete",
            policy: { role: "required", format: "json" },
            cases: [{ name: "expected case", result: "failed" }],
          })
        }
        if (path === "/" || path === "/danube.svg" || path.startsWith("/assets/"))
          return route.fulfill({
            path: resolve("dist/controller", path === "/" ? "index.html" : path.slice(1)),
          })
        errors.push(path)
        return route.abort()
      })
      await page.goto("https://ci.example.org/")
      try {
        await page.locator(".trigger").getByText("Branch update").waitFor()
        const checks = page.locator(".check-card")
        assert.equal(
          await checks.locator("a:has(code)").getAttribute("href"),
          `https://github.com/example/project/commit/${subject.commit}`,
        )
        assert.equal(await page.locator("a[target=_blank]").count(), 1)
        assert.equal(await page.locator(".pipeline-bar h2").innerText(), "Project")
        assert.equal(await page.getByText("Other pipelines").count(), 0)
        assert.equal(await page.locator(".past-runs a").count(), 4)
        await page.locator(".check-time").getByText("16m 24s").waitFor()
        await page.getByText("Merge pull request", { exact: false }).waitFor()
        await page.getByRole("button", { name: "Dashboard updates" }).click()
        await page
          .getByRole("dialog", { name: "Dashboard updates" })
          .getByRole("button", { name: "Close" })
          .click()
        assert(
          await page.evaluate(
            () => document.querySelector("main").scrollWidth <= document.querySelector("main").clientWidth,
          ),
        )
        if (process.env.DANUBE_PREVIEW_DIR)
          await page.screenshot({ path: resolve(process.env.DANUBE_PREVIEW_DIR, `overview-${width}.png`) })
        await page.locator(".pipeline-bar").getByText("All runs").click()
        await page.locator(".strip-time").last().getByText("15m 0s").waitFor()
        assert.equal(await page.locator(".stage-strip").count(), 4)
        await page.getByText("Show jobs").click()
        await page.locator(".strip-jobs").first().getByText("48s").waitFor()
        assert(
          await page
            .locator(".with-stages a")
            .evaluateAll((nodes) => nodes.every((el) => el.scrollWidth <= el.clientWidth)),
        )
        await page.goBack()
        await page.locator(".retry-link").click()
        await page.locator(".run-head").getByText("Run #21").waitFor()
        await page.locator(".stage-time").first().waitFor()
        assert.deepEqual(await page.locator(".stage-time").allTextContents(), ["1m 3s", "15m 0s"])
        assert.deepEqual(await page.locator(".node .job-time").allTextContents(), ["48s", "14m 33s"])
        assert(
          await page
            .locator(".node")
            .evaluateAll((nodes) => nodes.every((n) => n.scrollWidth <= n.clientWidth)),
        )
        assert.match(await page.locator(".total-time").innerText(), /16m 24s/)
        if (process.env.DANUBE_PREVIEW_DIR)
          await page.screenshot({ path: resolve(process.env.DANUBE_PREVIEW_DIR, `durations-${width}.png`) })
        await page.goBack()
        await page.locator(".job-links a[data-result=failed]").click()
        await page.locator(".inspector").waitFor()
        assert(page.url().endsWith("/job/test"))
        await page.goBack()
        await page.getByText("View run").click()
        await page.locator(".run-head").getByText("Run #20").waitFor()
        await page.locator(".stage-time").first().waitFor()
        await page.locator(".node .job-time").first().waitFor()
        await page.locator(".graph .node").filter({ hasText: "test" }).click()
        await page.getByText("Test report").click()
        await page.getByText("expected case", { exact: false }).waitFor()
        assert.equal(await page.locator(".edges > path, .edges > .river-link").count(), 1)
        assert(
          await page.evaluate(
            () => document.querySelector("main").scrollWidth <= document.querySelector("main").clientWidth,
          ),
        )
        // An unchanged refresh must leave the open inspector and evidence intact.
        const same = await page.locator(".inspector").elementHandle()
        await page.waitForResponse((r) => r.url().endsWith("/views/check"), { timeout: 8000 })
        await page.getByText("expected case", { exact: false }).waitFor()
        assert(await same.evaluate((el) => el === document.querySelector(".inspector")))
        changed = true
        await page.getByText("This check is not among", { exact: false }).waitFor({ timeout: 8000 })
        assert.equal(await page.locator(".inspector").count(), 0)
        await page.getByRole("button", { name: "My account" }).click()
        await page.getByText("Sign out", { exact: true }).waitFor()
        assert.deepEqual(errors, [])
        console.log(width, "overview, graph, evidence, branch movement and account passed")
      } catch (e) {
        console.error(errors, await page.locator("body").innerText())
        throw e
      }
    }),
  )
} finally {
  await browser.close()
}
