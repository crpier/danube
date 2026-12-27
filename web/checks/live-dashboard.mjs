import { chromium } from "playwright-core"
import { launchChromium } from "./chromium.mjs"
import { resolve } from "node:path"
import assert from "node:assert/strict"
import { latestJobs } from "../src/validation-values.ts"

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
const graph = {
  branch: "main",
  stages: [
    { label: "Build", nodes: [{ id: "build", needs: [] }] },
    { label: "Verify", nodes: [{ id: "test", needs: ["build"] }] },
  ],
}
assert(!latestJobs.safeParse({ run, jobs: jobs.slice(1), graph }).success)
assert(!latestJobs.safeParse({ run, jobs, graph: { ...graph, stages: [...graph.stages].reverse() } }).success)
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
const browser = await launchChromium(chromium)
try {
  await Promise.all(
    [390, 1440].map(async (width) => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" })
      page.setDefaultTimeout(5000)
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
          assert.deepEqual(body.subject, subject)
          if (body.read.kind === "jobs") return respond({ run, jobs, graph })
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
        await page.getByText("View run").click()
        await page.locator(".graph .node").filter({ hasText: "test" }).click()
        await page.getByText("Test report").click()
        await page.getByText("expected case", { exact: false }).waitFor()
        assert.equal(await page.locator(".edges path").count(), 1)
        assert(
          await page.evaluate(
            () => document.querySelector("main").scrollWidth <= document.querySelector("main").clientWidth,
          ),
        )
        // An unchanged refresh must leave the open inspector and evidence intact.
        const same = await page.locator(".inspector").elementHandle()
        await page.waitForResponse(r => r.url().endsWith("/views/check"), { timeout: 8000 })
        await page.getByText("expected case", { exact: false }).waitFor()
        assert(await same.evaluate(el => el === document.querySelector(".inspector")))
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
