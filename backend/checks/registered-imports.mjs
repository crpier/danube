import * as native from "./native.mjs"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { upgradeEffects } from "./upgrade-effects.mjs"
import { managedImports } from "./managed-imports.mjs"
import { projectOwners } from "./owner-vm.mjs"
import { batchImports } from "./batch-imports.mjs"
import { approvalService } from "./approval-service.mjs"
import { pinHistory } from "./history-pin.mjs"
import { newPublicKey } from "./login-keys.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const server = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-upstream-"))
const provider = join(home, "provider")
const consumer = join(home, "consumer")
const state = join(home, "state")
const env = {
  HOME: home,
  PATH: "/usr/bin",
  TMPDIR: home,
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
function cli(cwd, args, refusal, status = 0) {
  const p = spawnSync(join(root, "danube"), args, { cwd, env, timeout: 60000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, refusal ? 2 : status, `${args.join(" ")}: ${p.stderr}`)
  if (refusal) {
    assert.match(p.stderr, refusal)
    assert.equal(p.stdout, "")
  }
  return p.stdout
}
const json = (cwd, ...args) => JSON.parse(cli(cwd, args))
const status = (run) => json(home, "status", run)
const offline = (...args) => execFileSync(server, args, { cwd: state, env, encoding: "utf8" }).trim()
let child, ownerHosts
async function stop() {
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, "exit")
    child.kill("SIGKILL")
    await closed
  }
  delete env.DANUBE_PORT
}
async function exercise() {
  const batch = process.argv.includes("--batch")
  const connected = batch || process.argv.includes("--connected")
  const enroll = (cwd, name) => {
    const args = ["connect", "--repository", name, "main"]
    const { id } = json(cwd, ...args, "--plan")
    json(cwd, ...args, "--expect", id)
    return id
  }
  for (const dir of [provider, consumer]) {
    cpSync(join(import.meta.dirname, "repository"), dir, { recursive: true })
    if (dir === provider) {
      const source = readFileSync(join(import.meta.dirname, "file-set.blood"), "utf8")
      writeFileSync(join(dir, "danube/pipelines/files.blood"), source.replaceAll("65535", "1023"))
      if (connected && !batch) {
        writeFileSync(
          join(dir, "danube/pipelines/single.blood"),
          `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"pack",label:"Build",artifact:"payload",script:r#"echo ok > "$DANUBE_ARTIFACT""# }
    plan.stages.push(ci.Stage { label:"Build",tasks:[task] })
}`,
        )
      }
    } else {
      const check = `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let files = ci.imported_files("upstream",["app.bin","empty","version.txt"])
    let task = ci.Task { id:"verify",label:"Verify files",mounts:[ci.materialize_files(files,"dist")],
        script:"cd dist; test -f empty; test ! -s empty; test -s app.bin; grep -Fx 1.0 version.txt" }
    plan.stages.push(ci.Stage { label:"Check",tasks:[task] })
}`
      writeFileSync(join(dir, "danube/pipelines/files.blood"), check)
      writeFileSync(join(dir, "danube/pipelines/subset.blood"), check.replace('"empty",', ""))
      if (batch) {
        writeFileSync(
          join(dir, "danube/pipelines/pair.blood"),
          `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"verify",label:"Compare packages",mounts:[
        ci.materialize(ci.imported("old"),"old.bin"),ci.materialize(ci.imported("new"),"new.bin")],
        script:"cmp old.bin new.bin" }
    plan.stages.push(ci.Stage { label:"Check",tasks:[task] })
}`,
        )
      }
    }
    const format = connected && dir === consumer ? "sha256" : "sha1"
    git(dir, "init", "-q", "-b", "main", `--object-format=${format}`)
    git(dir, "add", ".")
    git(dir, "commit", "-qm", "Initial")
  }
  const build = [
    git(provider, "rev-parse", "HEAD"),
    "main",
    "--pipeline",
    "package",
    "--fixed",
    "tools/pack.sh",
    "--input",
    "src/message.txt",
    "--input",
    "tests/expected.txt",
  ]
  if (connected) {
    enroll(provider, "producer")
    build.splice(0, 2, "--connection", "producer")
    const preview = json(provider, "activate", "library", ...build, "--plan")
    build.push("--expect", preview.after.activation)
  }
  const source = json(provider, "activate", "library", ...build)
  const products = ["registration", "library", "--products", source.activation, "pack"]
  const page = (...cursor) => json(home, ...products, ...cursor)
  const database = join(state, "danube.db")
  const initialized = existsSync(database)
  assert.deepEqual(page(), { items: [], after: "", more: false })
  const emptyProduct = { items: [], after: "", more: false }
  assert.deepEqual(page("--run", "missing"), emptyProduct)
  assert.equal(existsSync(database), initialized)
  cli(home, products.with(4, "verify"), /Product history/)
  cli(home, [...products, "0"], /Usage/)
  cli(home, [...products, ""], /Usage/)
  cli(home, [...products, "--run", ""], /Usage/)
  const pack = () => {
    const { run } = json(provider, "poll", "library").receipt
    const pending = page()
    assert.deepEqual(page("--run", run), emptyProduct)
    assert.ok(!pending.items.some((p) => p.receipt.run === run))
    cli(home, ["supervise", "--once"])
    assert.equal(status(run).conclusion, "succeeded")
    const completed = page(pending.after)
    assert.equal(completed.more, false)
    assert.deepEqual(
      completed.items.map((p) => p.receipt.run),
      [run],
    )
    assert.deepEqual(page(completed.after), { items: [], after: completed.after, more: false })
    assert.deepEqual(page("--run", run), { ...emptyProduct, items: completed.items })
    return run
  }
  const first = pack()
  git(provider, "commit", "--allow-empty", "-qm", "Identical output")
  const second = pack()
  const { digest } = status(first).jobs[0].artifact
  assert.equal(status(second).jobs[0].artifact.digest, digest)
  const emitted = page()
  assert.deepEqual(
    emitted.items.map((p) => p.receipt.run),
    [first, second],
  )
  assert.notEqual(emitted.items[0].id, emitted.items[1].id)
  const cursor = emitted.after
  const changedCursor = cursor.slice(0, -1) + (cursor.endsWith("0") ? "1" : "0")
  cli(home, [...products, changedCursor], /Product history/)
  for (const { id, validation, receipt, sequence, archived } of emitted.items) {
    assert.equal(archived, false)
    assert.equal(
      id,
      createHash("sha256")
        .update(`danube-product-v1:${JSON.stringify(validation)}:${JSON.stringify(receipt)}`)
        .digest("hex"),
    )
    assert.equal(validation.run, receipt.run)
    assert.equal(validation.subject.activation, source.activation)
    assert.equal(validation.source, receipt.source)
    assert.equal(validation.state, "succeeded")
    assert.equal(receipt.artifact.digest, digest)
    assert.equal(receipt.attempt, status(receipt.run).jobs[0].attempt)
    const sql = new DatabaseSync(database, { readOnly: true })
    assert.equal(
      sequence,
      sql
        .prepare("SELECT rowid AS seq FROM transitions WHERE run=? AND revision=?")
        .get(receipt.run, validation.revision).seq,
    )
    sql.close()
  }
  const grant = (run) => ["--import", "upstream", run, "pack", digest]
  const definition = git(consumer, "rev-parse", "HEAD")
  const use = [
    definition,
    "main",
    "--pipeline",
    "consume",
    "--input",
    "tests/expected.txt",
    "--queue-timeout",
    "300",
  ]
  const project = connected ? enroll(consumer, "application") : undefined
  if (batch) {
    return batchImports({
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
      stop,
      serve: () =>
        (child = spawn(server, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })),
    })
  }
  if (connected) use.splice(0, 2, "--connection", "application")
  const create = ["activate", "app", ...use]
  cli(consumer, [...create, "--plan"], /--import/)
  if (connected) {
    const key = join(home, "review-key")
    newPublicKey(key)
    for (const flag of ["--event-key", "--trial-review-key"]) {
      cli(
        consumer,
        [...create.slice(0, -2), ...grant(first), flag, key + ".pub", "--plan"],
        /Connected imports/,
      )
    }
    cli(
      consumer,
      ["trial", "application", "consume", "--ref", "main", ...grant(first), "--plan"],
      /Trial requires/,
    )
  } else cli(consumer, [...create, ...grant(first), "--cron", "* * * * *"], /without a schedule/)
  const trial = json(
    provider,
    "check",
    "--pipeline",
    "package",
    "--input",
    "tools/pack.sh",
    "--input",
    "src/message.txt",
    "--input",
    "tests/expected.txt",
    "--enqueue",
  )
  cli(home, ["supervise", "--once"])
  cli(consumer, [...create, ...grant(trial.run), "--plan"], /another branch validation/)
  const preview = json(consumer, ...create, ...grant(first), "--plan")
  assert.equal(preview.after.imports[0].attempt, status(first).jobs[0].attempt)
  const [share] = preview.after.required_shares
  assert.deepEqual({ ...emitted.items[0].receipt, alias: "upstream" }, share.input)
  assert.deepEqual(share, {
    producer: { registration: "library", activation: source.activation },
    consumer: { registration: "app", activation: preview.after.activation },
    input: preview.after.imports[0],
  })
  cli(consumer, [...create, ...grant(second), "--expect", preview.after.activation], /differs from preview/)
  const { activation } = json(consumer, ...create, ...grant(first), "--expect", preview.after.activation)
  cli(home, ["registration", "app", "--products", activation, "check"], /Product history/)
  const deliverImport = ({ consumer: check, input }, commit) => [
    "deliver-import",
    check.registration,
    check.activation,
    commit,
    input.alias,
    input.run,
    input.job,
    input.artifact.digest,
  ]
  const deliveryId = ({ consumer: check, input }) =>
    "import." +
    createHash("sha256")
      .update(`danube-import-delivery-v1:${check.activation}:${input.run}:${input.job}`)
      .digest("hex")
  const imported = deliverImport(share, definition)
  const why = (grant) => ["delivery", grant.consumer.registration, deliveryId(grant), "--explain"]
  const updates = ["registration", "app", "--updates", activation, "upstream"]
  if (!connected) cli(home, updates, /connected import/)
  if (connected) {
    const initial = json(home, ...updates)
    assert.deepEqual(initial.consumer, share.consumer)
    assert.equal(initial.alias, share.input.alias)
    assert.deepEqual(initial.pinned, emitted.items[0])
    assert.deepEqual(initial.products.items, [emitted.items[1]])
    assert.equal(initial.products.more, false)
    assert.equal(Number(initial.start.split(".")[0]), initial.pinned.sequence)
    assert.deepEqual(json(home, ...updates, initial.start), initial)
    cli(home, [...updates, ""], /Usage/)
    cli(home, updates.with(4, "other"), /Unknown registered import/)
    cli(home, [...updates, cursor], /Import updates unavailable/)
    cli(home, [...products, initial.products.after], /Product history/)
    git(provider, "commit", "--allow-empty", "-qm", "Cancelled check")
    const cancelled = json(provider, "poll", "library").receipt.run
    cli(home, ["cancel", cancelled])
    writeFileSync(join(provider, "tests/expected.txt"), "wrong\n")
    git(provider, "commit", "-qam", "Fail after producing the artifact")
    const failed = json(provider, "poll", "library").receipt.run
    cli(home, ["supervise", "--once"])
    assert.equal(status(failed).conclusion, "failed")
    assert.equal(status(failed).jobs[0].artifact.digest, digest)
    assert.deepEqual(page(cursor).items, [])
    for (const id of [failed, cancelled, trial.run, "missing"])
      assert.deepEqual(page("--run", id), emptyProduct)
    // Five pending admissions fit on one page. Finish them out of order
    // and resume at the same boundary after the original tail has finished.
    const single = ["activate", "single", "--connection", "producer", "--pipeline", "single"]
    const pinSingle = json(provider, ...single, "--plan").after.activation
    json(provider, ...single, "--expect", pinSingle)
    const stream = ["registration", "single", "--products", pinSingle, "pack"]
    const pending = []
    for (let i = 0; i < 5; i++) {
      git(provider, "commit", "--allow-empty", "-qm", `Check ${i}`)
      pending.push(json(provider, "poll", "single").receipt.run)
    }
    let tail = json(home, ...stream)
    while (tail.more) tail = json(home, ...stream, tail.after)
    assert.deepEqual(tail.items, [])
    const order = [4, 1, 3, 0, 2].map((i) => pending[i])
    for (const id of order) cli(home, ["resume", id])
    const four = json(home, ...stream, tail.after)
    assert.equal(four.more, true)
    assert.deepEqual(
      four.items.map((item) => item.receipt.run),
      order.slice(0, 4),
    )
    const last = json(home, ...stream, four.after)
    assert.equal(last.more, false)
    assert.deepEqual(
      last.items.map((item) => item.receipt.run),
      order.slice(4),
    )
    assert.deepEqual(json(home, ...stream, tail.after), four)
    assert.deepEqual(json(home, ...stream, "--run", order.at(-1)), { ...emptyProduct, items: last.items })
    assert.deepEqual(page("--run", order.at(-1)), emptyProduct)
    git(provider, "commit", "--allow-empty", "-qm", "Another unrelated check")
    cli(home, ["cancel", json(provider, "poll", "single").receipt.run])
    const gap = json(home, ...updates, initial.products.after)
    assert.deepEqual(gap.products.items, [])
    assert.ok(gap.products.more)
    assert.deepEqual(json(home, ...updates, gap.products.after).products.items, [])
    assert.equal(preview.after.connection, project)
    assert.equal(definition.length, 64)
    assert.equal(git(provider, "rev-parse", "HEAD").length, 40)
    const track = ["poll", "app", "--track", activation]
    cli(consumer, track, /conflict/)
    cli(consumer, imported, /conflict/)
    cli(consumer, imported.with(5, second), /conflict/)
    assert.deepEqual(json(home, "registration", "app", "--tips", activation).items, [])
    const entry = join(consumer, "danube/pipelines/consume.blood")
    git(consumer, "rm", "-q", "danube/pipelines/consume.blood")
    git(consumer, "commit", "-qm", "Remove consumer")
    cli(consumer, imported.with(3, git(consumer, "rev-parse", "HEAD")), /interrupted/)
    git(consumer, "restore", `--source=${definition}`, "--staged", "--worktree", entry)
    git(consumer, "commit", "-qm", "Recreate consumer")
    cli(consumer, imported.with(3, git(consumer, "rev-parse", "HEAD")), /interrupted/)
    git(consumer, "reset", "--hard", definition)
    if (process.env.DANUBE_TEST_OWNER_VM === "1") ownerHosts = await projectOwners(home, join(root, "danube"))
    const approve = await managedImports({
      owners: ownerHosts,
      home,
      state,
      consumer,
      share,
      cli,
      json,
      git,
      offline,
      status,
      imported,
      track,
    })
    const explanation = json(home, ...why(share))
    assert.equal(explanation.connection, project)
    assert.equal(explanation.reference, "refs/heads/main")
    assert.equal(explanation.producer.validation.subject.activation, source.activation)
    assert.equal(explanation.product, emitted.items[0].id)
    const update = ["replace", "app", activation, "--from-product", "upstream", second, emitted.items[1].id]
    const plan = [...update, "--plan"]
    cli(consumer, plan, /Connected branch changed/)
    git(consumer, "reset", "--hard", definition)
    cli(consumer, plan.with(4, "other"), /Unknown registered import/)
    cli(consumer, plan.with(5, failed), /successful current-generation/)
    cli(consumer, plan.with(5, order[0]).with(6, four.items[0].id), /successful current-generation/)
    cli(consumer, plan.with(6, emitted.items[0].id), /later matching product/)
    const stale = json(consumer, ...plan)
    json(home, "pause", "app", activation)
    cli(consumer, plan, /paused/)
    json(home, "unpause", "app", activation)
    cli(consumer, [...update, "--expect", stale.after.activation], /differs from preview/)
    const change = json(consumer, ...plan)
    const next = change.after.activation
    assert.deepEqual(change.changes, ["imports"])
    assert.equal(change.after.module, change.before.module)
    assert.equal(change.after.prior_period, "2")
    assert.deepEqual(change.after.from_product, { alias: "upstream", product: emitted.items[1].id })
    const apply = [...update, "--expect", next]
    const deliver = [...apply, "--deliver"]
    assert.equal(cli(consumer, deliver, undefined, 3), "")
    assert.equal(json(home, "registration", "app").activation, activation)
    const [replacement] = change.after.required_shares
    assert.deepEqual(replacement.input, { ...emitted.items[1].receipt, alias: "upstream" })
    const approved = await approve(replacement)
    assert.equal(approved.record.roster.shares.length, 2)
    assert.equal(json(home, "verdict", "app", activation, definition).state, "succeeded")
    json(home, "pause", "library", source.activation)
    cli(consumer, apply, /current successful upstream/)
    json(home, "unpause", "library", source.activation)
    assert.equal(json(consumer, ...apply).activation, next)
    assert.equal(
      json(home, "registration", "app", "--history").items[0].from_product.product,
      emitted.items[1].id,
    )
    assert.deepEqual(json(home, "registration", "app", "--diff", next).after, change.after)
    offline("audit")
    // Test the controller independently before a consumer run could
    // reveal the substitution by referring to the original digest.
    const pointer = join(state, "registrations", "app")
    const original = readFileSync(pointer)
    for (const alter of [
      (record) => (record.from_product.product = emitted.items[0].id),
      (record) => (record.from_product.alias = "other"),
      (record) => (record.prior_period = "3"),
    ]) {
      const record = JSON.parse(readFileSync(join(state, "objects", next)))
      alter(record)
      const raw = JSON.stringify(record)
      const fake = createHash("sha256").update(raw).digest("hex")
      writeFileSync(join(state, "objects", fake), raw, { mode: 0o600 })
      writeFileSync(pointer, JSON.stringify({ activation: fake, paused: false }))
      assert.equal(spawnSync(server, ["audit"], { cwd: state, env }).status, 1)
      cli(home, ["verdict", "app", fake, definition], /Cannot establish|Registration identity mismatch/)
      writeFileSync(pointer, original)
    }
    offline("audit")
    const replacementRun = json(consumer, ...deliver)
    assert.equal(replacementRun.activation, next)
    assert.equal(replacementRun.commit, definition)
    assert.notEqual(replacementRun.run, explanation.receipt.run)
    assert.deepEqual(json(home, ...deliver), replacementRun)
    cli(home, deliver.with(4, "other"), /Unknown registered import/)
    cli(consumer, plan.with(2, next).with(5, first).with(6, emitted.items[0].id), /later matching product/)
    cli(home, ["supervise", "--once"])
    assert.equal(status(replacementRun.run).conclusion, "succeeded")
    const revised = json(home, ...why(replacement))
    assert.equal(revised.product, emitted.items[1].id)
    assert.equal(revised.receipt.event.import_decision.roster, approved.revision)
    assert.equal(json(home, "shares", replacementRun.run).approvals[0].importer.person.name, "importer")
    assert.deepEqual(json(home, ...updates).products.items, [emitted.items[1]])
    const follow = updates.with(3, next)
    cli(home, [...follow, gap.products.after], /Import updates unavailable/)
    let tailUpdates = json(home, ...follow)
    assert.deepEqual(tailUpdates.pinned, emitted.items[1])
    while (tailUpdates.products.more) {
      assert.deepEqual(tailUpdates.products.items, [])
      tailUpdates = json(home, ...follow, tailUpdates.products.after)
    }
    assert.deepEqual(tailUpdates.products.items, [])
    const subscription = [
      "replace",
      "app",
      next,
      "--follow-product",
      "upstream",
      "--roster",
      approved.revision,
    ]
    const opening = json(consumer, ...subscription, "--plan")
    assert.equal(opening.grant.input.run, second)
    assert.equal(opening.exporter.person.name, "exporter")
    assert.equal(opening.importer.person.name, "importer")
    assert.equal(opening.period, "0")
    assert.equal(opening.definition, definition)
    assert.equal(Date.parse(opening.expires), Date.parse(approved.record.roster.observed) + 86400000)
    json(home, "pause", "app", next)
    assert.deepEqual(json(home, ...deliver), replacementRun)
    assert.equal(json(home, "registration", "app").paused, true)
    cli(consumer, [...subscription, "--expect", opening.policy], /paused/)
    json(home, "unpause", "app", next)
    cli(consumer, [...subscription, "--expect", opening.policy], /differs from preview/)
    const { policy, period } = json(consumer, ...subscription, "--plan")
    assert.equal(period, "2")
    assert.notEqual(policy, opening.policy)
    const subscribe = [...subscription, "--expect", policy]
    const service = (refusal, status) =>
      approvalService(
        "follow",
        "app",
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
          DANUBE_PRIOR: next,
          DANUBE_ALIAS: "upstream",
          DANUBE_ROSTER: approved.revision,
          DANUBE_POLICY: policy,
        },
        refusal,
        status,
      )
    const start = async () => {
      child = spawn(server, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
      await once(createInterface({ input: child.stdout }), "line", { signal: AbortSignal.timeout(5000) })
      env.DANUBE_PORT = "auto"
    }
    await start()
    service(/Waiting for the signed product handover/, 3)
    await stop()
    for (const file of ["src/message.txt", "tests/expected.txt"]) {
      writeFileSync(join(provider, file), "Changed payload\n")
    }
    git(provider, "commit", "-qam", "Publish a new payload")
    const later = json(provider, "poll", "library").receipt.run
    const boundary = json(home, ...follow, tailUpdates.products.after).products
    assert.deepEqual(boundary.items, [])
    cli(home, ["supervise", "--once"])
    const discovered = json(home, ...follow, boundary.after)
    const [third] = page("--run", later).items
    assert.notEqual(third.receipt.artifact.digest, digest)
    assert.deepEqual(discovered.products.items, [third])
    assert.deepEqual(json(home, ...follow, boundary.after), discovered)
    assert.equal(json(home, "registration", "app").activation, next)
    const propose = [...subscription, "--propose", later, third.id]
    cli(consumer, propose.with(9, emitted.items[1].id), /later matching product/)
    const automatic = json(consumer, ...propose).after
    assert.deepEqual(automatic.from_product, {
      alias: "upstream",
      product: third.id,
      follow: { roster: approved.revision, policy },
    })
    const exact = json(consumer, ...plan.with(2, next).with(5, later).with(6, third.id))
    assert.notEqual(exact.after.activation, automatic.activation)
    assert.equal(cli(consumer, subscribe, undefined, 3), "")
    const [selected] = automatic.required_shares
    const signed = await approve(selected)
    ownerHosts?.evidence()
    await ownerHosts?.stop()
    ownerHosts = undefined
    assert.equal(signed.record.previous, approved.revision)
    cli(consumer, propose, /Stale subscription roster/)
    const rosterFile = join(state, "roster.json")
    const originalRoster = readFileSync(rosterFile)
    const substitute = (change) => {
      const data = structuredClone(signed.record)
      change(data.roster.shares)
      const raw = JSON.stringify(data)
      const revision = createHash("sha256").update(raw).digest("hex")
      writeFileSync(join(state, "objects", revision), raw, { mode: 0o600 })
      writeFileSync(rosterFile, JSON.stringify({ ...JSON.parse(originalRoster), revision }))
    }
    substitute((grants) => grants.shift())
    cli(consumer, subscribe, /single signed handover/)
    substitute(([a, b]) => (b.approval.importer.signature = a.approval.importer.signature))
    cli(consumer, subscribe, /Invalid artifact share signature/)
    writeFileSync(rosterFile, originalRoster)
    assert.equal(json(home, "registration", "app").activation, next)
    await start()
    const received = service()
    assert.equal(received.activation, automatic.activation)
    assert.equal(received.items[0].producer, later)
    assert.deepEqual(service(), received)
    await stop()
    await start()
    assert.deepEqual(service(), received)
    cli(home, ["supervise", "--once"])
    // The independently approved product can still fail compatibility.
    assert.equal(status(received.run).conclusion, "failed")
    const decision = json(home, ...why(selected))
    assert.equal(decision.product, third.id)
    assert.equal(decision.receipt.event.import_decision.roster, signed.revision)
    await stop()
    offline("audit")
    // The consumer run already exists. The controller must still check
    // the old grant selected by the policy on a historical read.
    substitute(([a, b]) => (a.approval.exporter.signature = b.approval.exporter.signature))
    cli(home, ["registration", "app", "--updates", automatic.activation, "upstream"], /updates unavailable/)
    assert.equal(spawnSync(server, ["audit"], { cwd: state, env }).status, 1)
    writeFileSync(rosterFile, originalRoster)
    offline("audit")
    cli(home, deliver, /Stale activation/)
    cli(home, subscribe.with(8, opening.policy), /Stale subscription/)
    json(home, "pause", "app", automatic.activation)
    assert.deepEqual(json(home, ...subscribe), received)
    assert.equal(json(home, "registration", "app").paused, true)
    const pin = pinHistory(home, "connected-imports", offline)
    const archive = join(home, "archive")
    const manifest = offline("backup", archive)
    rmSync(provider, { recursive: true })
    rmSync(consumer, { recursive: true })
    const restored = join(home, "restored")
    mkdirSync(restored, { mode: 0o700 })
    env.DANUBE_STATE = restored
    execFileSync(server, ["restore", archive, manifest, "--history", ...pin.args], { cwd: restored, env })
    execFileSync(server, ["audit"], { cwd: restored, env })
    assert.deepEqual(json(home, ...imported), explanation.receipt)
    const archived = json(home, ...why(share))
    assert.equal(archived.result.archived, true)
    assert.equal(archived.connection, project)
    assert.deepEqual(archived.producer, explanation.producer)
    assert.equal(archived.product, explanation.product)
    assert.equal(json(home, ...why(replacement)).product, revised.product)
    cli(home, subscribe, /current recovery generation/)
    assert.equal(json(home, ...why(selected)).product, third.id)
    cli(home, [...follow, boundary.after], /Import updates unavailable/)
    const recovered = json(home, ...follow)
    assert.deepEqual(recovered.pinned, { ...emitted.items[1], archived: true })
    assert.notEqual(recovered.start, discovered.start)
    let continuation = recovered.products
    const restoredUpdates = [...continuation.items]
    while (continuation.more) {
      const { start, products } = json(home, ...follow, continuation.after)
      assert.equal(start, continuation.after)
      assert.notEqual(products.after, start)
      restoredUpdates.push(...products.items)
      continuation = products
    }
    assert.deepEqual(restoredUpdates, [{ ...third, archived: true }])
    assert.deepEqual(json(home, ...follow, continuation.after).products, {
      items: [],
      more: false,
      after: continuation.after,
    })
    assert.deepEqual(page("--run", second), {
      ...emptyProduct,
      items: [{ ...emitted.items[1], archived: true }],
    })
    cli(home, [...products, cursor], /Product history/)
    assert.deepEqual(
      page().items,
      emitted.items.map((p) => ({ ...p, archived: true })),
    )
    console.log(
      "Passed: connected SHA-1 producer and SHA-256 consumer, signed sharing, entry continuity, tracked delivery and pinned restore",
    )
    return
  }
  if (process.argv.includes("--managed")) {
    return managedImports({ home, state, consumer, share, cli, json, git, offline, status, imported })
  }
  const replace = ["replace", "app", activation, ...use, ...grant(second)]
  assert.deepEqual(json(consumer, ...replace, "--plan").changes, ["imports"])
  git(consumer, "update-ref", "refs/danube/merge/group", definition)
  cli(
    consumer,
    ["deliver", "app", "merge", activation, definition, "--merge-group", "group"],
    /branch checks/,
  )
  // The consumer registration can request a receipt, but only the
  // installation roster authorizes sharing it with this activation.
  const keyFile = join(home, "reviewer")
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", keyFile])
  const key = readFileSync(keyFile + ".pub", "utf8").split(" ")[1]
  const members = [{ id: "operator", kind: "person", active: true, key }]
  const file = join(home, "members.json")
  let head = "new"
  const north = { name: "north" }
  const south = { name: "south" }
  const check_organizations = []
  const propose = (shares, suspend = false) => {
    const observed = new Date().toISOString()
    writeFileSync(file, JSON.stringify({ members, observed, shares, check_organizations }))
    return ["roster", suspend ? "resume" : "set", head, file]
  }
  const install = (change) => {
    if (check_organizations.length) {
      const { digest } = json(home, ...change, "--plan")
      change.push("--expect", digest)
    }
    const receipt = json(home, ...change)
    assert.equal(receipt.record.share_policy, "organization")
    head = receipt.revision
  }
  const update = (shares, suspend = false) => install(propose(shares, suspend))
  const blocked = () => cli(consumer, ["poll", "app"], /409/)
  blocked()
  cli(consumer, imported, /conflict/)
  cli(consumer, imported.with(5, second), /conflict/)
  cli(consumer, imported.with(4, "unknown"), /Unknown registered import/)
  cli(consumer, imported.with(3, "a".repeat(40)), /current consumer branch/)
  update([])
  blocked()
  const wrong = structuredClone(share)
  wrong.producer.activation = "a".repeat(64)
  update([wrong])
  blocked()
  wrong.producer.activation = source.activation
  wrong.input.attempt = status(second).jobs[0].attempt
  update([wrong])
  blocked()
  writeFileSync(file, JSON.stringify({ members, observed: new Date().toISOString(), shares: [share] }))
  const change = ["roster", "set", head, file]
  const plan = json(home, ...change, "--plan")
  assert.deepEqual(plan.impact.removed.shares, [wrong])
  assert.deepEqual(plan.impact.added.shares, [share])
  blocked()
  head = json(home, ...change, "--expect", plan.digest).revision
  const activeAtAdmission = head
  const history = (id) => json(home, "shares", id)
  assert.deepEqual(history(first), { run: first, grants: [], decisions: [] })
  const rollback = new DatabaseSync(join(state, "danube.db"))
  rollback.exec(
    "CREATE TRIGGER refuse_share BEFORE INSERT ON share_grants BEGIN SELECT RAISE(ABORT,'full'); END;",
  )
  const count = () => rollback.prepare("SELECT count(*) AS n FROM runs").get().n
  const prior = count()
  cli(consumer, ["poll", "app"], /Database error/)
  cli(consumer, imported, /Database error/)
  assert.equal(count(), prior)
  rollback.exec("DROP TRIGGER refuse_share")
  rollback.exec(
    "CREATE TRIGGER refuse_route BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT,'full'); END;",
  )
  cli(consumer, imported, /Database error/)
  assert.equal(count(), prior)
  assert.equal(rollback.prepare("SELECT count(*) AS n FROM share_grants").get().n, 0)
  assert.equal(rollback.prepare("SELECT count(*) AS n FROM deliveries").get().n, 0)
  rollback.exec("DROP TRIGGER refuse_route")
  rollback.close()
  const poll = json(consumer, "poll", "app")
  assert.deepEqual(poll.imports, preview.after.imports)
  const run = poll.receipt.run
  const admitted = history(run)
  assert.equal(poll.queue_seconds, 300)
  assert.equal(Date.parse(status(run).queue_deadline), Date.parse(admitted.decisions[0].at) + 300000)
  assert.deepEqual(admitted.grants, [share])
  assert.equal(admitted.decisions.length, 1)
  assert.equal(admitted.decisions[0].roster, activeAtAdmission)
  assert.equal(admitted.decisions[0].action, "admit")
  assert.equal(admitted.decisions[0].legacy, false)
  // An old in-flight run can have an unaudited admission and verified
  // later decisions. Never synthesize a revision from the current roster.
  const legacy = join(home, "legacy")
  cpSync(state, legacy, { recursive: true })
  const old = new DatabaseSync(join(legacy, "danube.db"))
  old.exec("DROP TABLE access_head; DROP TABLE custody_heads")
  old.exec(
    "DROP TABLE session_end_head; DROP TABLE session_ends; DROP TABLE login_head; DROP TABLE check_logins; DROP TABLE github_checks; DROP TABLE github_pushes; DROP TABLE guest_probes; DROP TABLE report_policy; DROP TABLE share_grants; DROP TABLE share_policy; UPDATE installation SET format='danube-dev-11'",
  )
  old.close()
  env.DANUBE_STATE = legacy
  execFileSync(server, ["upgrade"], { cwd: legacy, env })
  assert.equal(history(run).decisions[0].legacy, true)
  assert.equal(history(run).decisions[0].roster, undefined)
  cli(home, ["supervise", "--once"])
  assert.deepEqual(
    history(run).decisions.map((d) => d.legacy),
    [true, false, false],
  )
  execFileSync(server, ["audit"], { cwd: legacy, env })
  // An ordinary poll and receipt delivery can converge. A legacy run
  // without a recorded grant must not acquire a new receipt delivery.
  cli(consumer, imported, /conflict/)
  env.DANUBE_STATE = state
  cli(consumer, ["deliver", "app", deliveryId(share), activation, definition], /Usage/)
  update([share])
  assert.notEqual(head, activeAtAdmission)
  const matched = json(consumer, ...imported)
  assert.equal(matched.run, run)
  assert.equal(matched.event.id.delivery, deliveryId(share))
  assert.deepEqual(matched.event.upstream, share.input)
  assert.equal(matched.event.import_decision.roster, head)
  assert.equal(matched.event.import_decision.resumes, 0)
  assert.equal(matched.event.import_decision.generation, "")
  assert.deepEqual(json(home, ...imported), matched)
  cli(consumer, imported.with(7, "a".repeat(64)), /conflict/)
  cli(consumer, imported.with(4, "other"), /conflict/)
  const explained = json(home, ...why(share))
  assert.deepEqual(explained.producer.validation, emitted.items[0].validation)
  assert.equal(explained.product, emitted.items[0].id)
  assert.equal(explained.reason, "pinned_import")
  assert.equal(explained.producer.validation.run, first)
  assert.equal(explained.producer.validation.subject.activation, source.activation)
  assert.equal(explained.result.revision, 1)
  assert.deepEqual(history(run), admitted)
  const pause = () => json(provider, "pause", "library", source.activation)
  const resume = () => json(provider, "unpause", "library", source.activation)
  update([])
  const withdrawn = head
  assert.deepEqual(json(home, ...imported), matched)
  assert.deepEqual(json(home, ...why(share)), explained)
  assert.deepEqual(history(run), admitted)
  assert.deepEqual(json(consumer, "poll", "app"), poll)
  cli(home, ["resume", run], /imports unavailable/)
  assert.equal(json(home, "queue").ready[0].state, "imports_blocked")
  update([share])
  pause()
  assert.deepEqual(page().items, emitted.items)
  assert.deepEqual(json(consumer, "poll", "app"), poll)
  cli(consumer, ["poll", "app", "--plan"], /current successful/)
  cli(home, ["resume", run], /imports unavailable/)
  assert.equal(status(run).revision, 1)
  assert.equal(json(home, "queue").ready[0].state, "imports_blocked")
  const unrelated = json(home, "rerun", trial.run, "--enqueue")
  cli(home, ["supervise", "--once"])
  assert.equal(status(unrelated.run).conclusion, "succeeded")
  assert.equal(status(run).revision, 1)
  resume()
  const path = join(state, "objects/artifacts", digest)
  const bytes = readFileSync(path)
  writeFileSync(path, "wrong")
  cli(home, ["resume", run], /imports unavailable/)
  assert.equal(status(run).revision, 1)
  writeFileSync(path, bytes)
  cli(home, ["supervise", "--once"])
  assert.equal(status(run).conclusion, "succeeded")
  assert.equal(status(run).jobs[0].artifact.digest, digest)
  const finished = history(run)
  const attempt = status(run).jobs[0].attempt
  assert.deepEqual(
    finished.decisions.map((d) => [d.revision, d.action, d.attempt, d.roster]),
    [
      [1, "admit", undefined, activeAtAdmission],
      [2, "assign", attempt, head],
      [3, "bind", attempt, head],
    ],
  )
  assert.ok(finished.decisions.every((d) => !d.legacy && Number.isFinite(Date.parse(d.at))))
  const verdict = ["verdict", "app", activation, definition]
  assert.equal(json(consumer, ...verdict).state, "succeeded")
  const producerSnapshot = join(state, "objects", status(first).source)
  const savedSource = readFileSync(producerSnapshot)
  rmSync(producerSnapshot)
  cli(home, products, /Product history/)
  cli(consumer, verdict, /Cannot establish/)
  cli(home, why(share), /explanation unavailable/)
  assert.deepEqual(json(home, ...imported), matched)
  assert.deepEqual(history(run), finished)
  writeFileSync(producerSnapshot, savedSource, { mode: 0o600 })
  assert.equal(json(consumer, ...verdict).state, "succeeded")
  head = json(home, "roster", "suspend", head).suspension
  assert.deepEqual(history(run), finished)
  cli(consumer, verdict, /Cannot establish/)
  update([share], true)
  assert.equal(json(consumer, ...verdict).state, "succeeded")
  cli(home, ["rerun", run, "--enqueue"], /original branch check/)
  cli(
    consumer,
    ["activate", "downstream", ...use, "--import", "upstream", run, "check", digest],
    /another branch validation/,
  )
  const db = new DatabaseSync(join(state, "danube.db"))
  const admission = JSON.parse(
    db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(run).command,
  )
  db.close()
  child = spawn(server, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
  const [base] = await once(createInterface({ input: child.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  env.DANUBE_PORT = "auto"
  const { worker, viewer } = JSON.parse(readFileSync(join(state, ".connection.json")))
  const readProducts = async (credential, status, extra = {}) => {
    const response = await fetch(`${base}/products`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credential}`,
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify({
        registration: "library",
        activation: source.activation,
        job: "pack",
        ...extra,
      }),
    })
    assert.equal(response.status, status)
    if (status === 200) {
      assert.equal(response.headers.get("cache-control"), "no-store")
      return response.json()
    }
    await response.body.cancel()
  }
  await readProducts(viewer, 401)
  await readProducts(worker, 400, { after: "invalid" })
  await readProducts(worker, 400, { run: first, after: cursor })
  await readProducts(worker, 400, { run: "" })
  assert.deepEqual(await readProducts(worker, 200, { run: second }), page("--run", second))
  await readProducts(worker, 409, { after: changedCursor })
  await readProducts(worker, 409, { activation: "a".repeat(64) })
  const online = page()
  assert.deepEqual(await readProducts(worker, 200), online)
  assert.ok(online.more)
  assert.deepEqual(online.items, emitted.items)
  const following = page(online.after)
  assert.deepEqual(await readProducts(worker, 200, { after: online.after }), following)
  assert.deepEqual(following.items, [])
  assert.deepEqual(history(run), finished)
  assert.equal(
    (await fetch(`${base}/runs/${run}/shares`, { headers: { authorization: `Bearer ${viewer}` } })).status,
    401,
  )
  async function command(payload, code) {
    const response = await fetch(`${base}/commands`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${worker}`,
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify(payload),
    })
    assert.equal(response.status, code)
    if (response.ok) return response.json()
  }
  git(consumer, "commit", "--allow-empty", "-qm", "Next subject")
  const tip = git(consumer, "rev-parse", "HEAD")
  const event = ["deliver", "app", "push", activation, tip]
  cli(consumer, imported.with(3, tip), /conflict/)
  pause()
  cli(consumer, verdict, /Cannot establish/)
  cli(consumer, event, /conflict/)
  cli(consumer, ["poll", "app"], /409/)
  resume()
  update([])
  cli(consumer, event, /conflict/)
  update([share])
  const next = json(consumer, ...event)
  const delivered = head
  const assign = { kind: "assign", key: "prepare", run: next.run, job: "check", revision: 1 }
  pause()
  assert.deepEqual(json(consumer, ...event), next)
  await command(assign, 409)
  resume()
  update([])
  await command(assign, 409)
  // The consumer gets an owner after admission. Neither an unassigned
  // producer nor a producer in another organization can send it bytes.
  const scoped = (grant) => ({ ...grant, organization: north })
  const reject = (grant) => cli(home, [...propose([grant]), "--plan"], /Invalid, stale/)
  check_organizations.push({ id: north, registrations: ["app"], members: [] })
  reject(share)
  reject(scoped(share))
  check_organizations.push({ id: south, registrations: ["library"], members: [] })
  reject(share)
  reject(scoped(share))
  reject({ ...share, organization: south })
  check_organizations[1].registrations = ["other"]
  check_organizations[0].registrations.push("library")
  reject(share)
  reject({ ...share, organization: south })
  update([])
  await command(assign, 409)
  const scopePlan = json(home, ...propose([scoped(share)]), "--plan")
  assert.deepEqual(scopePlan.impact.added.shares, [scoped(share)])
  await command(assign, 409)
  update([scoped(share)])
  rmSync(producerSnapshot)
  await command(assign, 409)
  assert.equal(json(home, "queue").ready[0].state, "imports_blocked")
  writeFileSync(producerSnapshot, savedSource, { mode: 0o600 })
  const receipt = await command(assign, 201)
  const allowed = head
  update([])
  assert.deepEqual(await command(assign, 200), receipt)
  await command(
    { kind: "bind", key: "no-share", run: next.run, attempt: receipt.attempt, container: "a".repeat(64) },
    409,
  )
  update([scoped(share)])
  pause()
  assert.deepEqual(await command(assign, 200), receipt)
  await command(
    { kind: "bind", key: "start", run: next.run, attempt: receipt.attempt, container: "a".repeat(64) },
    409,
  )
  cli(home, ["cancel", next.run])
  cli(home, ["drain", next.run])
  assert.deepEqual(
    history(next.run).decisions.map((d) => d.organization),
    [undefined, north],
  )
  assert.deepEqual(
    history(next.run).decisions.map((d) => [d.action, d.roster]),
    [
      ["admit", delivered],
      ["assign", allowed],
    ],
  )
  resume()
  const updated = json(consumer, ...replace)
  assert.deepEqual(json(home, ...imported), matched)
  assert.equal(json(home, ...why(share)).current.activation, updated.activation)
  const comparison = json(consumer, "registration", "app", "--diff", updated.activation)
  assert.deepEqual(comparison.changes, ["imports"])
  assert.equal(comparison.before.imports[0].run, first)
  assert.equal(comparison.after.imports[0].run, second)
  const [replacement] = comparison.after.required_shares
  assert.deepEqual(comparison.before.required_shares, [share])
  blocked()
  update([scoped({ ...replacement, consumer: share.consumer })])
  blocked()
  update([scoped(replacement)])
  const revised = json(consumer, "poll", "app", "--plan")
  assert.equal(revised.imports[0].run, second)
  // The graph and subject are otherwise valid. The old receipt has even
  // produced identical bytes, but it does not belong to this activation.
  admission.graph.checkout = revised.checkout
  admission.source = revised.source
  admission.key = "poll-" + createHash("sha256").update(`${updated.activation}:${tip}`).digest("hex")
  await command(admission, 409)
  const revisedImport = deliverImport(replacement, tip)
  const incoming = {
    event: {
      id: { registration: "app", delivery: deliveryId(replacement) },
      activation: updated.activation,
      subject: tip,
      upstream: replacement.input,
    },
    observed: tip,
    admission,
  }
  const route = async (body, status, token = worker) => {
    const response = await fetch(`${base}/deliveries`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, status)
    if (response.ok) return response.json()
  }
  await route(incoming, 401, viewer)
  await route(incoming, 400)
  // Even consistently substituting the prior run with identical bytes
  // cannot override the approved receipt in the new validator.
  await route(
    {
      ...incoming,
      event: {
        ...incoming.event,
        upstream: share.input,
        id: { registration: "app", delivery: deliveryId({ ...replacement, input: share.input }) },
      },
    },
    409,
  )
  admission.graph.imports = revised.imports
  await route({ ...incoming, observed: definition, admission: null }, 400)
  await route(
    { ...incoming, event: { ...incoming.event, id: { registration: "app", delivery: "another" } } },
    400,
  )
  update([])
  await route(incoming, 409)
  update([scoped(replacement)])
  const [deliveredImport, duplicate] = await Promise.all([route(incoming, 200), route(incoming, 200)])
  assert.deepEqual(duplicate, deliveredImport)
  assert.deepEqual(json(home, ...revisedImport), deliveredImport)
  const final = deliveredImport.run
  assert.equal(json(consumer, "poll", "app").receipt.run, final)
  assert.equal(history(final).decisions.length, 1)
  assert.equal(json(home, ...why(replacement)).producer.validation.run, second)
  const initialRoster = head
  // Withdraw the grant after Assign commits and before the client sees
  // its reply. No imported bytes may be sent to Casket for preparation.
  const connection = join(state, ".connection.json")
  const access = JSON.parse(readFileSync(connection))
  let assigned, failure
  const proxy = createServer(async (req, res) => {
    try {
      let body = ""
      for await (const chunk of req) body += chunk
      const request = body && JSON.parse(body)
      assert.notEqual(request?.kind, "bind")
      const reply = await fetch(`http://127.0.0.1:${access.port}${req.url}`, {
        method: req.method,
        headers: {
          authorization: req.headers.authorization,
          "content-type": "application/json",
          connection: "close",
        },
        body: body || undefined,
      })
      const data = await reply.text()
      if (request?.kind === "assign") {
        assert.equal(reply.status, 201)
        assigned = JSON.parse(data)
        writeFileSync(connection, JSON.stringify(access))
        update([])
        writeFileSync(connection, JSON.stringify({ ...access, port: proxy.address().port }))
      }
      res.writeHead(reply.status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(data),
      })
      res.end(data)
    } catch (error) {
      failure = error
      res.destroy()
    }
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  writeFileSync(connection, JSON.stringify({ ...access, port: proxy.address().port }))
  const driver = spawn(join(root, "danube"), ["supervise", "--once"], { cwd: home, env, timeout: 30000 })
  let errors = ""
  driver.stderr.on("data", (chunk) => (errors += chunk))
  try {
    const [exit] = await once(driver, "close")
    if (failure) throw failure
    assert.equal(exit, 2, errors)
    assert.match(errors, /Registered input transfer unavailable/)
    assert.equal(assigned.run, final)
    const journal = JSON.parse(readFileSync(join(state, "locks", `cleanup-${assigned.attempt}`)))
    assert.equal(journal.container, "")
    assert.deepEqual(
      native.list((s) => s.assignment.attempt === assigned.attempt),
      [],
    )
  } finally {
    writeFileSync(connection, JSON.stringify(access))
    proxy.closeAllConnections()
    proxy.close()
  }
  update([scoped(replacement)])
  await stop()
  cli(home, ["supervise", "--once"])
  assert.equal(status(final).conclusion, "succeeded")
  assert.equal(status(final).jobs[0].attempt, assigned.attempt)
  const auditTrail = history(final)
  assert.deepEqual(auditTrail.grants, [replacement])
  assert.deepEqual(
    auditTrail.decisions.map((d) => d.organization),
    [north, north, north],
  )
  assert.deepEqual(
    auditTrail.decisions.map((d) => d.roster),
    [initialRoster, initialRoster, head],
  )
  assert.deepEqual(history(run), finished)
  offline("audit")
  const tamper = new DatabaseSync(join(state, "danube.db"))
  // Neither a damaged projection nor a missing transition can silently
  // advance a reader over the original producer result.
  const graph = tamper.prepare("SELECT graph FROM runs WHERE id=?").get(first).graph
  const editedGraph = JSON.parse(graph)
  editedGraph.checkout.registration = "other"
  const setGraph = tamper.prepare("UPDATE runs SET graph=? WHERE id=?")
  setGraph.run(JSON.stringify(editedGraph), first)
  cli(home, products, /Database error/)
  cli(home, [...products, "--run", first], /Database error/)
  setGraph.run(graph, first)
  // An absent lookup is empty only when neither side has evidence.
  const moveRevision = tamper.prepare("UPDATE transitions SET revision=? WHERE run=? AND revision=?")
  const finalRevision = emitted.items[1].validation.revision
  moveRevision.run(64, second, finalRevision)
  cli(home, [...products, "--run", second], /Database error/)
  moveRevision.run(finalRevision, second, 64)
  tamper.exec("PRAGMA foreign_keys=OFF")
  const moveRun = tamper.prepare("UPDATE runs SET id=? WHERE id=?")
  moveRun.run("missing-run", second)
  cli(home, [...products, "--run", second], /Database error/)
  moveRun.run(second, "missing-run")
  tamper.exec("PRAGMA foreign_keys=ON")
  assert.deepEqual(page("--run", second).items, [emitted.items[1]])
  const moveRow = tamper.prepare("UPDATE transitions SET rowid=? WHERE rowid=?")
  const boundary = emitted.items[1].sequence
  moveRow.run(1000000, boundary)
  cli(home, products, /Database error/)
  cli(home, [...products, cursor], /Product history/)
  moveRow.run(boundary, 1000000)
  assert.deepEqual(page().items, emitted.items)
  const updateGrant = tamper.prepare("UPDATE share_grants SET roster=? WHERE run=? AND revision=2")
  const refused = () => assert.equal(spawnSync(server, ["audit"], { cwd: state, env }).status, 1)
  const changeEvent = tamper.prepare("UPDATE deliveries SET event=? WHERE delivery=?")
  const originalEvent = JSON.stringify(deliveredImport.event)
  const decision = deliveredImport.event.import_decision
  assert.equal(decision.roster, initialRoster)
  const witnessed = pinHistory(home, "delivery-grants", offline)
  for (const change of [
    { roster: withdrawn },
    { roster: head },
    { roster: "c".repeat(64) },
    { resumes: 1 },
    { generation: "e".repeat(64) },
    { decided: "2020-01-01T00:00:00Z" },
  ]) {
    changeEvent.run(
      JSON.stringify({ ...deliveredImport.event, import_decision: { ...decision, ...change } }),
      deliveryId(replacement),
    )
    refused()
    cli(home, why(replacement), /Database error|explanation unavailable/)
  }
  // An older receipt establishes the admission authorization only.
  const earlier = { ...deliveredImport.event, import_decision: undefined }
  changeEvent.run(JSON.stringify(earlier), deliveryId(replacement))
  offline("audit")
  assert.throws(() => offline("audit", "--history", ...witnessed.args), /History divergence: source intake/)
  assert.equal(json(home, ...why(replacement)).receipt.event.import_decision, undefined)
  assert.equal(json(home, ...revisedImport).run, final)
  for (const entry of [{ ...replacement.input, attempt: share.input.attempt }, share.input, undefined]) {
    changeEvent.run(JSON.stringify({ ...deliveredImport.event, upstream: entry }), deliveryId(replacement))
    refused()
    cli(home, why(replacement), /Database error/)
  }
  changeEvent.run(originalEvent, deliveryId(replacement))
  assert.deepEqual(JSON.parse(offline("audit", "--history", ...witnessed.args)), witnessed.data)
  for (const bad of [withdrawn, activeAtAdmission, "b".repeat(64), head]) {
    updateGrant.run(bad, run)
    refused()
    cli(home, ["shares", run], /Cannot verify share history/)
    cli(home, why(share), /explanation unavailable/)
  }
  tamper.prepare("DELETE FROM share_grants WHERE run=? AND revision=2").run(run)
  refused()
  tamper.prepare("INSERT INTO share_grants VALUES(?,?,?)").run(run, 2, finished.decisions[1].roster)
  tamper.prepare("INSERT INTO share_grants VALUES(?,?,?)").run(run, 4, finished.decisions[1].roster)
  refused()
  tamper.prepare("DELETE FROM share_grants WHERE run=? AND revision=4").run(run)
  tamper.close()
  offline("audit")
  // The aggregate digest alone doesn't grant access. Check exact member
  // declarations both at activation and when the sharing roster changes.
  const producer = json(provider, "activate", "dist", build[0], "main", "--pipeline", "files")
  const produced = json(provider, "poll", "dist").receipt.run
  cli(home, ["supervise", "--once"])
  const product = status(produced)
  assert.equal(product.conclusion, "succeeded")
  const pin = ["--import", "upstream", produced, "pack", product.jobs[0].artifact.digest]
  const createFiles = ["activate", "verify", definition, "main", "--pipeline", "files", ...pin]
  cli(consumer, [...createFiles.with(5, "subset"), "--plan"], /does not match the declared files/)
  const expected = json(consumer, ...createFiles, "--plan").after
  const [whole] = expected.required_shares
  assert.deepEqual(whole.producer, { registration: "dist", activation: producer.activation })
  assert.deepEqual(whole.input.members, ["app.bin", "empty", "version.txt"])
  const fileProducts = ["registration", "dist", "--products", producer.activation, "pack"]
  cli(home, [...fileProducts, cursor], /Product history/)
  const inventory = []
  let scan = json(home, ...fileProducts)
  assert.equal(scan.more, true)
  while (true) {
    inventory.push(...scan.items)
    if (!scan.more) break
    const prior = scan.after
    scan = json(home, ...fileProducts, prior)
    assert.notEqual(scan.after, prior)
  }
  assert.equal(inventory.length, 1)
  assert.deepEqual({ ...inventory[0].receipt, alias: "upstream" }, whole.input)
  json(consumer, ...createFiles, "--expect", expected.activation)
  const partial = structuredClone(whole)
  partial.input.members.splice(1, 1)
  check_organizations[0].registrations.push("dist", "verify")
  update([scoped(replacement), scoped(partial)])
  cli(consumer, ["poll", "verify"], /409/)
  // The two teams share one member. That person still cannot approve
  // both directions. Each signs offline, using a distinct signing key.
  const otherKey = join(home, "recipient")
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", otherKey])
  const recipient = readFileSync(otherKey + ".pub", "utf8").split(" ")[1]
  members.push({ id: "reader", kind: "person", active: true, key: recipient, teams: ["clients"] })
  const org = check_organizations[0]
  org.members.push(
    { person: { name: "operator" }, period: 1, active: true, teams: ["builders", "clients"] },
    { person: { name: "reader" }, period: 1, active: true, teams: ["clients"] },
  )
  org.share_owners = [{ registration: "dist", team: { name: "builders" } }]
  const pair = () => [scoped(replacement), scoped(whole)]
  const request = ["shares", "request", file, "verify", "upstream", "operator", "reader"]
  const unsigned = propose(pair())
  cli(home, [...unsigned, "--plan"], /Invalid, stale/)
  cli(home, request, /distinct active/)
  org.share_owners.push({ registration: "verify", team: { name: "clients" } })
  update([scoped(replacement)])
  const site = json(home, "roster", "show").record.installation.id
  const requestFile = join(home, "share.json")
  const approve = (generation = "") => {
    const change = propose(pair())
    cli(home, [...change, "--plan"], /Invalid, stale/)
    cli(home, request.with(-1, "operator"), /distinct active/)
    const offer = json(home, ...request)
    assert.deepEqual(offer.grant, scoped(whole))
    assert.equal(offer.installation.id, site)
    assert.equal(offer.generation, generation)
    assert.equal(offer.exporter.team.name, "builders")
    assert.equal(offer.importer.team.name, "clients")
    writeFileSync(requestFile, JSON.stringify(offer))
    const sign = (side, person, path) => {
      const args = ["shares", "sign", side, site, person, requestFile]
      const plan = json(home, ...args, "--plan")
      assert.deepEqual(plan.request, offer)
      assert.equal(plan.side, side)
      cli(home, [...args.with(3, "a".repeat(64)), "--plan"], /Unexpected share/)
      cli(home, [...args, "--expect", "b".repeat(64), "--key", path], /differs from preview/)
      const signed = [...args, "--expect", plan.digest, "--key", path]
      cli(home, signed.with(-1, path === keyFile ? otherKey : keyFile), /expected share key/)
      return json(home, ...signed)
    }
    env.DANUBE_PORT = "auto"
    const archived = generation ? { ...offer, generation: "" } : undefined
    let wrongGeneration
    if (archived) {
      writeFileSync(requestFile, JSON.stringify(archived))
      const args = ["shares", "sign", "export", site, "operator", requestFile]
      const plan = json(home, ...args, "--plan")
      wrongGeneration = json(home, ...args, "--expect", plan.digest, "--key", keyFile)
      writeFileSync(requestFile, JSON.stringify(offer))
    }
    const exporter = sign("export", "operator", keyFile)
    const importer = sign("import", "reader", otherKey)
    delete env.DANUBE_PORT
    const proposed = JSON.parse(readFileSync(file))
    const grant = proposed.shares[1]
    grant.approval = { exporter, importer }
    const write = () => writeFileSync(file, JSON.stringify(proposed))
    grant.input = partial.input
    write()
    cli(home, [...change, "--plan"], /Invalid artifact share signature/)
    grant.input = whole.input
    grant.approval.importer = { ...importer, signature: exporter.signature }
    write()
    cli(home, [...change, "--plan"], /Invalid artifact share signature/)
    grant.approval.importer = importer
    if (wrongGeneration) {
      grant.approval.exporter = wrongGeneration
      write()
      cli(home, [...change, "--plan"], /Invalid artifact share signature/)
      grant.approval.exporter = exporter
    }
    write()
    install(change)
    return proposed.shares
  }
  const signedShares = approve()
  const signedAtAdmission = head
  const filesImport = deliverImport(whole, tip)
  const filesDelivery = json(consumer, ...filesImport)
  assert.deepEqual(filesDelivery.event.upstream, whole.input)
  assert.equal(json(home, ...why(whole)).product, inventory[0].id)
  const verified = filesDelivery.run
  assert.equal(json(consumer, "poll", "verify").receipt.run, verified)
  cli(home, [...propose(signedShares), "--plan"], /Invalid artifact share signature/)
  org.members[1].teams = []
  propose(pair())
  cli(home, request, /distinct active/)
  update([scoped(replacement)])
  cli(home, ["resume", verified], /imports unavailable/)
  assert.deepEqual(json(home, ...filesImport), filesDelivery)
  assert.equal(json(home, ...why(whole)).producer.validation.run, produced)
  assert.equal(status(verified).revision, 1)
  assert.equal(json(home, "queue").ready[0].state, "imports_blocked")
  // The authorization was valid at admission and has since been
  // withdrawn. Upgrade must verify that original decision without
  // granting a live transfer or requiring new approvals.
  const replaceGrant = (roster) => (db) => {
    const changed = db
      .prepare("UPDATE share_grants SET roster=? WHERE run=? AND revision=1")
      .run(roster, verified)
    assert.equal(changed.changes, 1)
  }
  upgradeEffects(
    server,
    state,
    {
      products: { imports: 1, shared: 1, reused_jobs: 0, produced: 0 },
      refusal: /Unverified historical artifact share/,
    },
    replaceGrant(head),
    replaceGrant(signedAtAdmission),
  )
  assert.equal(history(verified).decisions[0].roster, signedAtAdmission)
  assert.equal(json(home, "queue").ready[0].state, "imports_blocked")
  cli(home, ["resume", verified], /imports unavailable/)
  org.members[1].teams = ["clients"]
  approve()
  cli(home, ["supervise", "--once"])
  assert.equal(status(verified).conclusion, "succeeded")
  const fileHistory = history(verified)
  assert.deepEqual(fileHistory.grants, [whole])
  assert.deepEqual(
    fileHistory.approvals,
    [signedAtAdmission, head].map((roster) => ({
      roster,
      alias: "upstream",
      exporter: { person: { name: "operator" }, period: 1, team: { name: "builders" } },
      importer: { person: { name: "reader" }, period: 1, team: { name: "clients" } },
    })),
  )
  assert.deepEqual(
    fileHistory.decisions.map((d) => d.organization),
    [north, north, north],
  )
  assert.deepEqual(
    fileHistory.decisions.map((d) => d.action),
    ["admit", "assign", "bind"],
  )
  const fileVerdict = ["verdict", "verify", expected.activation, tip]
  assert.equal(json(consumer, ...fileVerdict).state, "succeeded")
  // Rehash the installed roster and point the historical decisions
  // at it too. Both the live reader and replay must verify the signatures.
  const changed = JSON.parse(readFileSync(join(state, "objects", head)))
  const proof = changed.roster.shares[1].approval
  proof.importer.signature = proof.exporter.signature
  const pointer = join(state, "roster.json")
  const original = readFileSync(pointer)
  const redirect = (from, to) => {
    const db = new DatabaseSync(join(state, "danube.db"))
    db.prepare("UPDATE share_grants SET roster=? WHERE roster=?").run(to, from)
    db.close()
  }
  const stripped = structuredClone(changed)
  delete stripped.roster.shares[1].approval
  delete stripped.roster.check_organizations[0].share_owners
  for (const bad of [changed, stripped]) {
    const text = JSON.stringify(bad)
    const substitute = createHash("sha256").update(text).digest("hex")
    writeFileSync(join(state, "objects", substitute), text, { mode: 0o600 })
    writeFileSync(pointer, JSON.stringify({ ...JSON.parse(original), revision: substitute }))
    redirect(head, substitute)
    cli(consumer, fileVerdict, /Cannot establish/)
    cli(home, ["shares", verified], /Cannot verify share history/)
    cli(home, why(whole), /explanation unavailable/)
    refused()
    redirect(substitute, head)
    writeFileSync(pointer, original)
    rmSync(join(state, "objects", substitute))
  }
  assert.deepEqual(history(verified), fileHistory)
  const owners = org.share_owners
  delete org.share_owners
  cli(home, [...propose(pair()), "--plan"], /stable roster identities/)
  org.share_owners = owners
  update([scoped(replacement)])
  cli(consumer, fileVerdict, /Cannot establish/)
  assert.deepEqual(history(verified), fileHistory)
  offline("audit")
  const archive = join(home, "archive")
  const manifest = offline("backup", archive)
  offline("retention", second, "pack", "expire", digest, "0", "test")
  assert.deepEqual(page().items, emitted.items)
  assert.deepEqual(page("--run", second).items, [emitted.items[1]])
  assert.equal(json(home, ...why(replacement)).producer.validation.run, second)
  assert.deepEqual(history(final), auditTrail)
  cli(consumer, ["verdict", "app", updated.activation, tip], /Cannot establish/)
  assert.equal(status(final).conclusion, "succeeded")
  git(consumer, "commit", "--allow-empty", "-qm", "Expired")
  cli(consumer, ["poll", "app"], /409/)
  offline("audit")
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  const recovery = JSON.parse(
    execFileSync(server, ["restore", archive, manifest], { cwd: restored, env, encoding: "utf8" }),
  )
  env.DANUBE_STATE = restored
  // A new HTTP service has no transient registration locks yet. It
  // must be able to explain delivery before either checkout is opened.
  child = spawn(server, ["serve"], { env, cwd: restored, stdio: ["ignore", "pipe", "inherit"] })
  const [restoredBase] = await once(createInterface({ input: child.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  const restoredCredentials = JSON.parse(readFileSync(join(restored, ".connection.json")))
  const archivedDelivery = await fetch(`${restoredBase}/deliveries/verify/${deliveryId(whole)}/explain`, {
    headers: { authorization: `Bearer ${restoredCredentials.worker}` },
  })
  assert.equal(archivedDelivery.status, 200)
  assert.equal((await archivedDelivery.json()).result.archived, true)
  await stop()
  assert.deepEqual(json(home, ...revisedImport), deliveredImport)
  assert.equal(json(home, ...why(whole)).result.archived, true)
  assert.deepEqual(history(final), auditTrail)
  assert.deepEqual(history(verified), fileHistory)
  const confirm = ["--recovery", recovery.generation]
  const archived = (args, run) => {
    const record = JSON.parse(cli(consumer, args, null, 3))
    assert.equal(record.archived, recovery.generation)
    assert.equal(record.verdict.state, "succeeded")
    assert.equal(record.verdict.run, run)
  }
  json(consumer, "unpause", "app", updated.activation, ...confirm)
  cli(consumer, ["verdict", "app", updated.activation, tip], /Cannot establish/)
  json(provider, "unpause", "library", source.activation, ...confirm)
  cli(consumer, ["verdict", "app", updated.activation, tip], /Cannot establish/)
  head = json(home, "roster", "show").suspension
  cli(home, [...propose([replacement], true), "--plan"], /Invalid, stale/)
  update([scoped(replacement)], true)
  archived(["verdict", "app", updated.activation, tip], final)
  json(provider, "unpause", "dist", producer.activation, ...confirm)
  json(consumer, "unpause", "verify", expected.activation, ...confirm)
  cli(consumer, fileVerdict, /Cannot establish/)
  approve(recovery.generation)
  archived(fileVerdict, verified)
  // Fresh share signatures let the reader verify the original result.
  // A new consumer check still requires a post-recovery producer.
  cli(consumer, ["poll", "verify", "--plan"], /current successful upstream/)
  cli(consumer, ["poll", "verify"], /409/)
  assert.deepEqual(history(verified), fileHistory)
  execFileSync(server, ["audit"], { cwd: restored, env })
  json(provider, "replace", "library", source.activation, ...build)
  rmSync(provider, { recursive: true })
  rmSync(join(consumer, ".git"), { recursive: true })
  cli(home, [...products, cursor], /Product history/)
  assert.deepEqual(
    page().items,
    emitted.items.map((p) => ({ ...p, archived: true })),
  )
  assert.deepEqual(json(home, ...revisedImport), deliveredImport)
  assert.equal(json(home, ...why(replacement)).producer.validation.subject.activation, source.activation)
  assert.deepEqual(history(final), auditTrail)
  cli(consumer, ["verdict", "app", updated.activation, tip], /Cannot establish/)
  console.log(
    "Passed: duplicate receipt delivery, verified producer and consumer history, organization-scoped shares, independent signatures, exact file sets, downgrade refusal, revocation before transfer and bind, restart, replay, expiry and restore",
  )
}

try {
  await exercise()
} finally {
  await stop()
  await ownerHosts?.stop()
  rmSync(home, { recursive: true, force: true })
}
