// A real linked transfer, not a timing assertion. Each run has its own
// disposable Git history, enrollment, SSH process and private controller.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export function prepareProfile({ cwd, driver, bin, generation, pin, image, remember }) {
  const opts = { cwd, env: driver, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }
  const cli = (...args) => execFileSync(bin, args, opts).trim()
  const json = (...args) => JSON.parse(cli(...args))
  const git = (...args) => execFileSync("git", ["-c", "user.name=Tests", "-c", "user.email=test@example.test", ...args], opts).trim()
  git("init", "-q", "-b", "main")
  mkdirSync(join(cwd, "source"))
  for (let i = 0; i < 512; i++) writeFileSync(join(cwd, `source/item-${i}`), "x".repeat(6144))
  writeFileSync(join(cwd, "marker"), "fresh")
  const bytes = 25120693
  const digest = createHash("sha256").update(Buffer.alloc(bytes)).digest("hex")
  const siblings = Array.from({ length: 7 }, (_, i) => `ci.Task { id:"job${i}", label:"Job ${i}", files:["marker"], reuse:ci.reusable(), script:"test -s marker" }`)
  writeFileSync(join(cwd, "danube/pipelines/check.blood"), `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let pack = ci.Task { id:"pack", label:"Package", trees:["source"], artifact:"data", reuse:ci.reusable(),
        script:r#"head -c ${bytes} /dev/zero > "$DANUBE_ARTIFACT""# }
    let verify = ci.Task { id:"verify", label:"Verify", files:["marker"], mounts:[ci.materialize(ci.artifact(pack),"file")],
        script:r#"sleep 6; sha256sum file | cut -d ' ' -f1"# }
    plan.stages.push(ci.Stage { label:"Build", tasks:[${siblings.join(",")},pack] })
    plan.stages.push(ci.Stage { label:"Verify", tasks:[verify] })
}`)
  git("add", "marker", "source", "danube/pipelines/check.blood")
  git("commit", "-qm", "Synthetic build inputs")
  const args = ["activate", "profile", git("rev-parse", "HEAD"), "main", "--input", "marker", "--project-trees", "source"]
  const { after } = json(...args, "--plan")
  json(...args, "--expect", after.activation)
  json("workers", "invite", generation, "0", pin, image)
  json("workers", "allow", generation, "1", pin, image)
  const finish = (run) => {
    remember(run)
    cli("supervise", "--once")
    const result = json("status", run)
    assert.equal(result.conclusion, "succeeded")
    const job = result.jobs.at(-1)
    assert.equal(job.id, "verify")
    assert.equal(job.lease.expired, false)
    assert.ok(job.lease.renewals >= 1)
    assert.equal(cli("logs", job.attempt), digest)
    const timing = json("timings", run)
    const steps = timing.jobs.at(-1).steps
    const ms = (phase) => steps.find((s) => s.phase === phase).elapsed_ms
    console.log(JSON.stringify({ bytes, elapsed: timing.elapsed_ms, queued: ms("queued"), assigned: ms("assigned"), bound: ms("bound") }))
    return result
  }
  const parent = finish(json("poll", "profile").receipt.run)
  assert.equal(parent.jobs.length, 9)
  const child = finish(json("rerun", parent.run, "--job", "verify", "--enqueue").run)
  assert.equal(child.parent, parent.run)
  for (let i = 0; i < 8; i++) {
    assert.ok(parent.jobs[i].attempt)
    assert.equal(child.jobs[i].reused_attempt, parent.jobs[i].attempt)
  }
}
