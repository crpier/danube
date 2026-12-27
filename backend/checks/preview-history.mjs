import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pinHistory } from "./history-pin.mjs"

export async function previewHistory({
  home,
  state,
  cwd,
  env,
  cli,
  json,
  admin,
  write,
  commit,
  sha,
  serve,
  stop,
  request,
}) {
  const journal = join(state, "previews.json")
  const trial = ["trial", "catalog", "check", "--ref", "main"]
  const plan = [...trial, "--input", "version", "--plan"]
  const history = trial.slice(0, 3).concat("--previews")
  const close = (id) => [...history.slice(0, 3), "--close-preview", id]
  const plain = json(...plan)
  assert.equal(plain.preview_id, undefined)
  assert.deepEqual(json(...history).items, [])
  cli([...trial, "--record", "--expect", plain.source], /--record/)
  cli([...trial, "--record", "--describe"], /--record/)
  cli([...trial.with(2, "unknown"), "--plan", "--record"], /discovered entry/)
  assert.ok(!existsSync(journal))
  const ready = json(...plan, "--record")
  const { preview_id: id, ...proposal } = ready
  assert.match(id, /^[a-f0-9]{64}$/)
  assert.deepEqual(proposal, plain)
  cli([...trial, "--plan", "--record"], /not explicitly allowed/)
  const raw = '{"mode":"custom"}'
  cli([...plan, "--parameters", raw, "--record"], /parameters/)
  assert.ok(!existsSync(join(state, "objects")))
  assert.ok(!existsSync(join(state, "registrations")))
  const enable = ["activate", "verify", "--connection", "catalog", "--input", "version"]
  const review = json(...enable, "--plan")
  const { activation, definition } = review.after
  const validator = { registration: "verify", activation }
  const same = {
    same_commit: true,
    same_entry: true,
    same_libraries: true,
    same_module: true,
    same_evaluator: true,
    same_initial_plan: true,
    inputs: "same",
  }
  assert.deepEqual(review.previews.baseline, { validator, definition })
  assert.equal(review.previews.items.length, 3)
  assert.deepEqual(review.previews.items[2].comparison, same)
  assert.ok(review.previews.items.slice(0, 2).every((item) => !item.comparison))
  assert.ok(!existsSync(join(state, "objects")))
  assert.equal(json(...enable, "--expect", activation).activation, activation)
  const compare = ["registration", "verify", "--previews", activation]
  assert.deepEqual(json(...compare), review.previews)
  cli([...compare, "00"], /cursor/)
  const file = "danube/pipelines/check.blood"
  const check = readFileSync(join(cwd, file), "utf8")
  write(file, "invalid private_source")
  const broken = commit()
  cli([...plan, "--record"], /Compilation failed/)
  const first = json(...history)
  assert.deepEqual(
    first.items.map((item) => item.result),
    ["compile_failed", "evaluation_failed", "capture_failed", "planned"],
  )
  assert.equal(first.items[0].trial.commit, broken)
  assert.equal(first.items[1].trial.parameters, sha(raw))
  assert.equal(first.items[3].id, id)
  assert.equal(first.items[3].source, plain.source)
  assert.ok(first.items.every((item) => item.state === "open" && !item.archived))
  assert.deepEqual(json(...history.with(2, "other")).items, [])
  cli(close(id).with(2, "other"), /Unknown preview/)
  cli([...history, "01"], /cursor/)
  assert.deepEqual(json(...history, String(first.items[2].sequence)).items, [first.items[3]])
  assert.deepEqual(json("trial", "catalog", "check", "--history").items, [])
  assert.ok(!existsSync(join(state, "danube.db")))
  const linked = json(...compare)
  assert.equal(linked.items[0].comparison, undefined)
  assert.deepEqual(linked.items.slice(1), review.previews.items)
  assert.deepEqual(json(...compare, String(linked.items[0].sequence)), review.previews)
  const original = readFileSync(journal, "utf8")
  assert.doesNotMatch(original, /private_source|explicitly allowed|version|custom|\.blood/)
  assert.ok(JSON.parse(original).events[0].preview.evidence)
  assert.ok(first.items.every((item) => item.evidence === undefined))
  admin("bootstrap")
  assert.deepEqual(json(...compare), linked)
  await serve()
  const query = { project: "catalog", pipeline: "check" }
  const get = (q, token) => request("/trials/previews", q, token)
  const viewer = JSON.parse(readFileSync(join(state, ".connection.json"))).viewer
  assert.equal((await get(query, viewer)).status, 401)
  assert.equal((await get({ ...query, project: "missing" })).status, 404)
  assert.equal((await get({ ...query, before: -1 })).status, 400)
  const against = { ...query, compare: validator }
  assert.equal((await get(against, viewer)).status, 401)
  assert.equal((await get({ ...against, pipeline: "other" })).status, 409)
  assert.equal(
    (await get({ ...query, compare: { registration: "check", activation: sha("test") } })).status,
    409,
  )
  assert.equal((await get({ ...query, compare: { ...validator, activation: "bad" } })).status, 400)
  assert.deepEqual(await (await get(against)).json(), linked)
  assert.deepEqual(json(...compare), linked)
  const wasm = join(state, "objects", review.after.module)
  const bytes = readFileSync(wasm)
  try {
    writeFileSync(wasm, "corrupt")
    assert.equal((await get(against)).status, 409)
    cli(compare, /history unavailable/)
    assert.deepEqual(await (await get(query)).json(), first)
  } finally {
    writeFileSync(wasm, bytes)
  }
  const response = await get(query)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.deepEqual(await response.json(), first)
  assert.deepEqual((await (await get({ ...query, before: first.items[2].sequence })).json()).items, [
    first.items[3],
  ])
  await stop()
  const before = pinHistory(home, "before-close", admin)
  assert.equal(before.data.sources.previews.seq, 4)
  assert.equal(before.data.runs, 0)
  const closed = json(...close(id))
  assert.equal(closed.state, "closed")
  assert.deepEqual(json(...close(id)), closed)
  assert.deepEqual(json(...history).items[3], closed)
  write(file, check.replace("grep -Ex", "grep -vEx"))
  write("version", "2.0.0\n")
  commit()
  const replace = ["replace", "verify", activation, ...enable.slice(2)]
  const next = json(...replace, "--plan")
  // An unavailable journal must be explicit, without changing approvals.
  const valid = readFileSync(journal)
  try {
    writeFileSync(journal, "corrupt")
    const { previews_unavailable, ...without } = json(...replace, "--plan")
    const { previews, ...expected } = next
    assert.equal(previews_unavailable, true)
    assert.deepEqual(without, expected)
    cli(compare, /history unavailable/)
  } finally {
    writeFileSync(journal, valid)
  }
  assert.deepEqual(next.previews.items[3], {
    ...closed,
    comparison: {
      ...same,
      same_commit: false,
      same_entry: false,
      same_module: false,
      same_initial_plan: false,
      inputs: "different",
    },
  })
  const updated = compare.with(-1, next.after.activation)
  assert.equal(json(...replace, "--expect", next.after.activation).activation, next.after.activation)
  assert.deepEqual(json(...updated), next.previews)
  assert.deepEqual(json(...compare).items[3], { ...closed, comparison: same })
  assert.ok(!json("registration", "verify", "--diff", activation).previews)
  write(file, "invalid private_source")
  commit()
  const after = pinHistory(home, "after-close", admin, before.args)
  assert.equal(after.data.sources.previews.seq, 5)
  const kept = readFileSync(journal, "utf8")
  writeFileSync(journal, original)
  admin("audit")
  assert.throws(() => admin("audit", "--history", ...after.args), /History divergence: preview/)
  writeFileSync(journal, kept.replace(plain.source, sha("tampered")))
  cli(history, /preview/i)
  assert.throws(() => admin("audit"), /preview/i)
  await serve()
  assert.equal((await get(query)).status, 409)
  await stop()
  rmSync(journal)
  assert.throws(() => admin("audit", "--history", ...before.args), /History divergence: preview/)
  for (const link of ["before-close.json", "missing.json"]) {
    symlinkSync(join(home, link), journal)
    cli(history, /preview/i)
    assert.throws(() => admin("audit"), /preview/i)
    rmSync(journal)
  }
  writeFileSync(journal, kept, { mode: 0o600 })
  const archive = join(home, "archive")
  const manifest = admin("backup", archive)
  env.DANUBE_STATE = join(home, "restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  admin("restore", archive, manifest)
  admin("audit", "--history", ...after.args)
  const prior = json(...history)
  assert.ok(prior.items.every((item) => item.archived))
  assert.deepEqual(json(...compare).items[3], { ...closed, archived: true, comparison: same })
  cli(close(first.items[0].id), /archived/)
  cli([...plan, "--record"], /Compilation failed/)
  const restored = json(...history)
  assert.ok(!restored.items[0].archived)
  assert.ok(restored.items[0].trial.generation)
  assert.equal(restored.items[0].result, "compile_failed")
  rmSync(join(cwd, ".git"), { recursive: true })
  assert.deepEqual(json(...history), restored)
  await serve()
  assert.deepEqual(await (await get(query)).json(), restored)
  assert.deepEqual(await (await get(against)).json(), json(...compare))
  assert.deepEqual(json(...updated).items.at(-1), { ...next.previews.items[3], archived: true })
  await stop()
  admin("audit", "--history", ...after.args)
  console.log(
    "Passed: preview and rejection history, activation comparisons, close, prefix checks, archive and generation isolation",
  )
}
