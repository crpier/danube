// Offline GitHub App checks. The outer namespace replaces network
// responses. The real credential-bearing Git process runs in a nested
// namespace with only a fresh bare mirror and an in-memory header.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"

// Exercise the real loopback operator channel inside the same offline
// namespace as the simulated provider. A viewer cannot request a write.
if (import.meta.filename === "/watch.mjs") {
  const [activation, commit, group, tip] = process.argv.slice(2)
  const root = process.env.DANUBE_BACKEND
  const state = process.env.DANUBE_STATE
  const first = async (proc) => {
    const [line] = await once(createInterface({ input: proc.stdout }), "line", {
      signal: AbortSignal.timeout(15000),
    })
    return line
  }
  const stop = async (proc) => {
    if (!proc || proc.exitCode !== null || proc.signalCode) return
    const exit = once(proc, "exit")
    proc.kill("SIGKILL")
    await exit
  }
  if (activation === "github-check") {
    const processWatch = spawn(join(root, "danube"), process.argv.slice(2), {
      stdio: ["ignore", "pipe", "inherit"],
    })
    try {
      process.stdout.write((await first(processWatch)) + "\n")
    } finally {
      await stop(processWatch)
    }
    process.exit(0)
  }
  const server = spawn(join(root, "danube-controller"), ["serve"], {
    cwd: state,
    stdio: ["ignore", "pipe", "inherit"],
  })
  let watch
  try {
    const base = await first(server)
    if (activation === "replace") {
      // Arrange for the mock provider to deliver another authentic creation
      // while the CLI is still observing the approved object over HTTP.
      const key = readFileSync(join(state, `github-${group}.key`), "utf8")
      const body = JSON.stringify({
        repository: { id: 465, full_name: "example/project" },
        ref: "refs/tags/versions/v1",
        before: "0".repeat(40),
        after: readFileSync("/input/tag", "utf8"),
        created: true,
        deleted: false,
        forced: false,
        sender: { login: randomUUID() },
      })
      writeFileSync(
        "/out/racing-tag",
        JSON.stringify({
          url: `${base}/github/tagged/${group}`,
          body,
          delivery: randomUUID(),
          signature: createHmac("sha256", key).update(body).digest("hex"),
        }),
      )
      const result = spawnSync(join(root, "danube"), process.argv.slice(2), {
        env: { ...process.env, DANUBE_PORT: "auto" },
        encoding: "utf8",
        timeout: 20000,
      })
      assert.equal(result.status, 2, result.stdout)
      assert.equal(result.stdout, "")
      assert.match(result.stderr, /Tag creation receipt changed/)
      await stop(server)
      process.stdout.write("true\n")
      process.exit(0)
    }
    const { viewer, worker } = JSON.parse(readFileSync(join(state, ".connection.json")))
    const tagIntake = group === "tag-create" && commit === "intake"
    const branchIntake = group === "branch" && commit === "intake"
    const registration = tagIntake ? "tagged" : group && !branchIntake ? "queue" : "private"
    const subject = { registration, activation, commit, ...(group && { merge_group: group }) }
    const turn = async (auth, after, status) => {
      const reply = await fetch(`${base}/github-check/${group ? "groups" : "unknown"}`, {
        method: "POST",
        headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
        body: JSON.stringify({ registration, activation, after }),
      })
      assert.equal(reply.status, status)
      if (status === 200) return reply.json()
      await reply.body?.cancel()
    }
    await turn(viewer, 0, 401)
    await turn(worker, -1, 400)
    if (tip) {
      const cursor = join(state, "locks", `github-unknown-${activation}`)
      const after = existsSync(cursor) ? Number(readFileSync(cursor)) : 0
      assert.deepEqual((await turn(worker, after, 200)).subject, subject)
    }
    if (group && commit === "intake") {
      const key = readFileSync(join(state, `github-${activation}.key`), "utf8")
      const events = branchIntake
        ? [
            {
              ref: "refs/heads/main",
              before: "0".repeat(40),
              after: readFileSync("/input/head", "utf8"),
              created: true,
              deleted: false,
              forced: false,
            },
          ]
        : tagIntake
          ? [
              {
                ref: "refs/tags/versions/v1",
                before: "0".repeat(40),
                after: readFileSync("/input/tag", "utf8"),
                created: true,
                deleted: false,
                forced: false,
                sender: { login: randomUUID() },
              },
            ]
          : JSON.parse(readFileSync("/input/groups")).map((merge_group) => ({
              action: "checks_requested",
              merge_group,
            }))
      for (const event of events) {
        const body = JSON.stringify({
          repository: { id: 465, full_name: "example/project" },
          ...event,
        })
        const reply = await fetch(`${base}/github/${registration}/${activation}`, {
          method: "POST",
          body,
          headers: {
            "content-type": "application/json",
            "x-github-event": tagIntake || branchIntake ? "push" : "merge_group",
            "x-github-delivery": randomUUID(),
            "x-hub-signature-256": `sha256=${createHmac("sha256", key).update(body).digest("hex")}`,
          },
        })
        assert.equal(reply.status, 202)
        await reply.body?.cancel()
      }
      if (!tagIntake && !branchIntake) assert.equal((await turn(worker, 0, 200)).through, 0)
      process.stdout.write("true\n")
    }
    if (commit === "track") {
      watch = spawn(join(root, "danube"), ["pushes", registration, activation, "--watch", "--track"], {
        env: { ...process.env, DANUBE_PORT: "auto" },
        stdio: ["ignore", "pipe", "inherit"],
      })
      const receipts = []
      for await (const line of createInterface({
        input: watch.stdout,
        signal: AbortSignal.timeout(20000),
      })) {
        const receipt = JSON.parse(line)
        receipts.push(receipt)
        if (receipt.event.tip) break
      }
      assert.ok(receipts.at(-1)?.event.tip)
      process.stdout.write(JSON.stringify(receipts) + "\n")
    } else if (commit !== "intake") {
      for (const [auth, extra, status] of [
        [viewer, {}, 401],
        [worker, { conclusion: "success" }, 400],
      ]) {
        const response = await fetch(`${base}/github-check`, {
          method: "POST",
          headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
          body: JSON.stringify({ subject, action: "publish", ...extra }),
        })
        assert.equal(response.status, status)
        await response.body?.cancel()
      }
      watch = spawn(join(root, "danube"), ["github-check", registration, activation, "--watch"], {
        env: { ...process.env, DANUBE_PORT: "auto" },
        stdio: ["ignore", "pipe", "inherit"],
      })
      const lines = createInterface({ input: watch.stdout, signal: AbortSignal.timeout(15000) })
      const output = lines[Symbol.asyncIterator]()
      if (tip) {
        const current = JSON.parse((await output.next()).value).receipt
        assert.equal(current.verdict.subject.commit, tip)
        assert.equal(current.phase, "confirmed")
      }
      const line = (await output.next()).value
      assert.deepEqual(JSON.parse(line).receipt.verdict.subject, subject)
      process.stdout.write(line + "\n")
    }
  } finally {
    await stop(watch)
    await stop(server)
  }
  process.exit(0)
}

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-private-"))
const [repo, defs, source, state, out, input] = ["mirror", "defs", "source", "state", "out", "input"].map(
  (n) => join(home, n),
)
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
  assert.ok(process.env[name]?.startsWith("/"))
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
const token = "ghs_123_eyJ.mock-token.abc_def"
const encoded = Buffer.from(`x-access-token:${token}`).toString("base64")
const record = join(out, "requests")
function call(args, code = 0, mode = "", watch = false) {
  writeFileSync(record, "")
  writeFileSync(join(input, "mode"), mode)
  const command = mode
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
        "/etc/resolv.conf",
        "/etc/resolv.conf",
        "--ro-bind",
        "/etc/ssl/certs/ca-certificates.crt",
        "/etc/ssl/certs/ca-certificates.crt",
        "--ro-bind",
        root,
        root,
        "--ro-bind",
        env.DANUBE_WASMTIME_LIB,
        env.DANUBE_WASMTIME_LIB,
        "--bind",
        home,
        home,
        "--ro-bind",
        input,
        "/input",
        "--bind",
        out,
        "/out",
        "--ro-bind",
        process.execPath,
        "/node",
        "--ro-bind",
        join(import.meta.dirname, "github-app.mjs"),
        "/provider.mjs",
        "--ro-bind",
        import.meta.filename,
        "/watch.mjs",
        "--ro-bind",
        join(home, "curl"),
        "/usr/bin/curl",
        "--ro-bind",
        existsSync(source) ? source : input,
        "/usr/share/doc",
        "--ro-bind",
        "/usr/bin/git",
        "/usr/bin/yes",
        "--ro-bind",
        join(home, "git"),
        "/usr/bin/git",
        "--chdir",
        repo,
        "--",
        ...(watch === "cycle" ? ["/usr/bin/bash", "/input/cycle"] : watch ? ["/node", "/watch.mjs"] : [bin]),
      ]
    : [bin]
  const child = spawnSync(command[0], [...command.slice(1), ...args], {
    env,
    cwd: repo,
    encoding: "utf8",
    timeout: 60000,
  })
  if (child.error) throw child.error
  for (const secret of [token, encoded, "PRIVATE KEY", "eyJhbGci"])
    assert.ok(!(child.stdout + child.stderr).includes(secret))
  assert.equal(child.status, code, `${args[0]} (${mode}): ${child.stderr} ${child.stdout}`)
  if (args[2] === "--gate" && watch === "cycle") return
  if (code === 2) {
    assert.equal(child.stdout, "")
    return child.stderr
  }
  return JSON.parse(child.stdout)
}
function unknownTurn(registration, activation, after = 0) {
  const response = execFileSync(controller, ["stdio"], {
    cwd: env.DANUBE_STATE,
    env,
    input: JSON.stringify({ UnknownReports: { 0: { registration, activation, after } } }),
  })
  return JSON.parse(response).UnknownTurn[0]
}
async function exercise() {
  for (const dir of [repo, defs, source, state, out, input]) mkdirSync(dir, { mode: 0o700 })
  for (const dir of [repo, defs, source]) git(dir, "init", "-q", "-b", "main")
  mkdirSync(join(defs, "danube/pipelines"), { recursive: true })
  writeFileSync(
    join(defs, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"inspect",label:"Read",files:["version"],script:"grep -qx approved version" }
    plan.stages.push(ci.Stage { label:"Check",tasks:[task] })
}`,
  )
  const definition = commit(defs)
  writeFileSync(join(source, "version"), "approved\n")
  const head = commit(source)
  writeFileSync(join(repo, "version"), "substitute\n")
  const original = commit(repo)
  const app = ["--github-app", "123", "456"]
  const activate = [
    "activate",
    "private",
    definition,
    "main",
    "--definitions",
    defs,
    "--input",
    "version",
    "--github",
    "465",
    "example/project",
  ]
  const plain = call([...activate, "--plan"]).after
  for (const flags of [
    ["--github-app", "123", "0"],
    [...app, ...app],
    [...app, "--merge-queue", head, "--pull-request", "42", head],
    ["--merge-queue", head, ...app, "--merge-queue", head],
  ]) {
    call([...activate, ...flags, "--plan"], 2)
  }
  const preview = call([...activate, ...app, "--plan"]).after
  assert.notEqual(plain.activation, preview.activation)
  assert.deepEqual(preview.github.connection, { app: 123, installation: 456 })
  const { activation } = call([...activate, ...app, "--expect", preview.activation])
  assert.match(
    call(["replace", "private", activation, ...activate.slice(2), "--plan"], 2),
    /Cannot remove GitHub App/,
  )
  const key = join(state, `github-app-${activation}.pem`)
  const ref = `refs/danube/github/${activation}`
  const poll = ["poll", "private", "--fetch", activation]
  const track = ["poll", "private", "--track", activation]
  const observations = ["registration", "private", "--tips", activation]
  const explain = (d) => call(["delivery", d.event.id.registration, d.event.id.delivery, "--explain"])
  const tip = ["pushes", "private", activation, "--tip"]
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 })
  writeFileSync(join(input, "public.pem"), pair.publicKey.export({ format: "pem", type: "spki" }))
  writeFileSync(join(home, "curl"), '#!/usr/bin/bash\nexec /node /provider.mjs "$@"\n', { mode: 0o700 })
  writeFileSync(
    join(home, "git"),
    `#!/usr/bin/bash
set -eu
args=("$@")
if [[ " $* " == *" fetch "* && "\${args[-2]}" == "https://github.com/example/project.git" ]]; then
  case "\${args[-1]}" in
    +refs/heads/main:refs/danube/verified|+refs/pull/42/head:refs/danube/verified) ;;
    +refs/heads/gh-readonly-queue/main/pr-*:refs/danube/verified|+refs/tags/versions/v1:refs/danube/verified) ;;
    *) exit 1 ;;
  esac
  [[ "$GIT_ALLOW_PROTOCOL" == https ]]
  [[ ! -e /input && ! -e /out && ! -e "${key}" && "$GIT_CONFIG_GLOBAL" == /config ]]
  [[ "$*" != *"${encoded}"* && "$*" != *"${token}"* ]]
  auth=$(/usr/bin/yes config --get-urlmatch http.extraHeader "https://github.com/example/project.git")
  [[ "$auth" == "Authorization: Basic ${encoded}" ]]
  args[-2]=file:///usr/share/doc
  export GIT_ALLOW_PROTOCOL=file
elif [[ " $* " == *" fetch "* ]]; then
  [[ "$GIT_ALLOW_PROTOCOL" == file && "$GIT_CONFIG_GLOBAL" == /dev/null ]]
fi
exec -a "$0" /usr/bin/yes "\${args[@]}"
`,
    { mode: 0o700 },
  )
  assert.match(call(poll, 2, "ok"), /private RSA key/)
  assert.match(call(tip, 2, "ok"), /private RSA key/)
  assert.match(call(track, 2, "ok"), /private RSA key/)
  assert.deepEqual(call(observations).items, [])
  writeFileSync(key, pair.privateKey.export({ format: "pem", type: "pkcs1" }), { mode: 0o600 })
  function expectPost(verdict, conclusion) {
    const external_id = createHash("sha256")
      .update(`danube-github-check-v1 \n${JSON.stringify(verdict)}`)
      .digest("hex")
    writeFileSync(
      join(input, "expected"),
      JSON.stringify({
        name: `Danube CI - check - ${verdict.subject.merge_group ? "Merge queue" : verdict.subject.registration === "private" ? "main" : "PR #42"}`,
        head_sha: verdict.subject.commit,
        ...(process.env.DANUBE_TEST_PULL_SYNC === "1" && {
          details_url: `https://ci.example.test/#check/${verdict.subject.registration}/${verdict.subject.activation}/${verdict.subject.commit}`,
        }),
        external_id,
        status: "completed",
        conclusion,
      }),
    )
    return external_id
  }
  const gate = process.env.DANUBE_TEST_PULL_GATE === "1"
  if (gate || process.env.DANUBE_TEST_PULL_SYNC === "1") {
    execFileSync(controller, ["bootstrap"], { cwd: state, env })
    writeFileSync(join(input, "cycle"), readFileSync(join(import.meta.dirname, gate ? "../../danube/gate-cycle" : "../ci/pull-cycle")))
    writeFileSync(join(state, `github-check-${activation}.pem`), readFileSync(key), { mode: 0o600 })
    const identity = { id: 465, full_name: "example/project" }
    function update(sha, base = original) {
      git(source, "update-ref", "refs/pull/42/head", sha)
      writeFileSync(
        join(input, "pr"),
        JSON.stringify({
          number: 42,
          state: "open",
          url: "https://api.github.com/repos/example/project/pulls/42",
          base: { ref: "main", sha: base, repo: identity },
          head: { ref: "feature", sha, repo: identity },
        }),
      )
    }
    writeFileSync(join(state, "github-details-origin"), "https://ci.example.test\n", { mode: 0o600 })
    update(head)
    const discover = ["pulls", "private", activation, "--same-repository"]
    assert.match(call(discover, 2, "cycle-duplicate"), /token revoked/)
    assert.match(call(discover, 2, "cycle-broad"), /token revoked/)
    assert.deepEqual(readdirSync(join(state, "registrations")), ["private"])
    if (gate) {
      const [target] = call(discover, 0, "cycle-check")
      const child = [target.registration, target.activation]
      const check = () => JSON.parse(readFileSync(join(out, "gate")))
      const listings = () => readFileSync(join(out, "listings"), "utf8").trim().split("\n")
      const writes = () => readFileSync(join(out, "writes"), "utf8").trim().split("\n")
      const pollGate = (mode = "ok", code = 0) => {
        call(["private", activation, "--gate"], code, `cycle-gate-${mode}`, "cycle")
        for (const kind of ["app", "check"])
          assert.ok(!existsSync(join(state, `github-${kind}-${target.activation}.pem`)))
      }
      pollGate()
      const verdict = ["verdict", ...child, head]
      const pending = call(verdict, 3)
      assert.equal(pending.state, "pending")
      const queued = check()
      assert.equal(queued.name, "Danube CI")
      assert.equal(queued.head_sha, head)
      assert.match(queued.external_id, /^[a-f0-9]{64}$/)
      assert.equal(queued.details_url, `https://ci.example.test/#check/${child.join("/")}/${head}`)
      assert.match(queued.status, /^(queued|in_progress)$/)
      assert.equal(queued.conclusion, null)
      assert.equal(queued.output.title, "Danube CI")
      assert.match(queued.output.summary, /0\/1 jobs completed/)
      pollGate()
      assert.deepEqual(check(), queued)
      assert.deepEqual(writes(), ["POST"])
      execFileSync(bin, ["supervise", "--once"], { env, cwd: repo, timeout: 60000 })
      const { pinHistory: pinGate } = await import("./history-pin.mjs")
      const gateAudit = (...args) => execFileSync(controller, args, { cwd: state, env, encoding: "utf8", stdio: "pipe" })
      const pendingPin = pinGate(home, "pending-gate", gateAudit)
      const terminal = call(verdict)
      assert.equal(terminal.state, "succeeded")
      assert.equal(terminal.run, pending.run)
      for (const mode of ["other", "duplicate"]) {
        pollGate(mode, 1)
        assert.equal(listings().at(-1), `cycle-gate-${mode} write`)
        assert.deepEqual(writes(), ["POST"])
      }
      pollGate()
      const completed = check()
      assert.match(completed.output.summary, /1\/1 jobs completed/)
      assert.deepEqual(completed, {
        ...queued,
        status: "completed",
        conclusion: "success",
        output: { ...queued.output, summary: completed.output.summary },
      })
      pollGate()
      assert.deepEqual(check(), completed)
      assert.deepEqual(writes(), ["POST", `PATCH ${queued.id}`])

      const completedPin = pinGate(home, "completed-gate", gateAudit, pendingPin.args)
      // The create reaches GitHub but the response is lost. Neither a stale
      // empty listing nor the eventual matching result permits a second POST.
      writeFileSync(join(source, "version"), "approved\n\n")
      const next = commit(source)
      update(next)
      pollGate("lost", 1)
      const created = check()
      assert.equal(created.head_sha, next)
      assert.notEqual(created.external_id, queued.external_id)
      execFileSync(bin, ["supervise", "--once"], { env, cwd: repo })
      const lostPin = pinGate(home, "lost-gate", gateAudit, completedPin.args)
      pollGate("empty", 1)
      pollGate()
      assert.deepEqual(listings().slice(-2), ["cycle-gate-empty read", "cycle-gate-ok read"])
      assert.deepEqual(check(), created)
      assert.deepEqual(writes(), ["POST", `PATCH ${queued.id}`, "POST"])
      pollGate("lost", 1)
      assert.equal(check().conclusion, "success")
      const patchPin = pinGate(home, "patch-gate", gateAudit, lostPin.args)
      pollGate("empty", 1)
      // A closed/paused PR can still reconcile an old write. The viewer
      // origin and worker progress may already have changed independently.
      call(["pause", ...child])
      writeFileSync(join(state, "github-details-origin"), "https://next.example.test\n", { mode: 0o600 })
      const recoveryKey = join(state, `github-check-${target.activation}.pem`)
      writeFileSync(recoveryKey, readFileSync(key), { mode: 0o600 })
      const recover = ["github-check", ...child, next, "--gate-reconcile"]
      assert.equal(call(recover, 0, "cycle-gate-read").receipt.provider_id, created.id)
      assert.equal(listings().at(-1), "cycle-gate-read read")
      call(recover, 2, "cycle-gate-read")
      rmSync(recoveryKey)
      assert.deepEqual(writes(), ["POST", `PATCH ${queued.id}`, "POST", `PATCH ${created.id}`])
      const confirmed = pinGate(home, "confirmed-gate", gateAudit, patchPin.args)
      call(["unpause", ...child])
      writeFileSync(join(source, "version"), "rejected\n")
      const rejected = commit(source)
      update(rejected)
      pollGate()
      const red = check()
      assert.equal(red.head_sha, rejected)
      assert.equal(red.status, "queued")
      assert.notEqual(red.id, created.id)
      execFileSync(bin, ["supervise", "--once"], { env, cwd: repo })
      assert.equal(call(["verdict", ...child, rejected], 1).state, "failed")
      pollGate()
      assert.equal(check().id, red.id)
      assert.equal(check().status, "completed")
      assert.equal(check().conclusion, "failure")
      assert.deepEqual(writes().slice(-2), ["POST", `PATCH ${red.id}`])
      pinGate(home, "failed-gate", gateAudit, confirmed.args)
      console.log("PR gate success and failure, identity conflicts, lost writes, paused recovery and pinned audit passed")
      return
    }
    const cycle = (mode = "cycle-check", flag = "--check") =>
      call(["private", activation, flag], 0, mode, "cycle")
    const passed = cycle()
    const targets = call(discover, 0, "cycle-check")
    assert.equal(targets.length, 1)
    const [target] = targets
    assert.equal(target.pull.head, head)
    assert.deepEqual(passed.checkout.pull_request, { number: 42, base: original })
    assert.equal(cycle().run, passed.receipt.run)
    const child = [target.registration, target.activation]
    call(["pause", ...child])
    assert.equal(call(discover, 0, "cycle-check")[0].paused, true)
    call(["unpause", ...child])
    function finish(sha, expected, code) {
      execFileSync(bin, ["supervise", "--once"], { env, cwd: repo, timeout: 60000 })
      const verdict = call(["verdict", ...child, sha], code)
      assert.deepEqual(cycle(), verdict)
      expectPost(verdict, expected)
      const published = cycle("cycle-report", "--publish")
      assert.equal(published.receipt.phase, "confirmed")
      assert.deepEqual(cycle("cycle-report", "--publish"), published)
      for (const kind of ["app", "check"])
        assert.ok(!existsSync(join(state, `github-${kind}-${target.activation}.pem`)))
    }
    finish(head, "success", 0)
    writeFileSync(join(source, "version"), "rejected\n")
    const next = commit(source)
    update(next)
    assert.notEqual(cycle().receipt.run, passed.receipt.run)
    finish(next, "failure", 1)
    assert.equal(readFileSync(join(out, "posts"), "utf8").trim().split("\n").length, 2)
    update(next, head)
    assert.notEqual(call(discover, 0, "cycle-check")[0].activation, target.activation)
    execFileSync(controller, ["audit"], { cwd: state, env })
    console.log("Automatic PR discovery, admission, update, reporting and audit passed")
    return
  }
  const { branchDeliveries, pullDeliveries, missingGroup, groupDeliveries, tagDeliveries } =
    await import("./github-deliveries.mjs")
  const gap = branchDeliveries({ call, input, key, activation, record, state })
  writeFileSync(join(input, "head"), original)
  assert.match(call(tip, 2, "lost"), /revocation unconfirmed/)
  const missing = call(tip, 3, "ok")
  assert.ok(Number.isFinite(Date.parse(missing.observed_at)))
  assert.deepEqual(missing.coverage, {
    verdict: call(["verdict", "private", activation, original], 3),
    latest: null,
    report: null,
    archived: false,
  })
  for (const file of ["danube.db", "controller.lock"]) assert.ok(!existsSync(join(state, file)))
  execFileSync(controller, ["bootstrap"], { cwd: state, env })
  for (const args of [["--expect"], ["--expect", "0".repeat(40)], ["--expect", head, "extra"]]) {
    assert.match(call([...poll, ...args], 2, "ok"), /Usage:/)
    assert.equal(readFileSync(record, "utf8"), "")
  }
  assert.match(call(poll, 2, "extra"), /token revoked/)
  assert.match(call(poll, 2, "lost"), /revocation unconfirmed/)
  assert.equal(git(repo, "for-each-ref", ref), "")
  // The head changed since the operator read it. Fetching the new
  // object is allowed, but neither commit gets a validation request.
  assert.match(
    call([...poll, "--expect", missing.coverage.verdict.subject.commit], 2, "ok"),
    /differs from expected/,
  )
  assert.ok(!readFileSync(record, "utf8").includes("git/ref/"))
  assert.equal(call(["verdict", "private", activation, original], 3).state, "missing")
  assert.match(call(track, 2, "ok"), /differs from expected observation/)
  assert.deepEqual(call(observations).items, [])
  assert.match(call([...poll, "--expect", head], 2, "ok"), /conflict/i)
  assert.equal(git(repo, "rev-parse", ref), head)
  assert.equal(call(["verdict", "private", activation, head], 3).state, "missing")
  git(repo, "update-ref", ref, original)
  writeFileSync(join(input, "head"), head)
  assert.match(call(["poll", "private"], 2, "ok"), /conflict/i)
  git(repo, "update-ref", ref, head)
  assert.match(call(["poll", "private"], 2, "lost"), /conflict/i)
  assert.deepEqual(readFileSync(record, "utf8").trim().split("\n").slice(-2), [
    "repositories/465/git/ref/heads/main",
    "installation/token",
  ])
  assert.equal(call(["verdict", "private", activation, head], 3).state, "missing")
  assert.match(call(track, 2, "track-moved"), /delivery conflict/i)
  assert.deepEqual(call(observations).items, [])
  const accepted = call([...poll, "--expect", head], 0, "ok")
  const exchanges = readFileSync(record, "utf8").trim().split("\n")
  assert.equal(exchanges.filter((p) => p === "installation/token").length, 2)
  assert.equal(exchanges.at(-2), "repositories/465/git/ref/heads/main")
  assert.equal(accepted.checkout.subject, head)
  assert.equal(call(tip, 3, "ok").coverage.verdict.run, accepted.receipt.run)
  const firstTip = call(track, 0, "ok")
  assert.equal(firstTip.run, accepted.receipt.run)
  assert.equal(firstTip.event.tip.intake, "")
  assert.equal(firstTip.event.tip.sequence, 1)
  assert.equal(readFileSync(record, "utf8").split("installation/token\n").length - 1, 3)
  assert.deepEqual(call(track, 0, "ok"), firstTip)
  assert.equal(readFileSync(record, "utf8").split("installation/token\n").length - 1, 1)
  assert.match(call(track, 2, "lost"), /revocation unconfirmed/)
  assert.deepEqual(call(tip, 3, "ok").coverage.tracked, firstTip)
  const branchQueue = ["pushes", "private", activation]
  writeFileSync(join(state, `github-${activation}.key`), randomBytes(32).toString("hex"), { mode: 0o600 })
  assert.equal(call(gap.inspect).items[0].intake, null)
  const { appHook, redeliverGroup, mixedHook } = await import("./github-hook.mjs")
  const hook = await appHook({
    controller,
    env,
    call,
    activate,
    app,
    activation,
    head,
    guid: gap.guid,
    key,
    bin,
    repo,
  })
  const late = call(branchQueue).pending[0]
  assert.equal(late.event.id.delivery, `github-${gap.guid}`)
  assert.equal(call(gap.inspect).items[0].intake.outcome.kind, "pending")
  assert.equal(call(tip, 3, "ok").coverage.latest.push.event.id.delivery, late.event.id.delivery)
  assert.deepEqual(call(track, 0, "ok"), firstTip)
  assert.match(call([...branchQueue, "--watch", "--track", "extra"], 2), /Usage:/)
  const [routed, replay] = call([activation, "track"], 0, "ok", true)
  assert.equal(routed.run, firstTip.run)
  assert.notEqual(routed.run, hook.run)
  assert.deepEqual(routed.event, late.event)
  assert.deepEqual(replay, firstTip)
  assert.equal(explain(firstTip).github_match, "")
  assert.equal(git(repo, "rev-parse", "HEAD"), original)
  assert.equal(git(repo, "status", "--porcelain"), "")
  assert.equal(git(repo, "remote"), "")
  rmSync(key)
  const lateAttempt = call(gap.inspect).items[0]
  assert.equal(lateAttempt.attempt.status_code, 503)
  assert.equal(lateAttempt.intake.subject, head)
  assert.equal(lateAttempt.intake.outcome.run, firstTip.run)
  assert.equal(readFileSync(gap.file, "utf8"), gap.saved)
  assert.equal(readFileSync(record, "utf8"), "")
  assert.match(call(poll, 2, "ok"), /private RSA key/)
  assert.equal(call(["poll", "private"], 0, "ok").receipt.run, accepted.receipt.run)
  assert.equal(readFileSync(record, "utf8"), "")
  writeFileSync(key, pair.privateKey.export({ format: "pem", type: "pkcs1" }), { mode: 0o600 })
  assert.ok(
    !readdirSync(join(state, "locks"), { withFileTypes: true }).some(
      (e) => e.isDirectory() && e.name.startsWith("fetch-"),
    ),
  )
  const check = ["github-check", "private", activation, head]
  const publish = [...check, "--publish"]
  const reconcile = [...check, "--reconcile"]
  assert.match(call(publish, 2, "publish-ok"), /completed original/)
  assert.equal(readFileSync(record, "utf8"), "")
  writeFileSync(join(source, "version"), "rejected\n")
  const bad = commit(source)
  writeFileSync(join(input, "head"), bad)
  assert.equal(call([activation, "intake", "branch"], 0, "ok", true), true)
  const beforeTip = call(branchQueue).pending[0]
  assert.equal(call(tip, 3, "ok").coverage.tracked, undefined)
  const nextTip = call(track, 0, "ok")
  assert.equal(nextTip.event.tip.intake, beforeTip.event.id.delivery)
  assert.equal(nextTip.event.tip.previous, head)
  assert.deepEqual(call(branchQueue).pending, [beforeTip])
  assert.equal(explain(nextTip).github_match, beforeTip.event.id.delivery)
  assert.equal(call([...branchQueue, "--next"], 0, "ok").run, nextTip.run)
  const second = call(poll, 0, "ok")
  assert.equal(second.receipt.run, nextTip.run)
  assert.equal(second.checkout.subject, bad)
  writeFileSync(join(source, "version"), "cancelled\n")
  const cancelled = commit(source)
  writeFileSync(join(input, "head"), cancelled)
  const [missingTip] = call([activation, "track"], 0, "ok", true)
  assert.deepEqual(call([activation, "track"], 0, "ok", true), [missingTip])
  assert.equal(missingTip.event.tip.intake, beforeTip.event.id.delivery)
  assert.equal(explain(missingTip).github_match, "")
  assert.equal(explain(missingTip).reference, "refs/heads/main")
  const third = call(poll, 0, "ok")
  assert.equal(third.receipt.run, missingTip.run)
  execFileSync(bin, ["cancel", third.receipt.run], { env, cwd: repo })
  const stopped = call(["verdict", "private", activation, cancelled], 1)
  assert.equal(stopped.state, "cancelled")
  assert.deepEqual(call(tip, 1, "ok").coverage.verdict, stopped)
  const cancelId = expectPost(stopped, "cancelled")
  const writeKey = join(state, `github-check-${activation}.pem`)
  writeFileSync(writeKey, pair.privateKey.export({ format: "pem", type: "pkcs1" }), { mode: 0o600 })
  const lost = call([activation, cancelled], 0, "publish-revoke", true)
  assert.equal(lost.receipt.phase, "unknown")
  assert.match(lost.problem, /revocation unconfirmed/)
  const recovered = call([activation, cancelled], 0, "inspect-ok", true)
  assert.equal(recovered.receipt.provider_id, 791)
  assert.equal(recovered.receipt.phase, "confirmed")
  assert.deepEqual(call([activation, cancelled], 0, "publish-ok", true), recovered)
  assert.equal(readFileSync(record, "utf8"), "")
  rmSync(writeKey)
  // The PR head shares a SHA with an earlier branch run. Its base and
  // context must be checked independently for admission and publication.
  git(source, "update-ref", "refs/pull/42/head", head)
  const identity = { id: 465, full_name: "example/project" }
  writeFileSync(
    join(input, "pr"),
    JSON.stringify({
      number: 42,
      state: "open",
      url: "https://api.github.com/repos/example/project/pulls/42",
      base: { ref: "main", sha: cancelled, repo: identity },
      head: { ref: "feature", sha: head, repo: identity },
    }),
  )
  const pull = ["--pull-request", "42", cancelled]
  const review = activate.with(1, "review")
  const prPreview = call([...review, ...app, ...pull, "--plan"]).after
  const pr = call([...review, ...pull, ...app, "--expect", prPreview.activation]).activation
  const prPoll = ["poll", "review", "--fetch", pr]
  const prTip = ["pushes", "review", pr, "--tip"]
  pullDeliveries({ call, input, key, pr, bin, state, activation, record })
  assert.notEqual(pr, activation)
  assert.match(call(prPoll, 2, "pull-ok"), /private RSA key/)
  for (const kind of ["app", "check"])
    writeFileSync(
      join(state, `github-${kind}-${pr}.pem`),
      pair.privateKey.export({ format: "pem", type: "pkcs1" }),
      { mode: 0o600 },
    )
  for (const mode of ["base", "closed", "fork", "head", "retarget", "broad"]) {
    assert.match(call(prPoll, 2, `pull-${mode}`), /conflict/i)
    assert.ok(readFileSync(record, "utf8").endsWith("installation/token\n"))
  }
  assert.match(call(prTip, 2, "refresh-pull-base"), /base changed/)
  for (const mode of ["closed", "fork", "retarget", "broad"]) call(prTip, 2, `refresh-pull-${mode}`)
  assert.equal(call(prTip, 3, "refresh-pull-ok").coverage.verdict.state, "missing")
  const trackPR = ["poll", "review", "--track", pr]
  for (const mode of ["base", "closed", "fork", "retarget", "broad", "revoke"]) {
    call(trackPR, 2, `refresh-pull-${mode}`)
  }
  assert.match(call(trackPR, 2, "refresh-pull-interrupted"), /changed during Git observation/)
  assert.deepEqual(call(["registration", "review", "--tips", pr]).items, [])
  const observedPR = call(trackPR, 0, "track-pull-ok")
  assert.equal(explain(observedPR).reference, "refs/pull/42/head")
  assert.equal(explain(observedPR).github_match, "")
  assert.match(call([...prPoll, "--expect", cancelled], 2, "pull-ok"), /differs from expected/)
  const pullRun = call([...prPoll, "--expect", head], 0, "pull-ok")
  assert.equal(pullRun.receipt.run, observedPR.run)
  assert.equal(pullRun.checkout.subject, head)
  assert.deepEqual(pullRun.checkout.pull_request, { number: 42, base: cancelled })
  assert.notEqual(pullRun.receipt.run, accepted.receipt.run)
  const mergeArgs = activate.with(1, "queue")
  const base = ["--merge-queue", cancelled]
  const plan = call([...mergeArgs, ...app, ...base, "--plan"]).after
  const queue = call([...mergeArgs, ...base, ...app, "--expect", plan.activation]).activation
  assert.match(call(["pushes", "queue", queue, "--tip"], 2, "queue-ok"), /signed group/)
  assert.match(call(["poll", "queue", "--track", queue], 2, "queue-ok"), /branch/)
  assert.match(call(["pushes", "queue", queue, "--watch", "--track"], 2, "queue-ok"), /signed group/)
  assert.match(call(["registration", "queue", "--tips", queue], 2), /unavailable/)
  assert.equal(readFileSync(record, "utf8"), "")
  for (const kind of ["app", "check"])
    writeFileSync(
      join(state, `github-${kind}-${queue}.pem`),
      pair.privateKey.export({ format: "pem", type: "pkcs1" }),
      { mode: 0o600 },
    )
  writeFileSync(join(state, `github-${queue}.key`), randomBytes(32).toString("hex"), { mode: 0o600 })
  const groups = [bad, head, head].map((sha, index) => ({
    base_ref: "refs/heads/main",
    base_sha: cancelled,
    head_sha: sha,
    head_ref: `refs/heads/gh-readonly-queue/main/pr-${index + 1}`,
  }))
  for (const g of groups) git(source, "update-ref", g.head_ref, g.head_sha)
  const guid = missingGroup({ call, input, key, queue })
  const sendGroup = (group) => {
    writeFileSync(join(input, "groups"), JSON.stringify([group]))
    assert.equal(call([queue, "intake", "groups"], 0, "queue-ok", true), true)
  }
  sendGroup(groups[0])
  await redeliverGroup({ controller, env, call, activation, pr, queue, group: groups[1], guid })
  sendGroup(groups[2])
  writeFileSync(join(input, "groups"), JSON.stringify(groups))
  groupDeliveries({ call, input, key, queue })
  const next = ["pushes", "queue", queue, "--next"]
  for (const mode of ["base", "head", "missing"]) {
    assert.match(call(next, 2, `queue-${mode}`), /delivery conflict/i)
    assert.ok(readFileSync(record, "utf8").endsWith("installation/token\n"))
  }
  const firstGroup = call(next, 0, "queue-ok")
  const secondGroup = call(next, 0, "queue-ok")
  assert.equal(secondGroup.event.id.delivery, `github-${guid}`)
  const alias = call(next, 0, "queue-ok")
  groupDeliveries({ call, input, key, queue, run: secondGroup.run })
  assert.notEqual(alias.run, secondGroup.run)
  assert.equal(secondGroup.event.merge_group, "pr-2")
  const reasonArgs = ["delivery", "queue", secondGroup.event.id.delivery, "--explain"]
  const pendingGroup = call(reasonArgs)
  assert.equal(pendingGroup.reference, groups[1].head_ref)
  assert.equal(pendingGroup.result.conclusion, null)
  assert.equal(pendingGroup.reason, "matched_tip")
  assert.deepEqual(pendingGroup.receipt, secondGroup)
  assert.equal(readFileSync(record, "utf8"), "")
  for (const r of [firstGroup, alias]) execFileSync(bin, ["cancel", r.run], { env, cwd: repo })
  const { appTag, recreateTag } = await import("./github-tags.mjs")
  const tagged = appTag({ call, git, repo, source, input, state, record, key, activate, app, head, bin })
  assert.match(call(["poll", "tagged", "--track", tagged.activation], 2, "tag-ok"), /branch/)
  assert.equal(readFileSync(record, "utf8"), "")
  writeFileSync(join(state, `github-${tagged.activation}.key`), randomBytes(32).toString("hex"), {
    mode: 0o600,
  })
  const latestPR = await mixedHook({
    controller,
    env,
    call,
    activation,
    pr,
    queue,
    tagged,
    pull: JSON.parse(readFileSync(join(input, "pr"))),
    run: observedPR.run,
  })
  assert.equal(explain(observedPR).github_match, "")
  tagDeliveries({ call, input, key, tagged })
  const mirror = join(home, "held")
  renameSync(repo, mirror)
  for (const dir of [defs, source]) rmSync(dir, { recursive: true })
  mkdirSync(repo)
  for (let i = 0; i < 5; i++) execFileSync(bin, ["supervise", "--once"], { env, cwd: repo, timeout: 60000 })
  const tagVerdict = call(tagged.verdict)
  assert.equal(tagVerdict.run, tagged.run)
  assert.equal(tagVerdict.state, "succeeded")
  const notices = call(["pushes", "tagged", tagged.activation, "--history"])
  assert.equal(notices.items[0].push.tag.action, "deleted")
  assert.deepEqual(call(tagged.tip, 0, "tag-ok").coverage, {
    verdict: tagVerdict,
    archived: false,
    latest: null,
    report: null,
    tag: { approved: tagged.pin, latest: notices.items[0] },
  })
  call(tagged.tip, 2, "tag-object")
  assert.match(
    call(["github-check", "tagged", tagged.activation, head, "--publish"], 2, "publish-ok"),
    /Cannot verify/,
  )
  assert.equal(readFileSync(record, "utf8"), "")
  const result = call(["verdict", "private", activation, head])
  assert.equal(result.run, accepted.receipt.run)
  assert.equal(result.state, "succeeded")
  const failed = call(["verdict", "private", activation, bad], 1)
  assert.equal(failed.state, "failed")
  const success = expectPost(result, "success")
  const before = call(check, 3)
  assert.equal(before.receipt.phase, "unsent")
  assert.equal(before.receipt.external_id, success)
  assert.equal(call(publish, 3, "publish-ok").receipt.phase, "pending")
  assert.equal(readFileSync(record, "utf8"), "")
  writeFileSync(writeKey, pair.privateKey.export({ format: "pem", type: "pkcs1" }), { mode: 0o600 })
  assert.match(call(publish, 3, "publish-extra").problem, /permissions/)
  assert.equal(call(publish, 3, "publish-existing").receipt.phase, "pending")
  assert.equal(call(publish, 3, "publish-ok").receipt.phase, "pending") // branch moved
  assert.equal(unknownTurn("private", activation).through, 0)
  assert.match(call(reconcile, 2, "inspect-ok"), /Cannot verify/)
  assert.equal(readFileSync(record, "utf8"), "")
  assert.equal(readFileSync(join(out, "posts"), "utf8"), `${cancelId}\n`)
  writeFileSync(join(input, "head"), head)
  const delayedHead = call([...branchQueue, "--history"]).items[1]
  assert.deepEqual(delayedHead.push, late)
  const unknown = call(publish, 3, "publish-lost").receipt
  assert.equal(unknown.phase, "unknown")
  assert.equal(unknown.provider_id, 0)
  assert.deepEqual(call(tip, 0, "ok").coverage, {
    verdict: result,
    archived: false,
    latest: delayedHead,
    report: unknown,
  })
  assert.ok(!readFileSync(record, "utf8").includes("check-runs"))
  assert.equal(readFileSync(record, "utf8").trim().split("\n").at(-1), "installation/token")
  assert.equal(call(check, 3).receipt.phase, "unknown")
  assert.equal(readFileSync(record, "utf8"), "")
  for (const mode of [
    "write",
    "empty",
    "duplicate",
    "app",
    "sha",
    "id",
    "other",
    "name",
    "pending",
    "result",
  ]) {
    assert.deepEqual(call(mode === "empty" ? publish : reconcile, 3, `inspect-${mode}`).receipt, unknown)
    const requests = readFileSync(record, "utf8")
    assert.ok(!requests.includes("repos/example/project/check-runs\n"))
    assert.ok(requests.endsWith("installation/token\n"))
  }
  writeFileSync(join(input, "head"), bad)
  const failure = expectPost(failed, "failure")
  assert.equal(call([...check.slice(0, 3), bad, "--publish"], 3, "publish-lost").receipt.phase, "unknown")
  assert.equal(readFileSync(join(out, "posts"), "utf8"), `${cancelId}\n${success}\n${failure}\n`)
  const prVerdict = call(["verdict", "review", pr, head])
  assert.equal(prVerdict.run, pullRun.receipt.run)
  const prPost = expectPost(prVerdict, "success")
  assert.notEqual(prPost, success)
  const postReview = ["github-check", "review", pr, head, "--publish"]
  for (const mode of ["base", "closed", "fork", "head", "retarget", "broad"]) {
    assert.equal(call(postReview, 3, `publish-pull-${mode}`).receipt.phase, "pending")
    assert.ok(!readFileSync(record, "utf8").includes("repos/example/project/check-runs\n"))
  }
  assert.equal(call(postReview, 3, "publish-pull-lost").receipt.phase, "unknown")
  assert.equal(readFileSync(join(out, "posts"), "utf8"), `${cancelId}\n${success}\n${failure}\n${prPost}\n`)
  // Keep the unresolved rows in a genuine archive to test the restore fence.
  const archive = join(home, "archive")
  const pin = execFileSync(controller, ["backup", archive], { cwd: state, env, encoding: "utf8" }).trim()
  const { pinHistory } = await import("./history-pin.mjs")
  const offline = (...args) =>
    execFileSync(controller, args, { cwd: state, env, encoding: "utf8", stdio: "pipe" })
  const beforeRecovery = pinHistory(home, "before-reconciliation", offline)
  assert.deepEqual(beforeRecovery.data.reports.phases, ["confirmed", "unknown", "unknown", "unknown"])
  // The third observation cannot precede the second one's inbox.
  // A plausible rewrite of the first observation still diverges
  // from the independently retained history.
  const inbox = new DatabaseSync(join(state, "danube.db"))
  try {
    const sibling = inbox
      .prepare("SELECT seq,checksum FROM github_pushes WHERE registration='sibling' AND delivery=?")
      .get(late.event.id.delivery)
    const update = inbox.prepare("UPDATE github_pushes SET checksum=? WHERE seq=?")
    update.run("0".repeat(64), sibling.seq)
    assert.throws(() => offline("audit"))
    call(gap.inspect, 2)
    call([...branchQueue, "--history"], 2)
    call(["delivery", "private", late.event.id.delivery, "--explain"], 2)
    update.run(sibling.checksum, sibling.seq)
    assert.deepEqual(call(gap.inspect).items[0], lateAttempt)
    const change = inbox.prepare("UPDATE deliveries SET event=? WHERE registration='private' AND delivery=?")
    function rewrite(receipt, intake) {
      const event = structuredClone(receipt.event)
      event.tip.intake = intake
      change.run(JSON.stringify(event), event.id.delivery)
    }
    for (const cursor of [undefined, "", late.event.id.delivery, `github-${randomUUID()}`]) {
      rewrite(missingTip, cursor)
      assert.throws(() => offline("audit"))
      call(observations, 2)
      call(["delivery", "private", missingTip.event.id.delivery, "--explain"], 2)
    }
    rewrite(missingTip, missingTip.event.tip.intake)
    rewrite(firstTip, late.event.id.delivery)
    offline("audit")
    assert.throws(() => offline("audit", "--history", ...beforeRecovery.args), /History divergence: source/)
    rewrite(firstTip, "")
    offline("audit", "--history", ...beforeRecovery.args)
  } finally {
    inbox.close()
  }
  const hash = (text) => createHash("sha256").update(text).digest("hex")
  function rewrittenReport(prior, id, change) {
    const database = new DatabaseSync(join(state, "danube.db"))
    const original = database.prepare("SELECT rowid,record,checksum FROM github_checks WHERE run=?").get(id)
    const update = database.prepare("UPDATE github_checks SET record=?,checksum=? WHERE run=?")
    try {
      if (change) {
        const text = JSON.stringify({ ...JSON.parse(original.record), ...change })
        update.run(text, hash(text), id)
      } else database.prepare("DELETE FROM github_checks WHERE run=?").run(id)
      offline("audit")
      assert.throws(
        () => offline("audit", "--history", ...prior.args),
        /History divergence: GitHub check reports/,
      )
    } finally {
      if (change) update.run(original.record, original.checksum, id)
      else {
        const receipt = JSON.parse(original.record)
        database
          .prepare(
            "INSERT INTO github_checks(rowid,run,revision,external_id,record,checksum) VALUES(?,?,?,?,?,?)",
          )
          .run(
            original.rowid,
            id,
            receipt.verdict.revision,
            receipt.external_id,
            original.record,
            original.checksum,
          )
      }
      database.close()
    }
  }
  rewrittenReport(beforeRecovery, result.run, { phase: "pending" })
  rewrittenReport(beforeRecovery, prVerdict.run, null)
  const firstTurn = unknownTurn("private", activation)
  const secondTurn = unknownTurn("private", activation, firstTurn.through)
  assert.deepEqual(firstTurn.subject, result.subject)
  assert.deepEqual(secondTurn.subject, failed.subject)
  assert.equal(unknownTurn("private", activation, secondTurn.through).through, 0)
  assert.equal(unknownTurn("private", pr).through, 0)
  assert.deepEqual(unknownTurn("review", pr).subject, prVerdict.subject)
  rmSync(repo, { recursive: true })
  renameSync(mirror, repo)
  // Each restart first observes the confirmed tip. An ambiguous listing
  // must not block the next lost write or grant permission to retry a POST.
  assert.equal(git(repo, "rev-parse", ref), cancelled)
  const cursor = join(state, "locks", `github-unknown-${activation}`)
  const watchPrior = (verdict, conclusion, mode) => {
    expectPost(verdict, conclusion)
    const result = call([activation, verdict.subject.commit, "", cancelled], 0, mode, true)
    const requests = readFileSync(record, "utf8")
    assert.ok(!requests.includes("git/ref/") && !requests.includes("repos/example/project/check-runs\n"))
    assert.ok(requests.endsWith("installation/token\n"))
    return result.receipt
  }
  assert.deepEqual(watchPrior(result, "success", "inspect-empty"), unknown)
  assert.equal(Number(readFileSync(cursor)), firstTurn.through)
  const failedReport = watchPrior(failed, "failure", "inspect-ok")
  assert.equal(failedReport.provider_id, 790)
  assert.deepEqual(failedReport.verdict, failed)
  assert.equal(Number(readFileSync(cursor)), secondTurn.through)
  // With the mirror ref absent, the standalone watcher wraps then recovers
  // the earlier write. No PR read is necessary to recover a PR check either.
  git(repo, "update-ref", "-d", ref)
  git(repo, "update-ref", "-d", `refs/danube/github/${pr}`)
  const standalone = (registration, active, verdict) => {
    expectPost(verdict, "success")
    const args = ["github-check", registration, active, "--watch"]
    const result = call(args, 0, "inspect-ok", true)
    const requests = readFileSync(record, "utf8")
    assert.ok(!requests.includes("pulls/") && !requests.includes("git/ref/"))
    assert.ok(!requests.includes("repos/example/project/check-runs\n"))
    assert.deepEqual(result.receipt.verdict, verdict)
    return result.receipt
  }
  const confirmed = standalone("private", activation, result)
  assert.equal(confirmed.provider_id, 789)
  assert.equal(confirmed.phase, "confirmed")
  assert.deepEqual(call(publish, 0, "publish-ok").receipt, confirmed)
  assert.equal(readFileSync(record, "utf8"), "")
  assert.equal(standalone("review", pr, prVerdict).provider_id, 792)
  const observed = call(prTip, 0, "refresh-pull-ok").coverage
  assert.deepEqual(observed.verdict, prVerdict)
  assert.equal(observed.report.provider_id, 792)
  assert.deepEqual(observed.latest, latestPR)
  assert.deepEqual(observed.tracked, observedPR)
  assert.equal(unknownTurn("review", pr).through, 0)
  const grouped = ["github-check", "queue", queue, head]
  const groupReport = [...grouped, "--merge-group", "pr-2"]
  call([...grouped, "--publish"], 2, "publish-queue-ok")
  call([...grouped, "--merge-group", "unknown", "--publish"], 2, "publish-queue-ok")
  assert.equal(readFileSync(record, "utf8"), "")
  const removed = call(["verdict", "queue", queue, bad, "--merge-group", "pr-1"], 1)
  expectPost(removed, "cancelled")
  assert.equal(call([queue, bad, "pr-1"], 0, "publish-queue-missing", true).receipt.phase, "pending")
  const groupVerdict = call(["verdict", "queue", queue, head, "--merge-group", "pr-2"])
  assert.equal(groupVerdict.run, secondGroup.run)
  const groupId = expectPost(groupVerdict, "success")
  for (const mode of ["base", "head"]) {
    assert.equal(call([...groupReport, "--publish"], 3, `publish-queue-${mode}`).receipt.phase, "pending")
    assert.ok(!readFileSync(record, "utf8").includes("repos/example/project/check-runs\n"))
  }
  assert.equal(call([queue, head, "pr-2"], 0, "publish-queue-lost", true).receipt.phase, "unknown")
  const aliasVerdict = call(["verdict", "queue", queue, head, "--merge-group", "pr-3"], 1)
  expectPost(aliasVerdict, "cancelled")
  assert.equal(call([queue, head, "pr-3"], 0, "publish-queue-ok", true).receipt.phase, "pending")
  assert.ok(!readFileSync(record, "utf8").includes("repos/example/project/check-runs\n"))
  // The watcher also runs this file as /watch.mjs in a minimal namespace.
  const { upgradeEffects } = await import("./upgrade-effects.mjs")
  let checksum
  upgradeEffects(
    controller,
    state,
    { github_checks: { pending: 2, unknown: 1, first_unknown: groupVerdict.subject } },
    (db) => {
      checksum = db.prepare("SELECT checksum FROM github_checks WHERE run=?").get(groupVerdict.run).checksum
      db.prepare("UPDATE github_checks SET checksum=? WHERE run=?").run("0".repeat(64), groupVerdict.run)
    },
    (db) => db.prepare("UPDATE github_checks SET checksum=? WHERE run=?").run(checksum, groupVerdict.run),
  )
  expectPost(groupVerdict, "success")
  const found = call([...groupReport, "--reconcile"], 0, "inspect-ok")
  assert.equal(found.receipt.provider_id, 793)
  const afterRecovery = pinHistory(home, "after-reconciliation", offline, beforeRecovery.args)
  assert.deepEqual(afterRecovery.data.reports.phases, [
    "confirmed",
    "confirmed",
    "confirmed",
    "confirmed",
    "pending",
    "confirmed",
    "pending",
  ])
  rewrittenReport(afterRecovery, groupVerdict.run, { provider_id: 794 })
  rewrittenReport(afterRecovery, result.run, { phase: "unknown", provider_id: 0 })
  assert.deepEqual(JSON.parse(offline("audit", "--history", ...afterRecovery.args)), afterRecovery.data)
  assert.ok(!readFileSync(record, "utf8").includes("git/ref/"))
  assert.equal(
    readFileSync(join(out, "posts"), "utf8"),
    `${cancelId}\n${success}\n${failure}\n${prPost}\n${groupId}\n`,
  )
  assert.deepEqual(call(["verdict", "private", activation, head]), result)
  const restored = join(home, "restored")
  const rollback = join(home, "rollback-reports")
  mkdirSync(rollback, { mode: 0o700 })
  const stale = spawnSync(controller, ["restore", archive, pin, "--history", ...afterRecovery.args], {
    cwd: rollback,
    env,
    encoding: "utf8",
  })
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /History divergence: GitHub check reports/)
  assert.ok(existsSync(join(rollback, ".restoring")))
  mkdirSync(restored, { mode: 0o700 })
  const recovery = JSON.parse(
    execFileSync(controller, ["restore", archive, pin, "--history", ...beforeRecovery.args], {
      cwd: restored,
      env,
      encoding: "utf8",
    }),
  )
  assert.equal(recovery.history, beforeRecovery.args[1])
  env.DANUBE_STATE = restored
  assert.ok(!existsSync(join(restored, "locks/github-delivery-limit-123")))
  assert.deepEqual(call(observations).items, [missingTip, nextTip, firstTip])
  assert.equal(explain(firstTip).github_match, "")
  assert.equal(explain(nextTip).github_match, beforeTip.event.id.delivery)
  assert.equal(explain(missingTip).result.archived, true)
  assert.ok(!existsSync(join(restored, `github-app-${activation}.pem`)))
  assert.ok(!existsSync(join(restored, `github-check-${activation}.pem`)))
  const archivedGroup = call(reasonArgs)
  assert.deepEqual(archivedGroup.receipt, secondGroup)
  assert.equal(archivedGroup.result.archived, true)
  assert.equal(archivedGroup.result.conclusion, "succeeded")
  assert.equal(archivedGroup.current.paused, true)
  assert.ok(!existsSync(join(restored, `github-app-${tagged.activation}.pem`)))
  execFileSync(bin, ["unpause", "tagged", tagged.activation, "--recovery", recovery.generation], {
    env,
    cwd: repo,
  })
  assert.deepEqual(call(tagged.verdict, 3), { archived: recovery.generation, verdict: tagVerdict })
  tagDeliveries({ call, input, key, tagged, archived: true })
  assert.match(call(tagged.tip, 2, "tag-ok"), /private RSA key/)
  writeFileSync(join(restored, `github-app-${tagged.activation}.pem`), readFileSync(key), { mode: 0o600 })
  assert.deepEqual(call(tagged.tip, 3, "tag-ok").coverage, {
    verdict: tagVerdict,
    archived: true,
    latest: null,
    report: null,
    generation: recovery.generation,
    tag: { approved: tagged.pin, latest: null },
  })
  const scan = ["pushes", "queue", queue, "--app-deliveries", "--key", key]
  assert.match(call(scan, 2, "listing"), /paused/)
  assert.equal(readFileSync(record, "utf8"), "")
  execFileSync(bin, ["unpause", "queue", queue, "--recovery", recovery.generation], { env, cwd: repo })
  groupDeliveries({ call, input, key, queue, run: secondGroup.run, archived: true })
  execFileSync(bin, ["unpause", "private", activation, "--recovery", recovery.generation], {
    env,
    cwd: repo,
  })
  assert.match(call(publish, 2, "publish-ok"), /Cannot verify/)
  assert.equal(unknownTurn("private", activation).through, 0)
  assert.equal(unknownTurn("review", pr).through, 0)
  assert.equal(readFileSync(record, "utf8"), "")
  writeFileSync(join(input, "head"), head)
  assert.match(call(tip, 2, "ok"), /private RSA key/)
  writeFileSync(join(restored, `github-app-${activation}.pem`), readFileSync(key), { mode: 0o600 })
  assert.deepEqual(call(tip, 3, "ok").coverage, {
    generation: recovery.generation,
    verdict: result,
    archived: true,
    latest: null,
    report: null,
  })
  await hook.restored(recovery.generation)
  env.DANUBE_STATE = state
  for (const path of readdirSync(archive, { recursive: true, withFileTypes: true })) {
    if (!path.isFile()) continue
    const bytes = readFileSync(join(path.parentPath, path.name))
    for (const secret of [token, encoded, "BEGIN RSA PRIVATE KEY", ...hook.excluded])
      assert.ok(!bytes.includes(secret))
  }
  const { refreshBase } = await import("./refresh-base.mjs")
  refreshBase({
    call,
    env,
    controller,
    git,
    repo,
    input,
    record,
    pair,
    activation,
    pr,
    queue,
    head,
    bad,
    cancelled,
    pullRun,
  })
  assert.deepEqual(call(["registration", "review", "--tips", pr]).items, [observedPR])
  assert.equal(explain(observedPR).github_match, "")
  recreateTag({ call, env, bin, controller, git, repo, source, input, record, tagged, head, key, offline })
  const db = new DatabaseSync(join(state, "danube.db"))
  db.prepare("UPDATE github_checks SET checksum=? WHERE run=?").run("0".repeat(64), result.run)
  db.close()
  call(tip, 2, "ok")
  assert.notEqual(spawnSync(controller, ["backup", join(home, "damaged")], { env, cwd: state }).status, 0)
  console.log(
    `Passed: offline GitHub App branch, annotated tag, PR and merge groups, tracked heads, late and missing intake, isolated fetch, confirmation, revocation, checkout removal, terminal checks, lost create, HTTP watcher rotation, SHA collision, reconciliation, base refresh and restore: ${result.run}, ${tagged.run}, ${failed.run}, ${stopped.run}, ${prVerdict.run}, ${groupVerdict.run}`,
  )
}
try {
  await exercise()
} finally {
  rmSync(home, { recursive: true, force: true })
}
