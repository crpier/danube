import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, cp, appendFile, rm, writeFile, readFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { parseJSON, decodeChanges, decodeEvent, readEvents, readText, limit } from "../src/wire.ts"
import { httpSource } from "../src/http.ts"
import { subscribe } from "../src/feed.ts"
import { session } from "../src/contracts.ts"
import { decodeReply } from "../src/commands.ts"
import { createDriver } from "../scenario/driver.ts"
import { dir, inventory, verify, resolveAsset } from "./package.mjs"
import sample from "../../examples/clients/transport.json" with { type: "json" }
import Ajv from "ajv/dist/2020.js"
import formats from "ajv-formats"
import schema from "../../spec/contracts/workspace.schema.json" with { type: "json" }
const signal = () => new AbortController().signal
const headers = {
  "Danube-Web": sample.protocol,
  "Danube-Scope": sample.scope,
  "Content-Type": "application/json",
}
const reply = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { ...headers, ...extra } })
const viewer = await createDriver().source.session()
const target = { kind: "run", org: "o1", run: "r184" }
const bytes = new TextEncoder()
async function decode(parts) {
  const body = new ReadableStream({
    start(c) {
      for (const b of parts) c.enqueue(b)
      c.close()
    },
  })
  const r = new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } })
  const frames = [],
    retry = []
  await readEvents(
    r,
    signal(),
    (event) => {
      decodeEvent(event, "run")
      frames.push(event.data)
    },
    (n) => retry.push(n),
  )
  return { frames, retry }
}
test("the shared SSE and JSON page corpus agrees at every byte split, including CRLF and UTF-8", async () => {
  const ajv = formats(new Ajv({ strict: true, strictRequired: false }))
  ajv.compile(schema)
  const valid = ajv.getSchema(`${schema.$id}#/$defs/Page`)
  assert(valid(sample.page), ajv.errorsText(valid.errors))
  const page = decodeChanges(sample.page, "run", sample.after)
  const expected = { frames: [...page.events, page.current], retry: [500] }
  const b = bytes.encode(sample.stream)
  for (let i = 0; i <= b.length; i++) assert.deepEqual(await decode([b.slice(0, i), b.slice(i)]), expected)
  assert.deepEqual(await decode([...b].map((v) => Uint8Array.of(v))), expected)
  for (const frame of sample.invalidFrames) await assert.rejects(decode([bytes.encode(frame)]))
  for (const patch of [
    { next: "op19" },
    { hasMore: true },
    { events: [] },
    { current: { ...page.current, cursor: "op17" } },
  ])
    assert.throws(() => decodeChanges({ ...page, ...patch }, "run", sample.after))
  assert.throws(() => decodeChanges(page, "activity", sample.after))
})
test("SSE delivers original JSON and waits for each asynchronous confirmation before reading the next", async () => {
  const raw = '{"b":"\\u0061", "a":1}'
  const frame = `event: snapshot\r\ndata: ${raw}\r\n\r\n`
  const stream = () => new Response(frame + frame, { headers: { "Content-Type": "text/event-stream" } })
  const order = []
  await readEvents(
    stream(),
    signal(),
    async (event, text) => {
      assert.equal(text, raw)
      assert.deepEqual(event.data, { b: "a", a: 1 })
      order.push("begin")
      await Promise.resolve()
      order.push("end")
    },
    () => {},
  )
  assert.deepEqual(order, ["begin", "end", "begin", "end"])
  let received = 0
  await assert.rejects(
    readEvents(
      stream(),
      signal(),
      async () => {
        received++
        throw Error("Rejected confirmation")
      },
      () => {},
    ),
    /Rejected confirmation/,
  )
  assert.equal(received, 1)
})
test("wire limits cover escaped keys, nesting, raw byte size, malformed UTF-8 and unfinished records", async () => {
  for (const input of sample.invalidJSON) assert.throws(() => parseJSON(input))
  assert.throws(() => parseJSON("[".repeat(65) + "]".repeat(65)))
  assert.deepEqual(parseJSON('[{"s":"\\\"x\\\":1"},{"s":"✓"}]'), [{ s: '"x":1' }, { s: "✓" }])
  await assert.rejects(readText(new Response("ø".repeat(limit / 2 + 1))))
  await assert.rejects(readText(new Response(Uint8Array.of(0xff))))
  await assert.rejects(decode([bytes.encode(":" + "x".repeat(limit))]))
  await assert.rejects(decode([Uint8Array.of(0xc3)]))
  assert.deepEqual((await decode([bytes.encode("data: {}\n")])).frames, [])
})
test("incompatible sessions, speculative management and stale responses cannot enable controller operations", async () => {
  const calls = []
  const http = httpSource(async (url, o) => {
    calls.push(url)
    if (url.endsWith("/session")) return reply({ ...viewer, requirements: ["passkey"] })
    return reply({})
  })
  await assert.rejects(http.session(signal()))
  await assert.rejects(http.read(target, signal()))
  assert.equal(http.managementAvailable, false)
  await assert.rejects(http.manage({}, signal()))
  await assert.rejects(http.planResource({}, "w1", signal()))
  await assert.rejects(http.lookupResource({}, signal()))
  assert.deepEqual(calls, ["/api/v1/session"])
  const abort = new AbortController()
  let resets = 0
  const next = httpSource(async (url) => {
    if (url.endsWith("/session")) return reply(viewer)
    abort.abort()
    return reply({}, 401)
  })
  next.onReset(signal(), () => resets++)
  await next.session(signal())
  await assert.rejects(next.read(target, abort.signal))
  assert.equal(resets, 0)
})
test("private searches use request bodies; JSON artifact content preserves byte identity", async () => {
  const q = { kind: "runs", scope: { mine: true }, filters: { term: "sensitive search" }, limit: 5 }
  const http = httpSource(async (url, options) => {
    if (url.endsWith("/session")) return reply(viewer)
    if (url === "/api/v1/views/runs") {
      assert.equal(options.method, "POST")
      assert.deepEqual(JSON.parse(options.body), q)
      return reply({ items: [] })
    }
    assert.equal(url, "/api/v1/orgs/o1/artifacts/receipt/content?cursor=w1")
    return new Response("\ufeff{}", { headers: { ...headers, "Content-Type": "application/octet-stream" } })
  })
  await http.session(signal())
  assert.deepEqual(await http.history(q, signal()), { items: [] })
  assert.equal(await http.download("o1", "receipt", "w1", signal()), "\ufeff{}")
})
test("repeated cursor expiry stops resnapshotting and never declares a stale view current", async () => {
  let snapshots = 0,
    streams = 0
  const snap = await createDriver().source.read(target)
  const http = httpSource(async (url) => {
    if (url.endsWith("/session")) return reply(viewer)
    if (url === sample.path) {
      snapshots++
      return reply(snap)
    }
    streams++
    return reply(
      { status: 410, code: "cursor_expired", title: "Expired", type: "/expired", requestId: "q" },
      410,
    )
  })
  const life = new AbortController(),
    states = []
  await http.session(life.signal)
  try {
    await new Promise((resolve, reject) => {
      const limit = setTimeout(() => reject(Error("Expiry loop")), 2000)
      subscribe(target, {
        source: http,
        viewer: session.parse(viewer),
        signal: life.signal,
        reset: () => reject(Error("Unexpected reset")),
        publish(v) {
          states.push(v)
          if (v.status === "Disconnected") {
            clearTimeout(limit)
            resolve()
          }
        },
      })
    })
    assert(states.some((v) => v.gap))
    assert(!states.some((v) => v.status === "Live"))
    assert.equal(snapshots, 3)
    assert.equal(streams, 3)
  } finally {
    life.abort()
  }
})
test("graph, selection and primary action colors retain contrast in all themes", async () => {
  const css = await readFile("src/palette.css", "utf8")
  const colors = (selector) => {
    const block = css.split(`${selector} {`)[1].split("}")[0]
    return Object.fromEntries([...block.matchAll(/--([\w-]+): #([\da-f]{6});/g)].map(([, k, v]) => [k, v]))
  }
  const light = colors(".app")
  const dark = { ...light, ...colors(".night") }
  const blood = { ...light, ...colors(".blood") }
  const luminance = (hex) =>
    hex.match(/../g).reduce((sum, pair, i) => {
      const c = parseInt(pair, 16) / 255
      return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
    }, 0)
  for (const palette of [light, dark, blood]) {
    function check(bg, fg, min = 4.5) {
      const [a, b] = [luminance(palette[bg]), luminance(palette[fg])].sort((a, b) => a - b)
      assert((b + 0.05) / (a + 0.05) >= min, `${fg} on ${bg} needs ${min}:1`)
    }
    for (const bg of ["bg", "faint", "grid", "tint"]) {
      for (const fg of ["ink", "sub", "link", "accent", "running", "green", "amber", "red"]) check(bg, fg)
      check(bg, "focus", 3)
    }
    check("primary", "primary-ink")
    check("primary-hover", "primary-ink")
    check("bg", "primary-border", 3)
    check("chosen", "chosen-ink")
    check("nav", "nav-accent")
    check("nav-field", "nav-sub")
    if (palette === blood) {
      check("pass-dot", "pass-mark")
      check("mint", "green")
      check("rose", "red")
      check("cream", "amber")
      check("nav", "nav-ink")
      check("chosen", "queued", 3)
      check("chosen", "running")
      assert.equal(new Set([blood.running, blood.amber, blood.red, blood.queued, blood.green]).size, 5)
      assert(
        parseInt(blood.running.slice(-2), 16) > parseInt(blood.running.slice(0, 2), 16),
        "slate activity",
      )
      for (const token of ["queued", "green", "mint", "pass-dot", "nav-ink", "warn-dot", "fail-dot"]) {
        const [red, green, blue] = blood[token].match(/../g).map((pair) => parseInt(pair, 16))
        assert(red >= green && red >= blue, `Blood ${token} should stay in the warm palette`)
      }
    }
  }
})
test("a named command and read-only recovery share one key and never resend the decision", async () => {
  const seen = []
  const http = httpSource(async (url, o) => {
    assert.equal(o.mode, "same-origin")
    assert.equal(o.redirect, "error")
    assert.equal(o.cache, "no-store")
    assert.equal(o.headers["Danube-Web"], "web-1")
    if (url.endsWith("/session")) return reply(viewer)
    assert.equal(o.headers["Danube-Scope"], sample.scope)
    assert.equal(o.headers["Danube-Client"], "browser")
    seen.push([url, o.headers["Idempotency-Key"], JSON.parse(o.body)])
    return reply(sample.command.result, sample.command.status)
  })
  await http.session(signal())
  const ref = { operation: "retry", key: sample.command.key, runId: "r184", orgId: "o1", target: "jw" }
  const input = { ...ref, body: sample.command.body }
  assert.equal(decodeReply(await http.submit(input, signal()), input).state, "committed")
  const lookup = { ...ref, context: input.body.context }
  assert.equal(decodeReply(await http.lookup(lookup, signal()), input, true).state, "committed")
  const { orgId, ...body } = lookup
  assert.deepEqual(seen, [
    [sample.command.path, '"k-retry"', input.body],
    ["/api/v1/orgs/o1/commands/lookup", undefined, body],
  ])
  assert.throws(() => http.lookup({ ...lookup, body: input.body }, signal()))
})
test("HTTP replies must match protocol, scope, status and media type; denied sessions clear the workspace", async () => {
  for (const bad of [
    reply(viewer, 200, { "Danube-Web": "web-2" }),
    reply(viewer, 200, { "Content-Type": "text/html" }),
    reply(viewer, 202),
  ]) {
    await assert.rejects(httpSource(async () => bad).session(signal()))
  }
  for (const response of [reply({}, 401), reply({}, 412), reply({}, 200, { "Danube-Scope": "changed" })]) {
    const h = httpSource(async (url) => (url.endsWith("/session") ? reply(viewer) : response))
    let resets = 0
    h.onReset(signal(), () => resets++)
    await h.session(signal())
    await assert.rejects(h.read(target, signal()))
    assert.equal(resets, 1)
    await assert.rejects(h.read(target, signal()))
    assert.equal(resets, 1)
  }
})
test("page fallback drains backlog from the last applied cursor, then restores freshness", async () => {
  const d = createDriver(),
    snap = await d.source.read(target)
  const requests = []
  const h = httpSource(async (url, o) => {
    if (url.endsWith("/session")) return reply(viewer)
    if (url === sample.path) return reply(snap)
    requests.push([url, o.headers.Accept])
    if (o.headers.Accept === "text/event-stream") return reply({}, 503)
    if (url.endsWith("op17")) return reply({ events: sample.page.events, next: "op18", hasMore: true })
    return reply({
      ...sample.page,
      events: [],
      current: { ...sample.page.current, confirmedAt: new Date().toISOString() },
    })
  })
  const s = new AbortController()
  await h.session(s.signal)
  const result = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      s.abort()
      reject(Error("No polling confirmation"))
    }, 4000)
    subscribe(target, {
      source: h,
      viewer: session.parse(viewer),
      signal: s.signal,
      reset: () => reject(Error("Unexpected reset")),
      publish(v) {
        if (v.status === "Live") {
          clearTimeout(timeout)
          s.abort()
          resolve(v)
        }
      },
    })
  })
  assert.equal(result.transport, "Polling")
  assert.equal(result.view.cursor, "op18")
  assert.equal(result.view.entities.find((e) => e.id === "jw").reservedAttemptNumber, 2)
  assert.deepEqual(
    requests.map(([u]) => u.split("=").at(-1)),
    ["op17", "op17", "op17", "op18"],
  )
})
test("manifest allows only declared assets and UI navigations; validate replacement and rollback independently", async () => {
  const stable = await verify()
  assert.equal(stable.protocol, sample.protocol)
  for (const p of [
    "/",
    "/orgs/o1/runs/r184/jobs/jw/attempts/aw1/services/cache/logs/l7",
    "/administration/audit",
    "/orgs/o1/access/people/val",
  ]) {
    assert.equal(resolveAsset(stable, p, "GET", true).url, "/index.html")
    assert(!resolveAsset(stable, p, "POST", true))
    assert(!resolveAsset(stable, p, "GET", false))
  }
  for (const p of [
    "/api/v1/session",
    "/assets/missing.js",
    "/manifest.json",
    "/setup",
    "/recovery",
    "/not-found",
    "/orgs/../runs/a",
  ])
    assert(!resolveAsset(stable, p, "GET", true))
  const root = await mkdtemp(join(tmpdir(), "danube-web-"))
  try {
    await cp(dir, root, { recursive: true })
    const shell = join(root, "index.html")
    const original = await readFile(shell)
    await appendFile(shell, "\n")
    await assert.rejects(verify(root))
    const next = await inventory(root)
    assert.notEqual(next.build, stable.build)
    await writeFile(join(root, "manifest.json"), JSON.stringify(next))
    await verify(root)
    assert.deepEqual(await readFile(join(dir, "index.html")), original)
    assert.equal((await verify()).build, stable.build)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("GitHub sessions can revoke all devices only through the scoped sign-out request", async () => {
  const h = httpSource(async (url, options) => {
    if (url === "/api/v1/session") return reply(viewer, 200, { "Danube-Login": "github" })
    assert.equal(url, "/api/v1/session/sign-out")
    assert.equal(options.method, "POST")
    assert.equal(options.headers["Danube-Scope"], sample.scope)
    assert.equal(options.body, '{"all":true}')
    return new Response(null, { status: 204, headers })
  })
  assert.equal(h.githubLogin(), false)
  await assert.rejects(h.revokeGithubSessions(signal()))
  await h.session(signal())
  assert.equal(h.githubLogin(), true)
  await h.revokeGithubSessions(signal())
  await assert.rejects(h.revokeGithubSessions(signal()))
})
