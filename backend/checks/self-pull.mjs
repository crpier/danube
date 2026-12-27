// Exercise signed webhook intake only. Never fetch, dispatch or publish a check.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHmac, randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import { unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"

const [root, activation, base] = process.argv.slice(2)
assert.match(activation, /^[a-f0-9]{64}$/)
assert.match(base, /^[a-f0-9]{40}$/)
const { DANUBE_BACKEND: backend } = process.env
const state = join(root, "state")
const env = { ...process.env, DANUBE_STATE: state }
delete env.DANUBE_PORT
const queue = () =>
  JSON.parse(
    execFileSync(join(backend, "danube"), ["pushes", "pr42", activation], {
      cwd: join(root, "mirror"),
      env,
      encoding: "utf8",
    }),
  ).pending
assert.deepEqual(queue(), [])
const repository = { id: 1513179002, full_name: "crpier/danube" }
const event = (action, sha, repo = repository) => ({
  repository,
  number: 42,
  action,
  pull_request: {
    number: 42,
    state: "open",
    url: `https://api.github.com/repos/${repository.full_name}/pulls/42`,
    base: { ref: "main", sha: base, repo: repository },
    head: { ref: "fixture", sha, repo },
  },
})
const secret = randomBytes(32).toString("hex")
const key = join(state, `github-${activation}.key`)
writeFileSync(key, secret, { flag: "wx", mode: 0o600 })
const server = spawn(join(backend, "danube-controller"), ["serve"], {
  cwd: state,
  env,
  stdio: ["ignore", "pipe", "inherit"],
})
const first = "1".repeat(40),
  second = "2".repeat(40)
try {
  const [url] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(new URL(url).hostname, "127.0.0.1")
  async function send(data, status, id = randomUUID(), signingKey = secret) {
    const body = JSON.stringify(data)
    const response = await fetch(`${url}/github/pr42/${activation}`, {
      method: "POST",
      body,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": id,
        "x-hub-signature-256": `sha256=${createHmac("sha256", signingKey).update(body).digest("hex")}`,
      },
    })
    await response.body?.cancel()
    assert.equal(response.status, status, data.action)
  }
  const opened = event("opened", first),
    delivery = randomUUID()
  await send(opened, 401, delivery, "wrong")
  await send(event("opened", first, { id: 1, full_name: "example/fork" }), 409)
  await send(event("closed", first), 204)
  const moved = event("synchronize", second)
  moved.pull_request.base.sha = "3".repeat(40)
  await send(moved, 409)
  await send(opened, 202, delivery)
  await send(opened, 200, delivery)
  await send(event("synchronize", second), 409, delivery)
  await send(event("synchronize", second), 202)
} finally {
  if (server.exitCode === null && server.signalCode === null) {
    const exit = once(server, "exit")
    server.kill("SIGKILL")
    await exit
  }
  unlinkSync(key)
}
assert.deepEqual(
  queue().map((row) => [row.pull_action, row.event.subject]),
  [
    ["opened", first],
    ["synchronize", second],
  ],
)
const audit = JSON.parse(execFileSync(join(backend, "danube-controller"), ["audit"], { cwd: state, env }))
assert.equal(audit.runs, 0)
console.log("Two distinct PR heads retained after restart; no runs dispatched.")
