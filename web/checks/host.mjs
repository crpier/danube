import { createServer, request } from "node:http"
import { createSecureServer } from "node:http2"
import { once } from "node:events"
import { execFileSync } from "node:child_process"
import { readFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import assert from "node:assert/strict"
import { dir, resolveAsset, verify } from "./package.mjs"
import { createDriver } from "../scenario/driver.ts"

const now = () => new Date().toISOString()
const current = (cursor) => ({ type: "view.current", cursor, confirmedAt: now() })
const event = (type, value, id) =>
  `${id ? `id: ${id}\r\n` : ""}event: ${type}\r\ndata: ${JSON.stringify(value)}\r\n\r\n`
const listen = async (s) => {
  s.listen(0, "127.0.0.1")
  await once(s, "listening")
  return s.address().port
}
const r184 = "/orgs/o1/runs/r184",
  r190 = "/orgs/o1/runs/r190",
  activity = "/activity"
const log = "/orgs/o1/attempts/shardAttempt/logs"
async function certificate() {
  const tmp = await mkdtemp(join(tmpdir(), "danube-cert-"))
  try {
    const key = join(tmp, "key"),
      cert = join(tmp, "cert")
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-out",
        cert,
        "-keyout",
        key,
      ],
      { stdio: "ignore" },
    )
    return { key: await readFile(key), cert: await readFile(cert) }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

// Test-only HTTP/1 origin and HTTP/2 TLS reverse proxy. The controller package
// has no access to the driver, fault controls, recorder or synthetic clocks.
export async function host(load = false) {
  const manifest = await verify()
  const driver = createDriver(),
    source = driver.source
  const streams = new Map(),
    history = new Map(),
    views = new Map(),
    errors = [],
    requests = []
  const state = { scope: "scope1", buffer: false, faults: 0, log: 0, bytes: 0 }
  const clockOffset = Date.now() - source.now()
  const hostTime = (value) => new Date(Date.parse(value) + clockOffset).toISOString()
  const deadline = new Date(Date.now() + 600000).toISOString()
  async function snapshots() {
    const a = structuredClone(await source.read({ kind: "activity" }))
    const run = structuredClone(await source.read({ kind: "run", org: "o1", run: "r184" }))
    for (const entity of run.entities) if (entity.retryDeadline) entity.retryDeadline = deadline
    if (load) {
      const suite = structuredClone(await source.read({ kind: "run", org: "o1", run: "r190" }))
      suite.entities.find((e) => e.id === "shard1").attempts = ["shardAttempt"]
      suite.entities.push({
        kind: "attempt",
        id: "shardAttempt",
        number: 1,
        state: "running",
        inspection: {
          jobId: "shard1",
          input: "source",
          image: "runner",
          worker: "worker-3",
          startedAt: now(),
          outputReceipts: [],
          services: [],
          readLogs: true,
          coverage: "pending",
          tests: [],
        },
      })
      views.set(r190, suite)
      const registrations = Array.from({ length: 1997 }, (_, i) => ({
        kind: "pipeline",
        id: `extra${i}`,
        orgId: "o1",
        name: `check-${i}`,
        project: "Services",
        projectId: "services",
        activeRuns: 0,
        latest: null,
        visibleRuns: [],
      }))
      const visible = registrations.slice(0, 47)
      a.entities.push(...visible)
      a.window.order.push(...visible.map((p) => p.id))
      a.entities[0].pipelines = registrations.length + 3
      a.next = "after50"
    }
    views.set(activity, a)
    views.set(r184, run)
    views.set("/orgs/o1/approvals/p9", await source.readDelivery({ kind: "approval", org: "o1", id: "p9" }))
  }
  await snapshots()
  function broadcast(path, text) {
    for (const res of streams.get(path) ?? []) {
      if (res.writableEnded || res.destroyed) continue
      state.bytes += Buffer.byteLength(text)
      res.write(text)
    }
  }
  function change(path, upsert) {
    const v = views.get(path),
      type = path === activity ? "activity.changed" : "run.changed"
    const revision = v.revision + 1,
      cursor = `${path === activity ? "a" : "s"}-${revision}`
    const change = { type, baseRevision: v.revision, revision, cursor, upsert }
    const retained = history.get(path) ?? new Map()
    retained.set(v.cursor, change)
    if (retained.size > 128) retained.delete(retained.keys().next().value)
    history.set(path, retained)
    const entities = new Map(v.entities.map((e) => [e.id, e]))
    for (const row of upsert) entities.set(row.id, row)
    views.set(path, { ...v, entities: [...entities.values()], revision, cursor })
    broadcast(path, event(type, change, cursor))
  }
  function output(count) {
    const after = `l${state.log}`
    const records = Array.from({ length: count }, () => ({
      id: `l${++state.log}`,
      stream: "stdout",
      text: `shard progress ${state.log}`,
    }))
    return {
      attemptId: "shardAttempt",
      service: null,
      after,
      next: `l${state.log}`,
      records,
      earlier: false,
      more: false,
      state: "streaming",
    }
  }
  function tick(i) {
    const a = views.get(activity)
    const row = a.entities.find((r) => r.id === "extra0")
    const second = a.entities.find((r) => r.id === "extra1")
    const total = a.entities[0]
    const activeRuns = (i % 10) + 1
    change(activity, [
      { ...row, activeRuns },
      { ...second, activeRuns: i % 2 },
      { ...total, activeRuns: activeRuns + 3 + (i % 2) },
    ])
    const suite = views.get(r190)
    const shard = suite.entities.find((e) => e.id === "shard2")
    change(r190, [{ ...shard, state: i % 2 ? "executing" : "queued" }])
    broadcast(log, event("logs.page", output(25)))
  }
  function stream(path, res) {
    const set = streams.get(path) ?? new Set()
    streams.set(path, set)
    set.add(res)
    res.on("close", () => set.delete(res))
    res.setHeader("content-type", "text/event-stream; charset=utf-8")
    res.write(": open\r\n\r\n")
  }
  const timer = setInterval(() => {
    for (const [path, v] of views) broadcast(path, event("view.current", current(v.cursor)))
  }, 3000)
  let command
  async function serve(req, res) {
    const url = new URL(req.url, "http://localhost")
    const path = url.pathname.slice("/api/v1".length)
    const isStream = req.headers.accept === "text/event-stream"
    const direct = req.headers["x-lab"] === "direct"
    if (!direct) requests.push({ path, after: url.searchParams.get("after"), isStream })
    res.setHeader("cache-control", "private, no-store")
    res.setHeader("danube-web", manifest.protocol)
    res.setHeader("danube-scope", state.scope)
    function json(data, status = 200) {
      res.writeHead(status, {
        "content-type": status >= 400 ? "application/problem+json" : "application/json",
      })
      res.end(JSON.stringify(data))
    }
    function deny(status, code) {
      return json(
        { status, code, title: "Unavailable", type: "/problems/" + code, requestId: "req1" },
        status,
      )
    }
    if (req.headers["danube-web"] !== manifest.protocol) return deny(400, "version")
    if (path === "/session") return json(await source.session())
    if (req.headers["danube-scope"] !== state.scope) return deny(412, "reauthorize")
    let body
    if (req.method === "POST") {
      assert.equal(req.headers["danube-client"], "browser")
      let raw = ""
      for await (const part of req) raw += part
      body = JSON.parse(raw)
    }
    if (views.has(path)) return json(views.get(path))
    if (path.endsWith("/events")) {
      const id = path.slice(0, -7),
        v = views.get(id)
      if (!v) return deny(404, "unavailable")
      let after = url.searchParams.get("after")
      const events = []
      while (after !== v.cursor) {
        const change = history.get(id)?.get(after)
        if (!change) return deny(410, "cursor_expired")
        events.push(change)
        after = change.cursor
      }
      if (!isStream) return json({ events, next: after, hasMore: false, current: current(after) })
      if (id === activity && state.faults > 0) {
        state.faults--
        res.writeHead(200, { "content-type": "text/event-stream" })
        return res.end('id: incomplete\ndata: {"type":"activity.changed"')
      }
      stream(id, res)
      for (const change of events) res.write(event(change.type, change, change.cursor))
      res.write(event("view.current", current(after)))
      return
    }
    if (path === log) return isStream ? stream(log, res) : json(output(0))
    if (path === "/orgs/o1/attempts/aw1/logs") {
      const data = await source.logs({
        org: "o1",
        run: "r184",
        job: "jw",
        attempt: "aw1",
        service: null,
        tail: true,
      })
      return isStream ? stream(path, res) : json({ ...data, state: "streaming" })
    }
    if (path === "/orgs/o1/context")
      return json({ ...(await source.context("o1")), serverTime: now(), expiresAt: deadline })
    if (path === `${r184}/diagnosis`)
      return json({ ...(await source.diagnosis("o1", "r184")), retryDeadline: deadline })
    if (path === "/orgs/o1/jobs/jw/retry") {
      assert(!command)
      const key = JSON.parse(req.headers["idempotency-key"])
      command = { key, operation: "retry", orgId: "o1", runId: "r184", target: "jw", body }
      const receipt = await source.submit(command)
      assert.equal(receipt.status, 202)
      const updated = await source.read({ kind: "run", org: "o1", run: "r184" })
      change(r184, [updated.entities.find((e) => e.id === "jw")])
      // The command committed but the client cannot decode the response.
      res.writeHead(202, { "content-type": "application/json" })
      return res.end('{"commandId":')
    }
    if (path === "/orgs/o1/commands/lookup") {
      const { body: input, orgId, ...ref } = command
      assert.deepEqual(body, { ...ref, context: input.context })
      const result = await source.lookup({ orgId, ...body })
      return json(result.body, result.status)
    }
    if (path === "/views/directory" || path === "/views/runs") {
      const data = await source.history(body)
      // Only the tests use a fictional epoch. Exercise the real client clock.
      if (data.kind === "runs" && body.scope.pipeline) {
        data.asOf = hostTime(data.asOf)
        for (const row of data.items) {
          if (row.startedAt) row.startedAt = hostTime(row.startedAt)
          for (const s of row.stages ?? [])
            for (const { timing } of s.nodes) if (timing.since) timing.since = hostTime(timing.since)
        }
      }
      return json(data)
    }
    if (path.startsWith("/views/")) return json(await source.resources(path.slice(7), body.cursor))
    return deny(404, "unavailable")
  }
  const origin = createServer((req, res) =>
    serve(req, res).catch((e) => {
      errors.push(e)
      res.destroy()
    }),
  )
  const port = await listen(origin)
  const proxy = createSecureServer({ ...(await certificate()), allowHTTP1: true })
  const sessions = new Set()
  proxy.on("connection", (s) => {
    sessions.add(s)
    s.on("close", () => sessions.delete(s))
  })
  proxy.on("session", (s) => {
    sessions.add(s)
    s.on("close", () => sessions.delete(s))
  })
  proxy.on("request", async (req, res) => {
    if (req.url.startsWith("/api/")) {
      const headers = Object.fromEntries(
        Object.entries(req.headers).filter(([k]) => !k.startsWith(":") && k !== "connection"),
      )
      const upstream = request(
        { host: "127.0.0.1", port, path: req.url, method: req.method, headers },
        (r) => {
          const { "transfer-encoding": _, connection, "keep-alive": alive, ...safe } = r.headers
          res.writeHead(r.statusCode, safe)
          res.flushHeaders()
          r.on("error", () => res.destroy())
          if (
            state.buffer &&
            req.url.startsWith("/api/v1/activity/events") &&
            headers.accept === "text/event-stream"
          ) {
            // A buffering proxy can leave a healthy HTTP connection with no useful data.
            r.on("data", () => {
              if (!res.destroyed) res.write(": proxy alive\n\n")
            })
            r.on("end", () => res.end())
          } else r.pipe(res)
        },
      )
      upstream.on("error", () => res.destroy())
      res.on("close", () => upstream.destroy())
      req.pipe(upstream)
      return
    }
    const f = resolveAsset(
      manifest,
      req.url.split("?")[0],
      req.method,
      req.headers.accept?.includes("text/html"),
    )
    if (!f) {
      res.writeHead(404)
      res.end()
      return
    }
    res.writeHead(200, { ...manifest.headers, "content-type": f.type, "cache-control": f.cache })
    res.end(await readFile(join(dir, f.url)))
  })
  const url = `https://127.0.0.1:${await listen(proxy)}`
  return {
    state,
    streams,
    requests,
    url,
    tick,
    views,
    broadcast,
    change,
    async narrow() {
      driver.change("Status only")
      state.scope = "scope2"
      await snapshots()
      broadcast(activity, event("view.reset", { type: "view.reset", reason: "reauthorize" }))
    },
    close() {
      clearInterval(timer)
      for (const s of sessions) s.destroy()
      for (const set of streams.values()) for (const r of set) r.destroy()
      proxy.close()
      origin.close()
      origin.closeAllConnections()
      if (errors.length) throw errors[0]
    },
  }
}
