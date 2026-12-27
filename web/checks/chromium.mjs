// Take the caller's Playwright instance: the offline study and the packaged
// TLS fixture install their own copies. Never modify desktop Chromium flags.
const software = /swiftshader|llvmpipe|lavapipe|softpipe|software|basic render|swrast|virtualbox/i
const profiles = ["auto", "gpu", "software", "fallback"]
const verified = new WeakMap()

// Runs in the page, both on a disposable canvas and on Danube's actual graph.
function renderer(canvas = document.createElement("canvas")) {
  const gl = canvas.getContext("webgl2")
  if (!gl) return null
  const info = gl.getExtension("WEBGL_debug_renderer_info")
  return (info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) || "unknown"
}

async function probe(browser) {
  const page = await browser.newPage()
  try {
    const name = await page.evaluate(renderer)
    if (!name) return { mode: "fallback", name: "WebGL2 unavailable" }
    if (/swiftshader/i.test(name)) return { mode: "software", name }
    const session = await browser.newBrowserCDPSession()
    try {
      const { gpu } = await session.send("SystemInfo.getInfo")
      const enabled = gpu.featureStatus?.webgl === "enabled"
      const hardware = enabled && name !== "unknown" && !software.test(name)
      return { mode: hardware ? "gpu" : "unverified", name }
    } finally {
      await session.detach()
    }
  } finally {
    await page.close()
  }
}

export async function launchChromium(
  chromium,
  { env, profile = process.env.DANUBE_RENDERER ?? "auto" } = {},
) {
  if (!profiles.includes(profile)) throw new Error(`DANUBE_RENDERER must be one of ${profiles.join(", ")}`)
  const modes = profile === "auto" ? ["gpu", "fallback"] : [profile]
  for (const mode of modes) {
    const args =
      mode === "fallback"
        ? ["--disable-webgl"]
        : mode === "software"
          ? ["--use-angle=swiftshader-webgl", "--enable-unsafe-swiftshader"]
          : process.platform === "linux"
            ? ["--use-angle=vulkan"]
            : ["--enable-gpu"]
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
      chromiumSandbox: true,
      ignoreDefaultArgs: ["--enable-unsafe-swiftshader"],
      args,
      env,
    })
    let result
    try {
      result = await probe(browser)
    } catch (error) {
      await browser.close()
      throw error
    }
    if (result.mode === mode) {
      verified.set(browser, result)
      console.error(`[chromium ${browser.version()}] ${profile} → ${mode}: ${result.name}`)
      return browser
    }
    await browser.close()
    const reason = `Expected ${mode}; found ${result.mode}: ${result.name}`
    if (profile !== "auto" || mode !== "gpu") throw new Error(reason)
    console.error(`[chromium] ${reason}. Retrying with WebGL disabled.`)
  }
}

export async function checkGraphRenderer(browser, canvas) {
  const expected = verified.get(browser)
  const kind = await canvas.getAttribute("data-renderer")
  if (expected.mode === "fallback" && kind === "canvas2d") return
  if (
    kind === "webgl2" &&
    expected.mode !== "fallback" &&
    (await canvas.evaluate(renderer)) === expected.name
  )
    return
  throw new Error(`Graph renderer ${kind} does not match verified ${expected.mode}: ${expected.name}`)
}
