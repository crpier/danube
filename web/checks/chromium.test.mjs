import { test } from "node:test"
import assert from "node:assert/strict"
import { launchChromium, checkGraphRenderer } from "./chromium.mjs"

// Model the launch and probe boundary, not the machine's installed drivers.
function fixture(...renderers) {
  const launches = []
  let closed = 0
  const chromium = {
    async launch(options) {
      assert.equal(closed, launches.length, "close rejected browser before relaunch")
      launches.push(options)
      const name = renderers.shift()
      assert.notEqual(name, undefined, "unexpected launch")
      return {
        version: () => "test",
        newPage: async () => ({ evaluate: async () => name, close() {} }),
        newBrowserCDPSession: async () => ({
          send: async () => ({ gpu: { featureStatus: { webgl: "enabled" } } }),
          detach() {},
        }),
        close() {
          closed++
        },
      }
    },
  }
  return { chromium, launches, closed: () => closed }
}

test("auto rejects software and reopens without WebGL, preserving the isolated browser environment", async () => {
  const f = fixture("ANGLE (SwiftShader)", null)
  const env = { HOME: "/fixture", PATH: "/usr/bin" }
  const browser = await launchChromium(f.chromium, { profile: "auto", env })
  assert.equal(f.launches.length, 2)
  for (const options of f.launches) {
    assert.equal(options.chromiumSandbox, true)
    assert.equal(options.env, env)
    assert.deepEqual(options.ignoreDefaultArgs, ["--enable-unsafe-swiftshader"])
    assert.ok(!options.args.includes("--enable-unsafe-swiftshader"))
  }
  assert.deepEqual(f.launches[1].args, ["--disable-webgl"])
  await checkGraphRenderer(browser, { getAttribute: async () => "canvas2d" })
  await browser.close()
})

test("explicit profiles reject mismatches and invalid profile names never launch", async () => {
  for (const [profile, name] of [
    ["gpu", "ANGLE (llvmpipe)"],
    ["gpu", null],
    ["gpu", "unknown"],
    ["software", "ANGLE (NVIDIA)"],
    ["fallback", "ANGLE (NVIDIA)"],
  ]) {
    const f = fixture(name)
    await assert.rejects(launchChromium(f.chromium, { profile }), /Expected/)
    assert.equal(f.closed(), 1)
  }
  const f = fixture()
  await assert.rejects(launchChromium(f.chromium, { profile: "typo" }), /DANUBE_RENDERER/)
  assert.equal(f.launches.length, 0)
})

test("a hardware probe cannot hide a graph that silently switched renderer", async () => {
  const f = fixture("ANGLE (NVIDIA)")
  const browser = await launchChromium(f.chromium, { profile: "gpu" })
  if (process.platform === "linux") assert.ok(f.launches[0].args.includes("--use-angle=vulkan"))
  for (const kind of ["canvas2d", "webgl2"])
    await assert.rejects(
      checkGraphRenderer(browser, { getAttribute: async () => kind, evaluate: async () => "SwiftShader" }),
      /Graph renderer/,
    )
  await browser.close()
})
