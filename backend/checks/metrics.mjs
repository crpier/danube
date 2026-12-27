import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { get as httpGet } from "node:http"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"

const constraints = [
  "unrestricted",
  "guest",
  "placement",
  "worker",
  "validator",
  "fits",
  "pool",
  "registration",
  "project",
  "fleet_project",
]
const capacityKey = (name) => `danube_queued_jobs_by_capacity{capacity="${name}"}`
const capacityKeys = constraints.map(capacityKey)

export function meter(home) {
  const file = join(home, "monitor.token")
  const token = randomBytes(32).toString("hex")
  writeFileSync(file, `${token}\n`, { mode: 0o600 })
  const get = async (base, credential = token, expected = 200, extra = {}) => {
    const headers = credential ? { authorization: `Bearer ${credential}`, ...extra } : extra
    const res = await fetch(`${base}/metrics`, { headers, signal: AbortSignal.timeout(10000) })
    assert.equal(res.status, expected)
    if (expected !== 403) assert.equal(res.headers.get("cache-control"), "no-store")
    const text = await res.text()
    if (expected !== 200) {
      assert.equal(text, `${res.statusText}\n`)
      return
    }
    assert.match(res.headers.get("content-type"), /^text\/plain; version=0\.0\.4/)
    assert.ok(text.endsWith("\n") && !text.includes(token))
    const values = {}
    for (const line of text.trimEnd().split("\n")) {
      if (line.startsWith("#")) continue
      const [, key, value] =
        /^(danube_[a-z_]+(?:\{phase="[a-z_]+"(?:,le="(?:[0-9.]+|\+Inf)")?\}|\{capacity="[a-z_]+"\}|\{purpose="(?:failure|retry)"(?:,state="(?:pending|scheduled|unknown|failed)")?\})?) ([0-9.]+)$/.exec(
          line,
        ) ?? []
      if (key?.includes("{capacity=")) assert.ok(capacityKeys.includes(key), line)
      assert.ok(key && !(key in values) && Number.isFinite(Number(value)), line)
      values[key] = Number(value)
    }
    assert.ok([0, 1].includes(values.danube_capacity_sample_available))
    for (const state of ["pending", "scheduled", "unknown", "failed"]) {
      const counts = ["failure", "retry"].map(
        (purpose) => values[`danube_notification_intents{purpose="${purpose}",state="${state}"}`],
      )
      assert.ok(counts.every(Number.isSafeInteger))
      if (state === "unknown" || state === "failed")
        assert.equal(counts[0] + counts[1], values[`danube_notifications_${state}`])
    }
    for (const purpose of ["failure", "retry"]) {
      assert.ok(values[`danube_notification_pause_seconds{purpose="${purpose}"}`] >= 0)
      const sealed = values[`danube_notification_credential_bound{purpose="${purpose}"}`]
      const left = values[`danube_notification_credential_remaining_seconds{purpose="${purpose}"}`]
      assert.ok(sealed === 0 || sealed === 1)
      assert.ok(left >= 0 && left <= sealed * 365 * 86400)
    }
    if (values.danube_capacity_sample_available) {
      assert.equal(values.danube_queue_sample_available, 1)
      assert.equal(
        capacityKeys.reduce((n, key) => n + values[key], 0),
        values.danube_queued_jobs,
      )
    } else for (const key of capacityKeys) assert.equal(values[key], undefined)
    const phases = [
      values.danube_guest_preparing,
      values.danube_guest_awaiting_result,
      values.danube_guest_cleanup,
    ]
    assert.ok(
      [...phases, values.danube_guest_slot_held, values.danube_guest_qualification].every(
        (n) => n === 0 || n === 1,
      ),
    )
    assert.equal(
      phases.reduce((a, b) => a + b),
      values.danube_guest_slot_held,
    )
    assert.ok(values.danube_guest_qualification <= values.danube_guest_slot_held)
    if (!values.danube_guest_slot_held) assert.equal(values.danube_guest_slot_age_seconds, 0)
    return values
  }
  const capacity = async (base, expected) => {
    const values = await get(base)
    const observed = Object.fromEntries(
      constraints.map((name) => [name, values[capacityKey(name)]]).filter(([, n]) => n !== 0),
    )
    assert.deepEqual(observed, expected)
  }
  const report = async (base, windows) => {
    const values = await get(base)
    const phases = {}
    for (const phase of [
      "submit",
      "evaluate",
      "poll_wait",
      "git",
      "assign",
      "bind",
      "report",
      "command_sweep",
      "writer_body",
      "writer",
      "publish",
      "activity",
      "browser_output",
      "log_page",
      "work",
    ]) {
      const read = (kind) => values[`danube_controller_phase_seconds_${kind}{phase="${phase}"}`]
      const count = read("count")
      assert.ok(count > 0, phase)
      assert.equal(values[`danube_controller_phase_seconds_bucket{phase="${phase}",le="+Inf"}`], count)
      phases[phase] = { count, total_ms: Math.round(read("sum") * 1000) }
    }
    const supplemented = values.danube_browser_output_supplemented_lines_total
    const omitted = values.danube_browser_output_omitted_lines_total
    assert.equal(
      supplemented,
      windows.reduce((n, w) => n + w.recovered, 0),
    )
    assert.equal(
      omitted,
      windows.reduce((n, w) => n + w.skipped - w.initialOmitted, 0),
    )
    assert.equal(values.danube_browser_output_history_pages_total, 0)
    assert.equal(values.danube_activity_overflows_total, 0)
    assert.equal(values.danube_activity_write_timeouts_total, 0)
    console.log(JSON.stringify({ exercise: "controller-timings", phases, supplemented, omitted }))
  }
  return { file, token, get, report, capacity }
}

if (import.meta.main) {
  const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
  const home = mkdtempSync(join(tmpdir(), "danube-metrics-"))
  const state = join(home, "state")
  const cwd = join(home, "checkout")
  const controller = join(root, "danube-controller")
  const env = {
    HOME: home,
    PATH: "/usr/bin",
    TMPDIR: home,
    DANUBE_BACKEND: root,
    DANUBE_STATE: state,
    DANUBE_EVALUATOR: join(root, "danube-evaluate"),
  }
  for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"])
    env[name] = process.env[name]
  const cli = (...args) =>
    execFileSync(join(root, "danube"), args, { cwd, env, encoding: "utf8", stdio: "pipe", timeout: 60000 })
  const { file, token, get } = meter(home)
  let server
  const stop = async () => {
    if (!server || server.exitCode !== null || server.signalCode) return
    const exit = once(server, "exit")
    server.kill("SIGKILL")
    await exit
  }
  const serve = async (enabled = true) => {
    await stop()
    server = spawn(controller, ["serve"], {
      cwd: state,
      env: { ...env, DANUBE_METRICS_FILE: enabled ? file : undefined },
      stdio: ["ignore", "pipe", "inherit"],
    })
    const [base] = await once(createInterface({ input: server.stdout }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    env.DANUBE_PORT = "auto"
    return base
  }
  try {
    mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
    writeFileSync(
      join(cwd, "danube/pipelines/check.blood"),
      `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Build",tasks:[ci.Task { id:"privatejob",label:"Secret",script:"echo sensitive" }] })
}`,
    )
    const { run } = JSON.parse(cli("check", "--enqueue"))
    await get(await serve(false), token, 404)
    await stop()
    chmodSync(file, 0o644)
    const bad = spawnSync(controller, ["serve"], {
      env: { ...env, DANUBE_METRICS_FILE: file },
      cwd: state,
      encoding: "utf8",
      timeout: 3000,
    })
    assert.equal(bad.status, 2, bad.stderr)
    assert.match(bad.stderr, /private metrics/)
    chmodSync(file, 0o600)
    const base = await serve()
    const { worker, viewer } = JSON.parse(readFileSync(join(state, ".connection.json")))
    for (const secret of ["", worker, viewer]) await get(base, secret, 401)
    await get(base, token, 403, { origin: new URL(base).origin })
    const [duplicate] = await once(
      httpGet(`${base}/metrics`, {
        headers: { authorization: [`Bearer ${token}`, `Bearer ${worker}`] },
        signal: AbortSignal.timeout(5000),
      }),
      "response",
    )
    duplicate.resume()
    assert.equal(duplicate.statusCode, 401)
    assert.equal(
      (await fetch(`${base}/health`, { headers: { authorization: `Bearer ${token}` } })).status,
      401,
    )
    const before = await get(base)
    assert.equal(before.danube_active_runs, 1)
    assert.equal(before.danube_queued_jobs, 1)
    assert.equal(before.danube_queue_sample_available, 1)
    assert.equal(before[capacityKey("unrestricted")], 1)
    assert.ok(before.danube_oldest_queued_job_seconds > 0 && before.danube_state_available_bytes > 0)
    assert.equal(before.danube_cleanup_reservations, 0)
    assert.equal(before.danube_assigned_reservations, 0)
    assert.equal(before.danube_bound_reservations, 0)
    assert.equal(before.danube_withdrawn_reservations, 0)
    assert.equal(before.danube_oldest_reservation_seconds, 0)
    assert.equal(before.danube_execution_lease_expirations_total, 0)
    assert.equal(before.danube_activity_overflows_total, 0)
    assert.equal(before.danube_activity_write_timeouts_total, 0)
    assert.equal(before.danube_browser_output_supplemented_lines_total, 0)
    assert.equal(before.danube_browser_output_omitted_lines_total, 0)
    assert.equal(before.danube_browser_output_history_pages_total, 0)
    assert.equal(before.danube_notifications_unknown, 0)
    assert.equal(before.danube_delivery_decisions_remaining, 16384)
    assert.equal(before.danube_schedule_decisions_remaining, 16384)
    assert.equal(before.danube_guest_history_remaining, 4096)
    assert.equal(before.danube_guest_slot_held, 0)
    const url = `${base}/runs/${run}/timings`
    const auth = { authorization: `Bearer ${worker}` }
    for (const endpoint of [url, `${url}/estimates`]) {
      for (const secret of [viewer, token]) {
        const denied = await fetch(endpoint, { headers: { authorization: `Bearer ${secret}` } })
        assert.equal(denied.status, 401)
        await denied.body.cancel()
      }
      const fromBrowser = await fetch(endpoint, { headers: { ...auth, origin: new URL(base).origin } })
      assert.equal(fromBrowser.status, 403)
      await fromBrowser.body.cancel()
    }
    const timing = () => JSON.parse(cli("timings", run))
    const queued = timing()
    assert.equal(queued.revision, 1)
    assert.equal(queued.elapsed_ms, 0)
    assert.equal(queued.terminal, false)
    assert.equal(queued.totals.peak_attempts, 0)
    assert.equal(queued.critical_path, undefined)
    assert.equal(queued.totals.active_ms, 0)
    assert.deepEqual(queued.jobs[0].steps, [{ phase: "queued", from: 1, elapsed_ms: 0 }])
    cli("supervise", "--once")
    assert.equal(JSON.parse(cli("status", run)).conclusion, "succeeded")
    const timings = timing()
    const response = await fetch(url, { headers: auth })
    assert.equal(response.headers.get("cache-control"), "no-store")
    assert.deepEqual(await response.json(), timings)
    const estimated = await fetch(`${url}/estimates`, { headers: auth })
    assert.equal(estimated.headers.get("cache-control"), "no-store")
    assert.deepEqual(await estimated.json(), { ...timings, estimates: { truncated: false, jobs: [] } })
    assert.equal(timings.clock_regressed, false)
    assert.equal(timings.terminal, true)
    assert.equal(timings.recorded.length, 4)
    assert.deepEqual(timings.critical_path, [
      { kind: "job", job: timings.jobs[0].job, from: 1, through: 4, elapsed_ms: timings.elapsed_ms },
    ])
    const steps = timings.jobs[0].steps
    assert.deepEqual(
      steps.map((s) => s.phase),
      ["queued", "assigned", "bound", "finished"],
    )
    assert.equal(steps[1].attempt, steps[2].attempt)
    assert.deepEqual(
      steps.filter((s) => s.native).map((s) => s.phase),
      ["bound"],
    )
    const usage = steps[2].native
    for (const key of ["setup_us", "casket_us", "cpu_us", "peak_bytes", "peak_tasks"]) {
      assert.ok(Number.isSafeInteger(usage[key]) && usage[key] > 0, JSON.stringify(usage))
    }
    assert.ok(usage.setup_us + usage.casket_us < (steps[2].elapsed_ms + 1) * 1000)
    console.log(JSON.stringify({ exercise: "native-usage", bound_ms: steps[2].elapsed_ms, usage }))
    assert.equal(steps[3].elapsed_ms, null)
    assert.equal(timings.totals.peak_attempts, 1)
    assert.equal(timings.totals.active_ms, timings.totals.attempt_ms)
    assert.equal(timings.totals.parallel_ms, 0)
    assert.equal(timings.totals.queued_ms, steps[0].elapsed_ms)
    assert.equal(timings.totals.assigned_ms, steps[1].elapsed_ms)
    assert.equal(timings.totals.bound_ms, steps[2].elapsed_ms)
    const sum = steps.slice(0, 3).reduce((n, step) => n + step.elapsed_ms, 0)
    assert.ok(timings.elapsed_ms >= sum && timings.elapsed_ms - sum <= 2)
    const done = await get(base)
    assert.equal(done.danube_active_runs, 0)
    assert.equal(done.danube_queued_jobs, 0)
    assert.equal(done.danube_capacity_sample_available, 1)
    assert.equal(done.danube_oldest_queued_job_seconds, 0)
    for (const phase of ["assign", "bind", "report"])
      assert.equal(done[`danube_controller_phase_seconds_count{phase="${phase}"}`], 1)
    for (const phase of ["command_sweep", "writer_body", "writer", "publish"])
      assert.equal(done[`danube_controller_phase_seconds_count{phase="${phase}"}`], 3)
    assert.ok(
      done['danube_controller_phase_seconds_sum{phase="writer"}'] >=
        done['danube_controller_phase_seconds_sum{phase="writer_body"}'],
    )
    const replacement = randomBytes(32).toString("hex")
    writeFileSync(`${file}.new`, replacement, { mode: 0o400 })
    renameSync(`${file}.new`, file)
    await get(base, token, 401)
    assert.deepEqual((await get(base, replacement)).danube_active_runs, 0)
    chmodSync(file, 0o640)
    await get(base, replacement, 401)
    chmodSync(file, 0o600)
    linkSync(file, `${file}.alias`)
    await get(base, replacement, 401)
    rmSync(`${file}.alias`)
    assert.equal((await get(base, replacement)).danube_active_runs, 0)
    renameSync(file, `${file}.next`)
    await get(base, replacement, 401)
    symlinkSync(`${file}.next`, file)
    await get(base, replacement, 401)
    renameSync(`${file}.next`, file)
    const fresh = await get(await serve(), replacement)
    assert.deepEqual(timing(), timings)
    assert.equal(fresh.danube_active_runs, 0)
    assert.equal(fresh.danube_execution_lease_expirations_total, 0)
    assert.equal(fresh.danube_activity_overflows_total, 0)
    assert.equal(fresh.danube_activity_write_timeouts_total, 0)
    assert.equal(fresh['danube_controller_phase_seconds_count{phase="publish"}'], undefined)
    console.log(
      "Passed: restricted metrics, queue age, execution timings, live rotation, unsafe file refusal and restart",
    )
  } finally {
    await stop()
    rmSync(home, { recursive: true, force: true })
  }
}
