import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { get } from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import * as native from "./native.mjs"
import { newPublicKey } from "./login-keys.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
for (const mib of process.argv[2] === "--bulk" ? [32] : [1, 8, 32]) await exercise(mib)

async function exercise(mib) {
  const large = mib > 1
  const profile = mib === 32 ? "bulk-build" : large ? "large-build" : "build"
  const cwd = mkdtempSync(join(tmpdir(), "danube-build-artifacts-"))
  const state = join(cwd, "state")
  const env = {
    HOME: cwd,
    PATH: "/usr/bin",
    TMPDIR: cwd,
    DANUBE_BACKEND: root,
    DANUBE_STATE: state,
    DANUBE_EVALUATOR: join(root, "danube-evaluate"),
    DANUBE_LOCAL_BUDGET: profile,
  }
  for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
    assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
    env[name] = process.env[name]
  }
  const call = (args, code = 0) => {
    const p = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: 120000 })
    if (p.error) throw p.error
    assert.equal(p.status, code, p.stderr)
    return code ? p.stderr : p.stdout
  }
  const status = (id) => JSON.parse(call(["status", id]))
  const runs = []
  function history(run) {
    const events = []
    let before
    do {
      const page = JSON.parse(call(["access", "history", run, ...(before ? [String(before)] : [])]))
      if (page.before) assert.ok(page.before < (before ?? Infinity))
      events.push(...page.events)
      before = page.before
    } while (before)
    return events
  }
  function signedRead(port, run, attempt, digest, bytes) {
    const key = join(cwd, "reader-key")
    const member = { id: "fetcher", kind: "service", key: newPublicKey(key), active: true }
    const rule = {
      id: "download",
      subject: { kind: "member", id: member.id },
      resource: { kind: "run", run },
      job: "build",
      client: "reader",
      seconds: 60,
      artifact: { attempt, digest },
    }
    const roster = join(cwd, "roster.json")
    writeFileSync(
      roster,
      JSON.stringify({ observed: new Date().toISOString(), members: [member], observers: [rule] }),
    )
    const install = ["roster", "set", "new", roster]
    const { revision } = JSON.parse(
      call([...install, "--expect", JSON.parse(call([...install, "--plan"])).digest]),
    )
    const dir = mkdtempSync(join(cwd, "download-"))
    const client = {
      cwd,
      env: { PATH: "/usr/bin", HOME: "/nonexistent", DANUBE_PORT: "auto", DANUBE_STATE: "/nonexistent" },
      timeout: 30000,
      maxBuffer: bytes.length + 1024,
    }
    const issue = () => {
      const raw = call([
        "access",
        "invite",
        member.id,
        revision,
        "reader",
        run,
        "build",
        "60",
        "--artifact",
        attempt,
        digest,
      ])
      const { permission, purpose } = JSON.parse(raw)
      const file = join(cwd, permission.id)
      writeFileSync(file, raw)
      execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", purpose, "-f", key, file])
      const input = execFileSync(bin, ["access", "claim", port, file, `${file}.sig`], client)
      return {
        id: permission.id,
        read: () =>
          spawnSync(bin, ["access", "read", port, file, "artifact", "--resume", dir], { ...client, input }),
      }
    }
    const read = (grant, expected) => {
      const reply = grant.read()
      assert.equal(reply.status, 0, String(reply.stderr))
      assert.deepEqual(reply.stdout, bytes)
      assert.deepEqual(readdirSync(dir), [])
      const events = history(run)
      assert.equal(
        events.filter((e) => e.permission.id === grant.id && e.action === "artifact").length,
        expected,
      )
    }
    const first = issue()
    const start = performance.now()
    read(first, mib + 3)
    const elapsed = Math.round(performance.now() - start)
    const id = createHash("sha256")
      .update(`danube-partial-v1:${run}:build:${attempt}:${digest}`)
      .digest("hex")
    const prefix = bytes.subarray(0, 1048576)
    const path = join(dir, `${id}.part`)
    writeFileSync(path, prefix)
    call(["access", "revoke", first.id])
    const denied = first.read()
    assert.equal(denied.status, 2)
    assert.equal(denied.stdout.length, 0)
    assert.match(String(denied.stderr), /401/)
    assert.deepEqual(readFileSync(path), prefix)
    read(issue(), mib - 1)
    console.log(
      JSON.stringify({
        exercise: "large-download",
        bytes: bytes.length,
        elapsed_ms: elapsed,
        full_reads: mib + 3,
        resumed_reads: mib - 1,
      }),
    )
  }
  async function download(run, attempt, digest, bytes) {
    const server = spawn(controller, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
    try {
      const [base] = await once(createInterface({ input: server.stdout }), "line", {
        signal: AbortSignal.timeout(5000),
      })
      env.DANUBE_PORT = "auto"
      const grant = JSON.parse(
        call(["access", "issue", "reader", run, "build", "60", "--artifact", attempt, digest]),
      )
      const reply = await fetch(`${base}/job/artifact/${attempt}`, {
        headers: { authorization: `Bearer ${grant.secret}` },
        signal: AbortSignal.timeout(10000),
      })
      assert.equal(reply.status, 200)
      assert.deepEqual(Buffer.from(await reply.arrayBuffer()), bytes)
      const tag = `"${digest}"`
      assert.equal(reply.headers.get("etag"), tag)
      assert.equal(reply.headers.get("accept-ranges"), "bytes")
      const partial = async (range, condition = tag, id = attempt, secret = grant.secret) => {
        const result = await fetch(`${base}/job/artifact/${id}`, {
          headers: { authorization: `Bearer ${secret}`, range, "if-range": condition },
          signal: AbortSignal.timeout(10000),
        })
        assert.equal(result.headers.get("cache-control"), "no-store")
        return {
          code: result.status,
          headers: result.headers,
          data: Buffer.from(await result.arrayBuffer()),
        }
      }
      assert.equal((await partial("bytes=-1", tag, "unrelated")).code, 404)
      for (const headers of [
        { Range: ["bytes=0-9", "bytes=1-2"] },
        { Range: ["", "bytes=1-2"] },
        { Range: "bytes=-1", "If-Range": [tag, tag] },
        { Range: "bytes=-1", Authorization: [`Bearer ${grant.secret}`, `Bearer ${grant.secret}`] },
      ]) {
        const req = get(`${base}/job/artifact/${attempt}`, {
          headers: { Authorization: `Bearer ${grant.secret}`, ...headers },
          signal: AbortSignal.timeout(10000),
        })
        const [response] = await once(req, "response")
        response.resume()
        assert.equal(response.statusCode, 400)
      }
      for (const [range, start, end] of [
        ["bytes=0-262143", 0, 262144],
        ["bytes=262143-262145", 262143, 262146],
        ["bytes=262144-262144", 262144, 262145],
        ["bytes=262145-524289", 262145, 524290],
        ["bytes=262144-524287", 262144, 524288],
        ["bytes=524288-", 524288, bytes.length],
        ["bytes=-17", bytes.length - 17, bytes.length],
      ]) {
        const chunk = await partial(range)
        assert.equal(chunk.code, 206)
        assert.equal(chunk.headers.get("etag"), tag)
        assert.equal(chunk.headers.get("content-range"), `bytes ${start}-${end - 1}/${bytes.length}`)
        assert.equal(
          chunk.headers.get("danube-prefix-sha256"),
          createHash("sha256").update(bytes.subarray(0, end)).digest("hex"),
        )
        assert.deepEqual(chunk.data, bytes.subarray(start, end))
      }
      const outside = await partial(`bytes=${bytes.length}-`)
      assert.equal(outside.code, 416)
      assert.equal(outside.headers.get("content-range"), `bytes */${bytes.length}`)
      const changed = await partial("bytes=262144-", `"${"a".repeat(64)}"`)
      assert.equal(changed.code, 200)
      assert.deepEqual(changed.data, bytes)
      const file = join(state, "objects/artifacts", digest)
      const refuse = async (range) => {
        const reply = await partial(range)
        assert.equal(reply.code, 503)
        assert.equal(reply.data.toString(), "Service Unavailable\n")
        assert.equal(reply.headers.get("content-range"), null)
        assert.equal(reply.headers.get("danube-prefix-sha256"), null)
      }
      const alias = join(cwd, "alias")
      linkSync(file, alias)
      await refuse("bytes=0-0")
      rmSync(alias)
      const broken = Buffer.from(bytes)
      broken[0] = 0
      writeFileSync(file, broken)
      await refuse("bytes=-1")
      await refuse(`bytes=${bytes.length}-`)
      broken[0] = bytes[0]
      broken[bytes.length - 1] = 0
      writeFileSync(file, broken)
      await refuse("bytes=0-0")
      writeFileSync(file, bytes.subarray(0, 262144))
      await refuse("bytes=0-0")
      writeFileSync(file, Buffer.concat([bytes, Buffer.from([1])]))
      await refuse("bytes=0-0")
      writeFileSync(file, bytes)
      call(["access", "revoke", grant.grants[0].id])
      assert.equal((await partial("bytes=262144-")).code, 401)
      const brief = JSON.parse(
        call(["access", "issue", "reader", run, "build", "1", "--artifact", attempt, digest]),
      )
      assert.equal((await partial("bytes=0-0", tag, attempt, brief.secret)).code, 206)
      await delay(1050)
      assert.equal((await partial("bytes=1-1", tag, attempt, brief.secret)).code, 401)
      const events = history(run)
      assert.equal(events.filter((e) => e.action === "artifact").length, 10)
      if (large) signedRead(new URL(base).port, run, attempt, digest, bytes)
    } finally {
      delete env.DANUBE_PORT
      if (server.exitCode === null && server.signalCode === null) {
        const closed = once(server, "exit")
        server.kill("SIGKILL")
        await closed
      }
    }
  }
  try {
    const bytes = Buffer.alloc(1048576 * mib)
    bytes[0] = 255
    bytes.set([42, 43, 44], 262143)
    bytes[bytes.length - 1] = 1
    const digest = createHash("sha256").update(bytes).digest("hex")
    const dir = join(cwd, "danube/pipelines")
    mkdirSync(dir, { recursive: true })
    const produce = String.raw`    let producer = ci.Task { id:"build",label:"Build",artifact:"data",reuse:ci.reusable(),
         script:r#"${large ? "sleep 1; " : ""}{ printf '\377'; head -c 262142 /dev/zero; printf '*+,'; head -c ${bytes.length - 262147} /dev/zero; printf '\001'; } > "$DANUBE_ARTIFACT""# }
    plan.stages.push(ci.Stage { label:"Build",tasks:[producer.clone()] })`
    const pipeline = (source, ref) => `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
${source}
    let task = ci.Task { id:"verify",label:"Verify",
        mounts:[ci.materialize(${ref},"dist/data.bin")],
        script:r#"test "$(sha256sum dist/data.bin | cut -d ' ' -f 1)" = "${digest}" || exit 1
            echo verified"# }
    plan.stages.push(ci.Stage { label:"Verify",tasks:[task] })
}`
    const entry = join(dir, "check.blood")
    writeFileSync(entry, pipeline(produce, "ci.artifact(producer)"))
    const { run } = JSON.parse(call(["check", "--enqueue"]))
    runs.push(run)
    const limits = JSON.parse(call(["doctor", "--worker"])).worker.local_limits
    assert.equal(limits.artifact_bytes, bytes.length)
    assert.equal(limits.scratch_mib, mib === 32 ? 128 : 64)
    if (large) {
      const child = spawn(bin, ["supervise", "--once"], { cwd, env, stdio: "inherit" })
      const exited = once(child, "exit")
      let prepared, id
      try {
        id = await native.wait(() => native.byRun(run).find(native.started))
        prepared = native.request(id)
        assert.equal(prepared.budget, profile.replace("-", "_"))
      } finally {
        child.kill("SIGKILL")
        await exited
      }
      await native.wait(() => native.state(id) === "exited")
      const exit = native.result(id)
      assert.deepEqual(exit.product, { digest, bytes: bytes.length })
      assert.equal(exit.execution, undefined)
      assert.equal(exit.stdout, `${digest}\n\n`)
      const path = join(env.DANUBE_NATIVE_DIR, "attempts", id, digest)
      assert.equal(statSync(path).mode & 0o777, 0o600)
      assert.deepEqual(readFileSync(path), bytes)
      const spare = `${path}-other`
      const destination = join(state, "objects/artifacts", digest)
      const refuse = () => {
        assert.match(call(["supervise", "--once"], 2), /Native product changed/)
        assert.equal(status(run).revision, 3)
        assert.deepEqual(native.byRun(run), [id])
        assert.equal(existsSync(destination), false)
      }
      renameSync(path, spare)
      refuse()
      linkSync(spare, path)
      refuse()
      rmSync(spare)
      const changed = Buffer.from(bytes)
      changed[changed.length - 1] ^= 1
      writeFileSync(path, changed)
      refuse()
      writeFileSync(path, bytes)
      const staging = join(state, "locks", `result-${prepared.assignment.attempt}`)
      writeFileSync(staging, "interrupted")
      // Collect with the recorded allowance. A fresh consumer requires an
      // explicit budget increase before its first assignment.
      env.DANUBE_LOCAL_BUDGET = mib === 32 ? "large-build" : "build"
      assert.match(call(["supervise", "--once"], 2), new RegExp(`DANUBE_LOCAL_BUDGET=${profile}`))
      const recovered = status(run)
      assert.equal(recovered.jobs[0].attempt, prepared.assignment.attempt)
      assert.deepEqual(recovered.jobs[0].artifact, { digest, bytes: bytes.length })
      assert.equal(recovered.revision, 4)
      assert.equal(existsSync(staging), false)
      assert.equal(existsSync(path), false)
      assert.deepEqual(readFileSync(destination), bytes)
      console.log(
        JSON.stringify({ exercise: "direct-result", run, bytes: bytes.length, stdout: exit.stdout.length }),
      )
      env.DANUBE_LOCAL_BUDGET = profile
    }
    call(["supervise", "--once"])
    const first = status(run)
    assert.equal(first.conclusion, "succeeded", JSON.stringify(first))
    assert.deepEqual(first.jobs[0].artifact, { digest, bytes: bytes.length })
    await download(run, first.jobs[0].attempt, digest, bytes)
    call(["artifact", run, "build", "--out", "data.bin", "--sha256", digest])
    assert.deepEqual(readFileSync(join(cwd, "data.bin")), bytes)
    assert.match(call(["pack", run, "build", digest, "image"], 2), /32768/)
    writeFileSync(entry, pipeline("", `ci.imported("source")`))
    const imported = JSON.parse(call(["check", "--import", "source", run, "build", digest, "--enqueue"])).run
    runs.push(imported)
    const file = join(state, "objects/artifacts", digest)
    writeFileSync(file, Buffer.alloc(bytes.length))
    assert.equal(status(imported).jobs[0].state, "imports_blocked")
    assert.match(call(["supervise", "--once"], 2), /imports unavailable/)
    assert.equal(status(imported).revision, 1)
    assert.deepEqual(native.byRun(imported), [])
    writeFileSync(file, bytes)
    delete env.DANUBE_LOCAL_BUDGET
    assert.match(call(["supervise", "--once"], 2), new RegExp(`DANUBE_LOCAL_BUDGET=${profile}`))
    assert.equal(status(imported).revision, 1)
    env.DANUBE_LOCAL_BUDGET = profile
    call(["supervise", "--once"])
    assert.equal(status(imported).conclusion, "succeeded")
    writeFileSync(
      entry,
      pipeline(
        produce.replace(String(bytes.length - 262147), String(bytes.length - 262146)),
        "ci.artifact(producer)",
      ),
    )
    assert.match(call(["check"], 1), new RegExp(`${bytes.length} bytes`))
    if (large) {
      // Service and test headers must survive capture, including a failed
      // required case with exit zero. Only accepted products reach custody.
      const raw = Buffer.alloc(1048577)
      const sha = createHash("sha256").update(raw).digest("hex")
      const object = join(state, "objects/artifacts", sha)
      let inode
      for (const result of ["failed", "passed", "passed"]) {
        writeFileSync(
          entry,
          `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"client",label:"Client",artifact:"data",testing:ci.json_tests(.Required),
        service:.Some(ci.Service { name:"fixture",command:"echo listening; sleep 20",ready:"true" }),
        script:r#"head -c 1048577 /dev/zero > "$DANUBE_ARTIFACT"
            echo '[{"name":"response","result":"${result}"}]' > "$DANUBE_REPORT"
            printf 'λ'"# }
    plan.stages.push(ci.Stage { label:"Test",tasks:[task] })
}`,
        )
        const check = JSON.parse(call(["check", "--enqueue"])).run
        runs.push(check)
        call(["supervise", "--once"])
        const [job] = status(check).jobs
        assert.equal(job.service.state, "ready")
        assert.equal(job.tests.cases[0].result, result)
        assert.equal(call(["logs", job.attempt]).trim(), "λ")
        assert.deepEqual(native.byRun(check), [])
        if (result === "failed") {
          assert.equal(job.outcome, "failed")
          assert.equal(job.artifact, undefined)
          assert.equal(existsSync(object), false)
        } else {
          assert.equal(job.outcome, "succeeded")
          assert.deepEqual(job.artifact, { digest: sha, bytes: raw.length })
          assert.deepEqual(readFileSync(object), raw)
          inode ??= statSync(object).ino
          assert.equal(statSync(object).ino, inode)
        }
      }
    }
    const archive = join(cwd, "backup")
    const manifest = execFileSync(controller, ["backup", archive], {
      cwd: state,
      env,
      encoding: "utf8",
    }).trim()
    const restored = join(cwd, "restored")
    mkdirSync(restored, { mode: 0o700 })
    execFileSync(controller, ["restore", archive, manifest], { cwd: restored, env })
    env.DANUBE_STATE = restored
    call(["artifact", run, "build", "--out", "restored.bin", "--sha256", digest])
    assert.deepEqual(readFileSync(join(cwd, "restored.bin")), bytes)
    console.log(
      `Passed: ${mib} MiB binary build, same-run consumption, import, scoped ranges, expiry, export, size refusal and restore`,
    )
  } finally {
    for (const id of runs) native.erase(...native.byRun(id))
    rmSync(cwd, { recursive: true, force: true })
  }
}
