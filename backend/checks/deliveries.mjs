import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { createHash } from "node:crypto"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { pinHistory } from "./history-pin.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-delivery-"))
const cwd = join(home, "checkout")
const state = join(home, "state")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_BACKEND: root,
  DANUBE_STATE: state,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    env,
    cwd,
    encoding: "utf8",
  }).trim()
const write = (name, body) => writeFileSync(join(cwd, name), body)
const commit = (title) => {
  git("add", ".")
  git("commit", "-qm", title)
  return git("rev-parse", "HEAD")
}
function cli(args, code = 0) {
  const proc = spawnSync(bin, args, { cwd, env, timeout: 60000, encoding: "utf8" })
  if (proc.error) throw proc.error
  assert.equal(proc.status, code, proc.stderr)
  return code ? proc.stderr : proc.stdout
}
const json = (...args) => JSON.parse(cli(args))
let server, base, credentials
async function serve() {
  server = spawn(controller, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  ;[base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  credentials = JSON.parse(readFileSync(join(state, ".connection.json")))
  env.DANUBE_PORT = "auto"
}
async function kill() {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit")
    server.kill("SIGKILL")
    await exited
  }
  delete env.DANUBE_PORT
}
const request = (path, body, token = credentials.worker) =>
  fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  })
try {
  cpSync(join(import.meta.dirname, "repository"), cwd, { recursive: true })
  git("init", "-q", "-b", "main")
  const helper = "danube/lib/version.blood"
  const check = "danube/pipelines/shared.blood"
  const script = "tools/read.sh"
  // Synthetic operator-only resources. Check both the proposed script
  // and the frozen one in the same process environment. No real secrets.
  const protectedFile = join(home, "release-approval")
  const value = "reserved for release\n"
  writeFileSync(protectedFile, value, { mode: 0o600 })
  env.DANUBE_TEST_RELEASE = "operator-only"
  const boundary = `test -z "\${DANUBE_TEST_RELEASE+x}" || exit 71
test ! -r '${protectedFile}' && test ! -w '${protectedFile}' || exit 72
test ! -e '${state}/danube.db' || exit 73
`
  write(
    helper,
    `namespace helpers
pub fn version(id: str) -> ci.Task {
    ci.Task { id: id.clone(), label:"Read version", files:["version","tools/read.sh"],
      script: "sh tools/read.sh" }
}`,
  )
  write(script, `${boundary}test "$(cat version)" = good\n`)
  write("version", "good\n")
  const approved = commit("Reviewed")
  const flags = ["--pipeline", "shared", "--library", "version", "--fixed", script, "--input", "version"]
  const { activation } = json("activate", "verify", approved, "main", ...flags, "--queue-timeout", "120")
  git("switch", "-qc", "branch")
  write(check, readFileSync(join(cwd, check), "utf8").replace('"read"', '"preview"'))
  write(helper, readFileSync(join(cwd, helper), "utf8").replace("Read version", "Preview"))
  write(script, `${boundary}echo trial-only\n`)
  write("version", "bad\n")
  const first = commit("Branch preview passes")
  const ref = "refs/danube/merge/batch"
  git("update-ref", ref, first)
  const args = (id, sha) => ["deliver", "verify", id, activation, sha, "--merge-group", "batch"]
  const query = (subject, group = "batch") => [
    "verdict",
    "verify",
    activation,
    subject,
    ...(group ? ["--merge-group", group] : []),
  ]
  const verdict = (subject, code, group) => {
    const result = spawnSync(bin, query(subject, group), { env, cwd, encoding: "utf8", timeout: 10000 })
    assert.equal(result.status, code, result.stderr)
    const value = JSON.parse(result.stdout)
    assert.equal(value.subject.activation, activation)
    assert.equal(value.subject.registration, "verify")
    assert.equal(value.subject.commit, subject)
    assert.equal(value.subject.merge_group ?? "", group ?? "batch")
    assert.doesNotMatch(result.stdout, /trial-only|stdout|stderr|script|\.git/)
    return value
  }
  const trial = cli(["check", "--commit", first, ...flags.map((v) => (v === "--fixed" ? "--input" : v))])
  assert.match(trial, /trial-only/)
  assert.equal(readFileSync(protectedFile, "utf8"), value)
  assert.equal(verdict(first, 3).state, "missing")
  await serve()
  assert.match(
    cli(["deliver", "verify", "branch", activation, first, "--branch", "feature/new"], 2),
    /connected registration/,
  )
  const explicit = {
    id: { registration: "verify", delivery: "branch" },
    activation,
    subject: first,
    branches: { pushed: "feature/new", subscribed: "main" },
  }
  assert.equal(
    (await request("/deliveries", { event: explicit, observed: first, admission: null })).status,
    409,
  )
  assert.equal((await request("/deliveries/verify/branch")).status, 404)
  assert.match(cli([...args("x", first).slice(0, -1), "../other"], 2), /GROUP/)
  // Hold the CLI's admission turn across a real delivery. No HTTP
  // mutation may be sent on timeout; verdict reads must remain available.
  const held = spawnSync(
    "/usr/bin/flock",
    ["-x", join(state, "locks", "git-admission"), bin, ...args("original", first)],
    { env, cwd, encoding: "utf8", timeout: 10000 },
  )
  assert.equal(held.status, 2, held.stderr)
  assert.match(held.stderr, /Git admission busy; request not sent/)
  assert.equal(verdict(first, 3).state, "missing")
  assert.equal((await request("/deliveries/verify/original")).status, 404)
  const one = json(...args("original", first))
  assert.ok(one.run)
  const why = (id) => ["delivery", "verify", id, "--explain"]
  const explanation = json(...why("original"))
  assert.equal(explanation.reason, "matched_tip")
  assert.deepEqual(explanation.receipt, one)
  assert.equal(explanation.reference, ref)
  assert.equal(explanation.pipeline, "shared")
  assert.equal(explanation.definition, approved)
  assert.equal(explanation.current.activation, activation)
  assert.equal(explanation.result.revision, 1)
  assert.equal(explanation.result.conclusion, null)
  assert.equal(explanation.result.archived, false)
  assert.doesNotMatch(JSON.stringify(explanation), /\.git|script|stdout|stderr|trial-only/)
  const explainPath = "/deliveries/verify/original/explain"
  assert.equal((await request(explainPath, null, credentials.viewer)).status, 401)
  const responseWhy = await request(explainPath)
  assert.equal(responseWhy.headers.get("cache-control"), "no-store")
  assert.deepEqual(await responseWhy.json(), explanation)
  assert.match(cli(why("absent"), 2), /Unknown Git delivery/)
  const deadline = json("status", one.run).queue_deadline
  assert.ok(Date.parse(deadline) > Date.now())
  assert.equal(one.event.merge_group, "batch")
  const waiting = verdict(first, 3)
  assert.equal(waiting.state, "pending")
  assert.equal(waiting.run, one.run)
  assert.equal(waiting.revision, 1)
  assert.equal(verdict(first, 3, "").state, "missing")
  assert.equal(verdict(first, 3, "other").state, "missing")
  assert.equal((await request("/verdict", waiting.subject, credentials.viewer)).status, 401)
  assert.equal((await request("/verdict", { ...waiting.subject, commit: "HEAD" })).status, 400)
  assert.equal((await request("/verdict", { ...waiting.subject, activation: "e".repeat(64) })).status, 409)
  assert.equal(json(...args("duplicate", first)).run, one.run)
  const other = json("deliver", "verify", "push", activation, first)
  assert.equal(other.run, null)
  assert.equal(other.observed, approved)
  const moved = json(...why("push"))
  assert.equal(moved.reason, "tip_moved")
  assert.deepEqual(moved.receipt, other)
  assert.equal(moved.reference, "refs/heads/main")
  assert.equal(moved.result, null)
  const response = await request(`/runs/${one.run}`)
  const view = await response.json()
  assert.equal(view.about.ref, ref)
  assert.equal(view.about.sourceRevision, first)
  assert.equal(view.about.definition, approved)
  await kill()
  const database = join(state, "danube.db")
  const db = new DatabaseSync(database, { readOnly: true })
  const admission = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(one.run).command,
  )
  db.close()
  await serve()
  const redelivery = {
    event: { ...one.event, id: { registration: "verify", delivery: "lost" } },
    observed: first,
    admission,
  }
  assert.equal((await request("/deliveries", redelivery, credentials.viewer)).status, 401)
  const wrong = structuredClone(redelivery)
  wrong.admission.graph.checkout.merge_group = "other"
  assert.equal((await request("/deliveries", wrong)).status, 400)
  // The controller verifies the active validator itself, including on an
  // otherwise unused key. No invalid request may reserve a key or event ID.
  const hash = (text) => createHash("sha256").update(text).digest("hex")
  const pending = structuredClone(redelivery)
  pending.event.id.delivery = "guard"
  pending.event.merge_group = "next"
  pending.admission.graph.checkout.merge_group = "next"
  pending.admission.key = `poll-${hash(`merge:${activation}:next:${first}`)}`
  const poll = structuredClone(pending.admission)
  delete poll.graph.checkout.merge_group
  poll.key = `poll-${hash(`${activation}:${first}`)}`
  const object = (id) => join(state, "objects", id)
  const original = readFileSync(object(admission.source), "utf8")
  // Give each command an otherwise matching, digest-correct snapshot.
  // A clashing checkout alone must not be the reason substitutions fail.
  function capture(cmd, change) {
    const snapshot = JSON.parse(original)
    snapshot.checkout = cmd.graph.checkout
    change(snapshot)
    const raw = JSON.stringify(snapshot)
    const source = hash(raw)
    writeFileSync(object(source), raw, { mode: 0o600 })
    return { ...cmd, source }
  }
  assert.equal(hash(JSON.stringify(JSON.parse(original))), admission.source)
  // With the exact recipe and bytes, neither a missing group ref nor a
  // subject from another branch is a fresh observation of this validator.
  const unchanged = (cmd) => capture(cmd, () => {})
  assert.equal(
    (await request("/deliveries", { ...pending, admission: unchanged(pending.admission) })).status,
    409,
  )
  assert.equal((await request("/commands", unchanged(poll))).status, 409)
  assert.equal((await request("/polls", unchanged(poll))).status, 409)
  assert.equal((await request("/polls", pending.admission)).status, 400)
  assert.equal((await request("/polls", unchanged(poll), credentials.viewer)).status, 401)
  const displaced = {
    event: { ...pending.event, subject: approved },
    observed: first,
    admission: null,
  }
  // Both objects resolve to identical files through ls-tree. Neither
  // object is itself a commit that a merge-group admission can name.
  git("tag", "-a", "fixture", "-m", "annotated", first)
  for (const id of [git("rev-parse", `${first}^{tree}`), git("rev-parse", "refs/tags/fixture")]) {
    git("update-ref", "refs/danube/merge/next", id)
    const wrongType = structuredClone(pending)
    wrongType.event.subject = id
    wrongType.observed = id
    wrongType.admission.graph.checkout.subject = id
    wrongType.admission.key = `poll-${hash(`merge:${activation}:next:${id}`)}`
    wrongType.admission = capture(wrongType.admission, (s) => (s.base = id))
    assert.equal((await request("/deliveries", wrongType)).status, 409)
    assert.equal((await request("/deliveries/verify/guard")).status, 404)
  }
  git("update-ref", "refs/danube/merge/next", approved)
  assert.equal((await request("/deliveries", displaced)).status, 409)
  git("update-ref", "refs/danube/merge/next", first, approved)
  git("update-ref", "refs/heads/main", first, approved)
  // The ref, inputs and graph are all current. Every decision still
  // needs the verified module, including a read that performs no evaluation.
  const modulePath = object(JSON.parse(original).module)
  const wasm = readFileSync(modulePath)
  const assign = { kind: "assign", key: "missing", run: one.run, revision: 1, job: "read" }
  try {
    for (const corrupt of [false, true]) {
      if (corrupt) writeFileSync(modulePath, Buffer.alloc(wasm.length), { mode: 0o600 })
      else rmSync(modulePath)
      const event = { ...pending, admission: unchanged(pending.admission) }
      assert.equal((await request("/deliveries", event)).status, 409)
      assert.equal((await request("/commands", unchanged(poll))).status, 409)
      assert.equal((await request("/polls", unchanged(poll))).status, 409)
      assert.equal((await request("/verdict", waiting.subject)).status, 409)
      assert.equal((await request("/commands", assign)).status, 409)
      assert.equal((await request("/deliveries/verify/guard")).status, 404)
    }
  } finally {
    writeFileSync(modulePath, wasm, { mode: 0o600 })
  }
  assert.deepEqual(verdict(first, 3), waiting)
  // Both the command and its newly digested snapshot agree with each
  // other. The reviewed activation must still fence an extended wait.
  for (const seconds of [undefined, 121]) {
    const change = (record) => (record.queue_seconds = seconds)
    const extend = (request) => {
      const cmd = capture(structuredClone(request), change)
      change(cmd.graph)
      return cmd
    }
    assert.equal(
      (await request("/deliveries", { ...pending, admission: extend(pending.admission) })).status,
      409,
    )
    assert.equal((await request("/commands", extend(poll))).status, 409)
    assert.equal((await request("/polls", extend(poll))).status, 409)
  }
  for (const change of [
    (s) => (s.files.find((f) => f.name === "version").text = "new\n"),
    (s) => (s.files.find((f) => f.name === script).text = "echo substituted\n"),
    (s) => (s.files.find((f) => f.name === "version").name = "other"),
    (s) => (s.files.find((f) => f.name === "version").text = "v".repeat(8193)),
    (s) => (s.libraries[0].digest = "e".repeat(64)),
    (s) => (s.plan.stages[0].tasks[0].script = "exit 0"),
    (s) => (s.module = first.padEnd(64, "0")),
    (s) => (s.base = approved),
    (s) => (s.scope = "local"),
    (s) => (s.extra = "unknown"),
  ]) {
    const invalid = capture(pending.admission, change)
    assert.equal((await request("/deliveries", { ...pending, admission: invalid })).status, 409)
    assert.equal((await request("/commands", capture(poll, change))).status, 409)
    assert.equal((await request("/polls", capture(poll, change))).status, 409)
  }
  assert.equal((await request("/deliveries/verify/guard")).status, 404)
  assert.equal(verdict(first, 3, "").state, "missing")
  git("update-ref", "refs/heads/main", approved, first)
  git("update-ref", "-d", "refs/danube/merge/next", first)
  // A missing active object blocks fresh decisions but preserves the old
  // delivery, and restoring those exact bytes allows the original run.
  rmSync(object(admission.source))
  assert.equal((await request(explainPath)).status, 409)
  assert.deepEqual(await (await request("/deliveries", { ...redelivery, event: one.event })).json(), one)
  assert.equal((await request("/verdict", waiting.subject)).status, 409)
  assert.equal((await request("/commands", assign)).status, 409)
  assert.equal(json("status", one.run).revision, 1)
  writeFileSync(object(admission.source), original, { mode: 0o600 })
  assert.deepEqual(verdict(first, 3), waiting)
  poll.source = capture(poll, () => {}).source
  pending.admission = capture(pending.admission, () => {})
  assert.equal((await request("/commands", pending.admission)).status, 409)
  for (const change of [
    (graph) => (graph.checkout.definition = first),
    (graph) => (graph.checkout.provider = "d".repeat(64)),
    (graph) => (graph.checkout.branch = "branch"),
    (graph) => (graph.stages[0].jobs[0].recipe = "f".repeat(64)),
    (graph) => (graph.image = "d".repeat(64)),
    (graph) => (graph.worker = "c".repeat(64)),
  ]) {
    const changed = structuredClone(pending)
    change(changed.admission.graph)
    assert.equal((await request("/deliveries", changed)).status, 409)
    const altered = structuredClone(poll)
    change(altered.graph)
    assert.equal((await request("/commands", altered)).status, 409)
  }
  assert.equal((await request("/commands", { ...poll, key: "other" })).status, 409)
  assert.equal((await request("/commands", { kind: "start", key: poll.key, source: "manual" })).status, 409)
  json("pause", "verify", activation)
  assert.equal(json(...why("original")).current.paused, true)
  assert.equal((await request("/verdict", waiting.subject)).status, 409)
  assert.match(cli(query(first), 2), /paused/)
  assert.equal((await request("/commands", poll)).status, 409)
  assert.equal((await request("/polls", poll)).status, 409)
  assert.equal((await request("/deliveries", pending)).status, 409)
  assert.equal((await request("/deliveries/verify/guard")).status, 404)
  assert.deepEqual(await (await request("/deliveries", { ...redelivery, event: one.event })).json(), one)
  json("unpause", "verify", activation)
  const lost = await request("/deliveries", redelivery)
  assert.equal(lost.status, 200)
  await lost.body.cancel()
  await kill()
  write("version", "good\n")
  const second = commit("Replacement")
  git("update-ref", ref, second, first)
  await serve()
  const recovered = json(...args("lost", first))
  assert.equal(recovered.observed, first)
  assert.equal(recovered.run, one.run)
  assert.equal(json("status", one.run).queue_deadline, deadline)
  const conflict = { event: { ...redelivery.event, subject: approved }, observed: second, admission: null }
  assert.equal((await request("/deliveries", conflict)).status, 409)
  const two = json(...args("updated", second))
  assert.notEqual(two.run, one.run)
  assert.equal(two.observed, second)
  assert.equal(json(...args("delayed", first)).run, one.run)
  git("update-ref", "-d", ref)
  const previous = json(...why("delayed"))
  assert.equal(previous.reason, "previously_admitted")
  assert.equal(previous.receipt.observed, second)
  assert.equal(previous.receipt.run, one.run)
  assert.equal(previous.result.source, explanation.result.source)
  assert.deepEqual(json(...args("original", first)), one)
  for (const [delivery, conclusion] of [
    [one, "failed"],
    [two, "succeeded"],
  ]) {
    cli(["supervise", "--once"])
    const status = json("status", delivery.run)
    assert.equal(status.conclusion, conclusion)
    assert.equal(status.jobs[0].id, "read")
    assert.equal(status.checkout.subject, delivery.event.subject)
    assert.equal(status.checkout.definition, approved)
    assert.equal(status.checkout.merge_group, "batch")
    const check = verdict(delivery.event.subject, conclusion === "succeeded" ? 0 : 1)
    assert.equal(check.run, delivery.run)
    assert.equal(check.revision, status.revision)
    assert.equal(check.state, conclusion)
    assert.equal(check.source, status.source)
    assert.equal(check.definition, approved)
  }
  await kill()
  assert.equal(verdict(first, 1).run, one.run)
  assert.equal(json(...why("delayed")).result.conclusion, "failed")
  assert.equal(json(...why("updated")).result.conclusion, "succeeded")
  assert.equal(json(...why("push")).reason, "tip_moved")
  assert.equal(verdict(second, 0).run, two.run)
  assert.equal(verdict(second, 3, "").state, "missing")
  assert.equal(readFileSync(protectedFile, "utf8"), value)
  if (process.env.DANUBE_TEST_BUNDLE)
    console.log(
      JSON.stringify({
        exercise: "deliveries",
        activation,
        approved,
        initial: verdict(first, 1),
        replacement: verdict(second, 0),
        recovered,
      }),
    )
  const verifiedSource = object(verdict(second, 0).source)
  const savedSnapshot = readFileSync(verifiedSource)
  writeFileSync(verifiedSource, original)
  assert.match(cli(why("updated"), 2), /explanation unavailable/)
  cli(query(second), 2)
  writeFileSync(verifiedSource, savedSnapshot)
  assert.equal(verdict(second, 0).run, two.run)
  const changed = new DatabaseSync(database)
  const saved = changed.prepare("SELECT graph FROM runs WHERE id=?").get(two.run).graph
  const different = JSON.parse(saved)
  different.stages[0].jobs[0].label = "Different"
  changed.prepare("UPDATE runs SET graph=? WHERE id=?").run(JSON.stringify(different), two.run)
  changed.close()
  assert.match(cli(query(second), 2), /Database error/)
  assert.match(cli(why("updated"), 2), /Database error/)
  const verified = new DatabaseSync(database)
  verified.prepare("UPDATE runs SET graph=? WHERE id=?").run(saved, two.run)
  assert.equal(verified.prepare("SELECT count(*) n FROM deliveries").get().n, 6)
  assert.equal(verified.prepare("SELECT count(*) n FROM runs").get().n, 3)
  assert.deepEqual(verified.prepare("PRAGMA foreign_key_check").all(), [])
  // A displaced tip creates no run. Its activation still has to belong
  // to the registration history, even if all admitted runs are intact.
  const displacedEvent = verified.prepare("SELECT event FROM deliveries WHERE delivery='push'").get().event
  const updateEvent = verified.prepare("UPDATE deliveries SET event=? WHERE delivery='push'")
  const audit = () => spawnSync(controller, ["audit"], { cwd: state, env, encoding: "utf8" })
  assert.equal(audit().status, 0)
  const offline = (...args) =>
    execFileSync(controller, args, { cwd: state, env, stdio: "pipe", encoding: "utf8" })
  const prior = pinHistory(home, "deliveries", offline)
  assert.equal(prior.data.sources.deliveries.seq, 6)
  const changeObservation = verified.prepare("UPDATE deliveries SET observed=? WHERE delivery='push'")
  changeObservation.run(second)
  offline("audit")
  assert.throws(() => offline("audit", "--history", ...prior.args), /History divergence: source/)
  changeObservation.run(approved)
  assert.deepEqual(pinHistory(home, "unchanged", offline, prior.args).data, prior.data)
  updateEvent.run(JSON.stringify({ ...JSON.parse(displacedEvent), activation: "a".repeat(64) }))
  assert.match(cli(why("push"), 2), /explanation unavailable/)
  assert.equal(audit().status, 1)
  updateEvent.run(displacedEvent)
  assert.equal(audit().status, 0)
  verified.prepare("UPDATE deliveries SET run=? WHERE delivery='original'").run(two.run)
  verified.close()
  assert.match(cli(["delivery", "verify", "original"], 2), /Database error/)
  const backup = spawnSync(controller, ["backup", join(home, "archive")], {
    cwd: state,
    env,
    encoding: "utf8",
  })
  assert.equal(backup.status, 1)
  assert.match(backup.stderr, /Database error/)
  console.log(
    "Passed: independent preview, controller-side validator and pause checks, merge group replacement, exact results, duplicate and reordered delivery, lost HTTP response, restart and inconsistent receipt refusal",
  )
} finally {
  await kill()
  rmSync(home, { recursive: true, force: true })
}
