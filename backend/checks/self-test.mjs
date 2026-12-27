// Exercise the real test pipeline, including native tests with host effects.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as native from "./native.mjs"

const root = resolve(import.meta.dirname, "..")
const bin = process.env.DANUBE_TEST_BUNDLE ?? root
const sources = "fd56ac30ddee5491b8f3624421d6c54a3b8f4971b13fcf101b070fa5fdcca4e8"
export const restrictedImage = "263f06212cdb8543670198841873457c6410d01c2785ca6fe9ec79d8b4293ce4"
export const kvmImage = "c5b4d819d7376977ba3bad2ef0b7142de81bf6b6069696fa538bbfe1a48d3c91"

function call(env, cwd, args, expected = 0, program = "danube") {
  const p = spawnSync(join(bin, program), args, { cwd, env, encoding: "utf8", timeout: 180000 })
  if (p.error) throw p.error
  assert.equal(p.status, expected, `${args.join(" ")}: ${p.stderr} ${p.stdout}`)
  return p
}

// Interrupt the driver after the unit consumed its single launch.
async function interrupt(home, env, id) {
  const driver = spawn(join(bin, "danube"), ["supervise", "--once"], { cwd: home, env, stdio: "inherit" })
  const exit = once(driver, "exit")
  try {
    const container = await native.wait(() => native.byRun(id).find(native.started))
    const request = native.request(container)
    assert.equal(request.image, env.DANUBE_IMAGE)
    return request.assignment.attempt
  } finally {
    driver.kill("SIGKILL")
    await exit
  }
}

export async function selfTest(home, env, remember) {
  const linked = Boolean(env.DANUBE_LINK_DIR)
  const repo = resolve(root, "..")
  const json = (...args) => JSON.parse(call(env, home, args).stdout)
  const restricted = env.DANUBE_IMAGE === restrictedImage
  const pipeline = restricted ? "restricted" : "test"
  const args = ["check", "--pipeline", pipeline, "--project-inputs", sources, "--enqueue"]
  if (process.env.DANUBE_TEST_SOURCE) args.push("--expect", process.env.DANUBE_TEST_SOURCE)
  assert.equal(JSON.parse(call(env, repo, ["inputs", "--pipeline", pipeline]).stdout).digest, sources)
  if (!linked) {
    const small = { ...env, DANUBE_LOCAL_BUDGET: "build" }
    assert.match(call(small, repo, args, 2).stderr, /bulk-build/)
  }
  const id = JSON.parse(call(env, repo, args).stdout).run
  remember(id)
  const attempt = linked ? undefined : await interrupt(home, env, id)
  call(env, home, ["supervise", "--once"])
  const status = json("status", id)
  const [job] = status.jobs
  const logs = call(env, home, ["logs", job.failure?.attempt ?? job.attempt]).stdout
  assert.equal(status.conclusion, "succeeded", `${JSON.stringify(status.jobs)}\n${logs}`)
  if (linked) {
    assert.equal(job.lease.expired, false)
    assert.ok(job.lease.renewals > 0)
  } else assert.equal(job.attempt, attempt)
  const match = /picked=(\d+) executed=\1 passed=\1 failed=0 skipped=0 refused=0/.exec(logs)
  assert.ok(Number(match?.[1]) >= 536, logs)
  const report = json("tests", id, "native").current.attempts
  assert.equal(report.length, 1)
  assert.equal(report[0].coverage, "complete")
  assert.deepEqual(report[0].cases, [{ name: "native", result: "passed" }])
  const usage = json("timings", id).jobs[0].steps.find((s) => s.phase === "bound").native
  assert.ok(usage[restricted ? "restricted_us" : "qemu_us"] > 0 && usage.casket_us === 0)
  assert.equal(usage[restricted ? "qemu_us" : "restricted_us"], undefined)
  assert.deepEqual(native.byRun(id), [])
  call(env, env.DANUBE_STATE, ["audit"], 0, "danube-controller")
  console.log({ id, logs, usage, renewals: job.lease?.renewals })
}

if (import.meta.main) {
  const restricted = process.argv[2] === "--restricted"
  const home = mkdtempSync(join(tmpdir(), "danube-self-test-"))
  const env = {
    HOME: home,
    TMPDIR: home,
    PATH: "/usr/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    DANUBE_BACKEND: bin,
    DANUBE_STATE: join(home, "state"),
    DANUBE_EVALUATOR: join(bin, "danube-evaluate"),
    DANUBE_LOCAL_BUDGET: "bulk-build",
    DANUBE_IMAGE: restricted ? restrictedImage : kvmImage,
  }
  let run
  try {
    for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
      assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
      env[name] = process.env[name]
    }
    await selfTest(home, env, (id) => (run = id))
    const cli = (...args) => call(env, home, args).stdout
    mkdirSync(join(home, "danube/pipelines"), { recursive: true })
    const submit = (script) => {
      writeFileSync(
        join(home, "danube/pipelines/check.blood"),
        `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Check", tasks:[ci.Task {
        id:"unit", label:"Test", runtime:.Some(.${restricted ? "Blood0023Restricted" : "Blood0023Kvm"}), stdout:ci.log_only(),
        testing:ci.inventory(.Json,["unit"]), script:r#"${script}"#,
    }] })
}`,
      )
      run = JSON.parse(cli("check", "--enqueue")).run
    }
    submit(`test "$(id -u)" = 65534
      ${restricted ? `test ! -e /dev/kvm
      test ! -e /sys
      test ! -e /home
      test ! -e /run
      for path in /source /usr/bin /; do
        if touch "$path/danube-write-probe" 2>/dev/null; then exit 90; fi
      done
      test ! -e /tmp/work/backend
      test "$(awk 'NR>2 {print $1}' /proc/net/dev)" = lo:
      test "$(awk '/^CapEff:/ {print $2}' /proc/self/status)" = 0000000000000000` : 'test "$(ls /sys/class/net)" = lo'}
      test -z "\${DANUBE_STATE:-}"
      echo 'failed assertion' >&2
      echo '[{"name":"unit","result":"failed"}]' > "$DANUBE_REPORT"
      exit 19`)
    cli("supervise", "--once")
    const [failure] = JSON.parse(cli("tests", run, "unit")).current.attempts
    assert.equal(failure.code, 19, cli("logs", failure.attempt))
    assert.equal(failure.cases[0].result, "failed")
    assert.equal(cli("logs", failure.attempt), "failed assertion\n")
    submit("exit 0")
    cli("supervise", "--once")
    const [missing] = JSON.parse(cli("tests", run, "unit")).current.attempts
    assert.equal(missing.code, 0)
    assert.equal(missing.coverage, "missing")
    assert.equal(JSON.parse(cli("status", run)).conclusion, "failed")
    // A cancellation fences the verdict. The worker must still collect
    // and retire the original attempt even when its script succeeds.
    submit(`sleep 4
      echo '[{"name":"unit","result":"passed"}]' > "$DANUBE_REPORT"`)
    await interrupt(home, env, run)
    cli("cancel", run)
    // Let the original supervisor recover its journal and drain the job.
    cli("supervise", "--once")
    assert.equal(JSON.parse(cli("status", run)).conclusion, "cancelled")
    assert.deepEqual(native.byRun(run), [])
    call(env, env.DANUBE_STATE, ["audit"], 0, "danube-controller")
    console.log("Passed: driver recovery, native tests, failed report, cancellation, retirement and audit")
  } finally {
    if (run) native.erase(...native.byRun(run))
    rmSync(home, { force: true, recursive: true })
  }
}
