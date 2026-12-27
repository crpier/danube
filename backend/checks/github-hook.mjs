// One signed App request, two independently reviewed validators. The
// provider and Git reads still use github-private's networkless fixture.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { request } from "node:https"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { nginx } from "./nginx.mjs"

const digest = (raw) => createHash("sha256").update(raw).digest("hex")
const ping = (...events) => ({ hook_id: 7, hook: { id: 7, active: true, events } })
function install(dir, subscriptions, generation = "", app = 123) {
  const raw = JSON.stringify({ app, generation, subscriptions }) + "\n"
  const binding = digest(raw)
  const key = randomBytes(32).toString("hex")
  const prefix = join(dir, `github-hook-${binding}`)
  writeFileSync(`${prefix}.json`, raw, { mode: 0o600 })
  writeFileSync(`${prefix}.key`, key, { mode: 0o600 })
  return { binding, key, prefix, raw }
}

async function serve(controller, env, action) {
  const server = spawn(controller, ["serve"], {
    env,
    cwd: env.DANUBE_STATE,
    stdio: ["ignore", "pipe", "inherit"],
  })
  try {
    const [base] = await once(createInterface({ input: server.stdout }), "line", {
      signal: AbortSignal.timeout(10000),
    })
    await action(async (route, payload, guid, expected, kind = "push", extra = {}) => {
      const body = JSON.stringify(payload)
      const res = await fetch(`${base}/github-app/${route.binding}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": kind,
          "x-github-delivery": guid,
          "x-hub-signature-256": `sha256=${createHmac("sha256", route.key).update(body).digest("hex")}`,
          ...extra,
        },
        body,
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(res.status, expected)
      if (expected !== 403) assert.equal(res.headers.get("cache-control"), "no-store")
      assert.ok(["", `${res.statusText}\n`].includes(await res.text()))
    }, base)
  } finally {
    if (server.exitCode === null && !server.signalCode) {
      const stopped = once(server, "exit")
      server.kill("SIGKILL")
      await stopped
    }
  }
}

async function ingress(upstream, route, guid, payload) {
  const dir = mkdtempSync(join(tmpdir(), "danube-hook-ingress-"))
  let stop
  try {
    execFileSync(
      "/usr/bin/openssl",
      [
        "req",
        "-new",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=hooks.localhost",
        "-addext",
        "subjectAltName=DNS:hooks.localhost",
        "-keyout",
        "tls.key",
        "-out",
        "tls.crt",
      ],
      { cwd: dir, stdio: "pipe" },
    )
    const ca = readFileSync(join(dir, "tls.crt"))
    const reservation = createServer().listen(0, "127.0.0.1")
    await once(reservation, "listening")
    const port = reservation.address().port
    reservation.close()
    await once(reservation, "close")
    stop = await nginx({ dir, port, upstream, binding: route.binding })
    const endpoint = `/dev/github-app/${route.binding}`
    const body = JSON.stringify(payload)
    const signature = `sha256=${createHmac("sha256", route.key).update(body).digest("hex")}`
    const send = async (status, { path = endpoint, method = "POST", extra, raw = body } = {}) => {
      const req = request({
        host: "127.0.0.1",
        servername: "hooks.localhost",
        port,
        ca,
        method,
        path,
        agent: false,
        signal: AbortSignal.timeout(5000),
        headers: {
          host: `hooks.localhost:${port}`,
          "content-type": "application/json",
          "x-github-delivery": guid,
          "x-github-event": "merge_group",
          "x-hub-signature-256": signature,
          ...extra,
        },
      })
      const reply = once(req, "response")
      req.end(method === "POST" ? raw : undefined)
      const [res] = await reply
      assert.equal(res.statusCode, status, `${method} ${path}`)
      assert.equal(res.headers["cache-control"], "no-store")
      assert.equal(res.headers["access-control-allow-origin"], undefined)
      res.resume()
      await once(res, "end")
    }
    for (const path of [
      "/dev/commands",
      "/dev/browser/session",
      `${endpoint}?next`,
      `${endpoint}/`,
      `/dev/github-app/${"0".repeat(64)}`,
    ]) {
      await send(404, { path })
    }
    await send(405, { method: "GET" })
    await send(421, { extra: { host: "ci.localhost" } })
    await send(403, { extra: { cookie: "scope=ignored" } })
    await send(403, { extra: { authorization: "Bearer ignored" } })
    await send(403, { extra: { origin: "https://ci.example.test" } })
    await send(415, { extra: { "content-encoding": "gzip" } })
    await send(400, { extra: { "x-github-delivery": [guid, guid] } })
    await send(401, { raw: `${body}\n` })
    await send(202)
    await send(200)
    console.log(JSON.stringify({ exercise: "github-app-https", guid, binding: route.binding }))
  } finally {
    await stop?.()
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function redeliverGroup({ controller, env, call, activation, pr, queue, group, guid }) {
  const route = install(env.DANUBE_STATE, [
    { registration: "private", activation },
    { registration: "queue", activation: queue },
    { registration: "review", activation: pr },
  ])
  const payload = {
    installation: { id: 456 },
    repository: { id: 465, full_name: "example/project" },
    action: "checks_requested",
    merge_group: group,
  }
  const pending = () => call(["pushes", "queue", queue]).pending
  await serve(controller, env, async (post) => {
    await post({ ...route, key: "wrong" }, payload, guid, 401, "merge_group")
    await post(route, { ...payload, action: "destroyed" }, guid, 204, "merge_group")
    const changed = { ...group, base_sha: group.head_sha }
    await post(route, { ...payload, merge_group: changed }, guid, 409, "merge_group")
  })
  assert.equal(pending().length, 1)
  await serve(controller, env, async (post, base) => {
    if (process.env.DANUBE_TEST_NGINX) await ingress(base, route, guid, payload)
    else await post(route, payload, guid, 202, "merge_group")
  })
  await serve(controller, env, async (post) => post(route, payload, guid, 200, "merge_group"))
  const events = pending()
  assert.equal(events.length, 2)
  assert.equal(events[1].event.id.delivery, `github-${guid}`)
  assert.equal(events[1].event.merge_group, "pr-2")
  assert.deepEqual(events[1].hook, { app: 123, binding: route.binding, count: 1 })
  assert.deepEqual(call(["pushes", "private", activation]).pending, [])
  assert.deepEqual(call(["pushes", "review", pr]).pending, [])
}

// All four subscriptions use the same repository. The PR shares a commit
// with the branch and queue; only the PR can match this notification.
export async function mixedHook({ controller, env, call, activation, pr, queue, tagged, pull, run }) {
  const route = install(env.DANUBE_STATE, [
    { registration: "private", activation },
    { registration: "queue", activation: queue },
    { registration: "review", activation: pr },
    { registration: "tagged", activation: tagged.activation },
  ])
  const context = { installation: { id: 456 }, repository: pull.base.repo }
  const review = { ...context, action: "synchronize", number: pull.number, pull_request: pull }
  const tag = {
    ...context,
    ref: tagged.pin.reference,
    before: tagged.pin.object,
    after: "0".repeat(40),
    created: false,
    deleted: true,
    forced: false,
  }
  const guid = randomUUID()
  const deletion = randomUUID()
  const history = (name, id) => call(["pushes", name, id, "--history"]).items
  const branch = history("private", activation)
  const groups = history("queue", queue)
  await serve(controller, env, async (post) => {
    const kinds = ["push", "pull_request", "merge_group"]
    for (const omitted of kinds) {
      await post(route, ping(...kinds.filter((kind) => kind !== omitted)), guid, 409, "ping")
    }
    await post(route, ping(...kinds), guid, 204, "ping")
    await post(route, ping("*"), guid, 204, "ping")
    await post(route, { ...review, action: "closed" }, guid, 204, "pull_request")
    const moved = { ...pull, base: { ...pull.base, sha: pull.head.sha } }
    await post(route, { ...review, pull_request: moved }, guid, 409, "pull_request")
    await post(route, review, guid, 202, "pull_request")
    await post(route, tag, guid, 409)
    await post(route, tag, deletion, 202)
  })
  const hook = { app: 123, binding: route.binding, count: 1 }
  const pending = ["pushes", "review", pr]
  const { pending: events } = call(pending)
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].hook, hook)
  assert.equal(events[0].pull_action, "synchronize")
  assert.equal(events[0].event.id.delivery, `github-${guid}`)
  const next = [...pending, "--next"]
  assert.match(call(next, 2, "pull-base"), /conflict/i)
  assert.deepEqual(call(pending).pending, events)
  const receipt = call(next, 0, "pull-ok")
  assert.equal(receipt.run, run)
  assert.deepEqual(receipt.event, events[0].event)
  await serve(controller, env, async (post) => {
    await post(route, review, guid, 200, "pull_request")
    await post(route, tag, deletion, 200)
  })
  assert.deepEqual(call(pending).pending, [])
  assert.deepEqual(history("private", activation), branch)
  assert.deepEqual(history("queue", queue), groups)
  const notices = history("tagged", tagged.activation)
  assert.equal(notices.length, 1)
  assert.deepEqual(notices[0].push.hook, hook)
  assert.equal(notices[0].push.event.id.delivery, `github-${deletion}`)
  assert.equal(notices[0].outcome.kind, "tag_observed")
  return history("review", pr)[0]
}

export async function appHook({
  controller,
  env,
  call,
  activate,
  app,
  activation,
  head,
  guid,
  key,
  bin,
  repo,
}) {
  const state = env.DANUBE_STATE
  const args = [...activate.with(1, "sibling"), ...app]
  const sibling = call([...args, "--plan"]).after.activation
  call([...args, "--expect", sibling])
  const subscriptions = [
    { registration: "private", activation },
    { registration: "sibling", activation: sibling },
  ]
  const route = install(state, subscriptions)
  const event = {
    installation: { id: 456 },
    repository: { id: 465, full_name: "example/project" },
    ref: "refs/heads/main",
    before: "0".repeat(40),
    after: head,
    created: true,
    deleted: false,
    forced: false,
  }
  const queue = ["pushes", "sibling", sibling]
  const first = ["pushes", "private", activation]
  call(["pause", "sibling", sibling])
  await serve(controller, env, async (post) => {
    await post(route, ping("push"), guid, 409, "ping")
    await post(route, event, guid, 409)
  })
  assert.deepEqual(call(first).pending, [])
  call(["unpause", "sibling", sibling])
  const narrowed = install(state, subscriptions.slice(1))
  const later = { ...event, forced: true }
  await serve(controller, env, async (post) => {
    const setup = ping("push")
    await post(route, { ...setup, hook_id: 8 }, guid, 409, "ping")
    await post(route, { ...setup, hook: { ...setup.hook, active: false } }, guid, 409, "ping")
    await post(route, ping(), guid, 409, "ping")
    await post(route, setup, guid, 204, "ping")
    await post(route, event, guid, 403, "push", { origin: "https://ci.example.test" })
    await post(route, event, guid, 400, "push", { authorization: "Bearer ignored" })
    await post({ ...route, key: narrowed.key }, event, guid, 401)
    chmodSync(`${route.prefix}.key`, 0o644)
    await post(route, event, guid, 401)
    chmodSync(`${route.prefix}.key`, 0o600)
    for (const [file, status] of [
      ["key", 401],
      ["json", 409],
    ]) {
      const alias = `${route.prefix}.alias`
      linkSync(`${route.prefix}.${file}`, alias)
      await post(route, event, guid, status)
      rmSync(alias)
    }
    writeFileSync(`${route.prefix}.json`, narrowed.raw)
    await post(route, event, guid, 409)
    writeFileSync(`${route.prefix}.json`, route.raw)
    for (const invalid of [
      install(state, subscriptions.toReversed()),
      install(state, [subscriptions[0], subscriptions[0]]),
      install(state, subscriptions, "a".repeat(64)),
      install(state, subscriptions, "", 124),
      install(state, [subscriptions[0], { ...subscriptions[1], activation }]),
    ]) {
      await post(invalid, setup, guid, 409, "ping")
      await post(invalid, event, guid, 409)
    }
    await post(route, { ...event, installation: undefined }, guid, 400)
    await post(route, { ...event, installation: { id: 457 } }, guid, 409)
    await post(route, { ...event, repository: { id: 465, full_name: "other/project" } }, guid, 409)
    await post(route, { ...event, repository: { id: 466, full_name: "other/project" } }, guid, 204)
    await post(route, { ...event, ref: "refs/heads/other" }, guid, 204)
    await post(route, event, guid, 202)
  })
  const [a] = call(first).pending
  const [b] = call(queue).pending
  assert.deepEqual(a.hook, { app: 123, binding: route.binding, count: 2 })
  assert.deepEqual(b.hook, a.hook)
  assert.equal(a.payload, digest(JSON.stringify(event)))
  assert.equal(b.payload, a.payload)
  assert.equal(a.received, b.received)
  assert.equal(b.event.id.delivery, `github-${guid}`)
  await serve(controller, env, async (post) => {
    await post(route, event, guid, 200)
    await post(route, event, randomUUID(), 409)
    await post(route, later, guid, 409)
    await post(narrowed, event, guid, 409)
    // The conflict is at the last subscription. No earlier row may
    // survive an otherwise valid second request.
    const duplicate = randomUUID()
    await post(narrowed, later, duplicate, 202)
    await post(route, later, duplicate, 409)
  })
  assert.deepEqual(call(first).pending, [a])
  assert.equal(call(queue).pending.length, 2)
  assert.match(call([...queue, "--next"], 2, "ok"), /private RSA key/)
  writeFileSync(join(state, `github-app-${sibling}.pem`), readFileSync(key), { mode: 0o600 })
  const receipt = call([...queue, "--next"], 0, "ok")
  assert.deepEqual(receipt.event, b.event)
  assert.equal(call([...queue, "--next"], 0, "ok").run, receipt.run)
  assert.deepEqual(call(queue).pending, [])
  assert.deepEqual(call(first).pending, [a])
  execFileSync(bin, ["cancel", receipt.run], { cwd: repo, env })
  await serve(controller, env, async (post) => post(route, event, guid, 200))
  assert.deepEqual(call(queue).pending, [])
  console.log(
    JSON.stringify({ exercise: "github-app-intake", guid, binding: route.binding, sibling: receipt.run }),
  )
  return {
    run: receipt.run,
    excluded: [route.key, route.raw.trim(), JSON.stringify(event)],
    async restored(generation) {
      const dir = env.DANUBE_STATE
      for (const suffix of ["key", "json"]) {
        assert.ok(!existsSync(join(dir, `github-hook-${route.binding}.${suffix}`)))
      }
      execFileSync(bin, ["unpause", "sibling", sibling, "--recovery", generation], { cwd: repo, env })
      const stale = install(dir, subscriptions)
      const fresh = install(dir, subscriptions, generation)
      const next = { ...event, sender: { login: "fresh" } }
      const id = randomUUID()
      await serve(controller, env, async (post) => {
        await post(stale, ping("push"), id, 409, "ping")
        await post(stale, { ...next, ref: "refs/heads/other" }, id, 409)
        await post(fresh, ping("push"), id, 204, "ping")
        await post(stale, next, id, 409)
        await post(fresh, event, guid, 409)
        await post(fresh, next, id, 202)
      })
      for (const target of [first, queue]) {
        const { pending } = call(target)
        assert.equal(pending.length, 1)
        assert.equal(pending[0].generation, generation)
        assert.equal(pending[0].hook.binding, fresh.binding)
      }
      execFileSync(controller, ["audit"], { cwd: dir, env })
    },
  }
}
