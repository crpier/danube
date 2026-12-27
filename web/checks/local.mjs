import * as native from "../../backend/checks/native.mjs"
// Real controller, CLI, Casket and browser. No fixture server or browser routing.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { chromium } from "playwright-core"
import { launchChromium } from "./chromium.mjs"

const runtime = process.env.DANUBE_NATIVE_DIR
assert.ok(runtime?.startsWith("/"), "Set DANUBE_NATIVE_DIR to a dedicated native worker directory")
const backend = resolve(import.meta.dirname, "../../backend")
const cli = join(backend, "danube")
const controller = join(backend, "danube-controller")
const assets = resolve(import.meta.dirname, "../dist/local")
const cwd = mkdtempSync(join(tmpdir(), "danube-local-"))
const connection = join(cwd, ".connection.json")
let access
const auth = () => ({ authorization: `Bearer ${access.worker}` })
const write = (name, data) => writeFileSync(join(cwd, name), data)
const runs = new Set()
const children = new Set()
let base,
  port,
  browser,
  page,
  pipeline = "check.wasm"

function start(program, args) {
  const child = spawn(program, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      DANUBE_PORT: port,
      DANUBE_BACKEND: backend,
      DANUBE_STATE: cwd,
      DANUBE_EVALUATOR: join(backend, "danube-evaluate"),
      DANUBE_PIPELINE: join(backend, pipeline),
    },
  })
  children.add(child)
  let stdout = "",
    stderr = ""
  child.stdout.on("data", (chunk) => (stdout += chunk))
  child.stderr.on("data", (chunk) => (stderr += chunk))
  const done = once(child, "close").then(([code, signal]) => {
    children.delete(child)
    return { code, signal, stdout, stderr }
  })
  return {
    child,
    done,
    async kill() {
      child.kill("SIGKILL")
      assert.equal((await done).signal, "SIGKILL")
    },
  }
}
async function serve() {
  const server = start(controller, ["serve", assets])
  const [line] = await once(createInterface({ input: server.child.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  base = new URL(line).origin
  port = new URL(line).port
  access = JSON.parse(readFileSync(connection))
  return server
}
async function read(path) {
  const r = await fetch(`${base}/dev/${path}`, { headers: auth(), signal: AbortSignal.timeout(5000) })
  assert.equal(r.status, 200, path)
  return r.json()
}
const runUrl = (run) =>
  execFileSync(cli, ["view", ...(run ? [run] : [])], {
    cwd,
    env: { DANUBE_STATE: cwd },
    encoding: "utf8",
  }).trim()
const workflow = (target = "all", inputs = ["api", "web"], resume) =>
  start(cli, [
    ...(resume ? ["resume", resume, target] : target === "all" ? ["check"] : ["run", target]),
    ...inputs.flatMap((input) => ["--input", input]),
  ])
async function admitted(proc) {
  const lines = createInterface({ input: proc.child.stderr })
  const [result] = await once(lines, "line", { signal: AbortSignal.timeout(5000) })
  const run = /^Run: ([a-f0-9-]{36})$/.exec(result)?.[1]
  assert.ok(run, result)
  runs.add(run)
  return run
}
async function finish(proc, code) {
  const outcome = await proc.done
  assert.equal(outcome.code, code, outcome.stderr)
  return outcome
}
const containers = native.byRun

// Hold the reply after the real controller commits. Kill the client at
// that boundary, without introducing any test-only hooks into Danube.
async function interrupt(kind, resume) {
  let release
  const intercepted = new Promise((resolve) => (release = resolve))
  const proxy = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const r = await fetch(base + req.url, {
      method: req.method,
      body: body || undefined,
      headers: { "content-type": "application/json", authorization: req.headers.authorization },
    })
    const data = await r.text()
    if (r.status === 201 && body && JSON.parse(body).kind === kind) {
      release({ body, receipt: JSON.parse(data) })
      return
    }
    res.writeHead(r.status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(data),
    })
    res.end(data)
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  try {
    port = String(proxy.address().port)
    // Keep ownership of the original private directory and its single-link lock.
    writeFileSync(connection, JSON.stringify({ ...access, port: Number(port) }))
    const proc = workflow("all", ["components"], resume)
    const run = await admitted(proc)
    const result = await Promise.race([
      intercepted,
      proc.done.then(({ stderr }) => {
        throw Error(stderr)
      }),
    ])
    await proc.kill()
    assert.equal(result.receipt.run, run)
    return result
  } finally {
    port = new URL(base).port
    writeFileSync(connection, JSON.stringify(access))
    proxy.closeAllConnections()
    proxy.close()
  }
}

try {
  write("api", "1.2.3\n")
  symlinkSync("api", join(cwd, "web"))
  execFileSync(controller, ["bootstrap"], { cwd })
  const initial = await serve()
  assert.deepEqual(await read("recent/0"), { revision: 1, active: 0, runs: [] })
  assert.match((await finish(workflow("all", ["api"]), 2)).stderr, /not explicitly allowed/)
  assert.match((await finish(workflow(), 2)).stderr, /Cannot read bounded file/)
  rmSync(join(cwd, "web"))
  write("web", "1.2.3\n")
  assert.equal((await read("recent/0")).revision, 1)
  browser = await launchChromium(chromium)
  page = await browser.newPage()
  page.setDefaultTimeout(7500)
  const errors = []
  const requests = []
  page.on("request", (r) => {
    if (r.url().endsWith("/dev/log-pages")) requests.push(r.postDataJSON())
    if (r.url().includes("/dev/logs/")) errors.push("unpaged log read")
  })
  page.on("pageerror", (e) => errors.push(e.message))
  let congested = false
  const busy = []
  page.on("response", (r) => {
    if (
      congested &&
      r.status() === 503 &&
      r.url().endsWith("/events") &&
      r.headers()["retry-after"] === "1"
    ) {
      if (r.url().endsWith("/dev/activity/events")) busy.push(performance.now())
      return
    }
    if (!r.ok()) errors.push(`${r.status()} ${r.url()}`)
  })
  const sidebar = page.waitForResponse((r) => r.url().endsWith("/dev/activity/events") && r.ok())
  await page.goto(runUrl())
  assert.match((await sidebar).headers()["content-type"], /^text\/event-stream/)
  await page.locator("main .identity").click()
  assert.equal(new URL(page.url()).hash, "")
  const storage = await page.evaluate(() => JSON.stringify(sessionStorage))
  assert.ok(storage.includes(access.viewer) && !storage.includes(access.worker))
  await page.getByLabel("Search runs").waitFor()
  pipeline = "slow.wasm"
  const proc = workflow()
  const run = await admitted(proc)
  await page.locator(`main a[href="/orgs/local/runs/${run}"]`).first().click()
  await page.getByText("Revision 5", { exact: true }).waitFor()
  const assigned = await read(`runs/${run}`)
  const attempts = assigned.entities.filter((e) => e.kind === "attempt")
  assert.equal(attempts.length, 2)
  const ids = containers(run)
  assert.equal(ids.length, 2, "both producers must be executing concurrently")
  const bound = (await read(`runs/${run}/work`)).graph.stages[0].jobs.map((j) => j.container)
  for (const id of ids) {
    assert.ok(bound.includes(id))
    await native.wait(() => native.started(id))
    const policy = execFileSync("systemctl", ["--user", "show", `danube-${id}.service`], {
      encoding: "utf8",
    })
    for (const property of [
      "PrivateNetwork=yes",
      "NoNewPrivileges=yes",
      "TasksMax=32",
      "MemoryMax=67108864",
      "MemorySwapMax=0",
      "CPUQuotaPerSecUSec=500ms",
    ])
      assert.ok(policy.split("\n").includes(property), property)
  }
  await proc.kill()
  await initial.kill()
  assert.match((await finish(start(cli, ["view"]), 2)).stderr, /not serving/)
  const restarted = await serve()
  assert.deepEqual(await read(`runs/${run}`), assigned)
  write("web", "dirty\n")
  assert.match((await finish(workflow("all", ["api", "web"], run), 2)).stderr, /changed since admission/)
  write("web", "1.2.3\n")
  await page.goto(runUrl(run))
  await page.getByText("Revision 5", { exact: true }).waitFor()
  const stream = page.waitForResponse((r) => r.url().endsWith(`/runs/${run}/events`) && r.ok())
  // Reload to verify deep links re-establish a live subscription.
  await page.reload()
  await stream
  // One worker got as far as a committed report but died before removal.
  // The other container requires normal recovery from the original attempt.
  const producer = native.request(ids[0])
  const key = producer.assignment.attempt
  const job = assigned.entities.find((e) => e.attempts?.includes(key)).id
  await native.wait(() => native.state(ids[0]) === "exited")
  const { id: exited, ...output } = native.result(ids[0])
  assert.equal(exited, ids[0])
  assert.equal(output.code, 0)
  assert.equal(output.memory, "no_kill")
  const result = { image: producer.image, ...output }
  const response = await fetch(`${base}/dev/commands`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ kind: "report", run, job, key: `result-${key}`, attempt: key, result }),
  })
  assert.equal(response.status, 201)
  await page.getByText("Revision 6", { exact: true }).waitFor()
  assert.equal(containers(run).length, 2)
  const resumed = await finish(workflow("all", ["api", "web"], run), 0)
  assert.match(resumed.stdout, /Release 1\.2\.3/)
  await page.getByText("Revision 10", { exact: true }).waitFor()
  const completed = await read(`runs/${run}`)
  assert.equal(completed.entities[0].conclusion, "succeeded")
  for (const a of attempts) assert.equal(completed.entities.find((e) => e.id === a.id).outcome, "succeeded")
  assert.deepEqual(containers(run), [])
  assert.deepEqual(requests, [])
  await page.getByRole("button", { name: /Version agreement/ }).click()
  await page.getByText("View logs", { exact: true }).click()
  await page
    .locator(".output")
    .getByText(/Release 1\.2\.3/)
    .waitFor()
  const attempt = completed.entities.find((e) => e.inspection?.jobId === "verify").id
  assert.equal(
    execFileSync(cli, ["logs", attempt, "--tail", "40"], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, DANUBE_PORT: port, DANUBE_STATE: cwd },
    }),
    "Release 1.2.3\n",
  )
  pipeline = "check.wasm"
  const real = workflow()
  await admitted(real)
  assert.match((await finish(real, 0)).stdout, /Release 1\.2\.3/)
  write("web", "1.2.4\n")
  const mismatch = workflow("verify")
  const pair = await admitted(mismatch)
  assert.match((await finish(mismatch, 1)).stderr, /API 1\.2\.3 and web 1\.2\.4 disagree/)
  assert.equal((await read(`runs/${pair}`)).entities.find((e) => e.id === "verify").conclusion, "failed")
  write("web", "invalid\n")
  const selected = workflow("api", ["api"])
  const only = await admitted(selected)
  await finish(selected, 0)
  assert.equal((await read(`runs/${only}`)).stages[0].nodes.length, 1)
  const bad = workflow()
  const failed = await admitted(bad)
  assert.match((await finish(bad, 1)).stderr, /Expected major.minor.patch/)
  const state = await read(`runs/${failed}`)
  assert.equal(state.entities.find((e) => e.id === "verify").conclusion, "blocked")
  await page.goto(runUrl(failed))
  await page.getByText(/Failed · exit 1/).waitFor()
  await page.getByRole("heading", { name: "Expected major.minor.patch" }).waitFor()
  assert.equal(await page.locator(".output").count(), 0)
  await page.getByText("View logs", { exact: true }).click()
  await page
    .locator(".output")
    .getByText(/Expected major.minor.patch/)
    .waitFor()
  await page.getByText("Jump to failure", { exact: true }).click()
  await page
    .locator(".line[data-selected]")
    .getByText(/Expected major.minor.patch/)
    .waitFor()
  assert.equal(requests.at(-1).position.kind, "around")
  assert.equal(requests.at(-1).position.record, "stderr-1")
  await page.goto(`${base}/orgs/local/pipelines/two-services`)
  await page.getByText("Check api", { exact: true }).first().waitFor()
  pipeline = "fanout.wasm"
  write("components", "web\napi\ncli\n")
  const firstWait = await interrupt("report")
  const dynamic = firstWait.receipt.run
  const messages = async () => (await read(`runs/${dynamic}/messages`)).records
  assert.equal((await messages()).length, 1)
  const waiting = await read(`runs/${dynamic}`)
  assert.equal(waiting.revision, 4)
  assert.equal(waiting.entities[0].state, "active")
  assert.equal(waiting.stages.length, 1)
  const discover = waiting.entities.find((e) => e.kind === "attempt")
  assert.equal(discover.outcome, "succeeded")
  await page.goto("about:blank")
  await restarted.kill()
  const secondServer = await serve()
  assert.deepEqual(await read(`runs/${dynamic}`), waiting)
  const expansion = await interrupt("expand", dynamic)
  assert.equal(expansion.receipt.revision, 5)
  const committed = await messages()
  assert.equal(committed.length, 2)
  assert.deepEqual(containers(dynamic), [])
  await secondServer.kill()
  await serve()
  const again = await fetch(`${base}/dev/commands`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: expansion.body,
  })
  assert.equal(again.status, 200)
  assert.deepEqual(await again.json(), expansion.receipt)
  assert.deepEqual(await messages(), committed)
  const partial = await read(`runs/${dynamic}`)
  assert.deepEqual(
    partial.stages[1].nodes.map((n) => n.id),
    ["check-web", "check-api", "check-cli"],
  )
  await page.goto(runUrl(dynamic))
  await page.getByText("Revision 5", { exact: true }).waitFor()
  const end = await finish(workflow("all", ["components"], dynamic), 0)
  assert.match(end.stdout, /Verified: web api cli/)
  await page.getByText("Revision 18", { exact: true }).waitFor()
  await page.getByRole("button", { name: /Verify starting with web/ }).waitFor()
  const expanded = await read(`runs/${dynamic}`)
  assert.equal(expanded.stages.length, 3)
  assert.equal(expanded.entities[0].conclusion, "succeeded")
  const records = await messages()
  assert.equal(records.length, 3)
  assert.deepEqual(records.slice(0, 2), committed)
  assert.doesNotMatch(JSON.stringify(expanded), /Planning checks|Reading component names/)
  assert.deepEqual(
    expanded.entities.find((e) => e.id === discover.id),
    discover,
  )
  assert.equal(expanded.entities.filter((e) => e.kind === "attempt").length, 5)
  assert.equal((await finish(workflow("all", ["components"], dynamic), 0)).stdout, "")
  assert.deepEqual(await read(`runs/${dynamic}`), expanded)
  assert.deepEqual(await messages(), records)
  const single = workflow("discover", ["components"])
  const before = await admitted(single)
  await finish(single, 0)
  assert.equal((await read(`runs/${before}`)).revision, 4)
  for (const names of ["", "api\napi\n", "a\nb\nc\nd\ne\nf\ng\nh\ni\n", "api\nbad name\n"]) {
    write("components", names)
    const invalid = workflow("all", ["components"])
    const rejected = await admitted(invalid)
    assert.match((await finish(invalid, 1)).stderr, /distinct component names/)
    const snapshot = await read(`runs/${rejected}`)
    assert.equal(snapshot.stages.length, 1)
    assert.equal(snapshot.entities[0].conclusion, "failed")
  }
  // The staged files and the checkout deliberately disagree. Run the
  // same compiled guest against both snapshots without replacing either.
  pipeline = "check.wasm"
  const git = (...args) =>
    execFileSync(
      "/usr/bin/git",
      ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args],
      {
        cwd,
        env: { PATH: "/usr/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
        encoding: "utf8",
      },
    )
  git("init", "-q")
  write(".gitignore", "danube.db*\ncomponents\n")
  write("web", "1.2.3\n")
  git("add", "api", "web", ".gitignore")
  git("commit", "-qm", "Base")
  write("api", "2.0.0\n")
  write("web", "2.0.0\n")
  git("add", "api", "web")
  write("web", "3.0.0\n")
  const staged = start(cli, ["check", "--staged", "--input", "api", "--input", "web"])
  await admitted(staged)
  assert.match((await finish(staged, 0)).stdout, /Release 2\.0\.0/)
  const dirty = start(cli, ["check", "--changed", "--input", "api", "--input", "web"])
  await admitted(dirty)
  assert.match((await finish(dirty, 1)).stderr, /API 2\.0\.0 and web 3\.0\.0 disagree/)
  assert.equal(git("show", ":web"), "2.0.0\n")
  pipeline = "slow.wasm"
  const draining = workflow()
  const stopId = await admitted(draining)
  await page.goto(runUrl(stopId))
  await page.getByText("Revision 5", { exact: true }).waitFor()
  const stop = () => finish(start(cli, ["cancel", stopId]), 0)
  assert.match((await stop()).stderr, /waiting for authorized attempts/)
  const stopping = await read(`runs/${stopId}`)
  assert.equal(stopping.entities[0].state, "stopping")
  assert.equal(stopping.entities.find((e) => e.id === "verify").conclusion, "cancelled")
  assert.equal(stopping.entities.filter((e) => e.kind === "attempt" && e.state === "stopping").length, 2)
  await stop()
  assert.match((await finish(draining, 1)).stderr, /Run cancelled/)
  await page.getByText("Revision 8", { exact: true }).waitFor()
  const stopped = await read(`runs/${stopId}`)
  assert.equal(stopped.entities[0].conclusion, "cancelled")
  assert.ok(stopped.entities.filter((e) => e.kind === "attempt").every((a) => a.outcome === "cancelled"))
  assert.deepEqual(containers(stopId), [])
  assert.match((await stop()).stderr, /run finished/)
  assert.deepEqual(await read(`runs/${stopId}`), stopped)
  assert.match((await finish(start(cli, ["cancel", run]), 2)).stderr, /409/)
  // Lose the assignment receipt before any container exists. Resume
  // prepares the same attempt, never issuing a second assignment.
  pipeline = "fanout.wasm"
  write("components", "docs\n")
  const lost = await interrupt("assign")
  const unbound = lost.receipt.run
  assert.deepEqual(containers(unbound), [])
  assert.equal(
    (await read(`runs/${unbound}`)).entities.find((e) => e.kind === "attempt").state,
    "preparing",
  )
  // Fill the real controller's subscription budget. The browser has to
  // recover multiple pages including a graph expansion while streams are busy.
  await page.goto("about:blank")
  const held = new AbortController()
  const changes = []
  const watched = `/dev/runs/${unbound}`
  page.on("request", (r) => {
    if (r.url().endsWith(`${watched}/changes`)) changes.push(r.headers()["last-event-id"])
  })
  let polled
  try {
    const position = String((await read("activity")).revision)
    const readers = await Promise.all(
      Array.from({ length: 48 }, async () => {
        const r = await fetch(`${base}/dev/activity/events`, {
          headers: { ...auth(), "last-event-id": position },
          signal: AbortSignal.any([held.signal, AbortSignal.timeout(20000)]),
        })
        assert.equal(r.status, 200)
        return r.body.getReader()
      }),
    )
    const saturated = await fetch(`${base}${watched}/events`, {
      headers: { ...auth(), "last-event-id": `${unbound}.2` },
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(saturated.status, 503)
    await saturated.body.cancel()
    congested = true
    const full = page.waitForResponse((r) => r.url().endsWith(`${watched}/events`) && r.status() === 503)
    await page.goto(runUrl(unbound))
    await full
    await page.getByText("Revision 2", { exact: true }).waitFor()
    await page.waitForResponse(
      (r) => r.url().endsWith("/dev/activity/events") && r.status() === 503 && busy.length >= 2,
    )
    await finish(workflow("all", ["components"], unbound), 0)
    polled = await read(`runs/${unbound}`)
    assert.ok(polled.revision > 6)
    await page.getByText(`Revision ${polled.revision}`, { exact: true }).waitFor()
    assert.ok(changes.length >= 3)
    assert.equal(changes[0], `${unbound}.2`)
    assert.ok(changes.some((c) => Number(c.split(".").at(-1)) > 2))
    assert.ok(busy.length >= 2 && busy[1] - busy[0] >= 950, "activity reconnect ignored Retry-After")
    const reconnect = page.waitForResponse((r) => r.url().endsWith(`${watched}/events`) && r.ok())
    await Promise.all(readers.map((reader) => reader.cancel()))
    assert.equal((await reconnect).request().headers()["last-event-id"], polled.cursor)
    congested = false
  } finally {
    held.abort()
  }
  const resumedJob = polled.entities.find((e) => e.id === "discover")
  assert.deepEqual(resumedJob.attempts, [lost.receipt.attempt])
  const abandoned = await interrupt("assign")
  await finish(start(cli, ["cancel", abandoned.receipt.run]), 0)
  await finish(workflow("all", ["components"], abandoned.receipt.run), 1)
  assert.deepEqual(containers(abandoned.receipt.run), [])
  const interrupted = (await interrupt("bind")).receipt
  await finish(workflow("all", ["components"], interrupted.run), 0)
  const recovered = await read(`runs/${interrupted.run}`)
  assert.equal(recovered.entities.find((e) => e.id === interrupted.attempt).outcome, "lost")
  assert.equal(recovered.entities.find((e) => e.id === "discover").attempts.length, 2)
  assert.deepEqual(containers(interrupted.run), [])
  // Without affirmative evidence that launch never began, recovery must
  // refuse replacement even when the worker still reports "created".
  const { run: prepared, attempt: uncertainAttempt } = (await interrupt("bind")).receipt
  const journal = join(cwd, "locks", `cleanup-${uncertainAttempt}`)
  const record = JSON.parse(readFileSync(journal))
  assert.equal(record.before_start, true)
  writeFileSync(journal, JSON.stringify({ ...record, before_start: false }))
  const [unstarted] = containers(prepared)
  assert.equal(native.state(unstarted), "created")
  assert.match((await finish(workflow("all", ["components"], prepared), 2)).stderr, /refusing to repeat/)
  assert.match((await finish(start(cli, ["drain", prepared]), 2)).stderr, /requires a cancelled run/)
  await finish(start(cli, ["cancel", prepared]), 0)
  assert.equal((await read(`runs/${prepared}`)).entities[0].state, "stopping")
  await finish(start(cli, ["drain", prepared]), 0)
  assert.deepEqual(containers(prepared), [])
  const retired = await read(`runs/${prepared}`)
  assert.equal(retired.entities[0].conclusion, "cancelled")
  assert.equal(retired.entities.find((e) => e.kind === "attempt").inspection.readLogs, false)
  await finish(start(cli, ["drain", prepared]), 0)
  assert.deepEqual(await read(`runs/${prepared}`), retired)
  // Keep the search term in a POST body and link the exact matching
  // record back to its unfiltered context, even outside the last page.
  mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
  write(
    "danube/pipelines/output.blood",
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"lines",label:"Many lines",
        service:.Some(ci.Service { name:"fixture",setup:"echo seeded",command:"sleep 10",ready:"true" }),
        script:"echo needle; seq 1 124; echo warning >&2" }
    plan.stages.push(ci.Stage { label:"Output",tasks:[task] })
}
`,
  )
  const many = start(cli, ["check", "--pipeline", "output"])
  const history = /^Run: ([a-f0-9-]{36})$/m.exec((await finish(many, 0)).stderr)?.[1]
  assert.ok(history)
  runs.add(history)
  const id = (await read(`runs/${history}`)).entities.find((e) => e.kind === "attempt").id
  const path = `${base}/orgs/local/runs/${history}/jobs/lines/attempts/${id}/logs`
  await page.goto(path)
  const terminal = page.getByRole("region", { name: "Log records" })
  await terminal.getByText("warning", { exact: true }).waitFor()
  assert.equal(await terminal.locator(".line").count(), 50)
  assert.equal(await terminal.getByText("needle").count(), 0)
  await page.getByRole("button", { name: "Earlier", exact: true }).click()
  await terminal.getByText("stdout-27", { exact: true }).waitFor()
  await page.getByRole("button", { name: "Later", exact: true }).click()
  await terminal.getByText("stderr-1", { exact: true }).waitFor()
  await page.getByLabel("Search all lines").fill("needle")
  await page.getByLabel("Search all lines").press("Enter")
  await terminal.getByText("needle", { exact: true }).waitFor()
  assert.equal(requests.at(-1).text, "needle")
  assert.equal(page.url(), path)
  assert.equal(await terminal.locator(".line").count(), 1)
  await terminal.getByText("stdout-1", { exact: true }).click()
  await terminal.getByText("stdout-50", { exact: true }).waitFor()
  assert.equal(page.url(), `${path}/stdout-1`)
  await page.getByText("Service · fixture", { exact: true }).click()
  await terminal.getByText("seeded", { exact: true }).waitFor()
  assert.equal(requests.at(-1).service, "fixture")
  assert.equal(await terminal.locator(".line").count(), 1)
  const rotation = await finish(start(cli, ["view", "--rotate"]), 0)
  assert.equal(rotation.stdout, "")
  assert.match(rotation.stderr, /links revoked/)
  await page.getByText("Sign in required", { exact: true }).waitFor()
  assert.equal(await page.locator(".output, .line, .identity").count(), 0)
  assert.equal(await page.evaluate(() => sessionStorage.getItem("danube.local.viewer")), null)
  await page.goto(runUrl(history))
  await page.getByText("Revision 4", { exact: true }).waitFor()
  assert.equal(await page.locator(".output").count(), 0)
  assert.equal((await read("recent/0")).active, 0)
  assert.deepEqual(errors, [])
  console.log(
    "Passed: rootless Casket, SIGKILL recovery, outputs, Git selection, live graph, logs, fan-out, lost replies, launch binding, cancellation and drain",
  )
} catch (err) {
  if (page) console.error((await page.locator("body").innerText()).slice(0, 1200))
  throw err
} finally {
  await browser?.close()
  for (const child of children) child.kill("SIGKILL")
  for (const run of runs) {
    const ids = containers(run)
    if (ids.length) native.erase(...ids)
  }
  rmSync(cwd, { recursive: true, force: true })
}
