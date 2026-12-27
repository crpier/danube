import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

// Use the full outbound SSH fixture, including its independent forced command.
if (import.meta.main) {
  execFileSync(process.execPath, [join(import.meta.dirname, "linked.mjs"), "--build"], { stdio: "inherit" })
}

export function linkedBuild({
  home,
  state,
  cwd,
  cli,
  driver,
  generation,
  pin,
  image,
  controller,
  verifier,
  remember,
}) {
  const json = (...args) => JSON.parse(cli(args))
  const invitation = json("workers", "invite", generation, "0", pin, image)
  assert.equal(invitation.history[0].change.invitation.target.link_budget, "build")
  const approval = json("workers", "allow", generation, "1", pin, image)
  assert.equal(approval.allowed[0].link_budget, "build")
  assert.match(approval.allowed[0].signature, /BEGIN SSH SIGNATURE/)
  // The job outlives the entire default lease chain. Its diagnostics expand
  // to over 700 KiB on the wire, but only the preview enters history.
  writeFileSync(
    join(cwd, "danube/pipelines/long.blood"),
    String.raw`namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"long",label:"Build",artifact:"payload",testing:ci.junit(.Required),
        script:r#"sleep 36
            awk 'BEGIN { for (i=1;i<=2048;i++) printf "%063d\n",i }' | tr '0-9' '\002' >&2
            echo '<testsuite tests="1"><testcase name="compiled"/></testsuite>' > "$DANUBE_REPORT"
            head -c 32768 /dev/zero > "$DANUBE_ARTIFACT""# }
    plan.stages.push(ci.Stage { label:"Build",tasks:[task] })
}`,
  )
  const { run } = json("check", "--pipeline", "long", "--enqueue")
  remember(run)
  cli(["supervise", "--once"])
  const status = json("status", run)
  const [job] = status.jobs
  assert.equal(status.conclusion, "succeeded", JSON.stringify(job))
  assert.ok(job.lease.renewals >= 8 && job.lease.renewals <= 34)
  assert.equal(job.lease.expired, false)
  assert.equal(job.tests.cases[0].result, "passed")
  assert.equal(job.artifact.bytes, 32768)
  assert.equal(json("workers", "budget", pin).free, 1)
  const line = "\x02".repeat(63)
  const object = `danube-stderr-v1 ${run} long ${job.attempt}\n${(line + "\n").repeat(2048)}`
  const sha = (s) => createHash("sha256").update(s).digest("hex")
  const digest = sha(object)
  const file = join(state, "objects", digest)
  assert.equal(readFileSync(file, "utf8"), object)
  const logs = ["logs", job.attempt, "--tail", "1"]
  assert.equal(cli(logs), line)
  json("workers", "withdraw", generation, "2", pin)
  const offline = (dir, args, expected = 0) => {
    const p = spawnSync(controller, args, { cwd: dir, env: verifier, encoding: "utf8", timeout: 15000 })
    assert.equal(p.status, expected, p.stderr)
    return p.stdout.trim()
  }
  offline(state, ["audit"])
  writeFileSync(file, object.slice(0, -1))
  cli(logs, 2)
  offline(state, ["audit"], 1)
  writeFileSync(file, object)
  // Replace only the tail, recompute the object pointer and update both
  // stored copies of the report. The host signature must still disagree.
  const changed = object.slice(0, -2) + "x\n"
  writeFileSync(join(state, "objects", sha(changed)), changed)
  const db = new DatabaseSync(join(state, "danube.db"))
  const key = `result-${job.attempt}`
  const { command } = db.prepare("SELECT command FROM transitions WHERE request_key=?").get(key)
  const { graph } = db.prepare("SELECT graph FROM runs WHERE id=?").get(run)
  const report = JSON.parse(command).result
  assert.equal(report.stderr_log, digest)
  assert.equal(report.stderr.length, 2048)
  assert.match(report.signature, /BEGIN SSH SIGNATURE/)
  assert.equal(report.execution.step, job.lease.renewals)
  const timing = json("timings", run)
  const bound = timing.jobs[0].steps.find((s) => s.phase === "bound")
  assert.equal(bound.attempt, job.attempt)
  assert.ok(report.native.casket_us >= 36000000)
  assert.ok(report.native.cpu_us > 0 && report.native.peak_tasks > 0 && report.native.peak_bytes > 0)
  assert.deepEqual(bound.native, report.native)
  assert.ok(command.length < 32768)
  assert.ok(graph.includes(digest))
  const replace = (value, before = digest) => {
    assert.ok(command.includes(before) && graph.includes(before))
    db.prepare("UPDATE transitions SET command=? WHERE request_key=?").run(
      command.replace(before, value),
      key,
    )
    db.prepare("UPDATE runs SET graph=? WHERE id=?").run(graph.replace(before, value), run)
  }
  // Both projections agree on the modified observation, but the original
  // worker signature binds the duration and each resource reading.
  for (const field of ["casket_us", "cpu_us", "peak_bytes", "peak_tasks"]) {
    replace(
      JSON.stringify({ ...report.native, [field]: report.native[field] + 1 }),
      JSON.stringify(report.native),
    )
    try {
      cli(["timings", run], 2)
      offline(state, ["audit"], 1)
    } finally {
      replace(digest)
    }
  }
  replace(sha(changed))
  cli(logs, 2)
  offline(state, ["audit"], 1)
  replace(digest)
  db.close()
  offline(state, ["audit"])
  const archive = join(home, "archive")
  const saved = offline(state, ["backup", archive])
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  offline(restored, ["restore", archive, saved])
  offline(restored, ["audit"])
  assert.equal(cli(logs, 0, { ...driver, DANUBE_STATE: restored }), line)
  assert.deepEqual(JSON.parse(cli(["timings", run], 0, { ...driver, DANUBE_STATE: restored })), timing)
  console.log(
    JSON.stringify({
      exercise: "linked-build",
      run,
      attempt: job.attempt,
      renewals: job.lease.renewals,
      native: report.native,
      digest,
    }),
  )
}
