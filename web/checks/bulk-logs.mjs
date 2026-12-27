import assert from "node:assert/strict"
import { chromium } from "playwright-core"
import { launchChromium } from "./chromium.mjs"

export async function inspectBulkLogs(link, attempt) {
  const browser = await launchChromium(chromium)
  const page = await browser.newPage()
  page.setDefaultTimeout(10000)
  const reads = []
  const errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  page.on("request", (r) => {
    if (r.url().endsWith("/dev/log-pages")) reads.push(r.postDataJSON())
    if (r.url().includes("/dev/logs/")) errors.push("unpaged log read")
  })
  try {
    await page.goto(link)
    const root = page.url()
    await page.getByRole("button", { name: /Verbose/ }).first().waitFor()
    assert.deepEqual(reads, [])
    const logs = `${root}/jobs/verbose/attempts/${attempt}/logs`
    await page.goto(logs)
    const output = page.locator(".output")
    await output.getByText(/line-16384/).waitFor()
    assert.equal(reads[0].position.kind, "tail")
    await output.getByRole("button", { name: "Earlier", exact: true }).click()
    await output.getByText(/line-16334/).waitFor()
    assert.deepEqual(reads.at(-1).position, { kind: "before", record: "stdout-16335" })
    await output.getByRole("button", { name: "Later", exact: true }).click()
    await output.getByText(/line-16384/).waitFor()
    assert.equal(reads.at(-1).position.kind, "after")
    await output.getByLabel("Search all lines").fill("line-12000")
    await output.getByLabel("Search all lines").press("Enter")
    await output.getByText(/line-12000/).waitFor()
    assert.equal(reads.at(-1).text, "line-12000")
    await page.goto(`${logs}/stdout-16000`)
    await page.locator(".line[data-selected]").getByText(/line-16000/).waitFor()
    assert.deepEqual(reads.at(-1).position, { kind: "around", record: "stdout-16000" })
    assert.ok(reads.every((q) => q.attempt === attempt))
    assert.deepEqual(errors, [])
    console.log("Passed: on-demand five-digit log records, paging, literal search and deep link")
  } catch (error) {
    console.error((await page.locator("body").innerText()).slice(0, 1200))
    throw error
  } finally {
    await browser.close()
  }
}
