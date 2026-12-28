// Offline, synthetic signed controller. No provider, session or real build.
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { chromium } from "playwright-core"
import { launchChromium } from "./chromium.mjs"
import { validator, subject, past, graph, session } from "./dashboard-fixture.mjs"
import { latestJobs, buildReceipt } from "../src/validation-values.ts"

const run = "01947123-6b59-4901-b437-f601ba95dc21"
const child = "01947123-6b59-4901-b437-f601ba95dc22"
const original = past(20, run)
const jobs = original.jobs
const key = "a".repeat(64)
for (const build of [
  { key: key.toUpperCase(), jobs: [] },
  { key: key.slice(1), jobs: [] },
  { key, jobs: ["test", "test"] },
  { key, jobs: ["other"] },
  { key, jobs: [], extra: true },
])
  assert(!latestJobs.safeParse({ run, jobs, build }).success)
for (const receipt of [
  { run, parent: run },
  { run: "invalid", parent: run },
  { run: child, parent: run, extra: 1 },
])
  assert(!buildReceipt.safeParse(receipt).success)

const browser = await launchChromium(chromium)
try {
  await Promise.all(
    [390, 1440].map(async (width) => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" })
      page.setDefaultTimeout(6000)
      const errors = [],
        writes = []
      page.on("pageerror", (e) => errors.push(e.message))
      await page.clock.install()
      let mode, release, admitted, expired, finished
      await page.route("**/*", async (route) => {
        const request = route.request(),
          path = new URL(request.url()).pathname
        const respond = (json, status = 200) =>
          route.fulfill({
            json,
            status,
            headers: { "Danube-Web": "web-1", "Danube-Scope": "scope", "Danube-Login": "github" },
          })
        if (path === "/api/v1/session") return respond(session)
        if (path === "/api/v1/views/check")
          return respond({
            directory: { organization: { name: "example" }, registrations: [validator] },
            branches: [
              {
                validator,
                latest: mode === "pending" ? { ...original.tip, state: "pending" } : original.tip,
              },
            ],
          })
        if (path === "/api/v1/views/evidence") {
          const body = request.postDataJSON()
          if (body.durations)
            return respond({ run: body.durations, revision: 3, milliseconds: 500, stages: [] })
          const rerun = past(21, child, 0, true)
          if (!finished) {
            rerun.tip.state = "pending"
            rerun.finished = ""
          }
          return respond({
            run,
            jobs,
            graph,
            history: mode === "no-history" ? undefined : {
              items: [...(admitted ? [rerun] : []), original, past(19, "older", 0, true)],
              before: 0,
            },
            build:
              mode === "reader" || expired || (admitted && !finished)
                ? undefined
                : { key: finished ? "c".repeat(64) : key, jobs: mode === "full" ? [] : ["build", "test"] },
          })
        }
        if (path === "/api/v1/check/build") {
          writes.push({
            body: request.postDataJSON(),
            method: request.method(),
            scope: request.headers()["danube-scope"],
            client: request.headers()["danube-client"],
          })
          if (mode === "lost") return route.abort()
          if (mode === "wrong") return respond({ run: child, parent: "01947123-6b59-4901-b437-f601ba95dc23" })
          if (typeof mode === "number") {
            expired = mode === 401
            return respond({}, mode)
          }
          await new Promise((resolve) => {
            release = resolve
          })
          admitted = true
          return respond({ run: child, parent: run })
        }
        if (path === "/" || path === "/danube.svg" || path.startsWith("/assets/"))
          return route.fulfill({
            path: resolve("dist/controller", path === "/" ? "index.html" : path.slice(1)),
          })
        errors.push(path)
        return route.abort()
      })
      const full = page.getByRole("button", { name: "Run build" }),
        selective = page.getByRole("button", { name: "Rebuild job" })
      const actions = page.locator(".build-actions")
      async function open(next) {
        mode = next
        admitted = expired = finished = false
        writes.length = 0
        await page.goto(`https://ci.example.org/?case=${next}`)
        await page.locator(".job-links").waitFor()
      }
      for (const denied of ["reader", "pending"]) {
        await open(denied)
        assert.equal(await actions.count(), 0)
        await page.getByText("View run").click()
        await page.locator(".run-head").waitFor()
        assert.equal(await actions.count(), 0)
      }
      for (const kind of ["full", "select"]) {
        await open(kind)
        if (kind === "select") {
          await page.getByText("View run").click()
          await page.locator(".run-head").waitFor()
          await page.getByLabel("Job to rebuild").selectOption("test")
        } else assert.equal(await selective.count(), 0)
        assert.equal(await actions.locator("code").textContent(), subject.commit)
        assert(
          await actions.evaluate(
            (el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth,
          ),
        )
        const sent = page.waitForRequest((r) => r.url().endsWith("/check/build"))
        await (kind === "full" ? full : selective).evaluate((el) => {
          el.click()
          el.click()
        })
        await sent
        await page.getByText("Starting build…").waitFor()
        assert(await full.isDisabled())
        if (kind === "select") assert(await selective.isDisabled())
        if (kind === "full") {
          await page.getByText("View run").click()
          await page.locator(".run-head").waitFor()
          assert(await full.isDisabled())
        }
        release()
        const link = page.getByText("View new run")
        await link.waitFor()
        assert.equal(await link.getAttribute("href"), `#runs/ci/run/${child}`)
        assert.equal(await full.count(), 0)
        await link.click()
        await page.locator(".run-head").getByText("Run #21").waitFor()
        assert.equal(await actions.count(), 0)
        // The original never changes. Its scoped job page still refreshes
        // the independent rerun and issues a new key after completion.
        finished = true
        await page.clock.fastForward(31000)
        await page.locator(".run-head .badge").getByText("Failed").waitFor()
        await page.getByRole("link", { name: "Overview", exact: true }).last().click()
        await full.waitFor()
        assert(await full.isEnabled())
        assert.deepEqual(writes, [
          {
            method: "POST",
            client: "browser",
            scope: "scope",
            body: { run, subject, key, job: kind === "full" ? "" : "test" },
          },
        ])
      }
      await open("no-history")
      const posted = page.waitForRequest((r) => r.url().endsWith("/check/build"))
      await full.click()
      await posted
      await page.getByText("Starting build…").waitFor()
      release()
      await actions.getByText(child).waitFor()
      assert.equal(await page.getByText("View new run").count(), 0)
      for (const failure of [403, 409, "lost", "wrong", 401]) {
        await open(failure)
        await full.click()
        if (failure === 401) {
          await actions.waitFor({ state: "detached" })
          await page.locator(".job-links").waitFor()
          assert.equal(await actions.count(), 0)
        } else {
          await actions.getByRole("alert").waitFor()
          assert.match(
            await actions.getByRole("alert").innerText(),
            failure === 403 ? /denied/ : failure === 409 ? /stale/ : /not confirmed/,
          )
          assert(await full.isDisabled())
          await page.getByText("View run").click()
          await page.locator(".run-head").waitFor()
          assert(await full.isDisabled())
        }
        assert.equal(writes.length, 1)
      }
      assert.deepEqual(errors, [])
      await page.close()
    }),
  )
  console.log(
    "Passed: scoped manual builds, grant boundaries, single submit, fresh history, failure and lost replies",
  )
} finally {
  await browser.close()
}
