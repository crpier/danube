// Simulated controller responses exercise the standalone client. All
// identities and claims here are synthetic and accepted only by this stub.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import {
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-grant-"))
const file = join(home, "invite.json")
const sha = (data) => createHash("sha256").update(data).digest("hex")
const mib = 1048576
const size = 32
const data = Buffer.alloc(size * mib, 0xff)
const tail = data.length - mib
for (let i = 0; i < data.length; i += 262144) data[i] = i / 262144
data[1] = 0
const challenge = sha("challenge")
const permission = {
  id: sha(`danube-invitation-v1:${challenge}`),
  scope: {
    client: "reader",
    run: "one",
    job: "verify",
    seconds: 60,
    logs: true,
    tests: true,
    artifact: { attempt: "last", digest: sha(data) },
    diagnosis: true,
  },
  expires: "2030-01-01T00:00:00Z",
  recipient: { member: "reader", kind: "person", roster: sha("roster") },
  rule: "verify",
  pending: false,
}
const receipt = { grants: [permission], secret: sha("example") }
const grant = sha(`danube-job-grant-v1:${JSON.stringify(permission)}`)
const block = 262144
const starts = []
let reply
const service = createServer((req, res) => {
  assert.equal(req.headers["danube-grant"], grant)
  assert.equal(req.headers.authorization, `Bearer ${receipt.secret}`)
  assert.equal(req.url, `/dev/job${reply.path}`)
  req.resume()
  if (reply.header) res.setHeader("Danube-Grant", reply.header)
  if (typeof reply.body === "function") {
    const tag = `"${permission.scope.artifact.digest}"`
    assert.equal(req.headers["if-range"], tag)
    const start = Number(/^bytes=(\d+)-/.exec(req.headers.range)[1])
    const end = start + (start < mib ? block : mib)
    assert.equal(req.headers.range, `bytes=${start}-${end - 1}`)
    starts.push(start)
    res.statusCode = 206
    res.setHeader("Content-Type", "application/octet-stream")
    res.setHeader("ETag", tag)
    res.setHeader("Content-Range", `bytes ${start}-${end - 1}/${data.length}`)
    res.setHeader("Danube-Prefix-SHA256", sha(data.subarray(0, end)))
    return reply.body(res, start, data.subarray(start, end))
  }
  res.setHeader("Content-Type", Buffer.isBuffer(reply.body) ? "application/octet-stream" : "application/json")
  res.end(Buffer.isBuffer(reply.body) ? reply.body : JSON.stringify(reply.body))
})
try {
  service.listen(0, "127.0.0.1")
  await once(service, "listening")
  const { port } = service.address()
  const invitation = {
    purpose: "danube-observation-v1",
    port,
    permission: { ...permission, pending: true },
    challenge,
  }
  writeFileSync(file, JSON.stringify(invitation) + "\n")
  async function check(args, path, body, error, header = grant) {
    reply = { path, body, header }
    const child = spawn(join(root, "danube"), ["access", "read", String(port), file, ...args], {
      cwd: home,
      env: { HOME: "/nonexistent", DANUBE_PORT: "auto", DANUBE_STATE: "/nonexistent" },
      timeout: 10000,
    })
    const out = [],
      err = []
    reply.child = child
    child.stdout.on("data", (chunk) => out.push(chunk))
    child.stderr.on("data", (chunk) => err.push(chunk))
    child.stdin.end(JSON.stringify(receipt))
    const [code, signal] = await once(child, "close")
    const message = Buffer.concat(err).toString()
    if (error === "SIGKILL") {
      assert.equal(signal, error)
      assert.equal(out.length, 0)
      return
    }
    assert.equal(code, error ? 2 : 0, message)
    if (error) {
      assert.equal(out.length, 0)
      assert.match(message, error)
      assert.ok(!message.includes(receipt.secret))
    } else assert.deepEqual(Buffer.concat(out), data)
  }
  const job = { run: "one", job: "verify", state: "queued", attempt: null, previous: null, outcome: null }
  for (const header of [null, sha("other"), [grant, grant]]) {
    await check(["status"], "", job, /grant/, header)
  }
  await check(["status"], "", { ...job, run: "two" }, /status/)
  await check(["status"], "", { ...job, outcome: "succeeded" }, /status/)
  const failed = { ...job, state: "finished", attempt: "last", outcome: "failed" }
  const row = {
    attempt: "last",
    reason: "nonzero_exit",
    exit_code: 4,
    failed_cases: [],
    lines: { stdout: 0, stderr: 1 },
  }
  const inspect = (status, attempts, extra = {}) =>
    check(["diagnose"], "/diagnosis", { status, attempts, ...extra }, /diagnosis/)
  await inspect(failed, [row], { actions: ["retry"] })
  await inspect({ ...failed, job: "other" }, [row])
  await inspect(failed, [{ ...row, attempt: "other" }])
  await inspect(failed, [{ ...row, reason: "untrusted reason" }])
  await inspect(failed, [{ ...row, exit_code: 0 }])
  await inspect(failed, [{ ...row, reason: "out_of_memory", memory: "no_kill" }])
  await inspect(failed, [{ ...row, reason: "lease_expired" }])
  await inspect(failed, [{ ...row, reason: "service_failed", service: "ready" }])
  await inspect(failed, [
    { ...row, reason: "required_tests", exit_code: 0, role: "diagnostic", coverage: "invalid" },
  ])
  await inspect(failed, [{ ...row, reason: undefined }])
  await inspect({ ...failed, outcome: "succeeded" }, [{ ...row, reason: undefined }])
  await inspect(failed, [{ ...row, log_record: "stderr-2", lines: { stdout: 0, stderr: 1 } }])
  await inspect(failed, [{ ...row, coverage: "complete", role: "required", failed_cases: ["case-other-1"] }])
  await inspect(failed, [
    { ...row, coverage: "complete", role: "required", failed_cases: ["case-last-2", "case-last-1"] },
  ])
  await check(
    ["tests", "last"],
    "/tests/last",
    {
      policy: { format: "junit", role: "required", inventory: ["mandatory"] },
      coverage: "complete",
      cases: [{ name: "other", result: "passed" }],
    },
    /coverage/,
  )
  await check(["search", "error"], "/search", { run: "two", hits: [], after: null }, /search/)
  await check(["artifact"], "/artifact/last", data.subarray(1), /differs/)
  await check(["artifact"], "/artifact/last", data)
  const dir = mkdtempSync(join(home, "staging-"))
  const resume = (body, error) => check(["artifact", "--resume", dir], "/artifact/last", body, error)
  await resume((res, start, chunk) => {
    if (start === block) {
      res.setHeader("Content-Length", chunk.length)
      res.write(chunk.subarray(0, 4096), () => res.destroy())
      return
    }
    res.end(chunk)
  }, /interrupted/)
  assert.deepEqual(starts.splice(0), [0, block])
  const [name] = readdirSync(dir)
  assert.match(name, /^[a-f0-9]{64}\.part$/)
  const partial = join(dir, name)
  assert.deepEqual(readFileSync(partial), data.subarray(0, block))
  const correct = (res, _, chunk) => res.end(chunk)
  await resume((res) => {
    res.statusCode = 401
    res.end()
  }, /401/)
  for (const [field, value] of [
    ["Content-Range", `bytes 0-${block - 1}/${data.length}`],
    ["Content-Range", Array(2).fill(`bytes ${block}-${2 * block - 1}/${data.length}`)],
    ["Danube-Grant", [grant, grant]],
    ["Content-Range", `bytes ${block}-${2 * block - 1}/33554433`],
    ["ETag", `"${sha("wrong")}"`],
    ["Danube-Grant", sha("other")],
    ["Danube-Prefix-SHA256", sha("wrong")],
  ]) {
    await resume((res, _, chunk) => {
      res.setHeader(field, value)
      res.end(chunk)
    }, /range|response|prefix/)
    assert.deepEqual(readFileSync(partial), data.subarray(0, block))
  }
  writeFileSync(partial, Buffer.alloc(block))
  await resume(correct, /prefix/)
  rmSync(partial)
  symlinkSync(file, partial)
  const count = starts.length
  await resume(correct, /partial download/)
  assert.equal(starts.length, count)
  rmSync(partial)
  writeFileSync(partial, data.subarray(0, block))
  const firstInode = statSync(partial).ino
  starts.length = 0
  await resume((res, start, chunk) => {
    if (start === tail) {
      assert.ok(reply.child.kill("SIGKILL"))
      return
    }
    res.end(chunk)
  }, "SIGKILL")
  const offsets = [
    0,
    block,
    2 * block,
    3 * block,
    ...Array.from({ length: size - 1 }, (_, i) => (i + 1) * mib),
  ]
  assert.deepEqual(starts.splice(0), offsets.slice(1))
  assert.equal(statSync(partial).ino, firstInode)
  const paths = offsets.slice(0, -1).map((start) => (start ? `${partial}-${start}` : partial))
  assert.equal(readdirSync(dir).length, paths.length)
  const saved = paths.map((path, i) => {
    const bytes = readFileSync(path)
    assert.deepEqual(bytes, data.subarray(offsets[i], offsets[i + 1]))
    return bytes
  })
  assert.equal(Buffer.concat(saved).length, tail)
  // Unexpected files, links, missing ranges and short checkpoints fail
  // locally. Corruption of equal length fails on the cumulative checksum.
  const middle = paths[5]
  const outside = join(home, "outside")
  linkSync(middle, outside)
  await resume(correct, /Unsafe partial download/)
  rmSync(outside)
  renameSync(middle, outside)
  await resume(correct, /matching partial download/)
  symlinkSync(outside, middle)
  await resume(correct, /Unsafe partial download/)
  rmSync(middle)
  renameSync(outside, middle)
  writeFileSync(middle, saved[5].subarray(1))
  await resume(correct, /partial download length/)
  writeFileSync(middle, saved[5])
  writeFileSync(join(dir, "extra"), "")
  await resume(correct, /partial download entries/)
  rmSync(join(dir, "extra"))
  assert.deepEqual(starts, [])
  writeFileSync(middle, saved[6])
  await resume(correct, /prefix mismatch/)
  assert.deepEqual(starts.splice(0), [tail])
  writeFileSync(middle, saved[5])
  await resume((res, start, chunk) => {
    if (start === tail) {
      const wrong = Buffer.from(data)
      wrong[start] = 1
      res.setHeader("Danube-Prefix-SHA256", sha(wrong))
      return res.end(wrong.subarray(start))
    }
    res.end(chunk)
  }, /differs from invitation/)
  assert.deepEqual(starts.splice(0), [tail])
  for (const [i, path] of paths.entries()) assert.deepEqual(readFileSync(path), saved[i])
  await resume(correct)
  assert.deepEqual(starts.splice(0), [tail])
  assert.deepEqual(readdirSync(dir), [])
  // Older clients saved one cumulative prefix. A new range can extend
  // it without rewriting it, including at the change of window size.
  writeFileSync(partial, data.subarray(0, 3 * block))
  await resume((res, start, chunk) => {
    if (start === 2 * mib) {
      res.setHeader("Content-Length", chunk.length)
      res.write(chunk.subarray(0, 4096), () => res.destroy())
      return
    }
    res.end(chunk)
  }, /interrupted/)
  assert.deepEqual(starts.splice(0), [3 * block, mib, 2 * mib])
  assert.deepEqual(readFileSync(partial), data.subarray(0, 3 * block))
  assert.deepEqual(readFileSync(paths[3]), saved[3])
  assert.deepEqual(readFileSync(paths[4]), saved[4])
  await resume(correct)
  assert.deepEqual(starts, offsets.slice(5))
  assert.deepEqual(readdirSync(dir), [])
  console.log(
    "Passed: standalone grant binding, malformed replies, interrupted 32 MiB resume after SIGKILL, 31 MiB staged once, older prefixes, refusal and final digest",
  )
} finally {
  service.close()
  rmSync(home, { recursive: true, force: true })
}
