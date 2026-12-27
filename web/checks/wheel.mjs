import assert from "node:assert/strict"
import { chromium } from "playwright-core"
import { launchChromium } from "./chromium.mjs"

// Drive the viewer shipped in the bundle from before the first Git
// admission through the CLI retry and the next tracked commit.
export async function observeWheel(exercise) {
  const browser = await launchChromium(chromium)
  const page = await browser.newPage()
  page.setDefaultTimeout(10000)
  const errors = []
  const logs = []
  page.on("pageerror", (e) => errors.push(e.message))
  page.on("request", (r) => {
    if (r.url().endsWith("/dev/log-pages")) logs.push(r.postDataJSON())
  })
  const wheel = page.locator('aside a[href="/orgs/local/pipelines/git.wheel"]')
  const leaf = (id) => page.locator(`aside a.leaf[href="/orgs/local/runs/${id}"]`)
  const row = (id) => page.locator(`a.trace-row[href="/orgs/local/runs/${id}"]`)
  try {
    await exercise({
      async before(link) {
        await page.goto(link)
        await page.locator("main .identity").getByText("Local checks", { exact: true }).waitFor()
        await page.locator('aside a[href="/orgs/local/pipelines/git.verify"]').waitFor()
        assert.equal(await wheel.count(), 0)
        assert.equal(new URL(page.url()).hash, "")
      },
      async failure(run, commit, attempt) {
        await leaf(run).getByText("Awaiting retry").waitFor()
        await page.locator(`a.attention.retry[href="/orgs/local/runs/${run}"]`).click()
        await page.locator(".run-head").getByText(commit, { exact: true }).waitFor()
        await page.locator(".deadline").first().waitFor()
        assert.equal(await page.locator('a[href*="/artifacts/"]').count(), 0)
        await page.getByRole("link", { name: "Tests", exact: true }).click()
        await page.locator(".inspector").getByText("greeting", { exact: true }).first().waitFor()
        assert.deepEqual(logs, [])
        await page.getByRole("link", { name: "View logs", exact: true }).click()
        await page
          .locator(".output")
          .getByText(/AssertionError/)
          .first()
          .waitFor()
        assert.equal(logs[0].attempt, attempt)
        await wheel.click()
        await row(run).locator('[data-job="suite"][data-state="awaiting_retry"]').waitFor()
        assert.equal(await page.locator(".trace-row").count(), 1)
        await page.getByRole("button", { name: "Filters", exact: true }).click()
        await page.getByLabel("Run state").selectOption("awaiting_retry")
        await row(run).waitFor()
      },
      async corrected(run, next, commit) {
        await leaf(next).getByText("Passed").waitFor()
        await leaf(run).getByText("Failed").waitFor()
        await page.getByLabel("Run state").selectOption("all")
        await row(next).getByText(commit, { exact: true }).waitFor()
        await row(run).locator('[data-job="suite"][data-state="failed"]').waitFor()
        assert.equal(await page.locator(".trace-row").count(), 2)
        await page.reload()
        await row(next).locator('[data-job="suite"][data-state="succeeded"]').waitFor()
        assert.equal(await page.getByLabel("Branch").locator('option[value="main"]').count(), 1)
        await row(run).click()
        await page.getByText("Attempt 2 · Failed", { exact: true }).waitFor()
        assert.equal(logs.length, 1)
      },
    })
    assert.deepEqual(errors, [])
    console.log("Passed: live Git sidebar, retry attention, scoped wheel history, tests and on-demand logs")
  } catch (error) {
    console.error((await page.locator("body").innerText()).slice(0, 1800))
    throw error
  } finally {
    await browser.close()
  }
}
