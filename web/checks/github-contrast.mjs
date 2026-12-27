// Run after bundle:controller. Use the actual anonymous view, never a user profile.
import assert from "node:assert/strict"
import { chromium } from "playwright-core"
import { launchChromium } from "./chromium.mjs"
import { resolve } from "node:path"

const browser = await launchChromium(chromium)
try {
  const page = await browser.newPage({ reducedMotion: "reduce" })
  if (!process.argv.includes("--live")) {
    await page.route("https://danube.crispier.me/**", (route) => {
      const path = new URL(route.request().url()).pathname
      if (path === "/api/v1/session")
        return route.fulfill({
          status: 401,
          headers: { "Danube-Login": "github" },
          json: { status: 401, code: "sign_in_required", title: "Sign in required", type: "about:blank", requestId: "fixture" },
        })
      return route.fulfill({ path: resolve("dist/controller", path === "/" ? "index.html" : path.slice(1)) })
    })
  }
  await page.goto("https://danube.crispier.me/#signin")
  const link = page.getByRole("link", { name: "Continue with GitHub" })
  await link.waitFor({ timeout: 5000 })
  for (const theme of ["night", "light", "blood"]) {
    await page.evaluate((name) => { document.documentElement.className = name }, theme)
    for (const state of ["normal", "hover", "focus"]) {
      await page.mouse.move(0, 0)
      if (state === "hover") await link.hover()
      if (state === "focus") await link.focus()
      const ratio = await link.evaluate((el) => {
        const style = getComputedStyle(el)
        const luminance = (color) => color.match(/\d+/g).reduce((sum, value, i) => {
          const x = Number(value) / 255
          return sum + [0.2126, 0.7152, 0.0722][i] * (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)
        }, 0)
        const [low, high] = [style.color, style.backgroundColor].map(luminance).sort((a, b) => a - b)
        return (high + 0.05) / (low + 0.05)
      })
      console.log(theme, state, ratio.toFixed(1))
      assert.ok(ratio >= 4.5)
    }
  }
} finally {
  await browser.close()
}
