// Real Git, webhook intake, controller, evaluator and worker. During routing,
// replay the two GitHub endpoints in an isolated offline mount namespace.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHmac, randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { readerAccount, enroll } from "./login-keys.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-merge-"))
const [app, defs, source, state] = ["mirror", "defs", "source", "state"].map((name) => join(home, name))
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_STATE: state,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"), `Set ${name}`)
  env[name] = process.env[name]
}
const git = (cwd, ...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    env,
    cwd,
    encoding: "utf8",
  }).trim()
function commit(cwd) {
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "fixture")
  return git(cwd, "rev-parse", "HEAD")
}
function call(args, code = 0, offline = false) {
  const command = offline
    ? [
        "/usr/bin/bwrap",
        "--unshare-all",
        "--die-with-parent",
        "--ro-bind",
        "/usr",
        "/usr",
        "--symlink",
        "usr/lib",
        "/lib",
        "--symlink",
        "usr/lib",
        "/lib64",
        "--symlink",
        "usr/bin",
        "/bin",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--ro-bind",
        root,
        root,
        "--ro-bind",
        env.DANUBE_WASMTIME_LIB,
        env.DANUBE_WASMTIME_LIB,
        "--bind",
        home,
        home,
        "--bind",
        home,
        "/fixture",
        "--ro-bind",
        "/usr/bin/git",
        "/real/git",
        "--ro-bind",
        join(home, "git"),
        "/usr/bin/git",
        "--ro-bind",
        join(home, "curl"),
        "/usr/bin/curl",
        "--chdir",
        app,
        "--",
        bin,
      ]
    : [bin]
  const proc = spawnSync(command[0], [...command.slice(1), ...args], {
    env,
    cwd: app,
    timeout: 60000,
    encoding: "utf8",
  })
  if (proc.error) throw proc.error
  if (
    offline &&
    code === 0 &&
    proc.stderr.includes("fetch failed") &&
    existsSync(join(home, "fetch.log"))
  ) {
    throw new Error(readFileSync(join(home, "fetch.log"), "utf8"))
  }
  assert.equal(proc.status, code, `${args[0]}: ${proc.stderr}`)
  return code === 2 ? proc.stderr : JSON.parse(proc.stdout)
}
let server
async function stop() {
  if (server && server.exitCode === null && !server.signalCode) {
    const exited = once(server, "exit")
    server.kill("SIGKILL")
    await exited
  }
}
async function serve() {
  server = spawn(controller, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  const [url] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  return url
}
try {
  for (const cwd of [app, defs, source, state]) mkdirSync(cwd, { mode: 0o700 })
  for (const cwd of [app, defs, source]) git(cwd, "init", "-q", "-b", "release/v1")
  execFileSync(controller, ["bootstrap"], { cwd: state, env })
  mkdirSync(join(defs, "danube/pipelines"), { recursive: true })
  writeFileSync(
    join(defs, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"inspect",label:"Group",files:["version"],script:"grep -qx merged version" }
    plan.stages.push(ci.Stage { label:"Check",tasks:[task] })
}`,
  )
  const approved = commit(defs)
  writeFileSync(join(source, "version"), "base\n")
  const target = commit(source)
  const group = "pr-104-929f8209d40f77f4abc622a499c93a83babdbe64"
  const branch = `gh-readonly-queue/release/v1/${group}`
  git(source, "switch", "-qc", branch)
  writeFileSync(join(source, "version"), "merged\n")
  const head = commit(source)
  const args = [
    "activate",
    "queue",
    approved,
    "release/v1",
    "--definitions",
    defs,
    "--input",
    "version",
    "--github",
    "123",
    "example/project",
    "--merge-queue",
    target,
  ]
  for (const flags of [
    ["--pull-request", "42", target],
    ["--merge-queue", target],
    ["--cron", "0 * * * *"],
    ["--branch-queue", "latest"],
  ])
    call([...args, ...flags, "--plan"], 2)
  call([...args.slice(0, -1), "0".repeat(40), "--plan"], 2)
  const preview = call([...args, "--plan"]).after
  assert.match(call([...args.slice(0, -2).with(3, branch), "--plan"], 2), /temporary GitHub refs/)
  assert.equal(preview.github.queue_base, target)
  const { activation } = call([...args, "--expect", preview.activation])
  const queue = ["pushes", "queue", activation]
  const next = [...queue, "--next"]
  assert.deepEqual(call(next), { pending: [] })
  assert.match(call(["poll", "queue", "--plan"], 2), /merge group/)
  assert.match(call(["poll", "queue", "--fetch", activation], 2), /merge group/)
  const secret = randomBytes(32).toString("hex")
  writeFileSync(join(state, `github-${activation}.key`), secret, { mode: 0o600 })
  const id = randomUUID()
  const repository = { id: 123, full_name: "example/project" }
  const merge_group = {
    base_ref: "refs/heads/release/v1",
    base_sha: target,
    head_ref: `refs/heads/${branch}`,
    head_sha: head,
  }
  const sample = { repository, action: "checks_requested", merge_group }
  const url = await serve()
  async function post(data, expected, kind = "merge_group", key = secret, delivery = id) {
    const body = JSON.stringify(data)
    const response = await fetch(`${url}/github/queue/${activation}`, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-github-event": kind,
        "x-github-delivery": delivery,
        "x-hub-signature-256": `sha256=${createHmac("sha256", key).update(body).digest("hex")}`,
      },
    })
    assert.equal(response.status, expected)
    await response.body?.cancel()
  }
  await post(
    { repository, hook_id: 1, hook: { id: 1, active: true, events: ["merge_group"] } },
    204,
    "ping",
  )
  await post(sample, 401, "merge_group", "wrong")
  await post(sample, 204, "push")
  await post({ ...sample, action: "destroyed" }, 204)
  await post({ ...sample, repository: { ...repository, id: 124 } }, 409)
  await post({ ...sample, merge_group: { ...merge_group, base_ref: "refs/heads/main" } }, 204)
  for (const change of [
    { base_sha: head },
    { head_sha: target },
    { head_sha: "0".repeat(40) },
    { head_ref: "refs/heads/release/v1" },
    { head_ref: merge_group.head_ref + "/other" },
    { head_ref: `refs/heads/gh-readonly-queue/main/${group}` },
  ]) {
    await post({ ...sample, merge_group: { ...merge_group, ...change } }, 409)
  }
  const missing = randomUUID()
  const absent = (n) => ({
    ...sample,
    merge_group: { ...merge_group, head_ref: `refs/heads/gh-readonly-queue/release/v1/removed-${n}` },
  })
  await post(absent(0), 202, "merge_group", secret, missing)
  await post(sample, 202)
  await post(sample, 200)
  for (let n = 1; n <= 14; n++) await post(absent(n), 202, "merge_group", secret, randomUUID())
  const duplicate = randomUUID()
  await post({ ...sample, action_id: 2 }, 202, "merge_group", secret, duplicate)
  await stop()
  const pending = call(queue)
  assert.equal(pending.pending.length, 16)
  assert.equal(pending.pending[1].event.merge_group, group)
  assert.equal(pending.pending[1].event.subject, head)
  const last = call([...queue, "--after", pending.pending.at(-1).event.id.delivery])
  assert.deepEqual(
    last.pending.map((p) => p.event.id.delivery),
    [`github-${duplicate}`],
  )
  const selected = [...queue, "--delivery", `github-${id}`]
  // Only the reviewed remote URL and exact group refspec are mapped to
  // the test repository. All other Git operations use the regular binary.
  writeFileSync(
    join(home, "git"),
    `#!/usr/bin/bash
set -eu
args=("$@")
if [[ " $* " == *" fetch "* ]]; then
  exec 2>/fixture/fetch.log
  [[ "\${args[-2]}" == "https://github.com/example/project.git" ]]
  if [[ "\${args[-1]}" == +refs/heads/gh-readonly-queue/release/v1/removed-* ]]; then exit 1; fi
  [[ "\${args[-1]}" == "+refs/heads/${branch}:refs/danube/github/${activation}/${group}" ]]
  [[ " $* " == *" --depth=1 "* ]]
  args[-2]=file:///fixture/source
  export GIT_ALLOW_PROTOCOL=file
fi
exec -a "$0" /real/git "\${args[@]}"
`,
    { mode: 0o700 },
  )
  writeFileSync(
    join(home, "curl"),
    `#!/usr/bin/bash
set -eu
case "\${!#}" in
  https://api.github.com/repositories/123/git/ref/heads/release/v1) cat /fixture/base.json ;;
  https://api.github.com/repositories/123/git/ref/heads/${branch}) cat /fixture/head.json ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  )
  function reply(file, ref, sha) {
    const api = "https://api.github.com/repos/example/project/git"
    writeFileSync(
      join(home, file + ".json"),
      JSON.stringify({
        ref: `refs/heads/${ref}`,
        url: `${api}/refs/heads/${ref}`,
        object: { sha, type: "commit", url: `${api}/commits/${sha}` },
      }) + "\n200",
    )
  }
  reply("base", "release/v1", head)
  reply("head", branch, head)
  const refresh = ["refresh-base", "queue", activation]
  const updated = call([...refresh, "--plan"], 0, true)
  assert.equal(updated.after.github.queue_base, head)
  assert.equal(updated.before.snapshot, updated.after.snapshot)
  reply("base", "other", head)
  assert.match(call([...refresh, "--plan"], 2, true), /no longer matches/)
  reply("base", "release/v1", "f".repeat(40))
  assert.match(call([...refresh, "--expect", updated.after.activation], 2, true), /differs from preview/)
  assert.equal(call(["registration", "queue"]).activation, activation)
  reply("base", "release/v1", head)
  assert.match(call(selected, 2, true), /delivery conflict/i)
  reply("base", "release/v1", target)
  reply("head", branch, target)
  assert.match(call(selected, 2, true), /delivery conflict/i)
  assert.deepEqual(call(queue), pending)
  reply("head", branch, head)
  assert.match(
    call(["deliver", "queue", "manual", activation, head, "--merge-group", group], 2, true),
    /delivery conflict/i,
  )
  assert.match(call(next, 2, true), /fetch failed/)
  const watch = [...queue, "--watch"]
  assert.match(call(watch, 2, true), /fetch failed/)
  assert.deepEqual(call(queue), pending)
  // Restart after a missing group. Route the second event, then hit the
  // third (also deleted). No synthetic receipt is made for either failure.
  assert.match(call(watch, 2, true), /fetch failed/)
  const accepted = call(["delivery", "queue", `github-${id}`])
  assert.ok(accepted.run)
  assert.match(call(selected, 2, true), /No matching pending/)
  assert.equal(call([...queue, "--delivery", `github-${duplicate}`], 0, true).run, accepted.run)
  assert.deepEqual(
    call(queue).pending,
    pending.pending.filter((_, i) => i !== 1),
  )
  assert.equal(call([...queue, "--after", `github-${id}`]).pending.length, 14)
  const history = [...queue, "--history"]
  const page = call(history)
  assert.equal(page.items.length, 16)
  assert.equal(page.before, `github-${id}`)
  const matched = { kind: "matched", observed: head, run: accepted.run }
  assert.deepEqual(page.items[0].outcome, matched)
  assert.deepEqual(page.items.at(-1).outcome, matched)
  assert.ok(page.items.slice(1, -1).every((row) => row.outcome.kind === "pending"))
  assert.deepEqual(call([...history, page.before]), {
    items: [{ push: pending.pending[0], outcome: { kind: "pending" } }],
  })
  assert.match(call(next, 2, true), /fetch failed/)
  const check = ["verdict", "queue", activation, head]
  assert.equal(call(check, 3).state, "missing")
  assert.equal(call([...check, "--merge-group", "other"], 3).state, "missing")
  const waiting = call([...check, "--merge-group", group], 3)
  assert.equal(waiting.state, "pending")
  for (const dir of [app, defs, source]) rmSync(dir, { recursive: true })
  mkdirSync(app)
  const reader = join(home, "reader")
  mkdirSync(reader, { mode: 0o700 })
  const key = join(reader, "key")
  const member = readerAccount("ada", key)
  const rule = {
    subject: { kind: "member", id: member.id },
    validator: { registration: "queue", activation },
    group: { name: group, commit: head },
    organization: { name: "north" },
  }
  const check_organizations = [
    {
      id: rule.organization,
      registrations: ["queue"],
      members: [{ person: { name: member.id }, active: true, period: 1 }],
    },
  ]
  const roster = join(home, "roster.json")
  const grant = (revision, check_readers) => {
    writeFileSync(
      roster,
      JSON.stringify({
        members: [member],
        observed: new Date().toISOString(),
        check_readers,
        check_organizations,
      }),
    )
    const args = ["roster", "set", revision, roster]
    const preview = call([...args, "--plan"])
    const change = revision === "new" ? preview.impact.added : preview.impact.removed
    assert.deepEqual(change.check_readers, [{ rule, members: revision === "new" ? [] : ["ada"] }])
    return call([...args, "--expect", preview.digest]).revision
  }
  const port = new URL(await serve()).port
  env.DANUBE_PORT = "auto"
  grant("new", [rule])
  const { revision, plan } = enroll((...args) => call(args), member, key)
  assert.deepEqual(plan.impact.added.check_readers, [{ rule, members: ["ada"] }])
  const read = (commit, name, status, ...flags) => {
    const args = ["checks", port, member.id, "queue", activation, commit, "--organization", "north"]
    if (name !== null) args.push("--merge-group", name)
    const p = spawnSync(bin, [...args, "--key", key, ...flags], {
      cwd: reader,
      env: { HOME: reader, PATH: "/usr/bin" },
      encoding: "utf8",
      timeout: 15000,
    })
    if (p.error) throw p.error
    assert.equal(p.status, status, p.stderr)
    if (status === 2) {
      assert.equal(p.stdout, "")
      return p.stderr
    }
    return JSON.parse(p.stdout)
  }
  assert.deepEqual(read(head, group, 3), waiting)
  assert.match(read(head, null, 2), /HTTP 401/)
  assert.match(read(head, "other", 2), /HTTP 401/)
  assert.match(read(target, group, 2), /HTTP 401/)
  assert.match(read(head, "", 2), /Usage/)
  execFileSync(bin, ["supervise", "--once"], { cwd: home, env, timeout: 60000 })
  const result = call([...check, "--merge-group", group])
  assert.deepEqual(call(history), page)
  assert.deepEqual(read(head, group, 0, "--wait", "5"), result)
  grant(revision, [])
  assert.match(read(head, group, 2), /HTTP 401/)
  await stop()
  delete env.DANUBE_PORT
  assert.equal(result.run, accepted.run)
  assert.equal(result.definition, approved)
  assert.equal(result.state, "succeeded")
  const checkout = call(["status", accepted.run]).checkout
  assert.equal(checkout.queue_base, target)
  assert.equal(checkout.merge_group, group)
  const archive = join(home, "archive")
  const pin = execFileSync(controller, ["backup", archive], { cwd: state, env, encoding: "utf8" }).trim()
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  execFileSync(controller, ["restore", archive, pin], { cwd: restored, env })
  assert.ok(!existsSync(join(restored, `github-${activation}.key`)))
  env.DANUBE_STATE = restored
  const archived = call(history)
  assert.equal(archived.before, page.before)
  assert.deepEqual(archived.items[0], page.items[0])
  assert.deepEqual(archived.items.at(-1), page.items.at(-1))
  assert.ok(archived.items.slice(1, -1).every((row) => row.outcome.kind === "restored"))
  assert.equal(call([...history, page.before]).items[0].outcome.kind, "restored")
  const generation = call(["doctor"]).controller.recovery.generation
  call(["unpause", "queue", activation, "--recovery", generation])
  assert.deepEqual(call([...check, "--merge-group", group], 3), { archived: generation, verdict: result })
  assert.equal(call(check, 3).state, "missing")
  const db = new DatabaseSync(join(restored, "danube.db"))
  db.exec("DELETE FROM github_pushes")
  db.close()
  assert.equal(spawnSync(controller, ["audit"], { cwd: restored, env }).status, 1)
  console.log(
    `Passed: offline GitHub merge queue, signed intake, independent base and head checks, checkout removal, exact verdict, restore and missing event refusal: ${accepted.run}`,
  )
} finally {
  await stop()
  rmSync(home, { recursive: true, force: true })
}
