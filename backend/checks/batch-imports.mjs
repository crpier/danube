import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { pinHistory } from "./history-pin.mjs"
import { newPublicKey } from "./login-keys.mjs"
import { approvalService, importService } from "./approval-service.mjs"

export async function batchImports({
  home,
  state,
  env,
  server,
  consumer,
  provider,
  definition,
  first,
  second,
  grant,
  git,
  cli,
  json,
  offline,
  status,
  serve,
  stop,
}) {
  const members = [
    { id: "operator", kind: "person", active: true, key: newPublicKey(join(home, "operator")) },
  ]
  let head = "new"
  const set = (shares) => {
    const roster = join(home, "roster.json")
    writeFileSync(roster, JSON.stringify({ observed: new Date().toISOString(), members, shares }))
    head = json(home, "roster", "set", head, roster).revision
  }
  const activate = (name, newer = second, prior) => {
    const start = prior ? ["replace", name, prior] : ["activate", name]
    const args = [
      ...start,
      "--connection",
      "application",
      "--pipeline",
      "pair",
      ...grant(newer).with(1, "new"),
      ...grant(first).with(1, "old"),
    ]
    const { activation, required_shares: shares } = json(consumer, ...args, "--plan").after
    json(consumer, ...args, "--expect", activation)
    return { activation, shares, all: ["deliver-import", name, activation, definition, "--all"] }
  }
  const { activation, shares, all } = activate("pair")
  const preview = () => json(home, ...all, "--plan")
  const empty = preview()
  const expected = (name, activation, resumes) =>
    createHash("sha256")
      .update(`danube-import-batch-v1:${name}:${activation}:${definition}:${resumes}:`)
      .digest("hex")
  assert.equal(empty.expect, expected("pair", activation, 0))
  cli(consumer, [...all, "--expect", "a".repeat(64)], /differs from preview/)
  cli(consumer, [...all, "--expect", ""], /Usage/)
  cli(home, [...all.with(3, "a".repeat(40)), "--plan"], /consumer repository format/)
  cli(home, [...all.with(2, "a".repeat(64)), "--plan"], /outside registration history/)
  assert.equal(empty.run, null)
  assert.deepEqual(
    empty.items.map((i) => [i.alias, i.producer, i.received]),
    [
      ["old", first, false],
      ["new", second, false],
    ],
  )
  const db = new DatabaseSync(join(state, "danube.db"))
  const counts = () =>
    ["runs", "deliveries", "share_grants"].map((t) => db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n)
  const [before] = counts()
  set(shares.slice(0, 1))
  cli(consumer, all, /conflict/)
  set(shares)
  cli(consumer, all.with(3, "a".repeat(64)), /current consumer branch/)
  // Fail the second insert after the run, grant and first receipt have been written.
  db.exec(`CREATE TRIGGER refuse_second BEFORE INSERT ON deliveries WHEN NEW.delivery='${empty.items[1].delivery}'
    BEGIN SELECT RAISE(ABORT,'full'); END;`)
  cli(consumer, all, /Database error/)
  db.exec("DROP TRIGGER refuse_second")
  assert.deepEqual(counts(), [before, 0, 0])
  assert.deepEqual(preview(), empty)
  // One free slot cannot admit two causes. Remove the synthetic padding before audit.
  db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<16383)
    INSERT INTO deliveries(registration,delivery,event,observed) SELECT 'padding',n,'{}','' FROM seq`)
  cli(consumer, all, /history full/)
  assert.deepEqual(counts(), [before, 16383, 0])
  db.exec("DELETE FROM deliveries WHERE registration='padding' AND delivery='16383'")
  const result = json(consumer, ...all, "--expect", empty.expect)
  assert.deepEqual(counts(), [before + 1, 16384, 1])
  assert.deepEqual(json(home, ...all), result)
  db.exec("DELETE FROM deliveries WHERE registration='padding'")
  assert.deepEqual(counts(), [before + 1, 2, 1])
  const { expect, ...initial } = empty
  assert.deepEqual(result, {
    ...initial,
    run: result.run,
    items: empty.items.map((item) => ({ ...item, received: true })),
  })
  assert.deepEqual(json(home, "shares", result.run).grants, shares)
  assert.equal(json(consumer, "poll", "pair").receipt.run, result.run)
  cli(home, ["supervise", "--once"])
  assert.equal(status(result.run).conclusion, "succeeded")
  const admission = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(result.run).command,
  )
  const [event, sibling] = db
    .prepare("SELECT event FROM deliveries ORDER BY rowid")
    .all()
    .map((row) => JSON.parse(row.event))
  assert.equal(event.import_decision.roster, head)
  assert.deepEqual(event.import_decision, sibling.import_decision)
  assert.equal(event.import_decision.decided, json(home, "shares", result.run).decisions[0].at)
  db.close()
  const start = async () => {
    const child = serve()
    const [base] = await once(createInterface({ input: child.stdout }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    env.DANUBE_PORT = "auto"
    return { base, ...JSON.parse(readFileSync(join(state, ".connection.json"))) }
  }
  let { base, worker, viewer } = await start()
  const inspect = async (extra, expected, token = worker) => {
    const response = await fetch(`${base}/updates`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify({ registration: "pair", activation, alias: "old", ...extra }),
    })
    assert.equal(response.status, expected)
    if (response.ok) {
      assert.equal(response.headers.get("cache-control"), "no-store")
      return response.json()
    }
    await response.body.cancel()
  }
  await inspect({}, 401, viewer)
  await inspect({ run: first }, 400)
  await inspect({ alias: "" }, 400)
  await inspect({ after: "0" }, 400)
  await inspect({ alias: "unknown" }, 409)
  const updates = await inspect({}, 200)
  assert.deepEqual(json(home, "registration", "pair", "--updates", activation, "old"), updates)
  assert.equal(updates.pinned.receipt.run, first)
  assert.deepEqual(
    updates.products.items.map((p) => p.receipt.run),
    [second],
  )
  await inspect({ alias: "new", after: updates.products.after }, 409)
  assert.deepEqual((await inspect({ after: updates.products.after }, 200)).products.items, [])
  const route = async (body, expected, token = worker, run = result.run) => {
    const response = await fetch(`${base}/deliveries`, {
      method: "POST",
      // Activation and signing can outlive the controller's idle timeout
      // while the synchronous CLI blocks the fixture's event loop.
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, expected)
    if (response.ok) assert.equal((await response.json()).run, run)
    else await response.body.cancel()
  }
  const body = {
    event: { ...event, import_decision: undefined },
    observed: definition,
    admission,
    all_imports: true,
  }
  await route({ ...body, event }, 400)
  await route(body, 401, viewer)
  await route({ ...body, all_imports: false }, 400)
  await route({ ...body, all_imports: undefined, import_expect: expect }, 400)
  await route({ ...body, admission: { ...admission, source: "c".repeat(64) } }, 409)
  await route(body, 200)
  assert.deepEqual(json(home, ...all), result)
  const partial = activate("partial")
  set(partial.shares)
  const input = partial.shares[0].input
  const single = [
    "deliver-import",
    "partial",
    partial.activation,
    definition,
    input.alias,
    input.run,
    input.job,
    input.artifact.digest,
  ]
  const one = json(consumer, ...single)
  const partialDb = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  const original = JSON.parse(
    partialDb.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(one.run).command,
  )
  partialDb.close()
  const partialRequest = {
    ...body,
    event: { ...one.event, import_decision: undefined },
    admission: original,
  }
  // A retry claiming the complete set needs every receipt, even if the
  // supplied delivery was individually accepted.
  await route(partialRequest, 409)
  const pending = json(home, ...partial.all, "--plan")
  assert.deepEqual(
    pending.items.map((i) => i.received),
    [true, false],
  )
  assert.equal(pending.run, one.run)
  set([])
  cli(consumer, partial.all, /conflict/)
  assert.deepEqual(json(home, ...partial.all, "--plan"), pending)
  const service = (pin, refusal) => importService(home, state, consumer, partial.all, pin, refusal)
  service(pending.expect, /conflict/)
  json(home, "pause", "partial", partial.activation)
  assert.equal(json(home, ...partial.all, "--plan").expect, undefined)
  service(pending.expect, /paused/)
  json(home, "unpause", "partial", partial.activation)
  const resumed = json(home, ...partial.all, "--plan")
  assert.equal(resumed.expect, expected("partial", partial.activation, 1))
  assert.notEqual(resumed.expect, pending.expect)
  set(partial.shares)
  service(pending.expect, /differs from preview/)
  const missing = {
    ...partialRequest.event,
    id: { registration: "partial", delivery: resumed.items[1].delivery },
    upstream: partial.shares[1].input,
  }
  await route({ ...partialRequest, event: missing, import_expect: pending.expect }, 409)
  assert.deepEqual(json(home, ...partial.all, "--plan"), resumed)
  git(consumer, "commit", "--allow-empty", "-qm", "Move consumer")
  cli(consumer, partial.all.with(3, git(consumer, "rev-parse", "HEAD")), /conflict/)
  cli(consumer, partial.all, /current consumer branch/)
  git(consumer, "reset", "--hard", definition)
  const completed = service(resumed.expect)
  await stop()
  ;({ base, worker } = await start())
  assert.deepEqual(service(resumed.expect), completed)
  assert.equal(completed.run, one.run)
  const later = json(home, "delivery", "partial", completed.items[1].delivery, "--explain")
  assert.notEqual(one.event.import_decision.roster, head)
  assert.equal(later.receipt.event.import_decision.roster, head)
  assert.equal(later.receipt.event.import_decision.resumes, 1)
  await route(partialRequest, 200, worker, one.run)
  assert.ok(completed.items.every((i) => i.received))
  assert.deepEqual(json(home, ...single), one)
  cli(home, ["supervise", "--once"])
  assert.equal(status(one.run).conclusion, "succeeded")
  await stop()
  const duplicate = activate("duplicate", first)
  cli(consumer, duplicate.all, /distinct producer jobs/)
  cli(
    consumer,
    ["replace", "duplicate", duplicate.activation, "--follow-product", "new", "--roster", head, "--plan"],
    /one current connected import/,
  )
  const watch = ["registration", "duplicate", "--updates", duplicate.activation, "old"]
  const same = json(home, ...watch)
  assert.deepEqual(same.pinned, updates.pinned)
  cli(home, [...watch.with(4, "new"), same.products.after], /Import updates unavailable/)
  cli(home, [...watch, updates.products.after], /Import updates unavailable/)
  // Promote one of two equal-byte inputs. The other pin, and its own
  // authorization under the new activation, must survive independently.
  const product = json(
    home,
    "registration",
    "library",
    "--products",
    shares[0].producer.activation,
    "pack",
    "--run",
    second,
  ).items[0]
  const proposal = [
    "replace",
    "duplicate",
    duplicate.activation,
    "--from-product",
    "new",
    second,
    product.id,
  ]
  const { after } = json(consumer, ...proposal, "--plan")
  assert.deepEqual(
    after.imports,
    shares.map((share) => share.input),
  )
  const productService = (refusal, status) =>
    approvalService(
      "product",
      "duplicate",
      consumer,
      {
        HOME: home,
        PATH: "/usr/bin",
        DANUBE_STATE: state,
        DANUBE_PORT: "auto",
        DANUBE_EVALUATOR: env.DANUBE_EVALUATOR,
        DANUBE_WASMTIME_LIB: env.DANUBE_WASMTIME_LIB,
      },
      {
        DANUBE_PRIOR: duplicate.activation,
        DANUBE_ALIAS: "new",
        DANUBE_PRODUCER_RUN: second,
        DANUBE_PRODUCT: product.id,
        DANUBE_EXPECT: after.activation,
      },
      refusal,
      status,
    )
  set(after.required_shares.slice(1))
  const fault = new DatabaseSync(join(state, "danube.db"))
  fault.exec(
    "CREATE TRIGGER refuse_update BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT,'full'); END;",
  )
  fault.close()
  await start()
  productService(/Waiting for all sharing approvals/, 3)
  assert.equal(json(home, "registration", "duplicate").activation, duplicate.activation)
  set(after.required_shares)
  productService(/HTTP 503/)
  assert.equal(json(home, "registration", "duplicate").activation, after.activation)
  const updated = duplicate.all.with(2, after.activation)
  assert.equal(json(home, ...updated, "--plan").run, null)
  await stop()
  const remove = new DatabaseSync(join(state, "danube.db"))
  remove.exec("DROP TRIGGER refuse_update")
  remove.close()
  offline("audit")
  await start()
  set([])
  productService(/conflict/)
  set(after.required_shares)
  const received = productService()
  assert.ok(received.items.every((item) => item.received))
  assert.equal(received.activation, after.activation)
  assert.deepEqual(json(home, ...updated), received)
  cli(home, ["supervise", "--once"])
  assert.equal(status(received.run).conclusion, "succeeded")
  await stop()
  await start()
  set([])
  assert.deepEqual(productService(), received)
  await stop()
  const waiting = activate("waiting")
  const waitingPlan = json(home, ...waiting.all, "--plan")
  set([])
  assert.deepEqual(json(home, ...all), result)
  json(home, "pause", "pair", activation)
  assert.deepEqual(json(home, ...all), result)
  activate("pair", second, activation)
  assert.deepEqual(json(home, ...all), result)
  const pin = pinHistory(home, "pairs", offline)
  assert.equal(pin.data.sources.deliveries.seq, 6)
  const archive = join(home, "archive")
  const manifest = offline("backup", archive)
  rmSync(provider, { recursive: true })
  rmSync(consumer, { recursive: true })
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  env.DANUBE_STATE = restored
  const recovery = JSON.parse(
    execFileSync(server, ["restore", archive, manifest, "--history", ...pin.args], { cwd: restored, env }),
  )
  assert.deepEqual(json(home, ...all), { ...result, archived: true })
  assert.deepEqual(json(home, ...partial.all), { ...completed, archived: true })
  assert.deepEqual(json(home, ...updated), { ...received, archived: true })
  assert.equal(json(home, ...waiting.all, "--plan").expect, undefined)
  json(home, "unpause", "waiting", waiting.activation, "--recovery", recovery.generation)
  const renewed = json(home, ...waiting.all, "--plan")
  assert.notEqual(renewed.expect, waitingPlan.expect)
  assert.notEqual(renewed.expect, expected("waiting", waiting.activation, 1))
  assert.match(renewed.expect, /^[0-9a-f]{64}$/)
  cli(home, [...waiting.all, "--expect", waitingPlan.expect], /differs from preview/)
  console.log(
    "Passed: atomic import batches, capacity and rollback, partial delivery, HTTP replay, withdrawal and pinned restore",
  )
}
