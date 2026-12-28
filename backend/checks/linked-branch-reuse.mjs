// With a disposable Alpine worker, run node checks/linked.mjs --branch-reuse
// for local Git, or --branch-reuse-github for the offline main and PR fixtures.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { githubPoll } from "./linked-github-poll.mjs"
import * as native from "./native.mjs"

export function branchReuseCheck({ controller, verifier, cwd, state, github, env, cli, admin, generation, pin, image, remember }) {
  const json = (...args) => JSON.parse(cli(args))
  const git = (...args) =>
    execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
      cwd,
      env: { HOME: cwd, PATH: "/usr/bin", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    }).trim()
  git("init", "-q", "-b", "main")
  const pipeline = "danube/pipelines/check.blood"
  writeFileSync(join(cwd, pipeline), `namespace pipeline
priv fn build(id: str, script: str) -> ci.Task {
    ci.Task { id:id.clone(),label:id.clone(),files:[id.clone()],artifact:id.clone(),reuse:ci.reusable(),
        script:script.clone() }
}
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let core = build("core",r#"cat core > "$DANUBE_ARTIFACT""#)
    let ui = build("ui",r#"cat ui > "$DANUBE_ARTIFACT""#)
    let verify = ci.Task { id:"verify",label:"Verify",
        mounts:[ci.materialize(ci.artifact(core),"a"),ci.materialize(ci.artifact(ui),"b")],script:r#"if [ "$(cat b)" = two ]; then sleep 10; fi; cat a b"# }
    plan.stages.push(ci.Stage { label:"Build",tasks:[core,ui] })
    plan.stages.push(ci.Stage { label:"Verify",tasks:[verify] })
}
`)
  writeFileSync(join(cwd, "core"), "stable:")
  const commit = (value) => {
    writeFileSync(join(cwd, "ui"), value)
    git("add", pipeline, "core", "ui")
    git("commit", "-qm", value)
    return git("rev-parse", "HEAD")
  }
  const definition = commit("one")
  const defs = join(env.HOME, "defs")
  if (github) git("clone", "--quiet", "--no-hardlinks", cwd, defs)
  const borrowed = []
  const main = exercise("checks", definition, 0)
  if (github) {
    // Same definition, repository, worker and unchanged core. A separately
    // authorized PR still needs its own fresh success before it can borrow.
    const { revision } = json("workers", "withdraw", generation, String(main.revision), pin)
    git("switch", "-qc", "feature")
    exercise("review", commit("one"), revision, { number: 42, base: main.base })
  }

  return borrowed

  function exercise(registration, first, prior, pull) {
    const args = ["activate", registration, definition, "main", "--input", "core", "--input", "ui"]
    if (github) args.push("--definitions", defs, "--github", "465", "example/project")
    if (pull) args.push("--pull-request", String(pull.number), pull.base)
    const { after } = json(...args, "--plan")
    const { activation } = json(...args, "--expect", after.activation)
    const target = [pin, image, "--validation", registration, activation]
    const invited = json("workers", "invite", generation, String(prior), ...target)
    const { revision } = json("workers", "allow", generation, String(invited.revision), ...target)
    const policy = join(state, "branch-reuse.json")
    writeFileSync(policy, JSON.stringify({ registration, activation, worker: pin, generation, revision, after: 0 }), {
      mode: 0o600,
    })

    const read = github
      ? githubPoll({ cwd, env, registration, activation, pull })
      : () => json("poll", registration)
    const poll = (subject, pending = () => {}) => {
      const admission = read(subject)
      const { run } = admission.receipt
      remember(run)
      pending(run)
      cli(["supervise", "--once"])
      const result = json("status", run)
      assert.equal(result.conclusion, "succeeded", JSON.stringify(result))
      assert.equal(result.parent, undefined)
      assert.equal(result.worker, pin)
      assert.equal(result.checkout.subject, subject)
      assert.equal(result.checkout.activation, activation)
      assert.deepEqual(result.checkout.pull_request, pull)
      assert.deepEqual(result.jobs.map((job) => job.id), ["core", "ui", "verify"])
      const verdict = json("verdict", registration, activation, subject)
      assert.equal(verdict.state, "succeeded")
      assert.equal(verdict.run, run)
      assert.deepEqual(read().receipt, admission.receipt)
      assert.deepEqual(native.byRun(run), [])
      return result
    }
    const fresh = (job) => {
      assert.ok(job.attempt)
      assert.equal(job.reused_attempt, undefined)
      assert.equal(job.lease.expired, false)
      assert.equal(admin("attempt", job.attempt).phase, "retired")
    }
    const parent = poll(first)
    assert.equal(parent.borrowed_from, undefined)
    parent.jobs.forEach(fresh)
    assert.equal(cli(["logs", parent.jobs[2].attempt]), "stable:one")

    const child = poll(commit("two"), (id) => {
      if (github) return
      const queued = json("status", id)
      assert.equal(queued.borrowed_from, parent.run)
      const refused = (corrupt = false) => {
        const assign = { kind: "assign", key: "try", run: id, job: "ui", revision: 1 }
        const answer = spawnSync(controller, ["stdio"], {
          cwd: state, env: verifier, input: JSON.stringify({ Commit: { 0: assign } }), encoding: "utf8",
        })
        if (answer.error) throw answer.error
        if (corrupt && answer.status === 1) {
          assert.match(answer.stderr, /Database error: Error.Decode/)
          assert.equal(answer.stdout, "")
          return
        }
        assert.equal(answer.status, 0, answer.stderr)
        assert.equal(JSON.parse(answer.stdout), "Conflict")
      }
      const blocked = () => {
        refused()
        assert.equal(json("status", id).jobs[1].state, "imports_blocked")
        assert.equal(json("queue").ready.find((row) => row.run === id).state, "imports_blocked")
      }
      const grant = readFileSync(policy)
      try {
        rmSync(policy)
        blocked()
        writeFileSync(policy, JSON.stringify({ ...JSON.parse(grant), revision: revision + 1 }), { mode: 0o600 })
        blocked()
      } finally { writeFileSync(policy, grant, { mode: 0o600 }) }
      for (const name of [parent.source, queued.source, join("artifacts", parent.jobs[0].artifact.digest)]) {
        const path = join(state, "objects", name)
        const bytes = readFileSync(path)
        try {
          writeFileSync(path, "bad")
          refused(name === parent.source || name === queued.source)
        } finally { writeFileSync(path, bytes) }
      }
      assert.deepEqual(json("status", id), queued)
    })
    assert.equal(child.borrowed_from, parent.run)
    assert.notEqual(child.source, parent.source)
    const [core, ui, verify] = child.jobs
    assert.equal(core.attempt, null)
    assert.equal(core.reused_attempt, parent.jobs[0].attempt)
    assert.deepEqual(core.artifact, parent.jobs[0].artifact)
    fresh(ui)
    fresh(verify)
    assert.ok(verify.lease.renewals >= 2)
    assert.notEqual(ui.artifact.digest, parent.jobs[1].artifact.digest)
    assert.equal(cli(["logs", verify.attempt]), "stable:two")
    assert.deepEqual(json("status", parent.run), parent)

    // The newer child is not an eligible source, even for its fresh jobs.
    const later = poll(commit("later"))
    assert.equal(later.borrowed_from, parent.run)
    assert.equal(later.jobs[0].reused_attempt, parent.jobs[0].attempt)

    borrowed.push(child, later)

    // Removing the opt-in must not change an existing receipt or authorize new reuse.
    rmSync(policy)
    assert.equal(read().receipt.run, later.run)
    const disabled = poll(commit("three"))
    assert.equal(disabled.borrowed_from, undefined)
    disabled.jobs.forEach(fresh)
    assert.equal(cli(["logs", disabled.jobs[2].attempt]), "stable:three")
    return { revision, base: disabled.checkout.subject }
  }
}
