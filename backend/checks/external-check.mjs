import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pinHistory } from "./history-pin.mjs"
import { newPublicKey } from "./login-keys.mjs"

export async function externalCheck({
  home,
  state,
  cwd,
  env,
  cli,
  json,
  admin,
  write,
  commit,
  initial,
  serve,
  stop,
  request,
  finish,
}) {
  const key = join(home, "producer")
  const other = join(home, "other")
  const pub = newPublicKey(key)
  newPublicKey(other)
  const base = ["--connection", "catalog", "--input", "version"]
  const enable = ["activate", "required", ...base, "--event-key", key + ".pub"]
  cli([...enable, "--event-key", other + ".pub", "--plan"], /one --event-key/)
  cli(["activate", "other", initial, "main", "--event-key", key + ".pub", "--plan"], /connected/)
  const { after } = json(...enable, "--plan")
  const { activation } = after
  assert.equal(after.event_key, pub)
  cli([...enable.with(-1, other + ".pub"), "--expect", activation], /differs from preview/)
  json(...enable, "--expect", activation)
  const prepare = (id, tip = initial) => cli(["request-check", "required", id, activation, tip])
  const sign = (raw, file = key, purpose = "danube-external-check-v1") =>
    execFileSync("/usr/bin/ssh-keygen", ["-Y", "sign", "-q", "-n", purpose, "-f", file], {
      input: raw,
      encoding: "utf8",
    })
  const deliver = (raw, sig = sign(raw)) => {
    const packet = join(home, "request.json")
    writeFileSync(packet, raw)
    writeFileSync(packet + ".sig", sig)
    return ["deliver-check", "required", packet, packet + ".sig"]
  }
  const raw = prepare("one")
  const q = JSON.parse(raw)
  const packet = (body) => JSON.stringify(body) + "\n"
  assert.equal(packet(q), raw)
  assert.equal(q.generation, "")
  assert.equal(q.resumes, 0)
  cli(deliver(raw.trim()), /Invalid external/)
  cli(deliver(packet({ ...q, command: "ignored" })), /Invalid external/)
  cli(deliver(raw, sign(raw, other)), /signature/)
  cli(deliver(raw, sign(raw, key, "danube-check-login-v1")), /signature/)
  assert.ok(!existsSync(join(state, "danube.db")))
  admin("bootstrap")
  const { pin: worker, image } = json("doctor", "--worker").worker
  const allow = (generation, id) =>
    json("workers", "allow", generation, "0", worker, image, "--validation", "required", id)
  allow(json("workers", "restrict").generation, activation)
  // Put the first signature on the second audit page. No earlier
  // delivery supplies a proof or a run for this request.
  const history = new DatabaseSync(join(state, "danube.db"))
  const pad = history.prepare(
    "INSERT INTO deliveries(registration,delivery,event,observed) VALUES(?,?,?,?)",
  )
  history.exec("BEGIN")
  for (let i = 0; i < 32; i++) {
    const id = { registration: "required", delivery: `prior-${i}` }
    pad.run(
      id.registration,
      id.delivery,
      JSON.stringify({ id, activation, subject: "d".repeat(40) }),
      initial,
    )
  }
  history.exec("COMMIT")
  history.close()
  const first = json(...deliver(raw))
  assert.equal(first.event.id.delivery, "request.one")
  assert.deepEqual(first.event.external.request, q)
  assert.ok(first.event.external.decided)
  assert.equal(json("poll", "required").receipt.run, first.run)
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const admission = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(first.run).command,
  )
  db.close()
  await serve()
  const build = (body, signature = sign(packet(body))) => ({
    event: {
      id: { registration: "required", delivery: `request.${body.id}` },
      activation,
      subject: initial,
      external: { request: body, signature },
    },
    observed: initial,
    admission,
  })
  const route = async (data, status, token) => {
    const result = await request("/deliveries", data, token)
    assert.equal(result.status, status, JSON.stringify(data.event))
    if (result.ok) return result.json()
  }
  const second = { ...q, id: "two" }
  const valid = build(second)
  const viewer = JSON.parse(readFileSync(join(state, ".connection.json"))).viewer
  await route(valid, 401, viewer)
  await route({ ...valid, event: { ...valid.event, external: undefined } }, 400)
  await route(
    { ...valid, event: { ...valid.event, branches: { pushed: "main", subscribed: "main" } } },
    400,
  )
  await route(
    { ...valid, event: { ...valid.event, external: { ...valid.event.external, decided: q.issued } } },
    400,
  )
  await route({ ...valid, observed: "b".repeat(40), admission: null }, 400)
  await route(build(second, sign(raw)), 409)
  await route(build(second, sign(packet(second), other)), 409)
  await route(build(second, sign(packet(second), key, "danube-service-observation-v1")), 409)
  for (const change of [
    { issued: "2020-01-01T00:00:00Z" },
    { issued: "2050-01-01T00:00:00Z" },
    { generation: "c".repeat(64) },
    { resumes: 1 },
  ]) {
    await route(build({ ...second, ...change }), 409)
  }
  assert.equal((await request("/deliveries/required/request.two")).status, 404)
  const [a, b] = await Promise.all([route(valid, 200), route(valid, 200)])
  assert.deepEqual(a, b)
  assert.equal(a.run, first.run)
  await route(build({ ...second, resumes: 1 }), 409)
  const held = prepare("held")
  cli(["pause", "required", activation])
  assert.deepEqual(await route(build(q), 200), first)
  await route(build(JSON.parse(held)), 409)
  cli(["unpause", "required", activation])
  cli(deliver(held), /stale/)
  await route(build(JSON.parse(held)), 409)
  const resumed = prepare("held")
  assert.equal(JSON.parse(resumed).resumes, 1)
  assert.equal(json(...deliver(resumed)).run, first.run)
  assert.equal(finish(first.run).conclusion, "succeeded")
  const moved = prepare("next")
  write("version", "2.0.0\n")
  const tip = commit()
  cli(deliver(moved), /current connected/)
  await route(build(JSON.parse(moved)), 409)
  const latest = prepare("next", tip)
  const next = json(...deliver(latest))
  assert.notEqual(next.run, first.run)
  assert.equal(finish(next.run).conclusion, "succeeded")
  cli(deliver(moved), /conflict/)
  const pending = prepare("pending", tip)
  await stop()
  const why = ["delivery", "required", "request.one", "--explain"]
  const explained = json(...why)
  assert.equal(explained.reason, "external_check")
  assert.deepEqual(explained.receipt, first)
  const pin = pinHistory(home, "events", admin)
  assert.equal(pin.data.sources.deliveries.seq, 36)
  const edit = (event) => {
    const db = new DatabaseSync(join(state, "danube.db"))
    db.prepare("UPDATE deliveries SET event=? WHERE delivery='request.one'").run(JSON.stringify(event))
    db.close()
  }
  const altered = structuredClone(first.event)
  altered.external.signature = sign(raw, other)
  edit(altered)
  cli(why, /unavailable/)
  assert.throws(() => admin("audit"))
  delete altered.external
  edit(altered)
  assert.throws(() => admin("audit"))
  edit(first.event)
  admin("audit", "--history", ...pin.args)
  // An old archive may still contain the producer key. Even resuming the
  // old activation cannot restore its authority in this generation.
  const active = join(home, "active")
  const saved = admin("backup", active)
  env.DANUBE_STATE = join(home, "recovery")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  const { generation } = JSON.parse(admin("restore", active, saved, "--history", ...pin.args))
  cli(["unpause", "required", activation, "--recovery", generation])
  cli(["request-check", "required", "fresh", activation, tip], /Reapprove/)
  const oldKey = { ...JSON.parse(pending), resumes: 2 }
  cli(deliver(packet(oldKey)), /stale/)
  const reapprove = ["replace", "required", activation, ...enable.slice(2)]
  const renewed = json(...reapprove, "--plan").after
  assert.equal(renewed.connection_generation, generation)
  json(...reapprove, "--expect", renewed.activation)
  const fresh = cli(["request-check", "required", "fresh", renewed.activation, tip])
  assert.equal(JSON.parse(fresh).generation, generation)
  cli(deliver(fresh), /conflict/)
  cli(["delivery", "required", "request.fresh"], /Unknown/)
  allow(generation, renewed.activation)
  const recovered = json(...deliver(fresh))
  assert.notEqual(recovered.run, next.run)
  assert.equal(finish(recovered.run).conclusion, "succeeded")
  admin("audit", "--history", ...pin.args)
  env.DANUBE_STATE = state
  const replace = ["replace", "required", activation, ...base]
  const revoked = json(...replace, "--plan")
  assert.ok(revoked.changes.includes("event_key"))
  assert.ok(!revoked.after.event_key)
  assert.equal(revoked.after.prior_period, "2")
  json(...replace, "--expect", revoked.after.activation)
  // An otherwise valid signature from period one cannot be explained
  // by a replacement claiming that the predecessor never resumed.
  const head = join(state, "registrations/required")
  const savedHead = readFileSync(head)
  const record = JSON.parse(readFileSync(join(state, "objects", revoked.after.activation)))
  const wrong = JSON.stringify({ ...record, prior_period: "0" })
  const digestOfWrong = createHash("sha256").update(wrong).digest("hex")
  const object = join(state, "objects", digestOfWrong)
  try {
    writeFileSync(object, wrong, { mode: 0o600 })
    writeFileSync(head, JSON.stringify({ ...JSON.parse(savedHead), activation: digestOfWrong }))
    cli(["delivery", "required", "request.held", "--explain"], /unavailable/)
    assert.deepEqual(json(...why).receipt, first)
    assert.throws(() => admin("audit"))
  } finally {
    writeFileSync(head, savedHead)
    rmSync(object)
  }
  cli(deliver(pending), /stale/)
  cli(["request-check", "required", "fresh", revoked.after.activation, tip], /No external/)
  assert.deepEqual(json(...deliver(raw)), first)
  const archive = join(home, "archive")
  const digest = admin("backup", archive)
  env.DANUBE_STATE = join(home, "restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  admin("restore", archive, digest, "--history", ...pin.args)
  rmSync(join(cwd, ".git"), { recursive: true })
  await serve()
  const old = await request("/deliveries/required/request.one/explain")
  assert.equal(old.status, 200)
  const restored = await old.json()
  assert.deepEqual(restored.receipt, first)
  assert.ok(restored.result.archived)
  assert.deepEqual(await route(build(q), 200), first)
  await stop()
  assert.deepEqual(json(...deliver(raw)), first)
  admin("audit", "--history", ...pin.args)
  console.log(
    "Passed: signed external branch checks, exact approval, request lifetime, concurrent delivery, historical signatures, revocation and restore",
  )
}
