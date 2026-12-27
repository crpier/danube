// Create a disposable controller with one real cooperative build. Only
// the bounded synthetic outputs may go over the guest channel.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { executable } from "./scratch.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const cwd = process.argv[2]
const state = join(cwd, "state")
mkdirSync(cwd, { mode: 0o700 })
mkdirSync(join(cwd, "danube/pipelines"), { recursive: true })
writeFileSync(
  join(cwd, "danube/pipelines/check.blood"),
  `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"build", label:"Binary fixture", artifact:"payload",
        script:r#"{ printf '\\000\\377\\n'; head -c 32765 /dev/zero; } > "$DANUBE_ARTIFACT""# }
    plan.stages.push(ci.Stage { label:"Build", tasks:[task] })
}`,
)
const env = {
  HOME: cwd,
  PATH: "/usr/bin",
  TMPDIR: cwd,
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const call = (exe, args) => execFileSync(exe, args, { cwd, env, encoding: "utf8", timeout: 60000 })
call("/usr/bin/git", ["init", "-q"])
call("/usr/bin/git", ["add", "."])
call("/usr/bin/git", [
  "-c",
  "user.name=Tests",
  "-c",
  "user.email=tests@example.test",
  "commit",
  "-qm",
  "Base",
])
const cli = (...args) => call(join(root, "danube"), args)
const { run } = JSON.parse(cli("check", "--enqueue"))
cli("supervise", "--once")
const { source, jobs, conclusion } = JSON.parse(cli("status", run))
assert.equal(conclusion, "succeeded", JSON.stringify(jobs))
const { attempt, artifact } = jobs[0]
const bytes = Buffer.alloc(32768)
bytes.set([0, 255, 10])
assert.deepEqual(artifact, {
  digest: createHash("sha256").update(bytes).digest("hex"),
  bytes: bytes.length,
})
const input = { alias: "probe", run, source, job: "build", attempt, slot: "payload", artifact }
writeFileSync(join(state, "fixture.json"), JSON.stringify(input))

if (process.argv[3] === "--scratch") {
  const app = executable(cwd)
  writeFileSync(join(cwd, "app.txt"), app.toString("base64"))
  writeFileSync(
    join(cwd, "danube/pipelines/binary.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"build", label:"Fixture", files:["app.txt"], artifact:"app",
        script:r#"base64 -d app.txt > "$DANUBE_ARTIFACT""# }
    plan.stages.push(ci.Stage { label:"Image", tasks:[task] })
}`,
  )
  const { run } = JSON.parse(cli("check", "--pipeline", "binary", "--input", "app.txt", "--enqueue"))
  cli("supervise", "--once")
  const digest = createHash("sha256").update(app).digest("hex")
  const packed = JSON.parse(cli("pack", run, "build", digest, "layout"))
  assert.deepEqual(JSON.parse(cli("verify-image", run, "build", digest, "layout")), packed)
  const { manifest, index, producer } = packed
  const fixture = { input: { ...producer, alias: "probe" }, scratch: { manifest, index } }
  writeFileSync(join(state, "scratch-fixture.json"), JSON.stringify(fixture))
  rmSync(join(cwd, "layout"), { recursive: true })
  rmSync(join(cwd, "app.txt"))
  console.log("Guest scratch fixture:", digest, manifest, index)
}
