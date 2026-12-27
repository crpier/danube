import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { cpSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"

// Render the packaged listener with ephemeral loopback ports and, for
// App intake, the exact approved binding. No system configuration.
export async function nginx({ dir, port, upstream, binding, inspection = false }) {
  const bin = process.env.DANUBE_TEST_NGINX
  const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
  assert.notEqual(process.getuid(), 0)
  assert.ok(bin.startsWith("/"))
  const url = new URL(upstream)
  assert.equal(url.href, `http://127.0.0.1:${url.port}/dev`)
  assert.match(url.port, /^[0-9]+$/)
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535)
  if (binding !== undefined) assert.match(binding, /^[a-f0-9]{64}$/)
  const listener = binding ? "github" : inspection ? "inspection" : "checks"
  if (inspection) {
    assert.ok(!binding)
    const assets = process.env.DANUBE_TEST_BUNDLE
      ? join(root, "inspection")
      : join(root, "../web/dist/inspection")
    cpSync(assets, join(dir, "inspection"), { recursive: true })
  }
  const template = readFileSync(join(root, `ingress/${listener}.nginx.conf`), "utf8")
  const config = template
    .replaceAll("@HTTPS_PORT@", String(port))
    .replaceAll("@CONTROLLER_PORT@", url.port)
    .replaceAll("@BINDING@", binding ?? "")
  writeFileSync(join(dir, "nginx.conf"), config, { mode: 0o600 })
  const options = { cwd: dir, env: { PATH: "/usr/bin", HOME: dir }, stdio: ["ignore", "ignore", "pipe"] }
  const args = ["-p", dir + "/", "-c", "nginx.conf", "-g", "daemon off;"]
  execFileSync(bin, [...args, "-t"], { ...options, timeout: 5000 })
  const server = spawn(bin, args, options)
  const shutdown = async () => {
    if (!server.pid || server.exitCode !== null || server.signalCode) return
    const closed = once(server, "close", { signal: AbortSignal.timeout(5000) })
    server.kill("SIGTERM")
    await closed
  }
  await once(server, "spawn")
  const lines = createInterface({ input: server.stderr })
  const timer = setTimeout(() => server.kill("SIGTERM"), 5000)
  try {
    // Keep draining after startup but never copy request details to test logs.
    for await (const line of lines) {
      if (line.includes("start worker process ")) {
        server.stderr.resume()
        return shutdown
      }
    }
    throw new Error("nginx did not start its worker")
  } catch (error) {
    await shutdown()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export async function verifyIngress(page) {
  assert.equal(await page.title(), "Danube check session")
  assert.equal(await page.evaluate(() => performance.getEntriesByType("navigation")[0].nextHopProtocol), "h2")
  for (const [path, method, status] of [
    ["/commands", "POST", 404],
    ["/dev/checks/directory", "POST", 404],
    ["/dev/browser/session?extra", "POST", 404],
    ["/dev/browser/session", "GET", 405],
    ["/dev/browser/output", "POST", 404],
  ]) {
    const observed = await page.evaluate(
      async ({ path, method }) => {
        const res = await fetch(path, { method })
        return [res.status, res.headers.get("cache-control"), res.headers.get("access-control-allow-origin")]
      },
      { path, method },
    )
    assert.deepEqual(observed, [status, "no-store", null])
  }
}
