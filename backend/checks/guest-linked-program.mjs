// Continue the restored-controller fixture after the original worker has
// been reapproved. A publisher must opt in to this exact build authority.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { executable } from "./scratch.mjs"

export async function linkedProgram({
  root,
  home,
  cwd,
  state,
  worker,
  env,
  pin,
  publisher,
  generation,
  call,
  cli,
  json,
  guest,
  linked,
  reserve,
  at,
  write,
  enroll,
}) {
  const native = { ...env, DANUBE_NATIVE_DIR: process.env.DANUBE_NATIVE_DIR }
  const programPath = join(home, "linked-program.json")
  const source = join(home, "linked-bundle")
  const grant = join(state, "guest-scratch.json")
  const pipeline = join(cwd, "danube/pipelines/check.blood")
  const script = (task) =>
    writeFileSync(
      pipeline,
      `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ${task}
    plan.stages.push(ci.Stage { label:"Image", tasks:[task] })
}`,
    )
  const app = executable(cwd, "checked")
  const digest = createHash("sha256").update(app).digest("hex")
  writeFileSync(join(cwd, "app.txt"), app.toString("base64"))
  script(`ci.Task { id:"build", label:"Fixture", files:["app.txt"], artifact:"app",
    script:r#"base64 -d app.txt > "$DANUBE_ARTIFACT""# }`)
  const build = JSON.parse(linked("check", "--input", "app.txt", "--enqueue")).run
  linked("supervise", "--once")
  const result = json("status", build)
  assert.equal(result.conclusion, "succeeded")
  const { attempt, artifact } = result.jobs[0]
  assert.equal(artifact.digest, digest)
  const spec = [build, "build", digest, "layout"]
  const packed = JSON.parse(call(join(root, "danube"), ["pack", ...spec], undefined, cwd, native))
  const image = { manifest: packed.manifest, index: packed.index }
  const flags = ["--from-link", pin]
  const verify = (...args) => json("verify-image", ...spec, "--guest-line", "checked", ...args)
  assert.throws(() => verify(), /--from-link/)
  assert.throws(() => verify("--from-link", "e".repeat(64)), /linked producer/)
  const db = new DatabaseSync(join(state, "danube.db"))
  const proof = db.prepare("SELECT proof FROM reservations WHERE attempt=?").get(attempt).proof
  const change = db.prepare("UPDATE reservations SET proof=? WHERE attempt=?")
  try {
    change.run(readFileSync(join(state, "guest-profile.json.sig"), "utf8"), attempt)
    assert.throws(() => verify(...flags), /producer evidence/)
  } finally {
    change.run(proof, attempt)
    db.close()
  }
  const program = verify(...flags)
  assert.deepEqual(program, { artifact, image, line: "checked", builder: { generation, pin, approval: 6 } })
  const server = spawn(join(root, "danube-controller"), ["serve"], {
    cwd: state,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  })
  const stopped = once(server, "exit")
  try {
    const [base] = await once(createInterface({ input: server.stdout }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    const access = JSON.parse(readFileSync(join(state, ".connection.json")))
    const q = { builder: program.builder, input: { ...packed.producer, alias: "probe" } }
    const request = (body, token = access.worker) =>
      fetch(`${base}/workers/guest-build`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    assert.equal((await request(q, access.viewer)).status, 401)
    assert.equal((await request({ ...q, input: packed.producer })).status, 400)
    assert.equal((await request({ ...q, builder: { ...q.builder, approval: 2 } })).status, 409)
    assert.equal(
      (await request({ ...q, builder: { ...q.builder, generation: "0".repeat(64) } })).status,
      409,
    )
    const response = await request(q)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("cache-control"), "no-store")
    assert.deepEqual(await response.json(), q)
    assert.deepEqual(
      JSON.parse(
        call(
          join(root, "danube"),
          ["verify-image", ...spec, "--guest-line", "checked", ...flags],
          undefined,
          cwd,
          { ...env, DANUBE_PORT: "auto" },
        ),
      ),
      program,
    )
  } finally {
    server.kill("SIGKILL")
    await stopped
  }
  write(programPath, program)
  call("/usr/bin/bash", [join(root, "native/guest.sh")], undefined, cwd, {
    ...native,
    OUT: source,
    GUEST_PROGRAM: programPath,
  })
  const manifest = cli("guest", "manifest", source, "2", at(-60), at(3600), "--program", programPath)
  const signature = call(
    "/usr/bin/ssh-keygen",
    ["-q", "-Y", "sign", "-n", "danube-guest-bundle-v1", "-f", publisher],
    manifest,
  )
  for (const file of [join(source, "manifest.json"), join(state, "guest-profile.json")]) {
    writeFileSync(file, manifest)
    writeFileSync(file + ".sig", signature)
  }
  guest("install", worker, "1", source)
  const propose = (...args) => guest("propose", worker, "2", "--scratch", ...spec, ...args)
  assert.throws(() => propose(), /direct local/)
  const id = propose(...flags)
  assert.deepEqual(id.linked_source, { pin, approval: 6 })
  assert.throws(() => guest("propose", worker, "2", "--input", ...spec.slice(0, 3), ...flags), /Usage/)
  for (const change of [
    { linked_source: undefined },
    { linked_source: { pin, approval: 2 } },
    { line: "other" },
  ]) {
    const altered = { ...id, ...change }
    write(grant, altered)
    assert.equal(reserve(altered), "Conflict")
    assert.throws(() => guest("probe", worker, "2", "--scratch", grant), /differs from signed program/)
  }
  write(grant, id)
  const qualified = guest("probe", worker, "2", "--scratch", grant)
  assert.ok(qualified.accepted && qualified.retired)
  const route = guest("allow", id.domain, generation, "7")
  assert.deepEqual(route.guest.program, program)
  assert.deepEqual(route.guest.linked_source, id.linked_source)
  script(
    `ci.scratch_check("smoke","Remote executable",ci.imported("probe"),"${image.manifest}","${image.index}")`,
  )
  const enqueue = () => json("check", "--scratch", "probe", ...spec, "--guest", route.pin, "--enqueue").run
  const job = enqueue()
  const pending = enqueue()
  const packet = guest("batch", "60", "--ready", route.pin, "1")
  assert.equal(packet.grants[0].work.run, job)
  assert.deepEqual(packet.grants[0].linked_source, id.linked_source)
  for (const dir of [state, worker]) write(join(dir, "guest-batch.json"), packet)
  rmSync(pipeline)
  rmSync(join(cwd, "app.txt"))
  const [observed] = guest("supervise", worker, "2")
  assert.ok(observed.accepted && observed.retired)
  assert.equal(cli("logs", observed.attempt), "checked\n")
  assert.equal(json("status", job).conclusion, "succeeded")
  const pendingGrant = guest("grant", pending)
  write(join(state, "guest-job.json"), pendingGrant)
  json("workers", "withdraw", generation, "8", pin)
  enroll(9)
  assert.throws(() => verify(...flags), /producer evidence/)
  assert.throws(() => propose(...flags), /differs from the signed guest profile/)
  const changed = { ...id, domain: randomUUID(), linked_source: { pin, approval: 11 } }
  write(grant, changed)
  assert.equal(reserve(changed), "Conflict")
  assert.equal(reserve(pendingGrant), "Conflict")
  assert.equal(json("status", pending).jobs[0].state, "imports_blocked")
  cli("cancel", pending)
  console.log(
    "Passed: publisher-bound outbound builder, scratch qualification, disposable batch and withdrawal",
  )
}
