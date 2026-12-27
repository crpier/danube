import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const staticImage = "b6d9ef4f73f5e068a9c8de7eae506df1a258a3b2788754e314b0408d7add4ccc"

// Use only the selected kit for the packaged case. On a worker-initiated
// link, the driver has its own local bpack and never runs the executable.
export function staticApp(home, source, env, builder, remember = () => {}) {
  const cwd = join(home, "stock")
  cpSync(source, cwd, { recursive: true })
  const bin = join(env.DANUBE_BACKEND, "danube")
  const command = (exe, args, extra = {}) =>
    execFileSync(exe, args, { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 150000 })
  const git = (...args) =>
    command("git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args]).trim()
  const call = (...args) => command(bin, args)
  const json = (...args) => JSON.parse(call(...args))
  const complete = (run) => {
    remember(run)
    call("supervise", "--once")
    const result = json("status", run)
    assert.equal(result.conclusion, "succeeded", JSON.stringify(result))
    assert.equal(result.jobs.length, 1)
    const job = result.jobs[0]
    if (env.DANUBE_LINK_DIR) assert.equal(job.lease.expired, false)
    return job
  }
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-qm", "Stock application")
  const repo = ["connect", "--repository", "stock", "main"]
  json(...repo, "--expect", json(...repo, "--plan").id)
  const enable = ["activate", "stock", "--connection", "stock", "--fixed", "app/package.blood", "--input", "app/main.blood"]
  const plan = json(...enable, "--plan").after
  assert.equal(plan.image, staticImage)
  const { activation } = json(...enable, "--expect", plan.activation)
  writeFileSync(join(cwd, "danube/pipelines/check.blood"), "invalid branch definition")
  writeFileSync(join(cwd, "app/package.blood"), "invalid branch manifest")
  git("commit", "-qam", "Branch files cannot replace fixed inputs")
  const { run, event } = json("poll", "stock", "--track", activation)
  assert.equal(event.subject, git("rev-parse", "HEAD"))
  const build = complete(run)
  assert.equal(build.id, "stock")
  const { digest, bytes } = build.artifact
  assert.ok(bytes > 1024 * 1024 && bytes <= 32 * 1024 * 1024)
  const spec = [run, "stock", digest]
  const selected = json("candidate", "create", "--import", "stock", ...spec)
  const statement = json("provenance", "statement", selected.candidate, "stock")
  assert.equal(statement.subject[0].digest.sha256, digest)
  const deps = statement.predicate.buildDefinition.resolvedDependencies
  for (const [kind, name] of [["input", "app/main.blood"], ["fixed", "app/package.blood"]]) {
    const sha = createHash("sha256").update(readFileSync(join(source, name))).digest("hex")
    assert.equal(deps.find((d) => d.name === `${kind}/${name}`).digest.sha256, sha)
  }
  const packed = JSON.parse(command(bin, ["pack", ...spec, "image"], { DANUBE_NATIVE_DIR: builder }))
  assert.deepEqual(json("verify-image", ...spec, "image"), packed)
  const check = ["smoke", "stock", ...spec, "image"]
  const preview = json(...check, "--plan")
  assert.deepEqual(preview.imports, selected.components)
  assert.deepEqual(preview.images, [{ manifest: packed.manifest, index: packed.index }])
  const smoke = json(...check, "--expect", preview.source, "--enqueue").run
  rmSync(join(cwd, "image"), { recursive: true })
  const probe = complete(smoke)
  assert.equal(probe.id, "probe")
  const logs = call("logs", probe.attempt)
  assert.equal(logs.trim(), "Available: 19")
  const expected = createHash("sha256").update("Available: 19\n").digest("hex")
  const proof = json("candidate", "smoke", selected.candidate, smoke, "probe", "--expect-stdout", expected)
  assert.equal(proof.stdout_sha256, expected)
  assert.equal(proof.attempt, probe.attempt)
  assert.deepEqual(proof.image, preview.images[0])
  console.log({ run, smoke, digest, bytes, manifest: packed.manifest, candidate: selected.candidate })
  rmSync(cwd, { recursive: true })
  return { attempt: probe.attempt, logs, build: build.attempt }
}
