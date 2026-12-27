// Protocol and storage tests. checks/kvm.sh exercises the actual guest.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { pinHistory } from "./history-pin.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-probes-"))
const withInput = process.env.DANUBE_VM_TRANSFER === "1"
const longHistory = process.argv.includes("--history")
const state = join(home, withInput ? "build/state" : "state")
const env = { HOME: home, PATH: "/usr/bin", DANUBE_STATE: state, DANUBE_BACKEND: root }
const call = (cwd, bin, args, input) =>
  execFileSync(bin, args, {
    env,
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    input,
    timeout: longHistory ? 90000 : 10000,
  }).trim()
const cli = (...args) => JSON.parse(call(home, join(root, "danube"), args))
const run = (...args) => call(state, controller, args)
const send = (body, cwd = state) =>
  JSON.parse(call(cwd, controller, ["stdio"], JSON.stringify({ Probe: { 0: body } })))
const hash = (str) => createHash("sha256").update(str).digest("hex")
const at = (delta) =>
  new Date(Math.floor(Date.now() / 1000 + delta) * 1000).toISOString().replace(".000Z", "Z")
const key = join(home, "publisher")
const observer = join(home, "observer")
const observerPin = join(state, "guest-observer.pub")
const retirement = (offer, signer = observer, purpose = "danube-guest-retirement-v1") => ({
  kind: "retire",
  id: offer.id,
  attempt: offer.attempt,
  signature:
    call(
      home,
      "/usr/bin/ssh-keygen",
      ["-q", "-Y", "sign", "-n", purpose, "-f", signer],
      JSON.stringify(offer) + "\n",
    ) + "\n",
})
const profilePath = join(state, "guest-profile.json")
let server
try {
  if (withInput)
    execFileSync(process.execPath, [join(import.meta.dirname, "guest-input.mjs"), join(home, "build")])
  else {
    mkdirSync(state, { mode: 0o700 })
    run("bootstrap")
  }
  const { generation } = cli("workers", "restrict")
  call(home, "/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key])
  call(home, "/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", observer])
  copyFileSync(key + ".pub", join(state, "guest-publisher.pub"))
  const bundle = {
    protocol: "danube-vm-probe-v1",
    platform: "linux/amd64",
    serial: 3,
    issued: at(-30),
    expires: at(3600),
    kernel: hash("kernel"),
    initrd: hash("initrd"),
  }
  const packet = JSON.stringify(bundle) + "\n"
  writeFileSync(profilePath, packet)
  const sign = (domain) =>
    writeFileSync(
      profilePath + ".sig",
      call(home, "/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", domain, "-f", key], packet) + "\n",
    )
  const offer = () => ({ generation, domain: randomUUID(), profile: hash(packet) })
  const id = offer()
  const reserve = { kind: "reserve", id }
  const current = { kind: "inspect", domain: "" }
  assert.equal(send(reserve), "Conflict")
  sign("danube-review-v1")
  assert.equal(send(reserve), "Conflict")
  sign("danube-guest-bundle-v1")
  assert.equal(send(reserve), "Conflict")
  copyFileSync(key + ".pub", observerPin)
  assert.equal(send(reserve), "Conflict")
  copyFileSync(observer + ".pub", observerPin)
  assert.equal(send({ ...reserve, id: { ...id, profile: hash("other") } }), "Conflict")
  assert.equal(send(current), "Missing")
  const first = send(reserve).Probe[0]
  assert.equal(first.fresh, true)
  assert.equal(first.offer.attempt, "")
  assert.deepEqual(send(reserve).Probe[0], { ...first, fresh: false })
  assert.deepEqual(send(current).Probe[0].offer, first.offer)
  const next = offer()
  if (withInput) {
    next.input = JSON.parse(readFileSync(join(state, "fixture.json")))
    writeFileSync(join(state, "guest-input.json"), JSON.stringify(next) + "\n")
  }
  assert.equal(send({ ...reserve, id: next }), "Conflict")
  const ready = { kind: "ready", id, boot: randomUUID() }
  writeFileSync(profilePath, packet + "\n")
  assert.equal(send(ready), "Conflict")
  writeFileSync(profilePath, packet)
  const stopped = send({ kind: "cancel", id }).Probe[0].offer
  assert.ok(stopped.cancelled)
  assert.equal(send(ready), "Conflict")
  assert.throws(() => run("audit"), /pending guest probe/)
  const cancel = retirement(stopped)
  assert.equal(send({ kind: "retire", id, attempt: "" }), "Conflict")
  assert.equal(send(retirement(first.offer)), "Conflict")
  assert.equal(send(retirement(stopped, key)), "Conflict")
  assert.equal(send(retirement(stopped, observer, "danube-guest-bundle-v1")), "Conflict")
  assert.ok(send(cancel).Probe[0].offer.retired)
  assert.equal(send(cancel).Probe[0].fresh, false)
  assert.equal(send(reserve).Probe[0].fresh, false)
  const withoutOrigin = (check) => {
    const snapshot = join(state, "objects", next.input.source)
    const module = join(state, "objects", JSON.parse(readFileSync(snapshot)).module)
    for (const path of [snapshot, module]) {
      const contents = readFileSync(path)
      rmSync(path)
      try {
        check()
      } finally {
        writeFileSync(path, contents, { mode: 0o600 })
      }
    }
  }
  if (withInput) {
    withoutOrigin(() => {
      assert.equal(send({ ...reserve, id: next }), "Conflict")
      assert.equal(send(current), "Missing")
    })
  }
  const pending = send({ ...reserve, id: next }).Probe[0]
  assert.equal(pending.fresh, true)
  assert.equal(pending.payload, undefined)
  copyFileSync(key + ".pub", observerPin)
  assert.equal(send({ ...ready, id: next }), "Conflict")
  copyFileSync(observer + ".pub", observerPin)
  if (withInput) {
    withoutOrigin(() => {
      assert.equal(send({ ...reserve, id: next }).Probe[0].fresh, false)
      assert.equal(send({ ...ready, id: next }), "Conflict")
    })
    const path = join(state, "guest-input.json")
    const blob = join(state, "objects/artifacts", next.input.artifact.digest)
    const bytes = readFileSync(blob)
    rmSync(path)
    assert.equal(send({ ...ready, id: next }), "Conflict")
    writeFileSync(path, JSON.stringify(next) + "\n")
    writeFileSync(blob, Buffer.alloc(bytes.length))
    assert.equal(send({ ...ready, id: next }), "Conflict")
    writeFileSync(blob, bytes)
    assert.equal(send(current).Probe[0].offer.attempt, "")
  }
  const broken = new DatabaseSync(join(state, "danube.db"))
  broken.prepare("UPDATE guest_probes SET held=0 WHERE domain=?").run(next.domain)
  assert.throws(() => send(current))
  broken.prepare("UPDATE guest_probes SET held=1 WHERE domain=?").run(next.domain)
  broken.close()
  let base, access
  async function serve() {
    server = spawn(controller, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
    ;[base] = await once(createInterface({ input: server.stdout }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    access = JSON.parse(readFileSync(join(state, ".connection.json")))
  }
  await serve()
  if (withInput) {
    const publisher = readFileSync(key + ".pub", "utf8").split(" ")[1]
    const scope = {
      host_boot: randomUUID(),
      revision: 1,
      observer: readFileSync(observerPin, "utf8").split(" ")[1],
    }
    const proposal = { id: { ...offer(), input: next.input, scope }, publisher }
    const preview = async (q, code, token = access.worker) => {
      const response = await fetch(`${base}/workers/guest-preview`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(q),
      })
      assert.equal(response.status, code)
      if (response.ok) {
        assert.equal(response.headers.get("cache-control"), "no-store")
        assert.deepEqual(await response.json(), proposal.id)
      }
    }
    await preview(proposal, 401, access.viewer)
    await preview({ ...proposal, id: next }, 400)
    await preview({ ...proposal, id: { ...proposal.id, input: undefined } }, 400)
    for (const change of [
      { generation: hash("other") },
      { profile: hash("other") },
      { domain: next.domain },
      { input: { ...next.input, attempt: randomUUID() } },
    ])
      await preview({ ...proposal, id: { ...proposal.id, ...change } }, 409)
    // A read-only preview does not need a free slot or an installed grant.
    // The existing reservation remains the only offer after repeated reads.
    await preview(proposal, 200)
    await preview(proposal, 200)
  }
  async function post(data, code = 200, token = access.worker, path = "workers/probes") {
    const response = await fetch(`${base}/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(data),
    })
    assert.equal(response.status, code)
    if (response.ok) {
      assert.equal(response.headers.get("cache-control"), "no-store")
      return response.json()
    }
  }
  await post(current, 401, access.viewer)
  await post({ ...ready, id: next, boot: "not-an-id" }, 400)
  await post({ ...ready, id: { ...next, generation: hash("another") } }, 409)
  const assign = { ...ready, id: next }
  await post(assign, 401, access.viewer)
  const assigned = await post(assign)
  assert.equal(assigned.fresh, true)
  if (withInput) {
    const bytes = Buffer.from(assigned.payload, "base64")
    assert.equal(bytes.length, next.input.artifact.bytes)
    assert.equal(hash(bytes), next.input.artifact.digest)
    rmSync(join(state, "guest-input.json"))
  }
  assert.deepEqual(await post(assign), { offer: assigned.offer, fresh: false })
  assert.deepEqual(await post(current), { offer: assigned.offer, fresh: false })
  await post({ ...assign, boot: randomUUID() }, 409)
  await post({ kind: "cancel", id: next }, 409)
  const { attempt, boot } = assigned.offer
  const result = {
    kind: "result",
    id: next,
    boot,
    attempt,
    digest: next.input?.artifact.digest ?? hash(hash(attempt)),
  }
  await post({ ...result, digest: hash("wrong") }, 409)
  await post({ ...result, attempt: randomUUID() }, 409)
  const accepted = await post(result)
  assert.equal(accepted.offer.digest, result.digest)
  assert.equal(accepted.payload, undefined)
  await post(retirement(assigned.offer), 409)
  await post(retirement(accepted.offer, key), 409)
  await post({ ...cancel, id: next, attempt }, 409)
  await post({ ...reserve, id: offer() }, 409)
  const exit = once(server, "exit")
  server.kill("SIGKILL")
  await exit
  assert.deepEqual(send(result).Probe[0], { ...accepted, fresh: false })
  const retire = retirement(accepted.offer)
  assert.equal(send({ ...retire, attempt: "" }), "Conflict")
  copyFileSync(key + ".pub", observerPin)
  assert.equal(send(retirement(accepted.offer, key)), "Conflict")
  assert.equal(send(retire).Probe[0].fresh, true)
  copyFileSync(observer + ".pub", observerPin)
  const last = offer()
  const final = send({ ...reserve, id: last }).Probe[0]
  assert.equal(final.fresh, true)
  assert.equal(send({ ...assign, id: last }), "Conflict")
  assert.equal(send({ ...cancel, id: last }), "Conflict")
  assert.equal(send(retirement(final.offer)).Probe[0].fresh, true)
  const archive = join(home, "archive")
  const manifest = run("backup", archive)
  const dest = join(home, "restore")
  mkdirSync(dest, { mode: 0o700 })
  const restored = JSON.parse(call(dest, controller, ["restore", archive, manifest]))
  assert.notEqual(restored.generation, generation)
  assert.ok(!existsSync(join(dest, "guest-profile.json")))
  assert.ok(!existsSync(join(dest, "guest-observer.pub")))
  assert.equal(send(retire, dest), "Conflict")
  assert.equal(send({ kind: "inspect", domain: next.domain }, dest).Probe[0].offer.digest, result.digest)
  if (withInput) {
    const fresh = { ...next, generation: restored.generation, domain: randomUUID() }
    for (const name of [
      "guest-publisher.pub",
      "guest-profile.json",
      "guest-profile.json.sig",
      "guest-observer.pub",
    ]) {
      copyFileSync(join(state, name), join(dest, name))
    }
    writeFileSync(join(dest, "guest-input.json"), JSON.stringify(fresh) + "\n")
    assert.equal(send({ kind: "reserve", id: fresh }, dest), "Conflict")
    console.log("Passed: fresh HTTP assignment alone releases bytes; restored producer remains fenced")
  }
  // Recreate dev-14 history. Its unsigned retired offers can be inspected
  // after migration, but no open offer can acquire a key retroactively.
  const legacy = new DatabaseSync(join(dest, "danube.db"))
  legacy.exec("DROP TABLE access_head; DROP TABLE custody_heads")
  legacy.exec(
    "DROP TABLE session_end_head; DROP TABLE session_ends; DROP TABLE login_head; DROP TABLE check_logins; DROP TABLE github_checks; DROP TABLE github_pushes; ALTER TABLE guest_probes DROP COLUMN observer; UPDATE installation SET format='danube-dev-14'",
  )
  for (const row of legacy.prepare("SELECT domain, body FROM guest_probes").all()) {
    const record = JSON.parse(row.body)
    delete record.offer.observer
    delete record.retirement
    const body = JSON.stringify(record)
    legacy
      .prepare("UPDATE guest_probes SET body=?,checksum=? WHERE domain=?")
      .run(body, hash(body), row.domain)
  }
  const tail = legacy.prepare("SELECT body FROM guest_probes WHERE domain=?").get(last.domain).body
  const open = JSON.parse(tail)
  open.offer.retired = ""
  const body = JSON.stringify(open)
  legacy
    .prepare("UPDATE guest_probes SET held=1,body=?,checksum=? WHERE domain=?")
    .run(body, hash(body), last.domain)
  legacy.close()
  assert.throws(() => call(dest, controller, ["upgrade"]))
  const drained = new DatabaseSync(join(dest, "danube.db"))
  assert.equal(drained.prepare("SELECT format FROM installation").get().format, "danube-dev-14")
  drained
    .prepare("UPDATE guest_probes SET held=0,body=?,checksum=? WHERE domain=?")
    .run(tail, hash(tail), last.domain)
  drained.close()
  call(dest, controller, ["upgrade"])
  call(dest, controller, ["audit"])
  assert.equal(send({ kind: "inspect", domain: last.domain }, dest).Probe[0].offer.observer, undefined)
  const scoped = {
    ...offer(),
    scope: { host_boot: randomUUID(), observer: first.offer.observer },
  }
  assert.equal(send({ kind: "reserve", id: scoped }), "Conflict")
  scoped.scope.revision = 1
  const reserved = send({ kind: "reserve", id: scoped }).Probe[0].offer
  const observation = (value, purpose, signer = observer) => retirement(value, signer, purpose).signature
  const readyPacket = {
    id: scoped,
    policy: reserved.policy,
    reserved: reserved.reserved,
    deadline: reserved.deadline,
    observer: reserved.observer,
    boot: randomUUID(),
  }
  const handoff = {
    kind: "ready",
    id: scoped,
    boot: readyPacket.boot,
    signature: observation(readyPacket, "danube-guest-ready-v1"),
  }
  const active = send(handoff).Probe[0].offer
  assert.ok(active.attempt)
  assert.equal(send({ ...handoff, signature: "" }), "Conflict")
  assert.deepEqual(send(handoff).Probe[0], { offer: active, fresh: false })
  const usage = { cpu_us: 614000, peak_bytes: 4096, peak_tasks: 10 }
  const digest = hash(hash(active.attempt))
  const measured = { ...active, digest, usage }
  const purpose = "danube-guest-result-v1"
  const report = {
    kind: "result",
    id: scoped,
    boot: active.boot,
    attempt: active.attempt,
    digest,
    usage,
    signature: observation(measured, purpose),
  }
  for (const signature of [
    "",
    handoff.signature,
    observation(measured, purpose, key),
    observation(measured, "danube-guest-retirement-v1"),
    observation({ ...measured, attempt: randomUUID() }, purpose),
    observation({ ...measured, usage: { ...usage, peak_tasks: 11 } }, purpose),
  ]) {
    assert.equal(send({ ...report, signature }), "Conflict")
  }
  assert.deepEqual(send(current).Probe[0].offer, active)
  const observed = send(report).Probe[0]
  assert.ok(observed.fresh && observed.offer.accepted)
  assert.equal(send({ ...report, signature: "" }), "Conflict")
  assert.deepEqual(send(report).Probe[0], { offer: observed.offer, fresh: false })
  assert.ok(send(retirement(observed.offer)).Probe[0].offer.retired)
  assert.equal(send(report).Probe[0].fresh, false)
  run("audit")
  console.log("Passed: scoped readiness and result signatures, exact replay and measured usage")
  if (longHistory || withInput) {
    // Generate real reservations and individually signed retirements. No
    // machine boots here. The KVM fixture exercises the final physical slot.
    const before = pinHistory(home, "initial", run)
    assert.equal(before.data.guests.seq, 4)
    await serve()
    const start = performance.now()
    const limit = longHistory ? 1025 : 33
    for (let seq = 5; seq <= limit; seq++) {
      const reserved = await post({ kind: "reserve", id: offer() })
      assert.ok(reserved.fresh)
      if (seq === 1025) {
        await post({ kind: "reserve", id: offer() }, 409)
        assert.deepEqual((await post(current)).offer, reserved.offer)
      }
      assert.ok((await post(retirement(reserved.offer))).fresh)
      if (withInput && (seq === 32 || seq === 33)) {
        const {
          run,
          job,
          artifact: { digest },
        } = next.input
        const plan = await post({ digest }, seq === 32 ? 200 : 409, access.worker, "prune-artifact")
        if (seq === 32) {
          assert.equal(plan.references, 1)
          assert.equal(plan.live, 1)
          assert.equal(plan.present, true)
        } else {
          await post(
            { run, job, digest, revision: 0, reason: "cleanup" },
            409,
            access.worker,
            "expire-artifact",
          )
          const current = await post({ run, job }, 200, access.worker, "artifact-holds")
          assert.equal(current.expired, false)
          assert.equal(current.revision, 0)
          assert.equal(hash(readFileSync(join(state, "objects/artifacts", digest))), digest)
          console.log("Passed: live inventory at 32 guest records, refusal without custody changes at 33")
        }
      }
    }
    const stopped = once(server, "exit")
    server.kill("SIGKILL")
    await stopped
    const written = performance.now()
    const full = pinHistory(home, "full", run, before.args)
    const audited = performance.now()
    if (withInput) assert.equal(JSON.parse(run("prune", next.input.artifact.digest)).live, 1)
    const records = new DatabaseSync(join(state, "danube.db"))
    try {
      const rows = records.prepare("SELECT seq,body,checksum FROM guest_probes ORDER BY seq").all()
      assert.equal(rows.length, limit)
      let sum = ""
      for (const [i, row] of rows.entries()) {
        assert.equal(row.seq, i + 1)
        assert.equal(hash(row.body), row.checksum)
        sum = hash(`danube-guest-history-v1:${row.seq}:${sum}:${row.checksum}`)
      }
      assert.deepEqual(full.data.guests, { seq: limit, checksum: sum })
      const replace = records.prepare("UPDATE guest_probes SET body=?,checksum=? WHERE seq=?")
      const corrupt = (index, edit) => {
        const row = rows[index]
        const record = JSON.parse(row.body)
        edit(record)
        const raw = JSON.stringify(record)
        replace.run(raw, hash(raw), row.seq)
        try {
          assert.throws(() => run("audit"), /Database error/)
        } finally {
          replace.run(row.body, row.checksum, row.seq)
        }
      }
      corrupt(32, (record) => (record.profile.signature = cancel.signature))
      corrupt(limit - 1, (record) => (record.retirement = JSON.parse(rows[limit - 2].body).retirement))
    } finally {
      records.close()
    }
    const copy = join(home, "long-archive")
    const digest = run("backup", copy)
    const recovered = join(home, "long-restore")
    mkdirSync(recovered, { mode: 0o700 })
    call(recovered, controller, ["restore", copy, digest])
    const restored = JSON.parse(call(recovered, controller, ["audit", "--history", ...full.args]))
    assert.deepEqual(restored.guests, full.data.guests)
    console.log(
      JSON.stringify({
        exercise: "guest-history",
        observations: full.data.guests.seq,
        appendMs: Math.ceil(written - start),
        auditMs: Math.ceil(audited - written),
        restored: restored.guests,
      }),
    )
  }
  const db = new DatabaseSync(join(state, "danube.db"))
  const { body: newest, domain: tailDomain } = db
    .prepare("SELECT body,domain FROM guest_probes ORDER BY seq DESC LIMIT 1")
    .get()
  const damaged = JSON.stringify({ ...JSON.parse(newest), retirement: cancel.signature })
  db.prepare("UPDATE guest_probes SET body=?,checksum=? WHERE domain=?").run(
    damaged,
    hash(damaged),
    tailDomain,
  )
  assert.throws(() => send(current), /Database error/)
  db.prepare("UPDATE guest_probes SET body=?,checksum=? WHERE domain=?").run(
    newest,
    hash(newest),
    tailDomain,
  )
  const original = JSON.parse(
    db.prepare("SELECT body FROM guest_probes WHERE domain=?").get(id.domain).body,
  )
  const substitute = JSON.stringify({ ...original, retirement: retire.signature })
  db.prepare("UPDATE guest_probes SET body=?,checksum=? WHERE domain=?").run(
    substitute,
    hash(substitute),
    id.domain,
  )
  assert.throws(() => run("audit"), /Database error/)
  const rewritten = JSON.stringify({ ...original, offer: { ...original.offer, policy: 100 } })
  db.prepare("UPDATE guest_probes SET body=?,checksum=? WHERE domain=?").run(
    rewritten,
    hash(rewritten),
    id.domain,
  )
  assert.throws(() => run("audit"), /Database error/)
  db.prepare("UPDATE guest_probes SET body=? WHERE domain=?").run(JSON.stringify(original), id.domain)
  db.prepare("UPDATE guest_probes SET checksum=? WHERE domain=?").run(hash("wrong"), id.domain)
  db.close()
  assert.throws(() => run("audit"), /Database error/)
  console.log(
    "Passed: guest profile pins, exclusive preparation, single assignment, signed retirement, HTTP restart, restore and dev-14 drain",
  )
} finally {
  if (server && server.exitCode === null && server.signalCode === null) server.kill("SIGKILL")
  rmSync(home, { recursive: true, force: true })
}
