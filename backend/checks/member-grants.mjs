import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { linkSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { newPublicKey } from "./login-keys.mjs"

export async function memberGrants({
  home,
  state,
  cwd,
  ctl,
  bin,
  env,
  original,
  large,
  linked,
  expired,
  hash,
}) {
  const server = spawn(ctl, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  const closed = once(server, "exit")
  try {
    const [base] = await once(createInterface({ input: server.stdout }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    const port = new URL(base).port
    const operator = { cwd, env: { ...env, DANUBE_PORT: "auto" }, timeout: 15000 }
    const reader = { cwd: home, env: { HOME: "/nonexistent", PATH: "/usr/bin" }, timeout: 15000 }
    const call = (args, code = 0, options = operator) => {
      const result = spawnSync(bin, args, options)
      assert.equal(result.status, code, `${args[0]} ${args[1]}: ${result.stderr}`)
      if (code === 2) assert.equal(result.stdout.length, 0)
      return result.stdout
    }
    const json = (...args) => JSON.parse(call(args))
    const get = async (attempt, secret, headers = {}, status = 200) => {
      const response = await fetch(`${base}/job/artifact/${attempt}`, {
        headers: { authorization: `Bearer ${secret}`, ...headers },
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(response.status, status)
      assert.equal(response.headers.get("cache-control"), "no-store")
      return { headers: response.headers, bytes: Buffer.from(await response.arrayBuffer()) }
    }
    const flat = original.jobs[0]
    const issue = (run, name, digest, job = flat) => [
      "access",
      "issue",
      "reader",
      run,
      "pack",
      "60",
      "--artifact",
      job.attempt,
      flat.artifact.digest,
      "--member",
      name,
      digest,
    ]
    for (const [name, content] of [
      ["version.txt", "1.0\n"],
      ["empty", ""],
    ]) {
      const { secret } = json(...issue(original.run, name, hash(content)))
      const reply = await get(flat.attempt, secret)
      assert.equal(reply.headers.get("etag"), `"${hash(content)}"`)
      assert.equal(reply.bytes.toString(), content)
      if (!content.length) {
        const empty = await get(flat.attempt, secret, { range: "bytes=0-" }, 416)
        assert.equal(empty.headers.get("content-range"), "bytes */0")
      }
    }
    call(issue(linked.run, "version.txt", hash("1.0\n")), 2)
    call(issue(expired.run, "version.txt", hash("1.0\n"), expired.jobs[0]), 2)
    call(issue(original.run, "version.txt", hash("")), 2)
    call(issue(original.run, "missing", hash("")), 2)
    call(issue(original.run, "empty/", hash("")), 2)
    call(issue(original.run, "../empty", hash("")), 2)
    const run = large.run
    const { attempt, artifact } = large.jobs[0]
    const data = Buffer.alloc(524289)
    data[0] = 255
    const member = { name: "data/pkg/app.bin", digest: hash(data) }
    const target = { attempt, digest: artifact.digest, member }
    const pin = ["--artifact", attempt, artifact.digest]
    const select = ["--member", member.name, member.digest]
    const rule = {
      id: "app",
      subject: { kind: "member", id: "client" },
      resource: { kind: "run", run },
      job: "pack",
      client: "reader",
      seconds: 60,
      artifact: target,
    }
    const key = join(home, "download-key")
    const account = { id: "client", key: newPublicKey(key), kind: "service", active: true }
    const roster = join(home, "download-roster.json")
    writeFileSync(
      roster,
      JSON.stringify({ observed: new Date().toISOString(), members: [account], observers: [rule] }),
    )
    const install = ["roster", "set", "new", roster]
    const { revision } = json(...install, "--expect", json(...install, "--plan").digest)
    const args = ["client", revision, "reader", run, "pack", "60", ...pin]
    const explain = (...flags) => ["access", "explain", ...args, ...flags]
    assert.equal(json(...explain(...select)).state, "allowed")
    for (const alternate of [[], ["--member", "data/blank", hash("")], ["--member", member.name, hash("")]]) {
      assert.equal(JSON.parse(call(explain(...alternate), 1)).state, "insufficient_scope")
      call(["access", "invite", ...args, ...alternate], 2)
    }
    const invite = () => {
      const packet = call(["access", "invite", ...args, ...select])
      const { purpose, permission } = JSON.parse(packet)
      assert.deepEqual(permission.scope.artifact, target)
      const path = join(home, permission.id)
      writeFileSync(path, packet)
      execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", purpose, "-f", key, path])
      return { path, claim: (code) => call(["access", "claim", port, path, `${path}.sig`], code, reader) }
    }
    const file = join(state, "objects/artifacts", artifact.digest)
    const archive = readFileSync(file)
    const broken = Buffer.from(archive)
    const sibling = broken.indexOf("echo ready\n")
    assert.ok(sibling > 0)
    broken[sibling] ^= 1
    const lost = invite()
    writeFileSync(file, broken)
    lost.claim(2)
    writeFileSync(file, archive)
    lost.claim(2)
    const { claim, path } = invite()
    const input = claim()
    const { secret, grants } = JSON.parse(input)
    const tag = `"${member.digest}"`
    // A real unrelated receipt, an expired one and a missing attempt
    // must produce the same refusal, even for an unsatisfiable range.
    const hidden = async (id, code) => {
      const { headers, bytes } = await get(id, secret, { range: "bytes=9999999-", "if-range": tag }, code)
      for (const header of [
        "content-range",
        "etag",
        "danube-prefix-sha256",
        "accept-ranges",
        "content-disposition",
      ]) {
        assert.equal(headers.get(header), null)
      }
      return { bytes, headers: Object.fromEntries([...headers].filter(([key]) => key !== "date")) }
    }
    const missing = await hidden("00000000-0000-4000-8000-000000000000", 404)
    for (const id of [flat.attempt, expired.jobs[0].attempt]) {
      assert.deepEqual(await hidden(id, 404), missing)
    }
    for (const headers of [
      {},
      { range: "bytes=0-1", "if-range": `"${artifact.digest}"` },
      { range: "bytes=0-1,4-5" },
    ]) {
      const reply = await get(attempt, secret, headers)
      assert.deepEqual(reply.bytes, data)
      assert.equal(reply.headers.get("etag"), tag)
    }
    const tail = await get(attempt, secret, { range: "bytes=-5", "if-range": tag }, 206)
    assert.deepEqual(tail.bytes, data.subarray(-5))
    assert.equal(tail.headers.get("content-range"), "bytes 524284-524288/524289")
    assert.equal(tail.headers.get("danube-prefix-sha256"), member.digest)
    const middle = await get(attempt, secret, { range: "bytes=262142-262145", "if-range": tag }, 206)
    assert.deepEqual(middle.bytes, data.subarray(262142, 262146))
    assert.equal(middle.headers.get("content-range"), "bytes 262142-262145/524289")
    assert.equal(middle.headers.get("danube-prefix-sha256"), hash(data.subarray(0, 262146)))
    const outside = await get(attempt, secret, { range: "bytes=524289-" }, 416)
    assert.equal(outside.headers.get("content-range"), "bytes */524289")
    const read = (...flags) => ["access", "read", port, path, "artifact", ...flags]
    const client = { ...reader, input }
    assert.deepEqual(call(read(), 0, client), data)
    const dir = join(home, "partial")
    mkdirSync(dir, { mode: 0o700 })
    assert.deepEqual(call(read("--resume", dir), 0, client), data)
    assert.deepEqual(readdirSync(dir), [])
    const prefix = data.subarray(0, 262144)
    const checkpoint = (name) =>
      hash(
        `danube-member-partial-v1:${run}:pack:${JSON.stringify({ ...target, member: { ...member, name } })}`,
      )
    for (const id of [
      hash(`danube-partial-v1:${run}:pack:${attempt}:${artifact.digest}`),
      checkpoint("data/pkg/copy.bin"),
    ]) {
      const wrong = join(dir, `${id}.part`)
      writeFileSync(wrong, prefix)
      call(read("--resume", dir), 2, client)
      assert.deepEqual(readFileSync(wrong), prefix)
      rmSync(wrong)
    }
    writeFileSync(join(dir, `${checkpoint(member.name)}.part`), prefix)
    assert.deepEqual(call(read("--resume", dir), 0, client), data)
    assert.deepEqual(readdirSync(dir), [])
    writeFileSync(file, broken)
    call(read(), 2, client)
    await get(attempt, secret, { range: "bytes=0-0" }, 503)
    writeFileSync(file, archive)
    const later = Buffer.from(archive)
    const version = later.indexOf("1.0\n")
    assert.ok(version > data.length)
    later[version] ^= 1
    try {
      writeFileSync(file, later)
      for (const range of ["bytes=0-0", "bytes=524289-"]) {
        const rejected = await get(attempt, secret, { range }, 503)
        assert.equal(rejected.bytes.toString(), "Service Unavailable\n")
        for (const header of ["content-range", "etag", "danube-prefix-sha256"]) {
          assert.equal(rejected.headers.get(header), null)
        }
      }
    } finally {
      writeFileSync(file, archive)
    }
    const alias = join(home, "linked-archive")
    linkSync(file, alias)
    try {
      await get(attempt, secret, { range: "bytes=0-0" }, 503)
    } finally {
      rmSync(alias)
    }
    json("access", "revoke", grants[0].id)
    await get(attempt, secret, {}, 401)
    assert.deepEqual(await hidden(attempt, 401), await hidden(flat.attempt, 401))
    const events = json("access", "history", run).events.filter((e) => e.permission.id === grants[0].id)
    assert.equal(events.filter((e) => e.action === "artifact").length, 11)
    for (const event of events) assert.deepEqual(event.permission.scope.artifact, target)
    console.log(JSON.stringify({ exercise: "member-grants", run, bytes: data.length, reads: 11 }))
  } finally {
    server.kill("SIGKILL")
    await closed
  }
}
