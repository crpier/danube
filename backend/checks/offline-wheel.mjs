import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Use an independently verified export from the preceding package run.
export function offlineWheel({ cwd, git, commit, call, member, previousRun, authorize, remember }) {
  const json = (...args) => JSON.parse(call(...args))
  const vendor = join(cwd, "vendor")
  const wheel = join(vendor, member.name)
  mkdirSync(vendor)
  renameSync(join(cwd, member.name), wheel)
  const bytes = readFileSync(wheel)
  assert.equal(bytes.length, member.bytes)
  assert.equal(createHash("sha256").update(bytes).digest("hex"), member.digest)
  assert.ok(bytes.includes(0))
  const lock = join(cwd, "requirements.txt")
  writeFileSync(lock, `river==0.1.0 --hash=sha256:${member.digest}\n`)
  // Cross the pipe buffer, retain an empty member, and test the raw per-file limit.
  writeFileSync(join(vendor, "empty"), "")
  const block = join(vendor, "bytes")
  writeFileSync(block, Buffer.alloc(256 * 1024, 255))
  git("add", "vendor", "requirements.txt")
  // Use a structurally valid wheel with the exact same name and version.
  const previous = json("artifact", previousRun, "build", "--list").find((m) => m.name === member.name)
  assert.notEqual(previous.digest, member.digest)
  call(
    "artifact",
    previousRun,
    "build",
    "--member",
    member.name,
    "--out",
    member.name,
    "--sha256",
    previous.digest,
  )
  const bad = readFileSync(join(cwd, member.name))
  rmSync(join(cwd, member.name))
  assert.equal(createHash("sha256").update(bad).digest("hex"), previous.digest)
  const pipeline = ["--pipeline", "offline"]
  const local = ["check", ...pipeline, "--input", "requirements.txt"]
  const binary = ["--binary-tree", "vendor"]
  if (!authorize) {
    const staged = json(...local, ...binary, "--staged", "--plan")
    assert.equal(staged.trees[0].binary, true)
    assert.equal(staged.trees[0].project, true)
    writeFileSync(wheel, bad)
    const working = json(...local, ...binary, "--changed", "--plan")
    assert.notEqual(working.source, staged.source)
    writeFileSync(wheel, bytes)
    assert.throws(
      () => call(...local, ...binary, "--changed", "--expect", working.source),
      /differs from preview/,
    )
    for (const grant of ["--tree", "--project-tree"]) {
      assert.throws(() => call(...local, grant, "vendor", "--plan"), /UTF-8|NUL|bounded file/)
    }
    writeFileSync(wheel, bad)
    assert.match(
      call(...local, ...binary, "--staged", "--expect", staged.source, "--retain"),
      /Hello from Danube!/,
    )
    writeFileSync(wheel, bytes)
  }
  git("commit", "-qm", "Pin a reviewed offline dependency")
  const base = ["activate", "offline", "--connection", "river", ...pipeline, "--fixed", "requirements.txt"]
  const fixed = json(...base, "--fixed-binary-tree", "vendor", "--plan").after
  assert.equal(fixed.files.find((f) => f.path === `vendor/${member.name}`).digest, member.digest)
  const moving = json(...base, ...binary, "--plan").after
  assert.deepEqual(moving.trees, [{ root: "vendor", paths: [], project: true, binary: true }])
  assert.notEqual(moving.activation, fixed.activation)
  const { activation } = json(...base, ...binary, "--expect", moving.activation)
  authorize?.(activation)
  const track = ["poll", "offline", "--track", activation]
  writeFileSync(wheel, bad)
  writeFileSync(lock, `river==0.1.0 --hash=sha256:${previous.digest}\n`)
  const broken = commit("Change wheel bytes and try to replace the fixed lock")
  const failed = json(...track)
  assert.equal(failed.event.subject, broken)
  remember?.(failed.run)
  call("supervise", "--once")
  const result = json("status", failed.run)
  assert.equal(result.conclusion, "failed", JSON.stringify(result))
  assert.match(call("logs", result.jobs[0].attempt), /hash mismatch|does not match|hashes/i)
  writeFileSync(wheel, bytes)
  rmSync(block)
  const restored = commit("Restore only the approved wheel")
  const { run, event } = json(...track)
  assert.equal(event.subject, restored)
  remember?.(run)
  rmSync(vendor, { recursive: true })
  rmSync(lock)
  call("supervise", "--once")
  const done = json("status", run)
  const attempt = done.jobs[0].attempt
  const logs = call("logs", attempt)
  assert.equal(done.conclusion, "succeeded", logs)
  assert.match(logs, /Hello from Danube!/)
  assert.deepEqual(json("tests", run, "install").current.attempts[0].cases, [
    { name: "installed", result: "passed" },
  ])
  console.log({ offline: run, rejected: failed.run, digest: member.digest })
  return { attempt, logs }
}
