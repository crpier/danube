import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { pinHistory } from "./history-pin.mjs"

export async function trackedTips({ home, state, root, env, git, cli, admin, activation, run, next }) {
  const copy = join(home, "tracking")
  cpSync(state, copy, { recursive: true })
  env.DANUBE_STATE = copy
  const database = join(copy, "danube.db")
  const name = "required"
  const track = ["poll", name, "--track", activation]
  const coverage = track.with(2, "--tip")
  const history = ["registration", name, "--tips", activation]
  const inspect = (d) => cli(["delivery", name, d.event.id.delivery, "--explain"])
  const update = (subject) => git("update-ref", "refs/heads/main", subject)
  const second = git("commit-tree", `${next}^{tree}`, "-p", next, "-m", "New subject")
  const id = (n) => `tip.${activation}.${String(n).padStart(5, "0")}`
  assert.deepEqual(cli(history), { items: [], before: null })
  assert.equal(cli(coverage).coverage.tracked, undefined)
  cli([...track, "--interval", "4"], /interval/)
  const first = cli(track)
  assert.equal(first.run, run)
  assert.equal(first.event.id.delivery, id(1))
  assert.equal(first.event.tip.previous, "")
  assert.equal(first.event.tip.sequence, 1)
  assert.ok(Number.isFinite(Date.parse(first.event.tip.decided)))
  assert.deepEqual(cli(track), first)
  assert.deepEqual(cli(coverage).coverage.tracked, first)
  assert.equal(inspect(first).reason, "tracked_tip")
  update(second)
  assert.equal(cli(coverage, 3).coverage.tracked, undefined)
  const fault = new DatabaseSync(database)
  fault.exec("CREATE TRIGGER refuse_tip BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT,'full'); END;")
  fault.close()
  cli(track, /Database error/)
  assert.deepEqual(cli(history).items, [first])
  assert.equal(cli(["doctor"]).controller.runs, 1)
  const retry = new DatabaseSync(database)
  retry.exec("DROP TRIGGER refuse_tip")
  retry.close()
  const changed = cli(track)
  assert.notEqual(changed.run, run)
  assert.equal(changed.run, cli(["poll", name]).receipt.run)
  assert.equal(changed.event.tip.previous, next)
  assert.equal(changed.event.tip.sequence, 2)
  assert.deepEqual(cli(coverage, 3).coverage.tracked, changed)
  update(next)
  assert.equal(cli(coverage).coverage.tracked, undefined)
  const db = new DatabaseSync(database, { readOnly: true })
  const admission = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(run).command,
  )
  db.close()
  const server = spawn(join(root, "danube-controller"), ["serve"], {
    cwd: copy,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  })
  try {
    const [base] = await once(createInterface({ input: server.stdout }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    env.DANUBE_PORT = "auto"
    const { worker, viewer } = JSON.parse(readFileSync(join(copy, ".connection.json")))
    const post = (body, route = "deliveries", token = worker) =>
      fetch(`${base}/${route}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      })
    const query = { registration: name, activation }
    const body = { ...query, commit: next }
    assert.equal((await post(body, "check-coverage", viewer)).status, 401)
    assert.equal((await post({ ...query, commit: "a".repeat(40) }, "check-coverage")).status, 409)
    assert.deepEqual(await (await post(body, "check-coverage")).json(), cli(coverage).coverage)
    assert.equal((await post(query, "tips", viewer)).status, 401)
    assert.equal((await post({ ...query, before: 16385 }, "tips")).status, 400)
    const event = { ...first.event, id: { registration: name, delivery: id(3) } }
    const route = (tip) => ({ event: { ...event, tip }, observed: next, admission })
    const tip = { sequence: 3, previous: second, resumes: 0, generation: "" }
    for (const [extra, expected] of [
      [{ previous: next }, 409],
      [{ generation: "e".repeat(64) }, 409],
      [{ resumes: 1 }, 409],
      [{ sequence: 4 }, 400],
      [{ decided: first.event.tip.decided }, 400],
    ]) {
      assert.equal((await post(route({ ...tip, ...extra }))).status, expected)
    }
    const gap = route({ ...tip, sequence: 4 })
    gap.event.id = { registration: name, delivery: id(4) }
    assert.equal((await post(gap)).status, 409)
    assert.equal((await post(route(undefined))).status, 400)
    assert.deepEqual(cli(history).items, [changed, first])
    const returned = await Promise.all([post(route(tip)), post(route(tip))])
    assert.ok(returned.every((r) => r.status === 200))
    const result = await returned[0].json()
    assert.deepEqual(await returned[1].json(), result)
    assert.deepEqual(cli(track), result)
    assert.equal(result.run, run)
    assert.equal(result.event.tip.sequence, 3)
    assert.equal(result.event.tip.previous, second)
    assert.deepEqual(cli(coverage).coverage.tracked, result)
    assert.equal((await post(gap)).status, 409)
    gap.event.tip.previous = next
    assert.equal((await post(gap)).status, 409)
    for (let i = 4; i <= 10; i++) {
      cli(["pause", name, activation])
      cli(track, /paused/)
      cli(coverage, /paused/)
      cli(["unpause", name, activation])
      assert.equal(cli(coverage).coverage.tracked, undefined)
      const resumed = cli(track)
      assert.equal(resumed.event.tip.resumes, i - 3)
      assert.equal(resumed.event.tip.sequence, i)
      assert.equal(resumed.run, run)
    }
    const page = cli(history)
    assert.equal(page.before, 3)
    assert.deepEqual(
      page.items.map((d) => d.event.tip.sequence),
      [10, 9, 8, 7, 6, 5, 4, 3],
    )
    assert.deepEqual(cli([...history, "3"]), { items: [changed, first], before: null })
    assert.deepEqual(cli([...history, "1"]), { items: [], before: null })
    cli([...history, "03"], /cursor/)
    cli([...history, "11"], /unavailable/)
    assert.deepEqual(await (await post(route(tip))).json(), result)
    assert.equal(cli(["doctor"]).controller.runs, 2)
  } finally {
    const end = once(server, "exit")
    server.kill("SIGKILL")
    await end
    delete env.DANUBE_PORT
  }
  const latest = cli(track)
  assert.equal(latest.event.tip.sequence, 10)
  execFileSync(join(root, "danube"), ["cancel", changed.run], { cwd: home, env, stdio: "pipe" })
  const sql = new DatabaseSync(database)
  const save = sql.prepare("SELECT event FROM deliveries WHERE delivery=?").get(id(9)).event
  const set = sql.prepare("UPDATE deliveries SET event=? WHERE delivery=?")
  const altered = JSON.parse(save)
  altered.tip.previous = second
  set.run(JSON.stringify(altered), id(9))
  assert.throws(() => admin("audit"))
  cli(history, /Database error/)
  set.run(save, id(9))
  sql.close()
  const pin = pinHistory(home, "tracked", admin)
  const replace = ["replace", name, activation, "--connection", "catalog", "--input", "version"]
  const plan = cli([...replace, "--plan"]).after
  assert.equal(plan.prior_period, "14")
  cli(["pause", name, activation])
  cli([...replace, "--expect", plan.activation], /differs from preview/)
  const paused = pinHistory(home, "paused", admin, pin.args)
  const pausedPlan = cli([...replace, "--plan"]).after
  assert.equal(pausedPlan.prior_period, "15")
  assert.equal(cli(["pause", name, activation]).resumes, 7)
  const current = cli([...replace, "--expect", pausedPlan.activation])
  assert.equal(current.paused, true)
  assert.deepEqual(cli(history).items[0], latest)
  const head = join(copy, "registrations", name)
  const original = readFileSync(head)
  const record = JSON.parse(readFileSync(join(copy, "objects", current.activation)))
  for (const prior_period of ["14", "12", "015"]) {
    const raw = JSON.stringify({ ...record, prior_period })
    const digest = createHash("sha256").update(raw).digest("hex")
    const file = join(copy, "objects", digest)
    writeFileSync(file, raw, { mode: 0o600 })
    try {
      writeFileSync(head, JSON.stringify({ ...current, activation: digest }))
      if (prior_period === "14") {
        admin("audit")
        assert.throws(() => admin("audit", "--history", ...paused.args), /pause or resume missing/)
      } else {
        assert.throws(() => admin("audit"))
        cli(history, /Database error|unavailable/)
        cli(["delivery", name, id(10), "--explain"], /unavailable/)
      }
    } finally {
      writeFileSync(head, original)
      rmSync(file)
    }
  }
  admin("audit", "--history", ...paused.args)
  const archive = join(home, "tracked-archive")
  const digest = admin("backup", archive)
  env.DANUBE_STATE = join(home, "tracked-restored")
  mkdirSync(env.DANUBE_STATE, { mode: 0o700 })
  const { generation } = JSON.parse(admin("restore", archive, digest, "--history", ...paused.args))
  assert.deepEqual(cli(history, undefined, home).items[0], latest)
  assert.equal(inspect(first).result.archived, true)
  cli(["unpause", name, current.activation, "--recovery", generation])
  cli(track, /Stale activation/)
  assert.equal(cli(coverage.with(-1, current.activation), 3).coverage.tracked, undefined)
  cli(track.with(-1, current.activation), /fresh connected activation/)
  env.DANUBE_STATE = state
  console.log(
    "Passed: ordered Git observations, tip return, races, period fencing, paging, corruption and restore",
  )
}
