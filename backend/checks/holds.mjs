import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Race two independent operator requests over the live HTTP channel.
// Only the winning revision can be recovered after disconnect.
export async function liveHolds({ base, state, cli, rejected, get, run, digest, path, bytes }) {
  const { worker, viewer } = JSON.parse(readFileSync(join(state, ".connection.json")))
  const q = { run, job: "pack" }
  const args = ["holds", run, q.job]
  const post = async (token, change) => {
    const r = await fetch(`${base}/artifact-holds`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ ...q, change }),
    })
    return { status: r.status, body: r.ok ? await r.json() : await r.body?.cancel() }
  }
  const change = { action: "add", digest, revision: 0, reason: "audit" }
  assert.equal((await post(viewer)).status, 401)
  assert.equal((await post(viewer, change)).status, 401)
  assert.equal((await post(worker, { ...change, action: "expire" })).status, 400)
  assert.equal((await post(worker, { ...change, generation: "0".repeat(64) })).status, 409)
  assert.equal((await post(worker, { ...change, digest: "0".repeat(64) })).status, 409)
  const initial = cli(...args)
  assert.equal(initial.revision, 0)
  assert.equal(initial.artifact.digest, digest)
  assert.deepEqual(initial.holds, [])
  const competing = [change, { ...change, reason: "investigation" }]
  const results = await Promise.all(competing.map((c) => post(worker, c)))
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409])
  const winner = results.findIndex((r) => r.status === 200)
  const reason = competing[winner].reason
  const added = [...args, "add", digest, "0", reason]
  const held = { ...initial, revision: 1, holds: [reason] }
  assert.deepEqual(results[winner].body, held)
  assert.deepEqual(cli(...added), held)
  assert.deepEqual(get(run), bytes)
  const release = [...args, "remove", digest, "1", reason]
  writeFileSync(path, "bad")
  try {
    assert.deepEqual(cli(...added), held)
    assert.match(rejected(...release), /Cannot verify/)
    assert.deepEqual(cli(...args), held)
  } finally {
    writeFileSync(path, bytes)
  }
  return { held, added, release }
}
