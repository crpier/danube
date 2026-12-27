// Only run inside the TLS fixture's isolated network and trust store.
import assert from "node:assert/strict"
import { execFile, execFileSync, spawnSync } from "node:child_process"
import { createHash, randomBytes, X509Certificate } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { createServer } from "node:tls"
import { promisify } from "node:util"

assert.equal(process.env.DANUBE_TEST_HTTPS, "1")
assert.equal(process.cwd(), "/tmp")
const root = process.env.DANUBE_TEST_BUNDLE
const bin = join(root, "danube")
const ctl = join(root, "danube-controller")
const cwd = mkdtempSync("/tmp/alerts-")
const privateDir = mkdtempSync("/tmp/keys-")
const cert = readFileSync("/etc/ssl/certs/ca-certificates.crt")
const pin = createHash("sha256")
  .update(new X509Certificate(cert).publicKey.export({ format: "der", type: "spki" }))
  .digest("base64")
const secret = randomBytes(32).toString("hex")
const sender = "danube@example.test"
const recipient = "on-call+ci@example.test"
const alternate = "failures@example.test"
let expectedRecipient = recipient
const messages = []
let lose = false
const relay = createServer({ key: readFileSync("/receiver.key"), cert }, async (socket) => {
  assert.equal(socket.servername, "alerts.example.test")
  socket.write("220 alerts.example.test ready\r\n")
  const steps = [
    ["EHLO danube.invalid", "250 alerts.example.test"],
    [`MAIL FROM:<${sender}>`, "250 ok"],
    [`RCPT TO:<${expectedRecipient}>`, "250 ok"],
    ["DATA", "354 ready"],
  ]
  let body = []
  for await (const line of createInterface({ input: socket, crlfDelay: Infinity })) {
    if (steps.length) {
      const [expected, reply] = steps.shift()
      assert.equal(line, expected)
      socket.write(`${reply}\r\n`)
    } else if (line === ".") {
      assert.ok(body)
      messages.push(body.join("\n"))
      body = null
      if (lose) {
        socket.destroy()
        return
      }
      socket.write("250 2.0.0 accepted\r\n")
    } else if (body) body.push(line)
    else {
      assert.equal(line, "QUIT")
      socket.end("221 bye\r\n")
    }
  }
})
try {
  relay.listen(0, "127.0.0.1")
  await once(relay, "listening")
  const origin = `smtps://alerts.example.test:${relay.address().port}`
  const env = {
    HOME: cwd,
    PATH: "/usr/bin",
    DANUBE_BACKEND: root,
    DANUBE_STATE: cwd,
    DANUBE_NOTIFY_KEY: join(cwd, "key"),
    DANUBE_NOTIFY_RELAY: origin,
    DANUBE_NOTIFY_SPKI: pin,
    DANUBE_NOTIFY_FROM: sender,
    DANUBE_NOTIFY_TO: recipient,
    ALL_PROXY: "http://127.0.0.1:1",
    CURL_CA_BUNDLE: "/absent",
  }
  writeFileSync(env.DANUBE_NOTIFY_KEY, secret, { mode: 0o600 })
  const run = (exe, args, extra = {}) =>
    execFileSync(exe, args, {
      cwd,
      env: { ...env, ...extra },
      encoding: "utf8",
      stdio: "pipe",
      timeout: 10000,
    }).trim()
  const notify = (...args) => JSON.parse(run(bin, ["notify", ...args]))
  const reject = (args, extra = {}) => {
    const r = spawnSync(bin, ["notify", ...args], {
      cwd,
      env: { ...env, ...extra },
      encoding: "utf8",
      timeout: 5000,
    })
    assert.equal(r.status, 2, r.stderr)
    assert.equal(r.stdout, "")
    assert.ok(!r.stderr.includes(secret))
  }
  const submit = async (code = 0) => {
    const response = await promisify(execFile)(bin, ["notify", "send"], { cwd, env, timeout: 10000 }).catch(
      (err) => {
        assert.equal(err.code, code, err.stderr)
        return err
      },
    )
    assert.equal(response.code ?? 0, code)
    return JSON.parse(response.stdout).items
  }
  run(ctl, ["bootstrap"])
  const preview = notify("enable", "new", "--plan")
  assert.equal(preview.origin, origin)
  assert.equal(preview.spki, pin)
  assert.equal(preview.from, sender)
  assert.equal(preview.to, recipient)
  assert.ok(!JSON.stringify(preview).includes(secret))
  reject(["enable", "new"])
  const apply = ["enable", "new", "--expect", preview.digest]
  for (const change of [
    { DANUBE_NOTIFY_TO: "other@example.test" },
    { DANUBE_NOTIFY_FROM: "other@example.test" },
    { DANUBE_NOTIFY_TO: "" },
    { DANUBE_NOTIFY_FROM: "" },
    { DANUBE_NOTIFY_PORT: "9091" },
    { DANUBE_NOTIFY_ORIGIN: "https://alerts.example.test" },
    { DANUBE_NOTIFY_TO: `${recipient}\r\nBcc: other@example.test` },
    { DANUBE_NOTIFY_RELAY: origin.replace("smtps:", "smtp:") },
    { DANUBE_NOTIFY_SPKI: randomBytes(32).toString("base64") },
  ])
    reject(apply, change)
  const route = notify(...apply).route
  assert.equal(route.destination, preview.destination)
  // Use real controller transitions to enqueue each message.
  const command = (cmd) =>
    JSON.parse(
      execFileSync(ctl, ["stdio"], {
        cwd,
        env,
        input: JSON.stringify({ Commit: { 0: cmd } }),
        encoding: "utf8",
        timeout: 5000,
      }),
    ).Accepted[0]
  let index = 0
  function failure() {
    index++
    const { run } = command({ kind: "start", key: `start-${index}`, source: "private-source" })
    const { attempt } = command({ kind: "assign", job: "api", revision: 1, run, key: `assign-${index}` })
    command({ kind: "complete", job: "api", attempt, run, outcome: "failed", key: `failed-${index}` })
    command({ kind: "cancel", run, key: `cancel-${index}` })
    return run
  }
  const first = failure()
  reject(["send"], { DANUBE_NOTIFY_TO: "other@example.test" })
  assert.equal(notify("status").items[0].state, "pending")
  const [accepted] = await submit()
  assert.equal(accepted.event.run, first)
  assert.equal(accepted.state, "accepted")
  assert.equal(messages.length, 1)
  const text = messages[0]
  assert.ok(text.includes(`Message-ID: <${accepted.event.id}@example.test>`))
  assert.ok(text.includes(`From: ${sender}\nTo: ${recipient}\n`))
  assert.ok(text.includes(`Run: ${first}`))
  assert.match(text, /^Subject: Danube: run failed$/m)
  assert.ok(Math.abs(Date.parse(/^Date: (.+)$/m.exec(text)[1]) - Date.now()) < 10000)
  assert.doesNotMatch(text, /private-source|stdout|stderr|secret|Danube-Signature/)
  assert.ok(!text.includes(secret))
  lose = true
  const lost = failure()
  const [unknown] = await submit(1)
  assert.equal(unknown.event.run, lost)
  assert.equal(unknown.state, "unknown")
  assert.ok(messages[1].includes(`Message-ID: <${unknown.event.id}@example.test>`))
  reject(["reconcile", unknown.event.id])
  assert.deepEqual(await submit(), [])
  const ack = failure()
  run(bin, ["inbox", "ack", ack, "failure", "3"])
  assert.deepEqual(await submit(), [])
  lose = false
  env.DANUBE_NOTIFY_TO = alternate
  const edit = ["route", "failure", route.revision]
  const planned = notify(...edit, "--plan")
  assert.equal(planned.to, alternate)
  assert.equal(planned.purpose, "failure")
  const update = [...edit, "--expect", planned.digest]
  reject(update, { DANUBE_NOTIFY_TO: recipient })
  const split = notify(...update).route
  const routed = failure()
  env.DANUBE_NOTIFY_TO = recipient
  assert.deepEqual(await submit(), [])
  env.DANUBE_NOTIFY_TO = expectedRecipient = alternate
  const [delivered] = await submit()
  assert.equal(delivered.event.run, routed)
  assert.equal(delivered.state, "accepted")
  assert.ok(messages[2].includes(`To: ${alternate}`))
  assert.ok(!messages[2].includes(recipient))
  const off = notify("disable", split.revision).route
  env.DANUBE_NOTIFY_TO = expectedRecipient = recipient
  env.DANUBE_NOTIFY_SPKI = randomBytes(32).toString("base64")
  const changed = notify("enable", off.revision, "--plan")
  notify("enable", off.revision, "--expect", changed.digest)
  failure()
  assert.equal((await submit(1))[0].state, "unknown")
  assert.equal(messages.length, 3)
  env.DANUBE_NOTIFY_SPKI = pin
  env.DANUBE_NOTIFY_WRAP_KEY = join(privateDir, "wrap")
  writeFileSync(env.DANUBE_NOTIFY_WRAP_KEY, randomBytes(32).toString("hex"), { mode: 0o600 })
  assert.throws(
    () => execFileSync(bin, ["notify", "seal", "failure", "mail"], { cwd: privateDir, env, stdio: "pipe" }),
    /outside controller state/,
  )
  env.DANUBE_NOTIFY_KEY = join(privateDir, "key")
  writeFileSync(env.DANUBE_NOTIFY_KEY, secret, { mode: 0o600 })
  execFileSync(bin, ["notify", "seal", "failure", "mail"], { cwd: privateDir, env })
  delete env.DANUBE_NOTIFY_KEY
  env.DANUBE_NOTIFY_SEALED = join(privateDir, "mail")
  const restricted = ["route", "failure", notify("status").route.revision]
  const binding = notify(...restricted, "--plan")
  notify(...restricted, "--expect", binding.digest)
  const sealedRun = failure()
  reject(["send"], { DANUBE_NOTIFY_FROM: alternate })
  reject(["send"], { DANUBE_NOTIFY_TO: alternate })
  assert.equal(notify("status").items[0].state, "pending")
  const [deliveredMail] = await submit()
  assert.equal(deliveredMail.state, "accepted")
  assert.equal(deliveredMail.event.run, sealedRun)
  assert.equal(messages.length, 4)
  run(ctl, ["audit"])
  const db = readFileSync(join(cwd, "danube.db"))
  for (const field of [origin, pin, secret, sender, recipient, alternate]) assert.ok(!db.includes(field))
  console.log(
    "Passed: isolated SMTPS envelope, pinned recipient, minimal mail, relay acceptance, lost reply, suppression and changed pin",
  )
} finally {
  relay.close()
  rmSync(privateDir, { recursive: true, force: true })
  rmSync(cwd, { recursive: true, force: true })
}
