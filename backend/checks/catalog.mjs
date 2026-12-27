// The target owns its database, mutation history and signing key. An
// accepted shard supplies one lookup to run against the deployed catalog.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { projectOwners } from "./owner-vm.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-catalog-"))
const state = join(home, "state")
const cwd = join(home, "checkout")
const bin = join(root, "danube")
const server = join(root, "danube-controller")
const count = process.env.DANUBE_LONG_SUITE === "1" ? 80 : 4
const env = {
  HOME: home,
  PATH: "/usr/bin",
  TMPDIR: home,
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"])
  env[name] = process.env[name]
const run = (args, code = 0, controller = false) => {
  const p = spawnSync(controller ? server : bin, args, {
    env,
    cwd: controller ? state : cwd,
    encoding: "utf8",
    timeout: 90000,
  })
  if (p.error) throw p.error
  assert.equal(p.status, code, `${args.join(" ")}: ${p.stderr}`)
  return p
}
const json = (args, code = 0) => JSON.parse(run(args, code).stdout)
let owner, controller
async function serve() {
  controller = spawn(server, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  await once(createInterface({ input: controller.stdout }), "line", { signal: AbortSignal.timeout(10000) })
  env.DANUBE_PORT = "auto"
}
async function stop() {
  if (controller && controller.exitCode === null && !controller.signalCode) {
    const exited = once(controller, "exit")
    controller.kill("SIGKILL")
    await exited
  }
  delete env.DANUBE_PORT
}
function build(total, offset) {
  const prices = Array.from({ length: total }, (_, n) => `sku-${n + 1}\t${offset + n}\n`).join("")
  writeFileSync(join(cwd, "prices.tsv"), prices)
  const result = run(["run", "pack", "--pipeline", "prices", "--input", "prices.tsv"])
  const origin = /^Run: ([0-9a-f-]+)/m.exec(result.stderr)[1]
  const data = run(["artifact", origin, "pack"]).stdout
  assert.equal(data, prices)
  const sha = createHash("sha256").update(data).digest("hex")
  const { candidate, components } = json(["candidate", "create", "--import", "prices", origin, "pack", sha])
  return { candidate, data, component: components[0], total }
}
const key = join(home, "owner.pub")
const open = (prior, generation, product) => [
  "suite",
  "open",
  "catalog",
  prior,
  generation,
  String(product.total),
  "600",
  "--observer-key",
  key,
  "--pipeline",
  "lookup",
  "--candidate",
  product.candidate,
]
const step = ({ session, suite }) => ["suite", "run", "catalog", session, suite.generation, "--once"]
const sample = ({ session }, n) => json(["suite", "sample", "catalog", session, String(n)])
const claim = ({ session, suite }, { data, component }) => ({
  action: "claim",
  session,
  suite,
  data,
  component,
})
const observe = (item) => ({ action: "observe", session: item.shard.session, sample: item })
const release = (action, record) => ({ action, session: record.session, record })
async function attest(q) {
  const ack = await owner.request(q)
  assert.equal(ack.rows, q.action === "claim" ? q.suite.count : 0)
  assert.match(ack.signature, /^-----BEGIN SSH SIGNATURE-----/)
  assert.deepEqual(await owner.request(q), ack)
  const file = join(home, `${q.session}-${q.action}.sig`)
  writeFileSync(file, ack.signature, { mode: 0o600 })
  const args = ["suite", "attest", "catalog", q.session, q.action, file]
  const result = json(args)
  assert.deepEqual(json(args), result)
  return result
}
try {
  cpSync(join(import.meta.dirname, "catalog"), cwd, { recursive: true })
  const product = build(count, 100)
  const another = build(2, 500)
  owner = await projectOwners(home, process.env.DANUBE_TEST_QA_OWNER, "catalog")
  writeFileSync(key, `ssh-ed25519 ${owner.key}\n`)
  await serve()
  const first = json(open("new", "a", product))
  const initial = claim(first.record, product)
  await owner.request({ ...initial, data: product.data.replace("100", "101") }, "refused")
  const held = await attest(initial)
  const session = first.record.session
  const competing = { ...initial.suite, nonce: "another" }
  const rival = createHash("sha256").update(JSON.stringify(competing)).digest("hex")
  await owner.request({ ...initial, suite: competing, session: rival }, "refused")
  let latest = held
  for (let n = 1; n < count; n++) {
    latest = json(step(first.record))
    const check = sample(first.record, n)
    if (n === 1) {
      const bad = structuredClone(check)
      bad.job.report.stdout = "sku-1\t999\n"
      await owner.request(observe(bad), "refused")
      await owner.request(observe({ ...check, shard: { ...check.shard, ordinal: 2 } }), "refused")
    }
    const accepted = await owner.request(observe(check))
    assert.equal(accepted.rows, count)
    if (n === 1) assert.deepEqual(await owner.request(observe(check)), accepted)
  }
  await stop()
  assert.equal(latest.record.results.length, count - 1)
  assert.deepEqual(json(["suite", "show", "catalog"]), latest)
  assert.match(run(open(latest.revision, "b", another), 2).stderr, /reserved/)
  await serve()
  const closing = json(step(first.record), 3)
  assert.deepEqual(closing.record.results.slice(0, -1), latest.record.results)
  const confirmation = release("confirm", closing.record)
  await owner.request(confirmation, "refused")
  await owner.request(observe(sample(first.record, count)))
  const altered = structuredClone(confirmation)
  altered.record.results[0].run = "substitute"
  await owner.request(altered, "refused")
  const passed = await attest(confirmation)
  assert.equal(passed.record.state, "passed")
  await owner.request(initial, "refused")
  const second = json(open(passed.revision, "b", another))
  await attest(claim(second.record, another))
  json(step(second.record))
  const firstRow = await owner.request(observe(sample(second.record, 1)))
  const replace = (data) => owner.request({ action: "replace", session: second.record.session, data })
  await replace(another.data.replace("500", "700"))
  const restored = await replace(another.data)
  assert.equal(restored.epoch, firstRow.epoch + 2)
  const changed = json(step(second.record), 3)
  await owner.request(observe(sample(second.record, 2)), "refused")
  await owner.request(release("confirm", changed.record), "refused")
  const invalid = json(["suite", "invalidate", "catalog", second.record.session])
  assert.match(run(open(invalid.revision, "missing", another), 2).stderr, /reserved/)
  const discarded = await attest(release("discard", invalid.record))
  const third = json(open(discarded.revision, "missing", another))
  await attest(claim(third.record, another))
  const failed = json(step(third.record), 1)
  assert.equal(failed.record.state, "failed")
  assert.equal(failed.record.results.length, 0)
  assert.equal(json(["status", failed.record.run]).jobs[0].tests.coverage, "missing")
  await owner.request(release("confirm", failed.record), "refused")
  const clean = await attest(release("discard", failed.record))
  // A self-consistent job hash still cannot substitute for the target
  // query. After a mismatch even the original observation is insufficient.
  const mismatch = json(open(clean.revision, "different", another))
  await attest(claim(mismatch.record, another))
  json(step(mismatch.record))
  const wrong = sample(mismatch.record, 1)
  wrong.job.report.stdout = "sku-1\t999\n"
  wrong.proof.evidence = createHash("sha256").update(JSON.stringify(wrong.job)).digest("hex")
  await owner.request(observe(wrong), "refused")
  await owner.request(observe(sample(mismatch.record, 1)), "refused")
  const cancelled = json(["suite", "invalidate", "catalog", mismatch.record.session])
  const reset = await attest(release("discard", cancelled.record))
  const late = json(open(reset.revision, "late", another))
  await attest(claim(late.record, another))
  json(step(late.record))
  await owner.request(observe(sample(late.record, 1)))
  const ready = json(step(late.record), 3)
  await owner.request(observe(sample(late.record, 2)))
  await owner.request({ action: "replace", session: late.record.session, data: another.data })
  await owner.request(release("confirm", ready.record), "refused")
  const withdrawn = json(["suite", "invalidate", "catalog", late.record.session])
  const drained = await attest(release("discard", withdrawn.record))
  // The target completed cleanup, but its confirmation was lost and the
  // operator withdrew the session before receiving a replay.
  const lost = json(open(drained.revision, "lost", another))
  await attest(claim(lost.record, another))
  json(step(lost.record))
  await owner.request(observe(sample(lost.record, 1)))
  const complete = json(step(lost.record), 3)
  await owner.request(observe(sample(lost.record, 2)))
  const confirmed = await owner.request(release("confirm", complete.record))
  assert.equal(confirmed.rows, 0)
  const cancelledLate = json(["suite", "invalidate", "catalog", lost.record.session])
  const stale = join(home, "late.sig")
  writeFileSync(stale, confirmed.signature, { mode: 0o600 })
  assert.match(
    run(["suite", "attest", "catalog", lost.record.session, "confirm", stale], 2).stderr,
    /unavailable/,
  )
  const wrongDiscard = release("discard", structuredClone(cancelledLate.record))
  wrongDiscard.record.results[1].run = "different"
  await owner.request(wrongDiscard, "refused")
  const final = await attest(release("discard", cancelledLate.record))
  assert.equal(final.record.state, "invalidated")
  await owner.request(release("confirm", complete.record), "refused")
  assert.deepEqual(json(["suite", "show", "catalog", passed.revision]), passed)
  await stop()
  run(["audit"], 0, true)
  console.log(
    JSON.stringify({
      exercise: "catalog",
      boot: owner.boot,
      session,
      count,
      candidate: product.candidate,
      passed: passed.revision,
      epochs: [firstRow.epoch, restored.epoch],
      discarded: discarded.revision,
      missing: clean.revision,
      clean: final.revision,
    }),
  )
} finally {
  await stop()
  await owner?.stop()
  rmSync(home, { recursive: true, force: true })
}
