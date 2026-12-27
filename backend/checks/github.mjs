// Network opt-in: read a public repository and run a separately authored
// check over one text input. Never run the repository's own tools or code.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { readerAccount, enroll } from "./login-keys.mjs"
import { pinHistory } from "./history-pin.mjs"
import { publicRate } from "./github-rate.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-github-"))
const state = join(home, "state")
const app = join(home, "mirror")
const defs = join(home, "validators")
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
const git = (cwd, ...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim()
function commit(cwd) {
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "fixture")
  return git(cwd, "rev-parse", "HEAD")
}
function call(args, code = 0, cwd = app, config = env) {
  const proc = spawnSync(bin, args, { env: config, cwd, encoding: "utf8", timeout: 60000 })
  if (proc.error) throw proc.error
  assert.equal(proc.status, code, `${args[0]}: ${proc.stderr}`)
  if (code === 2) {
    assert.equal(proc.stdout, "")
    return proc.stderr
  }
  return JSON.parse(proc.stdout)
}
let server, base
async function serve() {
  server = spawn(controller, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  ;[base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
}
async function stop() {
  if (server && server.exitCode === null && !server.signalCode) {
    const exit = once(server, "exit")
    server.kill("SIGKILL")
    await exit
  }
  delete env.DANUBE_PORT
}
try {
  for (const dir of [state, app, defs]) mkdirSync(dir, { mode: 0o700 })
  execFileSync(controller, ["bootstrap"], { cwd: state, env })
  for (const dir of [app, defs]) git(dir, "init", "-q", "-b", "dev")
  mkdirSync(join(defs, "danube/pipelines"), { recursive: true })
  writeFileSync(
    join(defs, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"inspect",label:"Workspace declaration",files:["workspace.blood"],
        script:"grep -q '^Workspace ' workspace.blood && printf 'checked'" }
    plan.stages.push(ci.Stage { label:"Check",tasks:[task] })
}`,
  )
  const definition = commit(defs)
  writeFileSync(join(app, "workspace.blood"), "Workspace { members: [] }\n")
  const local = commit(app)
  // One reviewed, data-only validator against the head of a same-repo
  // pull request. Never import or execute the pull request's own code.
  const number = Number(process.env.DANUBE_PUBLIC_PULL ?? 42)
  assert.ok(Number.isSafeInteger(number) && number > 0)
  const repo = { id: 975734319, name: "anomalyco/opencode" }
  const pull = process.env.DANUBE_PUBLIC_PULL
    ? JSON.parse(
        execFileSync(
          "/usr/bin/curl",
          [
            "-q",
            "--silent",
            "--fail",
            "--max-time",
            "10",
            "--max-filesize",
            "262144",
            `https://api.github.com/repositories/${repo.id}/pulls/${number}`,
          ],
          { env },
        ),
      )
    : { base: { ref: "dev", sha: "b".repeat(40) } }
  const pr = { number, base: pull.base.sha }
  const checkPull = [
    "activate",
    "review",
    definition,
    pull.base.ref,
    "--definitions",
    defs,
    "--input",
    "workspace.blood",
  ]
  const source = ["--github", String(repo.id), repo.name]
  const target = ["--pull-request", String(number), pr.base]
  assert.match(call([...checkPull, ...target, "--plan"], 2), /Specify --github/)
  for (const pair of [
    ["0", pr.base],
    ["01", pr.base],
    ["1", "0".repeat(40)],
    ["1", "HEAD"],
  ]) {
    assert.match(
      call([...checkPull, ...source, "--pull-request", ...pair, "--plan"], 2),
      /Invalid pull request/,
    )
  }
  assert.match(
    call([...checkPull, ...source, ...target, "--cron", "0 * * * *", "--plan"], 2),
    /exclude schedules/,
  )
  writeFileSync(
    join(defs, "danube/pipelines/license.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"inspect",label:"License",files:["LICENSE"],script:"test -s LICENSE && printf checked" }
    plan.stages.push(ci.Stage { label:"Check",tasks:[task] })
}`,
  )
  const reviewed = commit(defs)
  const parameters = [
    reviewed,
    pull.base.ref,
    "--definitions",
    defs,
    "--pipeline",
    "license",
    "--input",
    "LICENSE",
    ...source,
    ...target,
  ]
  const review = ["activate", "review", ...parameters]
  const preview = call([...review, "--plan"]).after
  assert.deepEqual(preview.github, { ...repo, pull_request: pr })
  const revision = call([...review, "--expect", preview.activation]).activation
  const newBase = parameters.with(-1, pr.base === "a".repeat(40) ? "c".repeat(40) : "a".repeat(40))
  const changedBase = call(["replace", "review", revision, ...newBase, "--plan"])
  assert.notEqual(changedBase.after.activation, revision)
  assert.equal(changedBase.changes.length, 1)
  const watchPull = ["poll", "review"]
  const localRef = `refs/danube/github/${revision}`
  assert.match(call([...watchPull, "--plan"], 2), /show-ref/)
  const pullSecret = randomBytes(32).toString("hex")
  writeFileSync(join(state, `github-${revision}.key`), pullSecret, { mode: 0o600 })
  const pullDelivery = randomUUID()
  const identity = { id: repo.id, full_name: repo.name }
  const sample = {
    repository: identity,
    number,
    action: "synchronize",
    pull_request: {
      number,
      state: "open",
      url: `https://api.github.com/repos/${repo.name}/pulls/${number}`,
      base: { ref: pull.base.ref, sha: pr.base, repo: identity },
      head: { ref: "feature", sha: pull.head?.sha ?? local, repo: identity },
    },
  }
  const reviewQueue = ["pushes", "review", revision]
  async function notify(data, expected, kind = "pull_request", secret = pullSecret) {
    const body = JSON.stringify(data)
    const response = await fetch(`${base}/github/review/${revision}`, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-github-event": kind,
        "x-github-delivery": pullDelivery,
        "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
      },
    })
    assert.equal(response.status, expected)
    await response.body?.cancel()
  }
  await serve()
  await notify(sample, 401, "pull_request", "wrong")
  const setupPull = { repository: identity, hook_id: 1, hook: { id: 1, active: true, events: ["push"] } }
  await notify(setupPull, 409, "ping")
  setupPull.hook.events = ["pull_request"]
  await notify(setupPull, 204, "ping")
  await notify(sample, 204, "push")
  await notify({ ...sample, action: "closed" }, 204)
  await notify({ ...sample, number: number + 1 }, 409)
  await notify(
    { ...sample, number: number + 1, pull_request: { ...sample.pull_request, number: number + 1 } },
    204,
  )
  for (const change of [
    { state: "closed" },
    { base: { ...sample.pull_request.base, sha: newBase.at(-1) } },
    { head: { ...sample.pull_request.head, repo: { id: 1, full_name: "other/fork" } } },
  ])
    await notify({ ...sample, pull_request: { ...sample.pull_request, ...change } }, 409)
  assert.deepEqual(call(reviewQueue), { pending: [] })
  await notify(sample, 202)
  await notify(sample, 200)
  await notify({ ...sample, action: "opened" }, 409)
  await stop()
  const originalQueue = call(reviewQueue)
  assert.equal(originalQueue.pending.length, 1)
  assert.equal(originalQueue.pending[0].pull_action, "synchronize")
  assert.equal(originalQueue.pending[0].event.subject, sample.pull_request.head.sha)
  if (process.env.DANUBE_PUBLIC_PULL) {
    assert.equal(pull.state, "open")
    assert.equal(pull.head.repo.id, repo.id)
    const wrong = call(["activate", "wrong-base", ...newBase]).activation
    await serve()
    assert.match(call(["poll", "wrong-base", "--fetch", wrong], 2), /409/)
    assert.equal(call(["verdict", "wrong-base", wrong, pull.head.sha], 3).state, "missing")
    const refresh = ["refresh-base", "wrong-base", wrong]
    const proposal = call([...refresh, "--plan"])
    assert.deepEqual(proposal.after.github.pull_request, pr)
    assert.equal(proposal.after.snapshot, proposal.before.snapshot)
    const updated = call([...refresh, "--expect", proposal.after.activation])
    assert.equal(updated.activation, proposal.after.activation)
    assert.equal(call(["verdict", "wrong-base", updated.activation, pull.head.sha], 3).state, "missing")
    assert.match(call(["refresh-base", "wrong-base", updated.activation, "--plan"], 2), /unchanged/)
    const routed = call([...reviewQueue, "--next"])
    assert.equal(routed.event.subject, pull.head.sha)
    assert.ok(routed.run)
    const accepted = call([...watchPull, "--fetch", revision])
    assert.equal(accepted.receipt.run, routed.run)
    await notify(sample, 200)
    assert.deepEqual(call(reviewQueue), { pending: [] })
    assert.deepEqual(accepted.checkout.pull_request, pr)
    assert.equal(accepted.checkout.subject, pull.head.sha)
    assert.equal(git(app, "rev-parse", localRef), pull.head.sha)
    assert.equal(git(app, "rev-parse", "HEAD"), local)
    assert.equal(call(watchPull).receipt.run, accepted.receipt.run)
    const { worker } = JSON.parse(readFileSync(join(state, ".connection.json")))
    const view = await fetch(`${base}/runs/${accepted.receipt.run}`, {
      headers: { authorization: `Bearer ${worker}` },
    })
    assert.equal(view.status, 200)
    assert.equal((await view.json()).about.ref, `refs/pull/${number}/head`)
    execFileSync(bin, ["supervise", "--once"], { cwd: home, env, timeout: 60000 })
    const verdict = call(["verdict", "review", revision, pull.head.sha])
    assert.equal(verdict.state, "succeeded")
    assert.equal(verdict.definition, reviewed)
    assert.equal(verdict.run, accepted.receipt.run)
    assert.equal(call(["verdict", "review", revision, pr.base], 3).state, "missing")
    await stop()
    execFileSync(controller, ["audit"], { env, cwd: state })
    console.log(
      `Passed: ${repo.name} PR ${number} head ${pull.head.sha}, base ${pr.base}, run ${verdict.run}`,
    )
  }
  const remote = { id: 1497017216, name: "anomalyco/casket" }
  const start = ["activate", "public", definition, "dev", "--input", "workspace.blood"]
  const flags = ["--github", String(remote.id), remote.name]
  // An activation can review a local tag offline. Only the private
  // mirror ref and a separate GitHub observation can admit a check.
  const tagRef = "refs/tags/v0.1.0"
  const tagged = [
    "activate",
    "tagged",
    definition,
    "--tag",
    tagRef,
    "--input",
    "workspace.blood",
    "--definitions",
    defs,
    ...flags,
  ]
  git(app, "tag", "-a", "v0.1.0", "-m", "offline fixture", local)
  for (const extra of [
    ["--pull-request", "1", local],
    ["--merge-queue", local],
  ])
    assert.match(call([...tagged, ...extra, "--plan"], 2), /GitHub tags/)
  const proposedTag = call([...tagged, "--plan"]).after
  assert.deepEqual(proposedTag.github, remote)
  assert.deepEqual(proposedTag.tag, {
    reference: tagRef,
    object: git(app, "rev-parse", tagRef),
    commit: local,
  })
  const fake = call([...tagged, "--expect", proposedTag.activation]).activation
  const fakeMirror = `refs/danube/github/${fake}`
  assert.match(call(["poll", "tagged", "--plan"], 2), /tag/)
  git(app, "update-ref", fakeMirror, local)
  assert.match(call(["poll", "tagged", "--plan"], 2), /Git tag changed/)
  git(app, "update-ref", fakeMirror, proposedTag.tag.object)
  assert.deepEqual(call(["poll", "tagged", "--plan"]).checkout.tag, proposedTag.tag)
  for (const option of ["--watch", "--next"]) {
    assert.match(call(["pushes", "tagged", fake, option], 2), /explicit poll/)
  }
  if (process.env.DANUBE_PUBLIC_TAG === "1") {
    assert.match(call(["pushes", "tagged", fake, "--tip"], 2, home), /tag no longer matches/)
    assert.match(call(["poll", "tagged"], 2), /409/)
    assert.equal(call(["verdict", "tagged", fake, local], 3).state, "missing")
    assert.match(call(["poll", "tagged", "--fetch", fake], 2), /Git tag changed/)
    const object = git(app, "rev-parse", fakeMirror)
    assert.equal(object, "0eb7c6297c1d396d475bfcf4483b0d99e3294cda")
    assert.equal(git(app, "rev-parse", tagRef), proposedTag.tag.object)
    git(app, "update-ref", tagRef, object)
    const renew = ["replace", "tagged", fake, ...tagged.slice(2)]
    const proposal = call([...renew, "--plan"]).after
    assert.deepEqual(proposal.tag, { reference: tagRef, object, commit: object })
    const id = call([...renew, "--expect", proposal.activation]).activation
    const mirror = `refs/danube/github/${id}`
    git(app, "update-ref", tagRef, local)
    const args = ["poll", "tagged", "--fetch", id, "--expect"]
    assert.match(call([...args, local], 2), /differs from expected/)
    const accepted = call([...args, object])
    assert.deepEqual(accepted.checkout.tag, proposal.tag)
    assert.equal(git(app, "rev-parse", mirror), object)
    assert.equal(git(app, "rev-parse", tagRef), local)
    assert.equal(git(app, "rev-parse", "HEAD"), local)
    assert.equal(call(["poll", "tagged"]).receipt.run, accepted.receipt.run)
    execFileSync(bin, ["supervise", "--once"], { cwd: home, env, timeout: 60000 })
    const verdict = call(["verdict", "tagged", id, object])
    assert.equal(verdict.run, accepted.receipt.run)
    assert.equal(verdict.state, "succeeded")
    assert.deepEqual(call(["pushes", "tagged", id, "--tip"], 0, home).coverage, {
      verdict,
      archived: false,
      latest: null,
      report: null,
      tag: { approved: proposal.tag, latest: null },
    })
    execFileSync(controller, ["audit"], { env, cwd: state })
    console.log(`Passed: public GitHub ${remote.name} ${tagRef} ${object}, run ${verdict.run}`)
  }
  assert.match(call([...start, ...flags, "--plan"], 2), /separate --definitions/)
  const managed = [...start, "--definitions", defs]
  assert.match(call([...managed, "--github", "0", "a/b", "--plan"], 2), /Invalid GitHub/)
  const create = [...managed, ...flags]
  const { after } = call([...create, "--plan"])
  assert.deepEqual(after.github, remote)
  const { activation } = call([...create, "--expect", after.activation])
  const ref = `refs/danube/github/${activation}`
  assert.deepEqual(call(["registration", "public", "--history"]).items[0].github, remote)
  const replace = ["replace", "public", activation, ...managed.slice(2)]
  assert.match(call([...replace, "--plan"], 2), /Cannot remove GitHub/)
  const changed = call([...replace, "--github", "123", remote.name, "--plan"])
  assert.notEqual(changed.after.activation, activation)
  assert.equal(changed.changes.length, 1)
  const poll = ["poll", "public"]
  assert.match(call([...poll, "--fetch", "a".repeat(64)], 2), /current active/)
  assert.match(call(poll, 2), /show-ref/)
  assert.match(
    call(["deliver", "public", "test", activation, local, "--merge-group", "g"], 2),
    /merge group/,
  )
  git(app, "update-ref", ref, local)
  assert.equal(call([...poll, "--plan"]).checkout.subject, local)
  await serve()
  const keyFile = join(state, `github-${activation}.key`)
  const secret = randomBytes(32).toString("hex")
  const delivery = randomUUID()
  const push = {
    ref: "refs/heads/dev",
    repository: { id: remote.id, full_name: remote.name },
    before: "0".repeat(40),
    after: local,
    created: true,
    forced: false,
    deleted: false,
    sender: { login: "fixture" },
    commits: [],
  }
  const signature = (body) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`
  async function post(data, expected, extra = {}, target = `public/${activation}`) {
    const body = JSON.stringify(data, null, 2) + "\n"
    const response = await fetch(`${base}/github/${target}`, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-github-event": "push",
        "x-github-delivery": delivery,
        "x-hub-signature-256": signature(body),
        ...extra,
      },
    })
    assert.equal(response.status, expected, `webhook ${expected}`)
    await response.body?.cancel()
  }
  await post(push, 401)
  writeFileSync(keyFile, `${secret}\n`, { mode: 0o600 })
  chmodSync(keyFile, 0o644)
  await post(push, 401)
  chmodSync(keyFile, 0o600)
  const ping = {
    repository: push.repository,
    hook_id: 123,
    hook: { id: 123, active: true, events: ["push"], config: { content_type: "json" } },
    zen: "Fixture",
  }
  const setup = { "x-github-event": "ping" }
  const tagActivation = call(["registration", "tagged"]).activation
  writeFileSync(join(state, `github-${tagActivation}.key`), `${secret}\n`, { mode: 0o600 })
  const tagPath = `tagged/${tagActivation}`
  const tagHistory = ["pushes", "tagged", tagActivation, "--history"]
  const tagPin = call(["registration", "tagged", "--history"]).items[0].tag
  const tagCreate = { ...push, ref: tagRef, after: tagPin.object }
  const tagDelete = {
    ...tagCreate,
    created: false,
    deleted: true,
    before: tagPin.object,
    after: push.before,
  }
  const tagPost = (body, status, id = randomUUID()) =>
    post(body, status, { "x-github-delivery": id }, tagPath)
  await post(ping, 204, setup, tagPath)
  await post(tagCreate, 401, { "x-hub-signature-256": signature("wrong body") }, tagPath)
  await tagPost(push, 204)
  await tagPost({ ...tagCreate, ref: `${tagRef}-rc` }, 204)
  await tagPost({ ...tagCreate, repository: { ...push.repository, id: 1 } }, 409)
  await tagPost({ ...tagCreate, deleted: true }, 400)
  await tagPost({ ...tagCreate, after: push.before }, 400)
  await tagPost({ ...tagDelete, created: true }, 400)
  await tagPost({ ...tagDelete, after: local }, 400)
  assert.deepEqual(call(tagHistory), { items: [] })
  const creation = randomUUID()
  await tagPost(tagCreate, 202, creation)
  await tagPost(tagCreate, 200, creation)
  await tagPost(tagCreate, 409)
  await tagPost(tagDelete, 409, creation)
  await tagPost(tagDelete, 202)
  await tagPost({ ...tagCreate, sender: { login: "second" } }, 202)
  const moved = { ...tagCreate, created: false, forced: true, before: tagPin.object, after: "f".repeat(40) }
  await tagPost(moved, 202)
  const tagPage = call(tagHistory)
  assert.deepEqual(
    tagPage.items.map(({ push }) => push.tag.action),
    ["updated", "created", "deleted", "created"],
  )
  for (const { push: entry, outcome } of tagPage.items) {
    assert.deepEqual(outcome, { kind: "tag_observed", approved: tagPin })
    assert.equal(entry.tag.reference, tagRef)
  }
  assert.equal(tagPage.items[0].push.event.subject, moved.after)
  assert.equal(tagPage.items[0].push.forced, true)
  assert.equal(tagPage.items[2].push.event.subject, push.before)
  assert.equal(tagPage.items[2].push.before, tagPin.object)
  assert.equal(tagPage.items[3].push.event.id.delivery, `github-${creation}`)
  assert.doesNotMatch(JSON.stringify(tagPage), /sender|fixture|signature/)
  call(["pause", "tagged", tagActivation])
  await tagPost(tagCreate, 409, creation)
  assert.deepEqual(call(tagHistory), tagPage)
  call(["unpause", "tagged", tagActivation])
  await post(ping, 401, { ...setup, "x-hub-signature-256": signature("wrong body") })
  await post(ping, 204, setup)
  await post({ ...ping, hook: { ...ping.hook, events: ["*"] } }, 204, setup)
  await post({ ...ping, repository: { ...ping.repository, id: 1 } }, 409, setup)
  await post({ ...ping, hook_id: 124 }, 409, setup)
  await post({ ...ping, hook: { ...ping.hook, active: false } }, 409, setup)
  await post({ ...ping, hook: { ...ping.hook, events: ["issues"] } }, 409, setup)
  await post(ping, 400)
  await post(push, 400, { "x-github-event": "issues" })
  await post(push, 401, { "x-hub-signature-256": signature(JSON.stringify(push)) })
  await post(push, 400, { "x-github-event": "ping" })
  await post(push, 400, { "x-github-delivery": "bogus" })
  await post(push, 403, { origin: new URL(base).origin })
  await post({ ...push, deleted: true, after: "0".repeat(40) }, 204)
  await post({ ...push, ref: "refs/heads/another" }, 204)
  await post({ ...push, repository: { ...push.repository, id: 1 } }, 409)
  await post({ ...push, repository: { ...push.repository, full_name: "other/casket" } }, 409)
  await post({ ...push, after: "0".repeat(40) }, 400)
  const pushes = ["pushes", "public", activation]
  assert.deepEqual(call([...pushes, "--next"]), { pending: [] })
  // Match the exact raw-body limit with a realistic ignored field.
  push.commits = [{ message: "" }]
  const padding = 262144 - Buffer.byteLength(JSON.stringify(push, null, 2) + "\n")
  push.commits[0].message = "a".repeat(padding + 1)
  await post(push, 413)
  push.commits[0].message = "a".repeat(padding)
  await post(push, 202)
  await post(push, 200)
  await post({ ...push, forced: true }, 409)
  await post(push, 409, { "x-github-delivery": randomUUID() })
  const queue = call(pushes)
  assert.equal(queue.pending.length, 1)
  const pending = queue.pending[0]
  const history = [...pushes, "--history"]
  const expected = (kind) => ({ items: [{ push: pending, outcome: { kind } }] })
  assert.deepEqual(call(history), expected("pending"))
  assert.match(call([...history, `github-${pullDelivery}`], 2), /Cannot verify/)
  assert.match(call([...history, delivery], 2), /Usage/)
  assert.equal(pending.event.subject, local)
  assert.equal(pending.event.id.delivery, `github-${delivery}`)
  assert.deepEqual(call([...pushes, "--after", pending.event.id.delivery]), { pending: [] })
  assert.match(call([...pushes, "--delivery", `github-${randomUUID()}`], 2), /No matching pending/)
  assert.match(call([...pushes, "--after", delivery], 2), /Usage/)
  assert.equal(
    pending.payload,
    createHash("sha256")
      .update(JSON.stringify(push, null, 2) + "\n")
      .digest("hex"),
  )
  assert.doesNotMatch(JSON.stringify(queue), /sender|fixture|signature/)
  const { viewer, worker } = JSON.parse(readFileSync(join(state, ".connection.json")))
  const tagQueue = await fetch(`${base}/pushes/${tagPath}`, {
    headers: { authorization: `Bearer ${worker}` },
  })
  assert.equal(tagQueue.status, 200)
  assert.deepEqual(await tagQueue.json(), { pending: [] })
  const tagCoverage = (commit) =>
    fetch(`${base}/check-coverage`, {
      method: "POST",
      headers: { authorization: `Bearer ${worker}`, "content-type": "application/json" },
      body: JSON.stringify({ registration: "tagged", activation: tagActivation, commit }),
    })
  const wrongTag = await tagCoverage(moved.after)
  assert.equal(wrongTag.status, 409)
  await wrongTag.body?.cancel()
  const checkedTag = await tagCoverage(tagPin.commit)
  assert.equal(checkedTag.status, 200)
  assert.deepEqual((await checkedTag.json()).tag, { approved: tagPin, latest: tagPage.items[0] })
  const coverage = async (credential, commit, status) => {
    const r = await fetch(`${base}/check-coverage`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ registration: "public", activation, commit }),
    })
    assert.equal(r.status, status)
    if (r.ok) return r.json()
    await r.body?.cancel()
  }
  await coverage(viewer, local, 401)
  await coverage(worker, "0".repeat(40), 400)
  assert.deepEqual(await coverage(worker, local, 200), {
    latest: expected("pending").items[0],
    verdict: call(["verdict", "public", activation, local], 3),
    archived: false,
    report: null,
  })
  const forbidden = await fetch(`${base}/pushes/public/${activation}`, {
    headers: { authorization: `Bearer ${viewer}` },
  })
  assert.equal(forbidden.status, 401)
  await forbidden.body?.cancel()
  const denied = await fetch(`${base}/push-history`, {
    method: "POST",
    headers: { authorization: `Bearer ${viewer}`, "content-type": "application/json" },
    body: JSON.stringify({ registration: "public", activation }),
  })
  assert.equal(denied.status, 401)
  await denied.body?.cancel()
  const exact = async (deliveries, status, extra = {}) => {
    const r = await fetch(`${base}/push-history`, {
      method: "POST",
      headers: { authorization: `Bearer ${worker}`, "content-type": "application/json" },
      body: JSON.stringify({ registration: "public", activation, deliveries, ...extra }),
    })
    assert.equal(r.status, status)
    if (r.ok) return r.json()
    await r.body?.cancel()
  }
  const id = pending.event.id.delivery
  assert.deepEqual(await exact([`github-${pullDelivery}`, id], 200), expected("pending"))
  assert.deepEqual(await exact([`github-${randomUUID()}`], 200), { items: [] })
  await exact([id, id], 400)
  await exact([id], 400, { before: id })
  await exact(
    Array.from({ length: 17 }, () => `github-${randomUUID()}`),
    400,
  )
  await stop()
  assert.deepEqual(call(tagHistory, 0, home), tagPage)
  assert.deepEqual(call(pushes), queue)
  assert.deepEqual(call(history), expected("pending"))
  const archive = join(home, "archive")
  const offline =
    (cwd) =>
    (...args) =>
      execFileSync(controller, args, { cwd, env, encoding: "utf8", stdio: "pipe" })
  const captured = pinHistory(home, "intake", offline(state))
  assert.equal(captured.data.sources.pushes.seq, 6)
  publicRate({ root, bin, home, state, app, env, activation, tagActivation, pending })
  const manifest = execFileSync(controller, ["backup", archive], {
    cwd: state,
    env,
    encoding: "utf8",
  }).trim()
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  const recovered = offline(restored)
  recovered("restore", archive, manifest, "--history", ...captured.args)
  assert.ok(!existsSync(join(restored, `github-${activation}.key`)))
  assert.ok(!existsSync(join(restored, `github-${revision}.key`)))
  const recovery = { ...env, DANUBE_STATE: restored }
  assert.deepEqual(call(tagHistory, 0, home, recovery), tagPage)
  assert.ok(!existsSync(join(restored, `github-${tagActivation}.key`)))
  assert.deepEqual(call(history, 0, home, recovery), expected("restored"))
  const generation = call(["doctor"], 0, app, recovery).controller.recovery.generation
  call(["unpause", "public", activation, "--recovery", generation], 0, app, recovery)
  assert.deepEqual(call(pushes, 0, app, recovery), { pending: [] })
  assert.deepEqual(call(history, 0, home, recovery), expected("restored"))
  assert.match(
    call([...pushes, "--delivery", pending.event.id.delivery], 2, app, recovery),
    /No matching pending/,
  )
  call(["unpause", "review", revision, "--recovery", generation], 0, app, recovery)
  assert.deepEqual(call(reviewQueue, 0, app, recovery), { pending: [] })
  const db = new DatabaseSync(join(restored, "danube.db"))
  try {
    const row = db.prepare("SELECT record FROM github_pushes WHERE registration='public'").get()
    assert.deepEqual(JSON.parse(row.record), pending)
    const stored = db.prepare("SELECT record FROM github_pushes WHERE registration='review'").get()
    assert.deepEqual(JSON.parse(stored.record), originalQueue.pending[0])
    assert.equal(db.prepare("SELECT count(*) AS n FROM deliveries WHERE registration='tagged'").get().n, 0)
    const change = db.prepare(
      "UPDATE github_pushes SET record=?,checksum=? WHERE registration='tagged' AND delivery=?",
    )
    const rewrite = (value) => {
      const body = JSON.stringify(value)
      change.run(body, createHash("sha256").update(body).digest("hex"), value.event.id.delivery)
    }
    const original = tagPage.items[0].push
    // Both versions are valid normalized events with matching local checksums.
    rewrite({ ...original, forced: false })
    recovered("audit")
    assert.throws(() => recovered("audit", "--history", ...captured.args), /History divergence: source/)
    rewrite({ ...original, tag: { ...original.tag, reference: "refs/tags/other" } })
    assert.equal(spawnSync(controller, ["audit"], { cwd: restored, env }).status, 1)
    call(tagHistory, 2, home, recovery)
    rewrite(original)
    recovered("audit", "--history", ...captured.args)
    db.exec("DELETE FROM github_pushes WHERE registration='tagged'")
    assert.throws(() => recovered("audit"))
    // A compacted journal is internally consistent but diverges from
    // the original witnessed history.
    const remaining = db.prepare("SELECT seq FROM github_pushes ORDER BY seq").all()
    assert.equal(remaining.length, 2)
    const move = db.prepare("UPDATE github_pushes SET seq=? WHERE seq=?")
    remaining.forEach(({ seq }, i) => move.run(i + 1, seq))
    recovered("audit")
    assert.throws(() => recovered("audit", "--history", ...captured.args), /History divergence: source/)
    db.exec("UPDATE github_pushes SET record='{}'")
  } finally {
    db.close()
  }
  assert.equal(spawnSync(controller, ["audit"], { cwd: restored, env }).status, 1)
  call(history, 2, home, recovery)
  await serve()
  await post(push, 200)
  call(["pause", "public", activation])
  await coverage(JSON.parse(readFileSync(join(state, ".connection.json"))).worker, local, 409)
  assert.deepEqual(call(history), expected("paused"))
  await post(ping, 409, setup)
  await post(push, 409)
  call([...pushes, "--next"], 2)
  call([...pushes, "--watch"], 2)
  call(["unpause", "public", activation])
  assert.deepEqual(call(pushes), queue)
  assert.deepEqual(call(history), expected("pending"))
  if (process.env.DANUBE_PUBLIC_GITHUB !== "1") {
    const update = [...replace, "--github", "123", remote.name]
    assert.match(call([...update, "--expect", changed.after.activation], 2), /differs from preview/)
    const refreshed = call([...update, "--plan"])
    assert.equal(changed.after.prior_period, "0")
    assert.equal(refreshed.after.prior_period, "2")
    assert.deepEqual(refreshed.changes, changed.changes)
    assert.deepEqual(call(history), expected("pending"))
    const replaced = call([...update, "--expect", refreshed.after.activation])
    assert.deepEqual(call(history), expected("replaced"))
    assert.deepEqual(call(["pushes", "public", replaced.activation, "--history"]), { items: [] })
    console.log(
      "Passed: GitHub branch and PR activation, signed event intake, redelivery, restart and restore.",
    )
  } else {
    // A plausible commit and matching local ref cannot establish the remote tip.
    assert.match(call(poll, 2), /409/)
    assert.equal(call(["verdict", "public", activation, local], 3).state, "missing")
    const stale = call([...pushes, "--next"])
    const tip = [...pushes, "--tip"]
    const missing = call(tip, 3, home).coverage
    assert.equal(missing.verdict.state, "missing")
    assert.equal(missing.verdict.subject.commit, stale.observed)
    assert.equal(missing.latest, null)
    assert.equal(stale.run, null)
    assert.equal(stale.event.subject, local)
    const displaced = randomUUID()
    await post({ ...push, commits: [], after: "e".repeat(40) }, 202, { "x-github-delivery": displaced })
    const genuine = { ...push, after: stale.observed }
    const next = randomUUID()
    await post(genuine, 202, { "x-github-delivery": next })
    // The due poll must run between a displaced event and the still
    // pending genuine delivery. Both paths converge on the same check.
    const watch = spawn(bin, [...pushes, "--watch"], {
      cwd: app,
      env: { HOME: home, PATH: "/usr/bin", DANUBE_PORT: "auto", DANUBE_STATE: state },
      stdio: ["ignore", "pipe", "inherit"],
    })
    const results = []
    try {
      const signal = AbortSignal.timeout(90000)
      const lines = createInterface({ input: watch.stdout, signal })
      for await (const line of lines) {
        results.push(JSON.parse(line))
        if (results.length === 3) break
      }
    } finally {
      if (watch.signalCode === null && watch.exitCode === null) {
        const stopped = once(watch, "exit")
        watch.kill("SIGKILL")
        await stopped
      }
    }
    assert.equal(results.length, 3)
    const [moved, accepted, routed] = results
    assert.equal(moved.event.id.delivery, `github-${displaced}`)
    assert.equal(moved.run, null)
    assert.equal(moved.observed, stale.observed)
    assert.equal(routed.event.subject, stale.observed)
    assert.ok(routed.run)
    await post(genuine, 200, { "x-github-delivery": next })
    assert.deepEqual(call(pushes), { pending: [] })
    assert.equal(accepted.receipt.run, routed.run)
    const records = call(history).items
    assert.deepEqual(
      records.map((row) => row.outcome),
      [
        { kind: "matched", run: routed.run, observed: routed.observed },
        { kind: "moved", observed: moved.observed },
        { kind: "moved", observed: stale.observed },
      ],
    )
    assert.deepEqual(records[2].push, pending)
    const sha = accepted.checkout.subject
    assert.notEqual(sha, local)
    assert.equal(sha, git(app, "rev-parse", ref))
    assert.equal(git(app, "rev-parse", "HEAD"), local)
    assert.equal(git(app, "status", "--porcelain"), "")
    assert.ok(!existsSync(join(app, ".git/FETCH_HEAD")))
    assert.deepEqual(accepted.github, remote)
    assert.equal(call(poll).receipt.run, accepted.receipt.run)
    const key = join(home, "key")
    const id = "reader"
    const person = readerAccount(id, key)
    const rule = { validator: { registration: "public", activation }, subject: { kind: "member", id } }
    const roster = join(home, "members.json")
    writeFileSync(
      roster,
      JSON.stringify({ observed: new Date().toISOString(), members: [person], check_readers: [rule] }),
    )
    call(["roster", "set", "new", roster])
    enroll((...args) => call(args), person, key)
    const check = ["checks", new URL(base).port, id, "public", activation, sha, "--key", key]
    const publicEnv = { PATH: "/usr/bin", HOME: home }
    assert.equal(call(check, 3, home, publicEnv).state, "pending")
    rmSync(app, { recursive: true })
    rmSync(defs, { recursive: true })
    await post(genuine, 200, { "x-github-delivery": next })
    assert.deepEqual(call(["delivery", "public", `github-${next}`], 0, home), routed)
    assert.deepEqual(call(history, 0, home).items, records)
    execFileSync(bin, ["supervise", "--once"], { cwd: home, env, stdio: "pipe", timeout: 60000 })
    const result = call(check, 0, home, publicEnv)
    assert.equal(result.run, accepted.receipt.run)
    assert.equal(result.definition, definition)
    assert.equal(result.subject.commit, sha)
    assert.equal(result.state, "succeeded")
    assert.deepEqual(call(tip, 0, home).coverage, {
      verdict: result,
      latest: records[0],
      archived: false,
      report: null,
    })
    await stop()
    const later = pinHistory(home, "routed", offline(state), captured.args)
    assert.equal(later.data.sources.pushes.seq, 8)
    assert.equal(later.data.sources.deliveries.seq, captured.data.sources.deliveries.seq + 3)
    console.log(
      `Passed: public GitHub ${remote.name} dev ${sha}, independent ref check, Casket and signed CLI`,
    )
  }
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
