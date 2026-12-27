import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"

// The reader has the enrolled login key and the public check coordinates.
// No operator connection, job invitation or signing key is supplied.
export async function checkDiagnostics({
  home,
  bin,
  port,
  json,
  login,
  subject,
  activation,
  run,
  attempt,
  tests,
  installation,
  complete,
}) {
  const args = [
    "checks",
    port,
    "ada",
    "checks",
    activation,
    subject,
    "--organization",
    "north",
    "--key",
    login,
    "--job",
    "suite",
  ]
  const invoke = (tail, expected, endpoint = args) => {
    const p = spawnSync(bin, [...endpoint, ...tail], {
      cwd: home,
      env: { HOME: "/nonexistent", DANUBE_STATE: "/nonexistent", DANUBE_PORT: "auto", PATH: "/usr/bin" },
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 7 * 1024 * 1024,
    })
    if (p.error) throw p.error
    assert.equal(p.status, expected ? 2 : 0, p.stderr)
    if (!expected) return JSON.parse(p.stdout)
    assert.equal(p.stdout, "")
    assert.match(p.stderr, expected)
  }
  const read = (...tail) => invoke(tail)
  const status = read("status")
  assert.equal(status.state, "awaiting_retry")
  assert.equal(status.previous, attempt)
  assert.equal(status.run, run)
  assert.deepEqual(read("tests", attempt), tests)
  const page = read("logs", attempt, "--head")
  assert.equal(page.records.length, 50)
  assert.equal(page.more, true)
  assert.equal(read("logs", attempt, "--after", page.next).records[0].text, "sample 50")
  invoke(["logs", attempt, "--all"], /--installation/)
  invoke(["logs", attempt, "--all", "--head"], /Usage/)
  const hits = read("search", "sample")
  assert.equal(hits.hits.length, 16)
  assert.equal(read("search", "sample", "--after", hits.after).hits[0].text, "sample 17")
  invoke(["tests", "absent"], /404/)
  invoke(["artifact"], /--installation/)
  invoke(["search", "sample", "--job", "other"], /Usage: --job/)
  invoke(["logs", attempt, "--after", "a".repeat(90)], /Usage: --job/)
  invoke(["tests", "invalid/attempt"], /Usage: --job/)
  invoke(["--jobs"], /--installation/, args.slice(0, -2))
  invoke(["--jobs", "--job", "suite", "status"], /Usage/, args.slice(0, -2))
  assert.deepEqual(json("sessions", "list"), { sessions: [] })
  const history = json("sessions", "history").sign_ins
  assert.equal(history.length, 7, "malformed commands should never sign in")
  for (const row of history) {
    assert.equal(row.login.diagnostic.job, "suite")
    assert.equal(row.ended.reason, "sign_out")
  }
  assert.deepEqual(
    new Set(history.map((s) => s.login.diagnostic.access)),
    new Set(["status", "tests", "logs"]),
  )
  const request = async (action, data, expected, session) => {
    const headers = { "content-type": "application/json", connection: "close" }
    if (session) {
      headers.authorization = `Bearer ${session.secret}`
      headers["Danube-Scope"] = session.scope
    }
    const response = await fetch(`http://127.0.0.1:${port}/dev/checks/${action}`, {
      method: "POST",
      headers,
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(10000),
    })
    assert.equal(response.status, expected, action)
    assert.equal(response.headers.get("cache-control"), "no-store")
    if (expected !== 200) return response.body?.cancel()
    if (session) assert.equal(response.headers.get("danube-scope"), session.scope)
    return response.json()
  }
  const claim = async (access, job) => {
    const body = {
      person: "ada",
      organization: { name: "north" },
      check: { registration: "checks", activation, commit: subject },
    }
    if (access) body.diagnostic = { job, access }
    const packet = await request("challenge", body, 200)
    assert.deepEqual(packet.login, body)
    const signature = execFileSync(
      "/usr/bin/ssh-keygen",
      ["-q", "-Y", "sign", "-n", "danube-check-login-v1", "-f", login],
      {
        input: `${JSON.stringify(packet)}\n`,
        encoding: "utf8",
      },
    )
    return { challenge: packet.challenge, signature }
  }
  const signIn = async (access, job = "suite", expected = 200) =>
    request("sign-in", await claim(access, job), expected)
  const job = (session, data, code) => request("job", data, code, session)
  const current = { kind: "status", run }
  await job(await signIn(), current, 403)
  await signIn("logs", "other", 401)
  const session = await signIn("status")
  assert.deepEqual(await job(session, current, 200), status)
  await job({ ...session, scope: "a".repeat(64) }, current, 412)
  await job(session, { ...current, run: "other" }, 403)
  await job(session, { kind: "tests", run, attempt }, 403)
  const logs = await signIn("logs")
  const all = { kind: "complete_logs", run, attempt }
  await job(session, all, 403)
  await job(logs, all, 403)
  await job(session, { kind: "jobs", run }, 403)
  await job(logs, { kind: "jobs", run }, 403)
  await job(logs, { kind: "search", query: { run, text: "sample" } }, 403)
  await job(logs, { kind: "search", query: { run, job: "other", text: "sample" } }, 403)
  await job(logs, { kind: "artifact", run, attempt }, 400)
  const pinned = (id) => [...args.slice(0, 8), "--installation", id, ...args.slice(8)]
  const full = (id, expected, pin = installation.id) => invoke(["logs", id, "--all"], expected, pinned(pin))
  const jobs = (pin = installation.id, expected) => invoke(["--jobs"], expected, pinned(pin).slice(0, -2))
  return {
    read,
    full() {
      jobs("e".repeat(64), /refused/)
      assert.deepEqual(jobs(), { run, jobs: [status] })
      assert.deepEqual(json("sessions", "history").sign_ins[0].login.diagnostic, { job: "", access: "jobs" })
      full(attempt, /refused/, "e".repeat(64))
      assert.deepEqual(full(attempt), complete)
    },
    async signOut(end) {
      const pending = await claim("status", "suite")
      end()
      await request("sign-in", pending, 401)
      await job(session, current, 401)
      await job(logs, { kind: "search", query: { run, job: "suite", text: "sample" } }, 401)
    },
    async changed(otherAttempt) {
      await job(session, current, 401)
      invoke(["logs", attempt, "--after", page.next], /410/)
      invoke(["tests", otherAttempt], /404/)
      full(otherAttempt, /404/)
    },
    async pause() {
      const signed = await signIn("logs")
      const prior = read("logs", attempt, "--head")
      json("pause", "checks", activation)
      json("unpause", "checks", activation)
      await job(signed, { kind: "search", query: { run, job: "suite", text: "sample" } }, 401)
      invoke(["logs", attempt, "--after", prior.next], /410/)
      assert.deepEqual(read("status").previous, attempt)
    },
    wrongRecipe() {
      assert.deepEqual(jobs(), { run, jobs: [] })
      invoke(["status"], /403/)
      invoke(["tests", attempt], /403/)
      full(attempt, /403/)
    },
  }
}
