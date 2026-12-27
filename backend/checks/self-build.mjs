// Compile actual backend binaries in Casket. Never execute the exported files.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
const bin = process.env.DANUBE_TEST_BUNDLE ?? root
const sources = "fd56ac30ddee5491b8f3624421d6c54a3b8f4971b13fcf101b070fa5fdcca4e8"
const names = ["danube", "danube-controller", "danube-evaluate", "danube-report"]
export const nativeImage = "f52240dfaea0eb16b3b4dbf5e254737b5c7680cd860bedaeeca0a689a0930e8b"

if (import.meta.main) {
  const targets = process.argv.length > 2 ? process.argv.slice(2) : names
  const home = mkdtempSync(join(tmpdir(), "danube-self-build-"))
  try {
    const env = {
      HOME: home,
      PATH: "/usr/bin",
      TMPDIR: home,
      GIT_CONFIG_NOSYSTEM: "1",
      DANUBE_BACKEND: bin,
      DANUBE_STATE: join(home, "state"),
      DANUBE_EVALUATOR: join(bin, "danube-evaluate"),
      DANUBE_LOCAL_BUDGET: "bulk-build",
      DANUBE_IMAGE: nativeImage,
    }
    for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
      assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
      env[name] = process.env[name]
    }
    selfBuild(home, env, targets)
  } finally {
    rmSync(home, { force: true, recursive: true })
  }
}

export function selfBuild(home, env, targets, remember) {
  assert.ok(targets.every((name) => names.includes(name)))
  assert.equal(env.DANUBE_IMAGE, nativeImage)
  function call(args, cwd = home, exe = "danube") {
    const p = spawnSync(join(bin, exe), args, { cwd, env, encoding: "utf8", timeout: 600000 })
    if (p.error) throw p.error
    assert.equal(p.status, 0, `${args.join(" ")}: ${p.stderr} ${p.stdout}`)
    return p
  }
  const linked = Boolean(env.DANUBE_LINK_DIR)
  const args = [
    "run",
    ...targets,
    "--pipeline",
    "build",
    "--project-inputs",
    sources,
    linked ? "--enqueue" : "--retain",
  ]
  const { stderr, stdout } = call(args, resolve(root, ".."))
  const id = linked ? JSON.parse(stdout).run : /^Run: ([0-9a-f-]+)/m.exec(stderr)[1]
  if (linked) {
    remember(id)
    call(["supervise", "--once"])
  }
  const run = JSON.parse(call(["status", id]).stdout)
  assert.equal(run.conclusion, "succeeded", JSON.stringify(run.jobs))
  assert.deepEqual(run.jobs.map((job) => job.id).sort(), targets.toSorted())
  const timings = JSON.parse(call(["timings", id]).stdout)
  for (const job of run.jobs) {
    if (linked) {
      assert.equal(job.lease.expired, false)
      assert.ok(job.lease.renewals > 0)
    }
    const { bytes, digest } = job.artifact
    const output = join(home, job.id)
    call(["artifact", id, job.id, "--out", job.id, "--sha256", digest])
    assert.equal(statSync(output).mode & 0o777, 0o600)
    const image = readFileSync(output)
    assert.equal(image.length, bytes)
    assert.equal(createHash("sha256").update(image).digest("hex"), digest)
    assert.equal(image.subarray(0, 6).toString("hex"), "7f454c460201")
    assert.equal(image.readUInt16LE(18), 62) // Linux x86-64
    const steps = timings.jobs.find((row) => row.job === job.id).steps
    const { native } = steps.find((step) => step.phase === "bound")
    assert.ok(native?.casket_us > 0)
    console.log({ id, job: job.id, bytes, digest, native, renewals: job.lease?.renewals })
  }
  call(["audit"], env.DANUBE_STATE, "danube-controller")
}
