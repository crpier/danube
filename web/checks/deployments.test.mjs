import assert from "node:assert/strict"
import test from "node:test"
import { readDeployments } from "../src/deployments.ts"

const current = "a".repeat(40)
const event = { commit: current, current, state: "deployed", kind: "full", at: "2026-03-01T10:00:00Z" }
const data = { version: 1, current, events: [event] }
const read = (value) => readDeployments(new AbortController().signal, async () => Response.json(value))

test("public deployment snapshot is a bounded, credential-free same-origin read", async () => {
  const result = await readDeployments(new AbortController().signal, async (url, options) => {
    assert.equal(url, "/deployments.json")
    assert.equal(options.method, "GET")
    assert.equal(options.mode, "same-origin")
    assert.equal(options.credentials, "omit")
    assert.equal(options.redirect, "error")
    assert.equal(options.cache, "no-store")
    assert.equal(options.headers, undefined)
    return Response.json(data)
  })
  assert.deepEqual(result, data)
  assert.equal(
    await readDeployments(new AbortController().signal, async () => new Response("<html>")),
    undefined,
  )
  await assert.rejects(
    readDeployments(
      new AbortController().signal,
      async () =>
        new Response(" ".repeat(16384) + JSON.stringify(data), {
          headers: { "Content-Type": "application/json" },
        }),
    ),
  )
})

test("deployment history rejects invalid or out-of-order snapshots", async () => {
  for (const changes of [
    { version: 2 },
    { current: current.toUpperCase() },
    { extra: true },
    { events: Array(21).fill(event) },
    { events: [event, { ...event, at: "2026-03-02T10:00:00Z" }] },
  ])
    await assert.rejects(read({ ...data, ...changes }))
  for (const changes of [
    { commit: "a" },
    { current: "b" },
    { kind: "test" },
    { state: "unknown" },
    { extra: true },
    { at: "2026-02-29T10:00:00Z" },
    { at: "2026-03-01T10:00:00.123Z" },
    { at: "2026-03-01T10:00:00+01:00" },
  ])
    await assert.rejects(read({ ...data, events: [{ ...event, ...changes }] }))
})
