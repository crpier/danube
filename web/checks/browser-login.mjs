// Optional real-browser extension to backend/checks/check-login.mjs.
// The TLS test server forwards only the named check operations.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { createServer } from "node:https"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { chromium } from "playwright-core"
import { launchChromium } from "./chromium.mjs"

function certificates(home) {
  const run = (binary, ...args) => execFileSync(`/usr/bin/${binary}`, args, { cwd: home, stdio: "pipe" })
  run(
    "openssl",
    "req",
    "-new",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=Local Danube test CA",
    "-keyout",
    "ca.key",
    "-out",
    "ca.crt",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
  )
  run(
    "openssl",
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=ci.localhost",
    "-keyout",
    "tls.key",
    "-out",
    "tls.req",
  )
  writeFileSync(
    join(home, "extensions"),
    "subjectAltName=DNS:ci.localhost\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n",
  )
  run(
    "openssl",
    "x509",
    "-req",
    "-in",
    "tls.req",
    "-CA",
    "ca.crt",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-days",
    "1",
    "-out",
    "tls.crt",
    "-extfile",
    "extensions",
  )
  // Keep the test CA entirely within this disposable browser profile.
  const nss = join(home, ".pki/nssdb")
  mkdirSync(nss, { recursive: true })
  run("certutil", "-N", "-d", `sql:${nss}`, "--empty-password")
  run("certutil", "-A", "-d", `sql:${nss}`, "-n", "test", "-t", "C,,", "-i", "ca.crt")
  return { key: readFileSync(join(home, "tls.key")), cert: readFileSync(join(home, "tls.crt")) }
}

export async function withBrowser(
  { home, state, serve, stop, retry = false, allowStop = false, ingress, workspace = false },
  exercise,
) {
  const dir = join(home, "tls")
  mkdirSync(dir, { mode: 0o700 })
  const root = join(import.meta.dirname, "../dist/controller")
  const manifest = workspace ? await (await import("./package.mjs")).verify(root) : undefined
  let base, browser, branchStream, shutdown
  const proxy = createServer(certificates(dir), (req, res) => {
    const file = manifest?.files.find((f) => f.url === (req.url === "/" ? "/index.html" : req.url))
    if (file && req.method === "GET") {
      res.writeHead(200, { ...manifest.headers, "content-type": file.type, "cache-control": file.cache })
      return res.end(readFileSync(join(root, file.url)))
    }
    if (req.url === "/" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
      return res.end("<!doctype html><title>Check session test</title>")
    }
    const web =
      workspace &&
      ((req.method === "GET" && req.url === "/api/v1/session") ||
        (req.method === "POST" &&
          [
            "/api/v1/views/directory",
            "/api/v1/views/check",
            "/api/v1/views/evidence",
            "/api/v1/session/challenge",
            "/api/v1/session/sign-in",
            "/api/v1/session/sign-out",
          ].includes(req.url)))
    if (
      !web &&
      (req.method !== "POST" ||
        (!(retry && req.url === "/dev/browser/retry") &&
          !(allowStop && req.url === "/dev/browser/stop") &&
          !/^\/dev\/browser\/(challenge|sign-in|session|verdict|job|sign-out|events|job-events|watch|watch-events|directory|directory-events|branches|branches-events|activity|activity-events|slots|slots-events|output|output-events)$/.test(
            req.url,
          )))
    ) {
      res.writeHead(404)
      return res.end()
    }
    if (!base) {
      res.writeHead(503)
      return res.end()
    }
    const url = new URL(req.url, base)
    const upstream = request(
      url,
      { method: req.method, headers: { ...req.headers, host: url.host, connection: "close" } },
      (reply) => {
        res.writeHead(reply.statusCode, { ...reply.headers, "cache-control": "no-store" })
        reply.pipe(res)
        if (req.url === "/dev/browser/activity-events" && reply.statusCode === 200) {
          branchStream = () => {
            // Simulate a proxy that still sends heartbeats while buffering
            // every upstream update. The selected job has its own connection.
            reply.unpipe(res)
            reply.pause()
            const timer = setInterval(() => res.write(": proxy alive\n\n"), 1000)
            res.once("close", () => clearInterval(timer))
            return once(res, "close", { signal: AbortSignal.timeout(16000) })
          }
        }
      },
    )
    upstream.on("error", () => res.destroy())
    res.on("close", () => upstream.destroy())
    req.pipe(upstream)
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  try {
    const port = proxy.address().port
    const origin = `https://ci.localhost:${port}`
    const start = async () => {
      const upstream = await serve(state, origin)
      if (ingress) {
        // Keep the port reserved until the controller has bound its own.
        if (proxy.listening) {
          proxy.close()
          await once(proxy, "close")
        }
        shutdown = await ingress({ dir, port, upstream })
      } else base = upstream
    }
    await start()
    browser = await launchChromium(chromium, {
      // The packaged fixture already has a private temporary directory.
      // Nesting Chromium's Unix socket under the TLS home can exceed 107 bytes.
      env: {
        HOME: dir,
        PATH: "/usr/bin",
        TMPDIR: process.env.DANUBE_TEST_BUNDLE ? process.env.TMPDIR : dir,
      },
    })
    const page = await browser.newPage()
    await page.goto(origin)
    await exercise({
      page,
      origin,
      stallBranches: () => branchStream(),
      restart: async (beforeStart) => {
        base = undefined
        await shutdown?.()
        await stop()
        await beforeStart?.()
        await start()
      },
    })
  } finally {
    await browser?.close()
    if (proxy.listening) proxy.close()
    proxy.closeAllConnections()
    await shutdown?.()
    await stop()
  }
}

// Run in the browser so that cookie handling, connection limits and
// delivery times include the real TLS proxy. Read each stream in parallel.
export async function openFeed({ scope, subject, query }) {
  const action = query?.follow
    ? "activity-events"
    : query?.organization
      ? "directory-events"
      : query?.subjects
        ? "watch-events"
        : query
          ? "job-events"
          : "events"
  const res = await fetch(`/dev/browser/${action}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Danube-Browser": "check-v1",
      "Danube-Scope": scope,
    },
    signal: AbortSignal.timeout(60000),
    body: JSON.stringify(query ?? subject),
  })
  if (!res.ok || res.headers.get("Danube-Scope") !== scope || res.headers.get("Cache-Control") !== "no-store")
    throw new Error(`Unexpected feed: ${res.status}`)
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  const key = subject.registration
  const feed = { events: [], times: [], dom: [], origin: performance.timeOrigin, heartbeats: 0 }
  globalThis.feeds ??= {}
  globalThis.feeds[key] = feed
  let timer,
    cursor,
    confirmed = 0
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      feed.stale = performance.now()
      globalThis.rows.branches = "Branch activity stale"
      document.body.innerText = [globalThis.rows.branches, globalThis.rows.job].filter(Boolean).join("\n")
      void reader.cancel()
    }, 12000)
  }
  const consume = async () => {
    let buffer = ""
    for (;;) {
      const { value, done } = await reader.read()
      if (feed.stale) return
      if (done) throw new Error("Missing check reset")
      buffer += value
      const packets = buffer.split(/\r?\n\r?\n/)
      buffer = packets.pop()
      for (const packet of packets) {
        if (packet.startsWith(":")) {
          feed.heartbeats++
          continue
        }
        if (/^id:/m.test(packet)) throw new Error("Unexpected replay position")
        const event = packet.match(/^event: *(.+)$/m)[1]
        const raw = packet.match(/^data: *(.+)$/m)[1]
        const data = JSON.parse(raw)
        feed.events.push({ event, data })
        feed.times.push(performance.now())
        // Plain text test surface. A separate document renders the
        // reference pixels from direct responses after the load ends.
        if (event === "activity.snapshot" || event === "job.snapshot") {
          globalThis.rows ??= {}
          if (event === "job.snapshot") {
            globalThis.rows.job = `${data.status.job}: ${data.status.run} / ${data.status.attempt} / ${data.status.outcome}`
          } else {
            globalThis.rows.branches =
              data.branches
                .map(
                  ({ validator, latest }) =>
                    `${validator.registration}: ${latest ? `${latest.run} / ${latest.revision} / ${latest.state}` : "No check"}`,
                )
                .join("\n") +
              "\nListed: " +
              data.directory.registrations.map((r) => r.registration).join(", ")
          }
          document.body.innerText = [globalThis.rows.branches, globalThis.rows.job].filter(Boolean).join("\n")
          feed.dom.push(performance.now() - feed.times.at(-1))
        }
        if (event === "check.reset") {
          clearTimeout(timer)
          globalThis.rows = {}
          document.body.replaceChildren()
        }
        if (event === "check.reset") return reader.cancel()
        if (event === "activity.snapshot") {
          const bytes = new TextEncoder().encode("danube-browser-activity-snapshot-v1:" + raw)
          cursor = "activity." + new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex()
        }
        if (query?.follow && event === "view.current") {
          const at = Date.parse(data.confirmedAt)
          const age = Date.now() - at
          if (data.cursor !== cursor || !(at > confirmed) || age < -2 || age >= 12000)
            throw new Error("Invalid branch confirmation")
          confirmed = at
          arm()
        }
      }
    }
  }
  consume().catch((err) => (feed.error = String(err)))
}

export async function frames(page, subject, event, count = 1) {
  const key = subject.registration
  await page.waitForFunction(
    ({ key, event, count }) => {
      const feed = globalThis.feeds[key]
      if (feed.error) throw new Error(feed.error)
      return feed.events.filter((e) => e.event === event).length >= count
    },
    { key, event, count },
    { timeout: 10000 },
  )
  return page.evaluate((key) => globalThis.feeds[key], key)
}

export async function browserTLS({
  home,
  state,
  serve,
  stop,
  subject,
  claim,
  login: watched,
  latestCheck,
  advanceBranch,
  runCli,
  preparePressure,
}) {
  const captures = []
  const workspace = process.env.DANUBE_TEST_WORKSPACE === "1"
  await withBrowser({ home, state, serve, stop, workspace }, async ({ page, origin, stallBranches }) => {
    const request = async (action, body, scope, expected = 200, client = page) => {
      const result = await client.evaluate(
        async ({ action, body, scope }) => {
          const start = performance.now()
          const reply = await fetch(`/dev/browser/${action}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Danube-Browser": "check-v1",
              ...(scope ? { "Danube-Scope": scope } : {}),
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(5000),
          })
          return {
            code: reply.status,
            body: reply.status === 200 ? await reply.json() : null,
            time: performance.now(),
            start,
            cookie: document.cookie,
            visible: reply.headers.has("set-cookie"),
            scope: reply.headers.get("Danube-Scope"),
          }
        },
        { action, body, scope },
      )
      assert.equal(result.code, expected, action)
      assert.equal(result.cookie, "")
      assert.equal(result.visible, false)
      if (scope && expected === 200) assert.equal(result.scope, scope)
      return result
    }
    const post = async (...args) => (await request(...args)).body
    {
      const { check, ...context } = subject
      const login = { ...context, browser: origin, directory: "registrations" }
      const active = await post("sign-in", claim(await post("challenge", login)))
      assert.deepEqual(active.login, login)
      const query = { organization: context.organization }
      const show = () => post("directory", query, active.scope)
      const expected = [watched.check, check].map(({ registration, activation }) => ({
        registration,
        activation,
      }))
      assert.deepEqual(await show(), { ...query, registrations: expected })
      if (workspace) {
        const signedOut = page.getByRole("heading", { name: "Sign in required" })
        await signedOut.waitFor({ timeout: 5000 })
        await page.reload()
        const rows = page.locator(".listed-pipeline")
        await rows.first().waitFor({ timeout: 5000 })
        const names = expected.map((v) => `${context.organization.name} / ${v.registration}`)
        assert.deepEqual(await rows.allTextContents(), names)
        const rejected = await page.evaluate(async (scope) => {
          const send = async (value, extra) =>
            (
              await fetch("/api/v1/views/directory", {
                method: "POST",
                headers: {
                  "Danube-Web": "web-1",
                  "Content-Type": "application/json",
                  "Danube-Client": "browser",
                  "Danube-Scope": value,
                  ...extra,
                },
                body: JSON.stringify({ kind: "directory", scope: { mine: false } }),
              })
            ).status
          const denied = await fetch("/api/v1/views/check", {
            method: "POST",
            headers: {
              "Danube-Web": "web-1",
              "Content-Type": "application/json",
              "Danube-Client": "browser",
              "Danube-Scope": scope,
            },
            body: "{}",
          })
          return [
            await send("0".repeat(64)),
            await send(scope, { Authorization: "Bearer invalid" }),
            denied.status,
            denied.headers.get("Danube-Scope") === scope,
            (await denied.json()).code,
          ]
        }, active.scope)
        assert.deepEqual(rejected, [412, 403, 403, true, "view_unavailable"])
        await runCli("pause", check.registration, check.activation)
        await page.getByText(names[1], { exact: true }).waitFor({ state: "detached", timeout: 10000 })
        assert.deepEqual(await rows.allTextContents(), names.slice(0, 1))
        await runCli("unpause", check.registration, check.activation)
        await page.getByRole("button", { name: "Sign out" }).click()
        await signedOut.waitFor({ timeout: 5000 })
        assert.equal(await rows.count(), 0)
        await post("session", {}, undefined, 401)
        const welcomeArgs = ["login", "welcome", login.person, context.organization.name, origin]
        assert.deepEqual(JSON.parse(await runCli(...welcomeArgs)), login)
        await assert.rejects(runCli(...welcomeArgs, "lint"))
        const welcome = JSON.parse(await runCli(...welcomeArgs, ...expected.map((v) => v.registration)))
        assert.deepEqual(welcome, { ...login, follow: expected })
        const loadFile = (label, value) =>
          page.getByLabel(label).setInputFiles({
            name: "welcome.json",
            mimeType: "application/json",
            buffer: Buffer.from(JSON.stringify(value)),
          })
        await loadFile("Login selection", welcome)
        await page.getByRole("button", { name: "Show challenge" }).click({ timeout: 5000 })
        const challenge = JSON.parse(await page.getByLabel("Challenge JSON").inputValue({ timeout: 5000 }))
        assert.deepEqual(challenge.login, welcome)
        await loadFile("Signed login response", claim(challenge))
        await rows.nth(1).waitFor({ timeout: 5000 })
        await rows.nth(1).getByRole("button").click({ timeout: 5000 })
        await page.getByText(latestCheck.run, { exact: true }).waitFor({ timeout: 5000 })
        const savedResult = page.waitForEvent("download", { timeout: 5000 })
        await page.getByRole("button", { name: "Save check selection" }).click()
        const selected = JSON.parse(readFileSync(await (await savedResult).path(), "utf8"))
        assert.deepEqual(selected, { ...context, browser: origin, check: latestCheck.subject })
        assert.equal(await page.getByRole("button", { name: "Attempt logs" }).count(), 0)
        await page.reload()
        await rows.nth(1).waitFor({ timeout: 5000 })
        await page.getByRole("button", { name: "Sign out" }).click()
        await signedOut.waitFor({ timeout: 5000 })
        assert.equal(await rows.count(), 0)
        await assert.rejects(runCli(...welcomeArgs, "--inspect-latest"))
        const inspection = JSON.parse(
          await runCli(...welcomeArgs, "--inspect-latest", ...expected.map((v) => v.registration)),
        )
        assert.deepEqual(inspection, { ...welcome, inspect_latest: true })
        await page.getByLabel("Or paste welcome JSON").evaluate((el, value) => {
          const clipboardData = new DataTransfer()
          clipboardData.setData("text/plain", JSON.stringify(value))
          el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
        }, inspection)
        await page.getByRole("button", { name: "Show challenge" }).click({ timeout: 5000 })
        const inspectPacket = JSON.parse(
          await page.getByLabel("Challenge JSON").inputValue({ timeout: 5000 }),
        )
        assert.deepEqual(inspectPacket.login, inspection)
        await loadFile("Signed login response", claim(inspectPacket))
        await rows.nth(1).getByRole("button").click({ timeout: 5000 })
        await page.locator(".signed-job").waitFor({ timeout: 5000 })
        assert.match(await page.locator(".signed-job").innerText(), /version/)
        assert.equal(await page.getByRole("button", { name: "Attempt logs" }).count(), 0)
        const inspectionSession = await post("session", {})
        const refusals = await page.evaluate(
          async ({ scope, latest, old }) => {
            const send = async (subject, job, read) =>
              (
                await fetch("/api/v1/views/evidence", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    "Danube-Web": "web-1",
                    "Danube-Client": "browser",
                    "Danube-Scope": scope,
                  },
                  body: JSON.stringify({ subject, job, read }),
                })
              ).status
            return [
              await send(old, "", { kind: "jobs", run: latest.run }),
              await send(latest.subject, "", { kind: "jobs", run: "other" }),
              await send(latest.subject, "version", { kind: "tests", run: latest.run, attempt: "other" }),
            ]
          },
          { scope: inspectionSession.scope, latest: latestCheck, old: check },
        )
        assert.deepEqual(refusals, [409, 403, 403])
        await page.getByRole("button", { name: "Sign out" }).click()
        await signedOut.waitFor({ timeout: 5000 })
        assert.equal(await page.locator(".signed-job").count(), 0)
        for (const diagnostic of [undefined, { job: "version", access: "status" }]) {
          const exact = { ...subject, browser: origin, ...(diagnostic ? { diagnostic } : {}) }
          const upload = (label, value) =>
            page.getByLabel(label).setInputFiles({
              name: "selection.json",
              mimeType: "application/json",
              buffer: Buffer.from(JSON.stringify(value)),
            })
          const input = (name) => page.getByLabel(name, { exact: true })
          const saveSelection = page.getByRole("button", { name: "Save selection" })
          if (!diagnostic) {
            await input("Member ID").fill(exact.person)
            await input("Organization").fill(exact.organization.name)
            await input("Installation ID").fill(exact.installation.id)
            await input("Registration").fill(check.registration)
            await input("Activation digest").fill(check.activation)
            await input("Full Git commit").fill("invalid")
            assert.equal(await saveSelection.isDisabled(), true)
            await input("Full Git commit").fill(check.commit)
            const saved = page.waitForEvent("download", { timeout: 5000 })
            await saveSelection.click()
            assert.deepEqual(JSON.parse(readFileSync(await (await saved).path(), "utf8")), exact)
          } else {
            assert.equal(await input("Member ID").inputValue(), "")
            await upload("Login selection", { ...exact, browser: "https://wrong.example.test" })
            await page.getByRole("alert").waitFor({ timeout: 5000 })
            assert.equal(await saveSelection.isDisabled(), true)
            await upload("Login selection", { ...exact, diagnostic: { ...diagnostic, access: "inspection" } })
            await input("Job name").waitFor({ timeout: 5000 })
            await page.getByRole("combobox", { name: "Access" }).selectOption("status")
          }
          let packet
          if (diagnostic) {
            const download = page.waitForEvent("download", { timeout: 5000 })
            await page.getByRole("button", { name: "Download challenge" }).click()
            packet = JSON.parse(readFileSync(await (await download).path(), "utf8"))
          } else {
            await page.getByRole("button", { name: "Show challenge" }).click()
            packet = JSON.parse(await input("Challenge JSON").inputValue())
          }
          assert.deepEqual(packet.login, exact)
          if (diagnostic) await upload("Signed login response", claim(packet))
          else {
            const paste = (text) =>
              input("Paste the signed response").evaluate((el, text) => {
                const clipboardData = new DataTransfer()
                clipboardData.setData("text/plain", text)
                el.dispatchEvent(
                  new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
                )
              }, text)
            await paste("not JSON")
            await page.getByRole("alert").waitFor({ timeout: 5000 })
            await paste(JSON.stringify(claim(packet)))
          }
          await page.getByRole("button", { name: "Sign out" }).waitFor({ timeout: 5000 })
          const signed = await post("session", {})
          const result = await post("verdict", check, signed.scope)
          assert.equal(result.state, "failed")
          await page.reload()
          await page.getByText(result.run, { exact: true }).waitFor({ timeout: 5000 })
          assert.equal(await page.locator(".signed-job").count(), diagnostic ? 1 : 0)
          assert.equal(await page.getByRole("button", { name: "Attempt logs" }).count(), 0)
          if (diagnostic) {
            const status = await post("job", { kind: "status", run: result.run }, signed.scope)
            const denied = await page.evaluate(
              async ({ scope, run, attempt }) => {
                const response = await fetch("/api/v1/views/evidence", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    "Danube-Web": "web-1",
                    "Danube-Client": "browser",
                    "Danube-Scope": scope,
                  },
                  body: JSON.stringify({ kind: "tests", run, attempt }),
                })
                return response.status
              },
              { scope: signed.scope, run: result.run, attempt: status.attempt },
            )
            assert.equal(denied, 403)
          }
          assert.equal(await rows.count(), 0)
          if (diagnostic) await runCli("sessions", "revoke-person", login.person)
          else await page.getByRole("button", { name: "Sign out" }).click()
          await signedOut.waitFor({ timeout: 10000 })
          assert.equal(await page.getByText(result.run, { exact: true }).count(), 0)
        }
        console.log(
          "Passed: Solid workspace, signed directory, exact run, optional job, pause, scope, sign-out and revocation",
        )
        return
      }
      await post("verdict", check, active.scope, 403)
      const subjectKey = { registration: "directory" }
      const connect = async () => {
        await page.evaluate(openFeed, { scope: active.scope, subject: subjectKey, query })
        const { events } = await frames(page, subjectKey, "view.current")
        assert.deepEqual(events[0], { event: "directory.snapshot", data: await show() })
        const hash = createHash("sha256")
          .update(`danube-browser-directory-snapshot-v1:${JSON.stringify(events[0].data)}`)
          .digest("hex")
        assert.equal(events[1].data.cursor, `directory.${hash}`)
      }
      await connect()
      await runCli("pause", check.registration, check.activation)
      const feed = await frames(page, subjectKey, "directory.snapshot", 2)
      assert.deepEqual(feed.events.findLast((e) => e.event === "directory.snapshot").data, {
        ...query,
        registrations: [expected[0]],
      })
      await page.reload()
      assert.deepEqual(await post("session", {}), active)
      await connect()
      await runCli("unpause", check.registration, check.activation)
      const resumed = await frames(page, subjectKey, "directory.snapshot", 2)
      assert.deepEqual(resumed.events.findLast((e) => e.event === "directory.snapshot").data, {
        ...query,
        registrations: expected,
      })
      await post("sign-out", {}, active.scope, 204)
      await frames(page, subjectKey, "check.reset")
      console.log(
        "Passed: Chromium directory login without a check, scoped replacements, reload and sign-out",
      )
    }
    for (const diagnostic of [undefined, { job: "version", access: "status" }]) {
      const login = { ...subject, browser: origin, ...(diagnostic ? { diagnostic } : {}) }
      const challenge = await post("challenge", login)
      const active = await post("sign-in", claim(challenge))
      assert.deepEqual(active.login, login)
      assert.equal(active.secret, undefined)
      await page.reload()
      assert.deepEqual(await post("session", {}), active)
      const verdict = await post("verdict", login.check, active.scope)
      assert.equal(verdict.state, "failed")
      const query = { kind: "status", run: verdict.run }
      const status = await post("job", query, active.scope, diagnostic ? 200 : 403)
      if (!diagnostic) await post("job-events", query, active.scope, 403)
      await page.evaluate(openFeed, {
        scope: active.scope,
        subject: login.check,
        query: diagnostic && query,
      })
      await frames(page, login.check, "view.current", 2)
      await post("sign-out", {}, active.scope, 204)
      const { events } = await frames(page, login.check, "check.reset")
      const [first, current, quiet, last] = events
      assert.equal(events.length, 4)
      const feed = { first, current, quiet, last }
      const confirmation = (event) => ({
        event: "view.current",
        data: {
          type: "view.current",
          cursor: `${diagnostic ? "job" : "check"}.${verdict.revision}`,
          confirmedAt: event.data.confirmedAt,
        },
      })
      assert.deepEqual(feed, {
        first: diagnostic
          ? { event: "job.snapshot", data: { verdict, status } }
          : { event: "check.snapshot", data: verdict },
        current: confirmation(feed.current),
        quiet: confirmation(feed.quiet),
        last: { event: "check.reset", data: {} },
      })
      const elapsed = Date.parse(feed.quiet.data.confirmedAt) - Date.parse(feed.current.data.confirmedAt)
      assert.ok(elapsed >= 3990 && elapsed < 5000, `Idle check confirmation took ${elapsed} ms`)
      await post("session", {}, undefined, 401)
      console.log(
        `Passed: sandboxed Chromium, private TLS origin, HttpOnly cookies, reload, ${feed.first.event}, ${elapsed} ms quiet confirmation and stream reset on sign-out`,
      )
    }
    const readLogPage = await preparePressure()
    const login = { ...watched, browser: origin }
    const targets = [login.check, ...login.watch]
    const active = await post("sign-in", claim(await post("challenge", login)))
    assert.deepEqual(active.login, login)
    const { scope } = active
    const read = async (target) => {
      const { body: data, time, start } = await request("verdict", target, scope)
      return { data, time, start }
    }
    const snapshots = (feed) => feed.events.filter((e) => e.event === "check.snapshot").map((e) => e.data)
    const connect = async () => {
      await Promise.all(targets.map((subject) => page.evaluate(openFeed, { scope, subject })))
      return Promise.all(
        targets.map(async (target) => {
          const feed = await frames(page, target, "view.current")
          const { data } = await read(target)
          assert.deepEqual(snapshots(feed), [data])
          assert.equal(feed.events[1].data.cursor, `check.${data.revision}`)
          return data
        }),
      )
    }
    const initial = await connect()
    assert.deepEqual(
      initial.map((v) => v.state),
      ["missing", "failed", "succeeded", "missing"],
    )
    await post("verdict", { ...targets[0], commit: targets[1].commit }, scope, 403)
    await post("job", { kind: "status", run: initial[1].run }, scope, 403)
    // A second browser profile independently signs the same set. Use one
    // connection and compare its replacements with the four separate feeds.
    const other = await page.context().browser().newPage()
    await other.goto(origin)
    const group = async (action, body, id, expected) =>
      (await request(action, body, id, expected, other)).body
    const session = await group("sign-in", claim(await group("challenge", login)))
    assert.notEqual(session.scope, scope)
    const query = { subjects: targets }
    await group("watch", query, scope, 412)
    const together = async () => {
      await other.evaluate(openFeed, { scope: session.scope, subject: targets[0], query })
      const feed = await frames(other, targets[0], "view.current")
      const value = await group("watch", query, session.scope)
      assert.deepEqual(feed.events[0], { event: "watch.snapshot", data: value })
      return value
    }
    assert.deepEqual(await together(), { verdicts: initial })
    // Keep an older failed job open while the same session follows three
    // validators. Its own branch already has a newer passing admission.
    const branchPage = await page.context().browser().newPage()
    await branchPage.goto(origin)
    const branchRequest = async (action, body, id, expected) =>
      (await request(action, body, id, expected, branchPage)).body
    const positions = [0, 3, 1]
    const follow = positions.map((i) => ({
      registration: targets[i].registration,
      activation: targets[i].activation,
    }))
    const branchLogin = {
      person: login.person,
      browser: origin,
      organization: login.organization,
      installation: login.installation,
      follow,
      directory: "registrations",
      check: targets[1],
      diagnostic: { job: "version", access: "status" },
    }
    const branches = await branchRequest("sign-in", claim(await branchRequest("challenge", branchLogin)))
    assert.deepEqual(branches.login, branchLogin)
    const activityQuery = { organization: login.organization, follow }
    const project = ({ verdicts }) => ({
      directory: { organization: login.organization, registrations: [follow[0], follow[2]] },
      branches: positions.map((i, j) => ({
        validator: follow[j],
        latest: i === 1 ? latestCheck : verdicts[i].state === "missing" ? null : verdicts[i],
      })),
    })
    const pinned = { kind: "status", run: initial[1].run }
    const detail = await branchRequest("job", pinned, branches.scope)
    assert.equal(detail.outcome, "failed")
    assert.equal(latestCheck.state, "succeeded")
    assert.notEqual(latestCheck.run, detail.run)
    await branchRequest("job", { kind: "status", run: latestCheck.run }, branches.scope, 403)
    await branchRequest("verdict", latestCheck.subject, branches.scope, 403)
    const connectSelection = async () => {
      await branchPage.evaluate(openFeed, { scope: branches.scope, subject: targets[1], query: pinned })
      const selected = await frames(branchPage, targets[1], "view.current")
      assert.deepEqual(selected.events[0], {
        event: "job.snapshot",
        data: { verdict: initial[1], status: detail },
      })
    }
    const followLatest = async () => {
      await branchPage.evaluate(openFeed, {
        scope: branches.scope,
        subject: targets[0],
        query: activityQuery,
      })
      const feed = await frames(branchPage, targets[0], "view.current")
      const value = await branchRequest("activity", activityQuery, branches.scope)
      assert.deepEqual(feed.events[0], { event: "activity.snapshot", data: value })
      return value
    }
    await connectSelection()
    assert.deepEqual(await followLatest(), project({ verdicts: initial }))
    await branchRequest("verdict", targets[0], branches.scope, 403)
    const branchTimes = []
    const clip = { x: 0, y: 0, width: 1040, height: 124 }
    const timings = []
    const compare = async (target) => {
      const { data, time, start } = await read(target)
      const feed = await frames(page, target, "check.snapshot", data.revision + 1)
      const changes = snapshots(feed)
      assert.deepEqual(changes.at(-1), data)
      assert.deepEqual(
        changes.map((v) => v.revision),
        Array.from({ length: data.revision + 1 }, (_, i) => i),
      )
      for (const v of changes) assert.deepEqual(v.subject, target)
      const index = feed.events.findLastIndex((e) => e.event === "check.snapshot")
      timings.push({
        registration: target.registration,
        revision: data.revision,
        readMs: Math.round(time - start),
        ms: Math.round(feed.times[index] - time),
      })
      return data
    }
    const moving = [targets[0], targets[3]]
    const logTimes = []
    const batch = []
    const underLoad = async (args, subjects) => {
      let done = false
      const pressure = async () => {
        do {
          const start = performance.now()
          await readLogPage()
          logTimes.push(performance.now() - start)
        } while (!done && logTimes.length < 4096)
      }
      const change = async () => {
        try {
          const result = await runCli(...args)
          const [view, observed, latest] = await Promise.all([
            request("watch", query, session.scope, 200, other),
            Promise.all(subjects.map(async (target) => ({ target, result: await compare(target) }))),
            request("activity", activityQuery, branches.scope, 200, branchPage),
          ])
          const count = view.body.verdicts.reduce((sum, v, i) => sum + v.revision - initial[i].revision, 1)
          const feed = await frames(other, targets[0], "watch.snapshot", count)
          const index = feed.events.findLastIndex((e) => e.event === "watch.snapshot")
          assert.deepEqual(feed.events[index].data, view.body)
          assert.deepEqual(latest.body, project(view.body))
          const stream = await frames(branchPage, targets[0], "activity.snapshot", count)
          const last = stream.events.findLastIndex((e) => e.event === "activity.snapshot")
          assert.deepEqual(stream.events[last].data, latest.body)
          const pixels = await branchPage.screenshot({ clip })
          captures.push({
            pixels,
            at: Date.now(),
            read: stream.origin + latest.time,
            decoded: stream.origin + stream.times[last],
            data: latest.body,
            count,
          })
          branchTimes.push({
            count,
            readMs: Math.round(latest.time - latest.start),
            ms: Math.round(stream.times[last] - latest.time),
          })
          for (const { target, result } of observed)
            assert.deepEqual(view.body.verdicts[targets.indexOf(target)], result)
          batch.push({
            count,
            readMs: Math.round(view.time - view.start),
            ms: Math.round(feed.times[index] - view.time),
          })
          return { result, observed }
        } finally {
          done = true
        }
      }
      const [observations] = await Promise.all([change(), ...Array.from({ length: 4 }, pressure)])
      return observations
    }
    for (const target of moving) {
      const { result, observed } = await underLoad(["poll", target.registration], [target])
      const receipt = JSON.parse(result).receipt
      const queued = observed[0].result
      assert.equal(queued.state, "pending")
      assert.equal(queued.run, receipt.run)
    }
    const pending = new Set(moving)
    for (let i = 0; pending.size && i < 16; i++) {
      const { observed } = await underLoad(["supervise", "--once"], [...pending])
      for (const { target, result } of observed) {
        assert.ok(["pending", "succeeded"].includes(result.state), JSON.stringify(result))
        if (result.state === "succeeded") pending.delete(target)
      }
    }
    assert.equal(pending.size, 0, JSON.stringify(timings))
    assert.ok(logTimes.length >= 100 && logTimes.length < 4096)
    logTimes.sort((a, b) => a - b)
    const complete = await group("watch", query, session.scope)
    const count = complete.verdicts.reduce((sum, v, i) => sum + v.revision - initial[i].revision, 1)
    await frames(other, targets[0], "watch.snapshot", count)
    const combined = await frames(other, targets[0], "view.current", 2)
    let previous, cursor
    for (const { event, data } of combined.events) {
      if (event === "watch.snapshot") {
        assert.deepEqual(
          data.verdicts.map((v) => v.subject),
          targets,
        )
        if (previous) {
          const changed = data.verdicts.filter((v, i) => v.revision !== previous.verdicts[i].revision)
          assert.equal(changed.length, 1)
          assert.ok(moving.some((target) => target.registration === changed[0].subject.registration))
          for (const [i, v] of data.verdicts.entries()) {
            if (v !== changed[0]) assert.deepEqual(v, previous.verdicts[i])
            else assert.equal(v.revision, previous.verdicts[i].revision + 1)
          }
        }
        previous = data
        cursor = `watch.${createHash("sha256")
          .update(`danube-browser-watch-snapshot-v1:${JSON.stringify(data)}`)
          .digest("hex")}`
      } else {
        assert.equal(event, "view.current")
        assert.equal(data.cursor, cursor)
      }
    }
    assert.deepEqual(previous, complete)
    const followed = await frames(branchPage, targets[0], "view.current", 2)
    const expectedBranches = combined.events
      .filter((e) => e.event === "watch.snapshot")
      .map((e) => project(e.data))
    let branchCursor
    for (const { event, data } of followed.events) {
      if (event === "activity.snapshot") {
        assert.deepEqual(data, expectedBranches.shift())
        branchCursor = `activity.${createHash("sha256")
          .update(`danube-browser-activity-snapshot-v1:${JSON.stringify(data)}`)
          .digest("hex")}`
      } else {
        assert.equal(event, "view.current")
        assert.equal(data.cursor, branchCursor)
      }
    }
    assert.equal(expectedBranches.length, 0)
    assert.equal(followed.dom.length, count)
    const selected = await frames(branchPage, targets[1], "view.current", 2)
    assert.deepEqual(
      selected.events.filter((e) => e.event === "job.snapshot"),
      [{ event: "job.snapshot", data: { verdict: initial[1], status: detail } }],
    )
    assert.deepEqual(await branchRequest("job", pinned, branches.scope), detail)
    // Measure stable points separately from coalescible intermediate
    // revisions. Do not send API results to the streaming document.
    const reference = await page.context().browser().newPage()
    await reference.goto(origin)
    const fingerprints = new Set()
    for (const capture of captures) {
      const lines = capture.data.branches.map(
        ({ validator, latest }) =>
          `${validator.registration}: ` +
          (latest ? [latest.run, latest.revision, latest.state].join(" / ") : "No check"),
      )
      lines.push("Listed: " + capture.data.directory.registrations.map((v) => v.registration).join(", "))
      lines.push(`${detail.job}: ` + [detail.run, detail.attempt, detail.outcome].join(" / "))
      await reference.evaluate((text) => {
        document.body.innerText = text
      }, lines.join("\n"))
      assert.ok(
        capture.pixels.equals(await reference.screenshot({ clip })),
        `Visible mismatch at ${capture.count}`,
      )
      fingerprints.add(createHash("sha256").update(capture.pixels).digest("hex"))
    }
    assert.equal(fingerprints.size, new Set(captures.map((c) => c.count)).size)
    await reference.close()
    const gaps = await Promise.all(
      targets.map(async (target, i) => {
        const feed = await frames(page, target, "view.current", 2)
        if (!moving.includes(target)) assert.deepEqual(snapshots(feed), [initial[i]])
        let revision
        const times = []
        for (const { event, data } of feed.events) {
          if (event === "check.snapshot") revision = data.revision
          else {
            assert.equal(event, "view.current")
            assert.equal(data.cursor, `check.${revision}`)
            times.push(Date.parse(data.confirmedAt))
          }
        }
        const gap = times[1] - times[0]
        assert.ok(gap >= 3990 && gap < 5000, `Watch confirmation took ${gap} ms`)
        return gap
      }),
    )
    await Promise.all([page.reload(), other.reload(), branchPage.reload()])
    assert.deepEqual(await post("session", {}), active)
    assert.deepEqual(await group("session", {}), session)
    assert.deepEqual(await branchRequest("session", {}), branches)
    await connectSelection()
    assert.deepEqual(await followLatest(), project(complete))
    const resumed = await connect()
    assert.deepEqual(await together(), { verdicts: resumed })
    assert.deepEqual(
      resumed.map((v) => v.state),
      ["succeeded", "failed", "succeeded", "succeeded"],
    )
    // Drop a complete invocation from the branch stream. A current job
    // stream must not make its sibling appear current.
    const closed = stallBranches()
    const nextCommit = advanceBranch()
    const registration = targets[0].registration
    const nextRun = JSON.parse(await runCli("poll", registration)).receipt.run
    const directBranches = () => branchRequest("activity", activityQuery, branches.scope)
    const admitted = (await directBranches()).branches[0].latest
    assert.equal(admitted.run, nextRun)
    assert.equal(admitted.subject.commit, nextCommit)
    assert.equal(admitted.state, "pending")
    let updated = admitted
    for (let i = 0; i < 8 && updated.state === "pending"; i++) {
      await runCli("supervise", "--once")
      updated = (await directBranches()).branches[0].latest
    }
    assert.equal(updated.state, "succeeded")
    await branchPage.waitForFunction((name) => globalThis.feeds[name].stale, registration, {
      timeout: 15000,
    })
    await closed
    const stalled = await frames(branchPage, targets[0], "view.current")
    assert.equal(stalled.events.length, 2)
    assert.ok(stalled.heartbeats >= 8)
    const staleMs = Math.round(stalled.stale - stalled.times[1])
    assert.ok(staleMs >= 11990 && staleMs < 13500)
    const healthy = await frames(branchPage, targets[1], "view.current", 3)
    assert.equal(healthy.events.filter((e) => e.event === "job.snapshot").length, 1)
    assert.deepEqual((await branchPage.locator("body").innerText()).split("\n"), [
      "Branch activity stale",
      `${detail.job}: ${detail.run} / ${detail.attempt} / failed`,
    ])
    const recoveryStart = performance.now()
    assert.deepEqual(await branchRequest("session", {}), branches)
    const recovered = await followLatest()
    const recoveredMs = Math.round(performance.now() - recoveryStart)
    assert.deepEqual(recovered.branches[0].latest, updated)
    assert.deepEqual(recovered.branches.slice(1), project(complete).branches.slice(1))
    assert.deepEqual(recovered.directory, project(complete).directory)
    assert.ok((await branchPage.locator("body").innerText()).includes(nextRun))
    assert.deepEqual(await branchRequest("job", pinned, branches.scope), detail)
    console.log(
      JSON.stringify({
        exercise: "chromium-stalled-branches",
        heartbeats: stalled.heartbeats,
        staleMs,
        recoveredMs,
        revision: updated.revision,
      }),
    )
    const secondary = targets[3]
    await runCli("pause", secondary.registration, secondary.activation)
    await runCli("unpause", secondary.registration, secondary.activation)
    for (const target of targets) {
      const feed = await frames(page, target, "check.reset")
      assert.deepEqual(feed.events.at(-1), { event: "check.reset", data: {} })
    }
    await post("session", {}, undefined, 401)
    assert.deepEqual((await frames(other, targets[0], "check.reset")).events.at(-1), {
      event: "check.reset",
      data: {},
    })
    await group("session", {}, undefined, 401)
    await frames(branchPage, targets[0], "check.reset")
    await frames(branchPage, targets[1], "check.reset")
    assert.equal(await branchPage.locator("body").innerText(), "")
    await branchRequest("session", {}, undefined, 401)
    await branchPage.close()
    await other.close()
    const changed = timings.filter(
      (sample, i) =>
        timings.findIndex(
          (item) => item.registration === sample.registration && item.revision === sample.revision,
        ) === i,
    )
    console.log(
      JSON.stringify({
        exercise: "chromium-watch",
        combinedSnapshots: count,
        logPages: logTimes.length,
        logPageP95Ms: Math.ceil(logTimes[Math.ceil(logTimes.length * 0.95) - 1]),
        confirmationsMs: gaps,
        combinedMinusReadMs: batch,
        branchesMinusReadMs: branchTimes,
        branchDomMs: followed.dom.map((ms) => Math.round(ms * 10) / 10),
        streamMinusReadMs: changed,
      }),
    )
  })
  if (workspace) return
  // The host and headless browser share a clock. The recorded decision
  // precedes commit, and screenshot completion follows presentation.
  // Read the journal only after the disposable controller has stopped.
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  try {
    const read = db.prepare("SELECT rowid,recorded FROM transitions WHERE run=? AND revision=?")
    const samples = captures.map(({ at, read: reply, decoded, data, count }) => {
      const last = data.branches
        .filter((b) => b.latest)
        .map(({ latest }) => read.get(latest.run, latest.revision))
        .sort((a, b) => b.rowid - a.rowid)[0]
      const decision = Date.parse(last.recorded)
      assert.ok(decision <= at && decision <= decoded + 2)
      return {
        count,
        decisionToDecodeMs: Math.round(decoded - decision),
        decisionToCaptureMs: at - decision,
        captureMinusReadMs: Math.round(at - reply),
      }
    })
    console.log(JSON.stringify({ exercise: "chromium-visible-branches", samples }))
  } finally {
    db.close()
  }
}
