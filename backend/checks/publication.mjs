import assert from "node:assert/strict"
import { execFile, execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { linkSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"
import { upgradeEffects } from "./upgrade-effects.mjs"
import { serviceLab } from "./rollout.mjs"
import { visibilityChecksum } from "./release-history.mjs"

// A disposable in-memory OCI registry on loopback. The relay can drop the
// final response *after* the registry commits, or lie about stored bytes.
export async function publication(
  home,
  bin,
  env,
  cli,
  receipt,
  restore,
  contract,
  attestations,
  image,
  stable,
  trace,
) {
  const crane = process.env.DANUBE_CRANE
  assert.ok(crane.startsWith("/"))
  const registry = spawn(crane, ["registry", "serve", "--address", "127.0.0.1:0"], {
    cwd: home,
    env: { HOME: home, PATH: "/usr/bin" },
    stdio: ["ignore", "ignore", "pipe"],
  })
  const writes = []
  const reads = []
  const intents = []
  let watching
  const committed = Promise.withResolvers()
  const contractProof = attestations.get(contract.candidate)[0].digest
  let fault = "",
    upstream,
    component,
    services
  const relay = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, undefined)
      const alias = /^\/v2\/danube-lab\/binary\/manifests\/(canary|v1\.0\.0)$/.test(req.url)
      if (alias) assert.equal(req.method, "GET")
      else
        assert.match(
          req.url,
          /^\/v2\/danube-lab\/(pair|contract|application|binary|edge|dependent|scoped|scoped-app)\/(manifests\/|blobs\/(uploads\/\?digest=)?)sha256:[0-9a-f]{64}$/,
        )
      const get = req.method === "GET"
      const manifest = req.url.includes("/manifests/")
      if (get) reads.push(req.url)
      else {
        assert.equal(req.method, manifest ? "PUT" : "POST")
        if (watching) intents.push(JSON.parse(readFileSync(watching)).transfer)
        writes.push(req.url)
      }
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const response = await fetch(upstream + req.url, {
        method: req.method,
        redirect: "error",
        body: get ? undefined : Buffer.concat(chunks),
        headers: {
          "content-type": req.headers["content-type"] ?? "application/octet-stream",
          accept: req.headers.accept ?? "*/*",
        },
      })
      const bytes = Buffer.from(await response.arrayBuffer())
      if (alias && req.url.endsWith("/canary")) {
        if (fault === "tag-drop") return res.destroy()
        if (fault === "tag-corrupt") bytes[0] ^= 1
        if (fault === "tag-redirect") return res.writeHead(307, { location: "/unreviewed" }).end()
      }
      if (
        get &&
        req.url.includes("/contract/") &&
        ((fault === "gone" && manifest) ||
          (fault === "layer" && !manifest) ||
          (fault === "provenance" && req.url.endsWith(contractProof)))
      ) {
        res.writeHead(404).end()
        return
      }
      if (!get && fault === "remove" && req.url.includes("/application/")) fault = "gone"
      if (!get && fault === "pause") fault = "pause-after-upload"
      if (get && fault === "pause-after-upload") {
        fault = ""
        cli(["pause", component.registration, component.activation])
      }
      if (!get && fault === "revoke") fault = "read-back"
      if (get && fault === "read-back") {
        fault = ""
        const { revision } = JSON.parse(cli(["roster", "show"]).stdout)
        const head = JSON.parse(cli(["roster", "suspend", revision]).stdout)
        assert.equal(head.suspended, true)
      }
      if (manifest && !get && response.status === 201 && fault === "kill") {
        committed.resolve()
        return
      }
      if (
        !get &&
        response.status === 201 &&
        ((fault === "lost" && manifest) || (fault === "partial" && !manifest))
      ) {
        res.destroy()
        return
      }
      if (get && manifest && fault === "hidden") {
        res.writeHead(404).end()
        return
      }
      if (get && manifest && fault === "corrupt") bytes[0] ^= 1
      if (get && fault === "first-blob" && !manifest) {
        bytes[0] ^= 1
        fault = ""
      }
      if (get && fault === "redirect") {
        res.writeHead(307, { location: "/unreviewed" }).end()
        return
      }
      const headers = { "content-length": bytes.length }
      for (const field of ["content-type", "docker-content-digest"]) {
        if (response.headers.has(field)) headers[field] = response.headers.get(field)
      }
      res.writeHead(response.status, headers)
      res.end(bytes)
    } catch (error) {
      res.destroy()
      throw error
    }
  })
  try {
    const [line] = await once(createInterface({ input: registry.stderr }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    upstream = `http://127.0.0.1:${/serving on port (\d+)/.exec(line)[1]}`
    relay.listen(0, "127.0.0.1")
    await once(relay, "listening")
    const port = relay.address().port
    const destination = `127.0.0.1:${port}/danube-lab/pair`
    const key = join(home, "reviewer-ana")
    const policy = join(home, "publish.json")
    const builder = "urn:danube:builder:cooperative-local:v1"
    const serviceKey = readFileSync(join(home, "service.pub"), "utf8").split(" ")[1]
    const buildPolicy = (sources) => ({
      minimum: "unqualified",
      builders: sources.map(({ alias }) => ({ alias, builder, signer: "robot", key: serviceKey })),
    })
    const approved = (target, prior, evidence, changes = {}, refused) => {
      const sources = JSON.parse(cli(["candidate", "sources", evidence.candidate]).stdout)
      const rule = {
        target,
        roster: JSON.parse(cli(["roster", "show"]).stdout).revision,
        roster_max_age: 300,
        sources,
        build_policy: changes.attestations?.length === 0 ? undefined : buildPolicy(sources),
        attestations: attestations.get(evidence.candidate),
        requester: "dev",
        lifetime: 600,
        test_source: evidence.source,
        test_job: evidence.job,
        reviewers: [{ id: "ana", key: readFileSync(`${key}.pub`, "utf8").split(" ")[1] }],
        slots: [{ id: "release", people: ["ana"] }],
        test_registry: { port, repository: target },
        ...changes,
      }
      writeFileSync(policy, JSON.stringify(rule))
      const args = ["review", "open", target, prior, policy, evidence.candidate, evidence.run, evidence.job]
      if (refused) {
        assert.match(cli(args, 2).stderr, refused)
        return
      }
      const first = cli(args).stdout.trim()
      const ballot = join(home, first)
      const packet = cli(["review", "ballot", target, first, "ana", "release", "approve"]).stdout
      assert.equal(JSON.parse(packet).transfer_profile, "danube-loopback-transfer-v1")
      for (const field of [
        "organization",
        "sources",
        "attestations",
        "build_policy",
        "test_registry",
        "window",
        "prerequisite",
        "scratch",
        "observe_tags",
        "test_service",
        "roster_max_age",
      ])
        assert.deepEqual(JSON.parse(packet)[field], rule[field])
      writeFileSync(ballot, packet)
      execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", "danube-review-v1", "-f", key, ballot])
      const revision = cli(["review", "vote", target, ballot, `${ballot}.sig`]).stdout.trim()
      const layout = JSON.parse(cli(["review", "export", target, revision, revision]).stdout)
      const blobs = join(home, revision, "blobs/sha256")
      const manifest = JSON.parse(readFileSync(join(blobs, layout.manifest.slice(7))))
      if (rule.scratch) {
        assert.equal(layout.manifest, rule.scratch.image.manifest)
        assert.equal(layout.index, rule.scratch.image.index)
        assert.equal(manifest.layers.length, 1)
        assert.equal(manifest.layers[0].mediaType, "application/vnd.oci.image.layer.v1.tar")
        const selected = evidence.candidate === stable.evidence.candidate ? stable : image
        const packed = JSON.parse(cli(["verify-image", ...selected.grant.slice(2), revision]).stdout)
        assert.equal(packed.manifest, layout.manifest)
        assert.equal(packed.index, layout.index)
        return { revision, layout, packed }
      }
      const layers = manifest.layers.filter((l) => l.mediaType === "application/vnd.in-toto+json")
      assert.equal(layers.length, rule.attestations.length)
      for (const [i, proof] of rule.attestations.entries()) {
        const title = `${proof.alias}.intoto.json`
        assert.equal(layers[i].annotations["org.opencontainers.image.title"], title)
        assert.equal(layers[i].digest, `sha256:${proof.digest}`)
        assert.deepEqual(readFileSync(join(blobs, proof.digest)), readFileSync(join(home, title)))
      }
      return { revision, layout }
    }
    const open = (prior) =>
      approved("publish", prior, receipt, { test_registry: { port, repository: "pair" } })
    const command = (verb, ...args) => ["review", verb, "publish", ...args]
    const historyOf = (target, item) => {
      const before = [reads.length, writes.length]
      const result = JSON.parse(cli(["review", "publication", target, item.revision]).stdout)
      assert.deepEqual([reads.length, writes.length], before)
      return result
    }
    const invoke = async (
      verb,
      { revision },
      code = 0,
      setting = destination,
      target = "publish",
      prereq,
      withDirectory = true,
    ) => {
      try {
        const args = ["review", verb, target, revision]
        if (withDirectory) args.push(revision)
        const out = await promisify(execFile)(bin, args, {
          cwd: home,
          env: { ...env, DANUBE_TEST_REGISTRY: setting, DANUBE_TEST_PREREQUISITE: prereq },
          timeout: 30000,
        })
        assert.equal(code, 0, out.stdout)
        return JSON.parse(out.stdout)
      } catch (error) {
        assert.equal(error.code, code, error.stderr ?? error.message)
        return code === 1 ? JSON.parse(error.stdout) : error.stderr
      }
    }
    const recover = (item, code = 0, setting = destination, target = "publish") =>
      invoke("reconcile", item, code, setting, target, undefined, false)
    const pins = JSON.parse(cli(["candidate", "sources", receipt.candidate]).stdout)
    const rosterTime = Date.parse(JSON.parse(cli(["roster", "show"]).stdout).record.roster.observed)
    const short = approved("short", "new", receipt, {
      roster_max_age: Math.floor((Date.now() - rosterTime) / 1000) + 5,
    })
    const shortDestination = `127.0.0.1:${port}/danube-lab/short`
    assert.match(await invoke("publish", short, 2, shortDestination, "short"), /too little time/)
    assert.equal(writes.length, 0)
    approved("publish", "new", receipt, { sources: [], attestations: [] }, /requires pinned Git sources/)
    approved(
      "publish",
      "new",
      receipt,
      { sources: pins.slice(0, 1), attestations: [] },
      /exact current candidate sources/,
    )
    approved("publish", "new", receipt, { attestations: [] }, /requires signed provenance/)
    const proofs = attestations.get(receipt.candidate)
    approved("publish", "new", receipt, { build_policy: undefined }, /requires a build policy/)
    for (const minimum of ["l2", "l3"]) {
      const build_policy = { ...buildPolicy(pins), minimum }
      approved("publish", "new", receipt, { build_policy }, /unqualified; target requires/)
    }
    for (const alter of [
      (p) => p.builders.pop(),
      (p) => p.builders.reverse(),
      (p) => (p.builders[1].signer = "other"),
      (p) => (p.builders[1].key = readFileSync(`${key}.pub`, "utf8").split(" ")[1]),
      (p) => (p.builders[1].builder = "urn:danube:builder:other"),
    ]) {
      const build_policy = buildPolicy(pins)
      alter(build_policy)
      approved("publish", "new", receipt, { build_policy }, /infeasible/)
    }
    approved(
      "publish",
      "new",
      receipt,
      { build_policy: { ...buildPolicy(pins), actual: "l3" } },
      /Invalid review policy/,
    )
    assert.equal(writes.length, 0)
    approved("publish", "new", receipt, { attestations: proofs.slice(1) }, /infeasible/)
    approved(
      "publish",
      "new",
      receipt,
      { attestations: proofs.with(0, { ...proofs[0], signature: proofs[1].signature }) },
      /signature/,
    )
    approved(
      "publish",
      "new",
      receipt,
      { attestations: proofs.with(0, { ...proofs[0], digest: "0".repeat(64) }) },
      /signature or digest/,
    )
    approved("publish", "new", receipt, { requester: "robot" }, /infeasible/)
    const mixed = structuredClone(pins)
    mixed[0].validation = mixed[1].validation
    approved("publish", "new", receipt, { sources: mixed }, /exact current candidate sources/)
    const one = open("new")
    // Install a strictly newer observation between the last ballot and
    // handoff. The transfer must name this roster, even after restore.
    const voting = JSON.parse(cli(["roster", "show"]).stdout)
    const renewedRoster = join(home, "before-transfer.json")
    writeFileSync(
      renewedRoster,
      JSON.stringify({ ...voting.record.roster, observed: new Date(Date.now() - 3000).toISOString() }),
    )
    const handoff = JSON.parse(cli(["roster", "set", voting.revision, renewedRoster]).stdout)
    assert.notEqual(handoff.revision, voting.revision)
    component = pins[0].validation.subject
    cli(["pause", component.registration, component.activation])
    assert.equal(JSON.parse(cli(command("show")).stdout).status, "superseded")
    assert.match(await invoke("publish", one, 2), /current approved/)
    assert.deepEqual(JSON.parse(cli(command("verify", one.revision, one.revision)).stdout), one.layout)
    cli(["unpause", component.registration, component.activation])
    assert.match(await invoke("publish", one, 2, `${destination}2`), /DANUBE_TEST_REGISTRY/)
    assert.equal(reads.length, 0)
    assert.match(await recover(one, 2), /No recorded publication intent/)
    assert.equal(reads.length, 0)
    fault = "redirect"
    assert.match(await invoke("publish", one, 2), /HTTP 307/)
    assert.equal(writes.length, 0)
    const firstRecord = join(env.DANUBE_STATE, "publications", one.revision)
    trace.capture("approved")
    watching = firstRecord
    fault = "lost"
    assert.match(await invoke("publish", one, 2), /response unavailable/)
    assert.equal(writes.filter((path) => path.includes("/manifests/")).length, 1)
    assert.equal(writes.length, 6) // shared bytes, two independent provenance statements
    watching = undefined
    const uncertain = historyOf("publish", one)
    assert.equal(uncertain.verified_once, false)
    const lostReply = trace.capture("lost")
    assert.equal(lostReply.data.releases.publications[0].verified, false)
    trace.rewrite(firstRecord, null, /History divergence: publication missing/)
    trace.rewrite(
      firstRecord,
      (record) => record.transfer.issued.pop(),
      /History divergence: publication or tag observations/,
    )
    assert.deepEqual(uncertain.transfer, intents.at(-1))
    assert.equal(intents.length, writes.length)
    for (const [i, intent] of intents.entries()) {
      assert.equal(intent.issued.length, i + 1)
      assert.equal(intent.missing.length, writes.length)
      assert.equal(intent.roster, handoff.revision)
      assert.ok(writes[i].endsWith(`sha256:${intent.missing[i]}`))
      assert.ok(Date.parse(intent.at) <= Date.parse(intent.issued[i]))
    }
    fault = ""
    const recovered = await invoke("reconcile", one)
    assert.equal(`sha256:${recovered.publication.manifest}`, one.layout.manifest)
    assert.equal(recovered.publication.verified_once, true)
    assert.deepEqual(recovered.missing, [])
    assert.deepEqual(await invoke("publish", one), recovered)
    const audit = (...flags) =>
      execFileSync(join(env.DANUBE_BACKEND, "danube-controller"), ["audit", ...flags], {
        cwd: env.DANUBE_STATE,
        env,
        stdio: "pipe",
      })
    const transfer = recovered.publication.transfer
    assert.deepEqual(transfer, intents.at(-1))
    assert.deepEqual(historyOf("publish", one), recovered.publication)
    trace.capture("confirmed")
    trace.rewrite(
      firstRecord,
      (record) => (record.verified_once = false),
      /History divergence: publication or tag observations/,
    )
    const checkOffline = (file, change, reason) => {
      const saved = readFileSync(file)
      try {
        writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), ...change }))
        assert.throws(audit, reason)
      } finally {
        writeFileSync(file, saved)
      }
    }
    const oldReads = reads.length
    const savedRecord = readFileSync(firstRecord)
    rmSync(firstRecord)
    symlinkSync("absent", firstRecord)
    try {
      assert.match(await invoke("publish", one, 2), /regular publication record/)
    } finally {
      rmSync(firstRecord)
      writeFileSync(firstRecord, savedRecord)
    }
    const changedManifest = (record) => {
      const manifest = "a".repeat(64)
      return {
        manifest,
        transfer: { ...record.transfer, missing: record.transfer.missing.with(-1, manifest) },
      }
    }
    checkOffline(firstRecord, changedManifest(recovered.publication), /Publication differs from review/)
    checkOffline(firstRecord, { transfer: undefined }, /Missing transfer evidence/)
    checkOffline(
      firstRecord,
      { transfer: { ...transfer, missing: transfer.missing.with(0, "0".repeat(64)) } },
      /Unexpected publication inventory/,
    )
    checkOffline(
      firstRecord,
      {
        transfer: {
          ...transfer,
          issued: transfer.issued.with(-1, JSON.parse(cli(command("show")).stdout).expires),
        },
      },
      /Publication outside authorization deadline/,
    )
    checkOffline(
      firstRecord,
      { transfer: { ...transfer, roster: "e".repeat(64) } },
      /Missing or out-of-order review roster/,
    )
    checkOffline(
      firstRecord,
      { transfer: { ...transfer, roster: voting.revision } },
      /Superseded review roster/,
    )
    // Use a separate unsigned opening so that ballot replay alone cannot
    // catch substituted build evidence. Keep both object hashes valid.
    const opened = JSON.parse(readFileSync(join(env.DANUBE_STATE, "objects", one.revision)))
    opened.events = []
    const refuseOpening = (alter, error) => {
      const review = structuredClone(opened)
      alter(review.policy)
      const bytes = JSON.stringify(review)
      const revision = createHash("sha256").update(bytes).digest("hex")
      const path = join(env.DANUBE_STATE, "objects", revision)
      writeFileSync(path, bytes, { flag: "wx" })
      try {
        checkOffline(join(env.DANUBE_STATE, "reviews", "publish"), { revision }, error)
      } finally {
        rmSync(path)
      }
    }
    refuseOpening((policy) => {
      policy.attestations[0].signature = policy.attestations[1].signature
    }, /Invalid review provenance signature or digest/)
    refuseOpening((policy) => {
      policy.attestations[0].digest = "a".repeat(64)
    }, /Invalid review provenance signature or digest/)
    refuseOpening((policy) => {
      policy.sources[0].validation = policy.sources[1].validation
    }, /Review source differs from producer/)
    refuseOpening((policy) => {
      policy.build_policy.minimum = "l3"
    }, /Invalid review policy/)
    refuseOpening((policy) => {
      policy.build_policy.builders[0].signer = "substitute"
    }, /Invalid review policy/)
    audit()
    assert.equal(oldReads, reads.length)
    assert.equal(writes.length, 6)
    const fetched = await fetch(`${upstream}/v2/danube-lab/pair/manifests/${one.layout.manifest}`)
    assert.equal(fetched.status, 200)
    assert.deepEqual(
      Buffer.from(await fetched.arrayBuffer()),
      readFileSync(join(home, one.revision, "blobs/sha256", recovered.publication.manifest)),
    )
    fault = "corrupt"
    assert.match(await invoke("publish", one, 2), /content mismatch/)
    fault = "hidden"
    const vanished = await invoke("reconcile", one, 1)
    assert.deepEqual(vanished.missing, [recovered.publication.manifest])
    assert.equal(writes.length, 6)
    const two = open(one.revision)
    fault = "partial"
    assert.match(await invoke("publish", two, 2), /response unavailable/)
    assert.equal(writes.length, 7)
    fault = ""
    const partial = await invoke("publish", two, 1)
    assert.equal(partial.publication.verified_once, false)
    assert.equal(partial.publication.transfer.issued.length, 1)
    assert.equal(partial.publication.transfer.missing.length, 2)
    assert.deepEqual(historyOf("publish", two), partial.publication)
    assert.deepEqual(partial.missing, [two.layout.manifest.slice(7)])
    assert.match(await invoke("publish", one, 2), /current approved/)
    assert.deepEqual(await invoke("reconcile", one), recovered)
    // A genuine receipt still needs to belong to the target chain.
    const headFile = join(env.DANUBE_STATE, "reviews", "publish")
    const headBytes = readFileSync(headFile)
    const secondRecord = join(env.DANUBE_STATE, "publications", two.revision)
    const originalSecond = readFileSync(secondRecord)
    let closed
    try {
      writeFileSync(headFile, JSON.stringify({ revision: two.revision, closed: true }))
      closed = trace.branch("closed-before-withdrawal")
      rmSync(secondRecord)
      const unpublished = trace.branch("closed-before-publication")
      writeFileSync(secondRecord, originalSecond)
      audit()
      assert.throws(unpublished, /History divergence: publication under retired review/)
    } finally {
      writeFileSync(secondRecord, originalSecond)
      writeFileSync(headFile, headBytes)
    }
    trace.capture("partial")
    const beforeDetached = reads.length
    try {
      writeFileSync(headFile, JSON.stringify({ revision: one.revision, closed: false }))
      assert.throws(audit, /Publication outside retained review history/)
      assert.match(await recover(two, 2), /Publication outside retained review history/)
    } finally {
      writeFileSync(headFile, headBytes)
    }
    assert.equal(beforeDetached, reads.length)
    const withdraw = join(home, "after-transfer")
    writeFileSync(withdraw, cli(command("ballot", two.revision, "ana", "release", "withdraw")).stdout)
    execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", "danube-review-v1", "-f", key, withdraw])
    const withdrawn = cli(command("vote", withdraw, `${withdraw}.sig`)).stdout.trim()
    trace.capture("withdrawn")
    assert.throws(closed, /History divergence: closed review reopened/)
    const withdrawnHead = readFileSync(headFile)
    let replaced
    try {
      rmSync(secondRecord)
      const superseded = trace.branch("superseded-before-publication")
      writeFileSync(secondRecord, originalSecond)
      assert.throws(superseded, /History divergence: publication under retired review/)
      writeFileSync(headFile, JSON.stringify({ revision: withdrawn, closed: true }))
      replaced = trace.branch("closed-before-replacement")
    } finally {
      writeFileSync(secondRecord, originalSecond)
      writeFileSync(headFile, withdrawnHead)
    }
    trace.rewrite(
      headFile,
      (head) => (head.revision = two.revision),
      /History divergence: review decision missing/,
    )
    assert.deepEqual(await recover(two, 1), partial)
    const lateIssue = (t) => ({
      ...t,
      issued: t.issued.with(-1, new Date(Date.now() + 3000).toISOString().replace(/\.\d{3}Z$/, "Z")),
    })
    checkOffline(firstRecord, { transfer: lateIssue(transfer) }, /Publication after review replacement/)
    try {
      const late = { ...partial.publication, transfer: lateIssue(partial.publication.transfer) }
      writeFileSync(secondRecord, JSON.stringify(late))
      assert.throws(audit, /Publication after review decision/)
      assert.match(await recover(two, 2), /Publication after review decision/)
    } finally {
      writeFileSync(secondRecord, originalSecond)
    }
    const three = open(withdrawn)
    replaced()
    assert.throws(closed, /History divergence: closed review reopened/)
    const complete = await invoke("publish", three)
    assert.equal(complete.publication.verified_once, true)
    assert.deepEqual(complete.missing, [])
    assert.equal(writes.length, 9)
    assert.deepEqual(await invoke("publish", three), complete)
    const four = open(three.revision)
    fault = "kill"
    const child = spawn(bin, command("publish", four.revision, four.revision), {
      cwd: home,
      env: { ...env, DANUBE_TEST_REGISTRY: destination },
    })
    const exit = once(child, "exit")
    try {
      await Promise.race([
        committed.promise,
        exit.then(() => {
          throw Error("Publisher exited before manifest commit")
        }),
      ])
      assert.match(await invoke("publish", four, 2), /already owned/)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      await exit
    }
    assert.equal(child.signalCode, "SIGKILL")
    assert.equal(writes.length, 11)
    fault = ""
    // One withdrawn approval issued only its first blob. A second
    // publisher was killed after the registry committed the manifest.
    // Preview and migration must preserve both uncertain outcomes.
    const beforeUpgrade = reads.length
    const fourthRecord = join(env.DANUBE_STATE, "publications", four.revision)
    const originalFourth = readFileSync(fourthRecord)
    trace.capture("killed")
    trace.rewrite(fourthRecord, null, /History divergence: publication missing/)
    const { target, revision, manifest, transfer: priorTransfer } = partial.publication
    const outstanding = JSON.parse(audit("--delivery"))
    assert.deepEqual(outstanding.rollouts, [])
    assert.deepEqual(
      outstanding.publications.map((p) => p.revision),
      [revision, four.revision].sort(),
    )
    assert.deepEqual(
      outstanding.publications.find((p) => p.revision === revision),
      {
        target,
        revision,
        manifest,
        at: priorTransfer.at,
      },
    )
    upgradeEffects(
      join(env.DANUBE_BACKEND, "danube-controller"),
      env.DANUBE_STATE,
      {
        registry: {
          preflight: 0,
          partial: 1,
          issued: 1,
          legacy: 0,
          first: { target, revision, manifest, at: priorTransfer.at },
        },
        refusal: /Unexpected publication inventory/,
      },
      () => {
        const changed = JSON.parse(originalSecond)
        changed.transfer.missing[0] = "0".repeat(64)
        writeFileSync(secondRecord, JSON.stringify(changed))
      },
      () => writeFileSync(secondRecord, originalSecond),
    )
    assert.deepEqual(readFileSync(secondRecord), originalSecond)
    assert.deepEqual(readFileSync(fourthRecord), originalFourth)
    assert.equal(reads.length, beforeUpgrade)
    assert.equal(writes.length, 11)
    async function checkVisibility() {
      const visibility = ({ revision }) => command("visibility", revision)
      const observed = (item) => JSON.parse(cli([...visibility(item), "--history"]).stdout)
      const scan = async (item, code, issue = "") => {
        const before = reads.length
        fault = issue
        const result = await promisify(execFile)(bin, visibility(item), {
          cwd: home,
          env: { ...env, DANUBE_TEST_REGISTRY: destination },
          timeout: 30000,
        }).catch((e) => e)
        fault = ""
        assert.equal(result.code ?? 0, code, result.stderr || result.stdout)
        const report = JSON.parse(result.stdout)
        assert.deepEqual(report, observed(item))
        assert.equal(report.service, "not_requested")
        const { names, samples } = report.history
        assert.equal(names.at(-1), item.layout.manifest.slice(7))
        assert.deepEqual(
          reads.slice(before).map((path) => path.split(":").at(-1)),
          names,
        )
        assert.equal(samples.at(-1).reads.length, names.length)
        assert.equal(writes.length, 11)
        return report
      }
      assert.deepEqual(observed(one).history.samples, [])
      assert.match(cli(visibility(one), 2).stderr, /DANUBE_TEST_REGISTRY/)
      const pending = await scan(four, 0)
      assert.ok(pending.history.samples[0].reads.every((r) => r.state === "present"))
      assert.equal(pending.publication.verified_once, false)
      assert.deepEqual(readFileSync(fourthRecord), originalFourth)
      const incomplete = await scan(two, 1)
      const missing = incomplete.history.samples[0].reads.map((r) => r.state)
      assert.equal(missing.at(-1), "missing")
      assert.ok(missing.slice(0, -1).every((s) => s === "present"))
      assert.deepEqual(incomplete.publication, partial.publication)
      const lost = await scan(one, 1, "hidden")
      assert.equal(lost.publication.verified_once, true)
      assert.equal(lost.history.samples[0].reads.at(-1).state, "missing")
      trace.capture("observed-missing")
      const damaged = await scan(one, 3, "first-blob")
      const changed = damaged.history.samples.at(-1).reads
      assert.equal(changed[0].state, "invalid")
      assert.ok(changed.slice(1).every((r) => r.state === "present"))
      const redirected = await scan(one, 3, "redirect")
      assert.ok(redirected.history.samples.at(-1).reads.every((r) => r.state === "unavailable"))
      const matched = await scan(one, 0)
      assert.equal(matched.history.samples.length, 4)
      assert.deepEqual(matched.history.samples[0], lost.history.samples[0])
      trace.capture("observed-present")
      const journal = join(env.DANUBE_STATE, "publications", `visibility-${one.revision}`)
      const originalJournal = readFileSync(journal)
      trace.rewrite(journal, null, /History divergence: registry visibility missing/)
      for (const change of [(h) => h.samples.pop(), (h) => (h.samples[0].reads.at(-1).state = "present")])
        trace.rewrite(
          journal,
          (record) => {
            change(record.history)
            record.checksum = visibilityChecksum(record.history)
          },
          /History divergence: registry visibility/,
        )
      const alias = join(home, "linked-history")
      const orphan = join(env.DANUBE_STATE, "publications", `visibility-${"0".repeat(64)}`)
      const priorReads = reads.length
      try {
        linkSync(journal, alias)
        assert.throws(audit, /Unsafe visibility history/)
        assert.match(cli([...visibility(one), "--history"], 2).stderr, /Unsafe visibility history/)
        rmSync(alias)
        writeFileSync(orphan, originalJournal)
        assert.throws(audit, /Orphaned visibility history/)
        rmSync(orphan)
        for (const change of [
          (h) => h.names.reverse(),
          (h) => (h.samples[1].reads[0].at = "2000-01-01T00:00:00Z"),
          (h) => h.samples[1].reads.pop(),
        ]) {
          const record = JSON.parse(originalJournal)
          change(record.history)
          record.checksum = visibilityChecksum(record.history)
          writeFileSync(journal, JSON.stringify(record))
          assert.throws(audit, /Invalid visibility history/)
          assert.match(cli(visibility(one), 2).stderr, /Invalid visibility history/)
        }
      } finally {
        rmSync(alias, { force: true })
        rmSync(orphan, { force: true })
        writeFileSync(journal, originalJournal)
      }
      assert.equal(reads.length, priorReads)
      return () => {
        assert.deepEqual(observed(one), matched)
        assert.deepEqual(observed(two), incomplete)
        assert.deepEqual(observed(four), pending)
        console.log(
          JSON.stringify({
            exercise: "registry-visibility",
            revision: one.revision,
            objects: matched.history.names.length,
            samples: matched.history.samples.length,
            partial: two.revision,
            unconfirmed: four.revision,
          }),
        )
      }
    }
    const checkRestoredVisibility = await checkVisibility()
    const registryPath = (name) => `127.0.0.1:${port}/danube-lab/${name}`
    const publish = async (target, review, expected, prereq = "contract", action = "publish") => {
      const code = expected instanceof RegExp ? 2 : expected
      const result = await invoke(action, review, code, registryPath(target), target, registryPath(prereq))
      if (code === 2) assert.match(result, expected)
      return result
    }
    const independent = approved("contract", "new", contract)
    const { publication: prerequisite } = await publish("contract", independent)
    assert.equal(prerequisite.verified_once, true)
    assert.equal(prerequisite.candidate, contract.candidate)
    const priorWrites = writes.length
    const stamp = (offset) => new Date(Date.now() + offset * 1000).toISOString()
    const allowed = { start: stamp(-60), end: stamp(600) }
    const window = { allowed, freezes: [{ start: stamp(300), end: stamp(400) }] }
    approved(
      "application",
      "new",
      receipt,
      { prerequisite: { ...prerequisite, ...changedManifest(prerequisite) } },
      /prerequisite mismatch/,
    )
    approved("application", "new", receipt, { prerequisite: partial.publication }, /infeasible/)
    const freeze = approved("application", "new", receipt, {
      window: { allowed, freezes: [allowed] },
      prerequisite,
    })
    const beforeReads = reads.length
    await publish("application", freeze, /frozen/)
    assert.equal(reads.length, beforeReads)
    const firstApp = approved("application", freeze.revision, receipt, { window, prerequisite })
    const dependencyFile = join(env.DANUBE_STATE, "publications", independent.revision)
    const dependencyBytes = readFileSync(dependencyFile)
    try {
      const bad = structuredClone(prerequisite)
      bad.transfer.missing[0] = "e".repeat(64)
      writeFileSync(dependencyFile, JSON.stringify(bad))
      assert.match(
        cli(["review", "publication", "contract", independent.revision], 2).stderr,
        /Unexpected publication inventory/,
      )
      await publish("application", firstApp, /Unexpected publication inventory/)
      approved(
        "application",
        firstApp.revision,
        receipt,
        { prerequisite: bad },
        /Unexpected publication inventory/,
      )
      assert.equal(reads.length, beforeReads)
      assert.equal(writes.length, priorWrites)
    } finally {
      writeFileSync(dependencyFile, dependencyBytes)
    }
    await publish("application", firstApp, /DANUBE_TEST_PREREQUISITE/, "wrong")
    assert.equal(reads.length, beforeReads)
    fault = "gone"
    await publish("application", firstApp, /Missing prerequisite manifest/)
    fault = "layer"
    await publish("application", firstApp, /Missing prerequisite blob/)
    fault = "provenance"
    await publish("application", firstApp, /Missing prerequisite blob/)
    assert.equal(writes.length, priorWrites)
    fault = "remove"
    await publish("application", firstApp, /Missing prerequisite manifest/)
    assert.equal(writes.length, priorWrites + 1)
    fault = ""
    const blocked = await publish("application", firstApp, 1)
    assert.equal(blocked.publication.transfer.issued.length, 1)
    assert.ok(blocked.missing.includes(blocked.publication.manifest))
    assert.equal(writes.length, priorWrites + 1)
    const secondApp = approved("application", firstApp.revision, receipt, { window, prerequisite })
    const finished = await publish("application", secondApp)
    assert.equal(finished.publication.candidate, receipt.candidate)
    assert.equal(finished.publication.verified_once, true)
    assert.deepEqual(finished.missing, [])
    checkOffline(
      join(env.DANUBE_STATE, "publications", independent.revision),
      { verified_once: false },
      /Publication prerequisite mismatch/,
    )
    assert.ok(writes.slice(priorWrites).every((path) => path.includes("/application/")))
    const { scratch, evidence } = image
    approved("binary", "new", evidence, { scratch: { ...scratch, stdout_sha256: undefined } }, /--expect-stdout/)
    approved("binary", "new", evidence, { scratch: { ...scratch, stdout_sha256: "0".repeat(64) } }, /stdout/)
    for (const change of [
      { attempt: "wrong" },
      { source: "0".repeat(64) },
      { image: { ...scratch.image, index: `sha256:${"1".repeat(64)}` } },
      { evidence: "1".repeat(64) },
    ])
      approved("binary", "new", evidence, { scratch: { ...scratch, ...change } }, /scratch evidence/)
    approved("binary", "new", contract, { scratch }, /scratch check/)
    approved("binary", "new", evidence, { scratch, attestations: [] }, /infeasible/)
    const observe_tags = ["canary", "v1.0.0"]
    for (const names of [["/other"], ["foo:bar"], [...observe_tags].reverse(), ["canary", "canary"]])
      approved("binary", "new", evidence, { scratch, observe_tags: names }, /infeasible/)
    approved("binary", "new", evidence, { observe_tags }, /infeasible/)
    const original = approved("binary", "new", evidence, { scratch, prerequisite, observe_tags })
    const tags = async (code, setting = registryPath("binary"), review = original) => {
      try {
        const out = await promisify(execFile)(bin, ["review", "tags", "binary", review.revision], {
          cwd: home,
          env: { ...env, DANUBE_TEST_REGISTRY: setting },
          timeout: 30000,
        })
        assert.equal(code, 0)
        return JSON.parse(out.stdout)
      } catch (error) {
        assert.equal(error.code, code, error.stderr ?? error.message)
        return code === 2 && !error.stdout ? error.stderr : JSON.parse(error.stdout)
      }
    }
    const imageStart = writes.length
    const layer = join(home, original.revision, "blobs/sha256", original.packed.layer.slice(7))
    const bytes = readFileSync(layer)
    writeFileSync(layer, Buffer.alloc(bytes.length))
    await publish("binary", original, /content mismatch/)
    assert.equal(writes.length, imageStart)
    writeFileSync(layer, bytes)
    fault = "lost"
    await publish("binary", original, /response unavailable/)
    fault = ""
    assert.match(await tags(2), /verified publication/)
    const confirmed = await publish("binary", original, undefined, "contract", "reconcile")
    assert.equal(confirmed.publication.verified_once, true)
    assert.deepEqual(historyOf("binary", original), confirmed.publication)
    assert.equal(`sha256:${confirmed.publication.manifest}`, scratch.image.manifest)
    assert.equal(writes.length, imageStart + 3)
    assert.ok(writes.at(-1).endsWith(`/manifests/${scratch.image.manifest}`))
    const duplicate = approved("binary", original.revision, evidence, { scratch })
    const existing = (await publish("binary", duplicate)).publication
    assert.equal(existing.verified_once, true)
    assert.deepEqual(existing.transfer.missing, [])
    assert.deepEqual(existing.transfer.issued, [])
    assert.equal(writes.length, imageStart + 3)
    const noRequests = reads.length
    assert.match(await tags(2, registryPath("pair")), /DANUBE_TEST_REGISTRY/)
    assert.match(await tags(2, registryPath("binary"), duplicate), /reviewed tags/)
    assert.equal(reads.length, noRequests)
    // The test operator moves tags directly on Crane. Danube gets only
    // the signed names through the relay and can never write a tag.
    const manifestBytes = readFileSync(
      join(home, original.revision, "blobs/sha256", confirmed.publication.manifest),
    )
    const moveTag = async (name, body = manifestBytes) => {
      const response = await fetch(`${upstream}/v2/danube-lab/binary/manifests/${name}`, {
        method: "PUT",
        headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" },
        body,
      })
      assert.equal(response.status, 201)
      return response.headers.get("docker-content-digest")
    }
    const observed = []
    const sample = async (code, states) => {
      const offset = reads.length
      const result = await tags(code)
      assert.deepEqual(result.publication, confirmed.publication)
      assert.deepEqual(
        result.sample.tags.map((t) => t.name),
        observe_tags,
      )
      assert.deepEqual(
        result.sample.tags.map((t) => t.state),
        states,
      )
      // Blood's transport repeats a GET once on a pre-header disconnect.
      const requested = fault === "tag-drop" ? ["canary", ...observe_tags] : observe_tags
      assert.deepEqual(
        reads.slice(offset),
        requested.map((t) => `/v2/danube-lab/binary/manifests/${t}`),
      )
      assert.equal(writes.length, imageStart + 3)
      observed.push(result.sample)
      return result.sample.tags
    }
    await sample(1, ["missing", "missing"])
    trace.capture("first-sample")
    assert.equal(await moveTag("v1.0.0"), scratch.image.manifest)
    await sample(1, ["missing", "matched"])
    const changed = await moveTag("canary", Buffer.concat([manifestBytes, Buffer.from("\n")]))
    assert.notEqual(changed, scratch.image.manifest)
    assert.equal((await sample(1, ["conflict", "matched"]))[0].manifest, changed)
    await moveTag("canary")
    for (const f of ["tag-drop", "tag-corrupt", "tag-redirect"]) {
      fault = f
      await sample(2, [f === "tag-corrupt" ? "invalid" : "unavailable", "matched"])
    }
    fault = ""
    assert.equal((await sample(0, ["matched", "matched"]))[0].manifest, scratch.image.manifest)
    const log = ["review", "tags", "binary", original.revision, "--history"]
    const stored = JSON.parse(cli(log).stdout)
    assert.deepEqual(stored, { publication: confirmed.publication, samples: observed })
    const journal = join(env.DANUBE_STATE, "tag-observations", original.revision)
    const intact = readFileSync(journal)
    trace.capture("sampled")
    for (const change of [
      (history) => history.samples.pop(),
      (history) => (history.samples[0].tags[0].state = "unavailable"),
    ]) {
      trace.rewrite(
        journal,
        (record) => {
          change(record.history)
          record.checksum = createHash("sha256").update(JSON.stringify(record.history)).digest("hex")
        },
        /History divergence: publication or tag observations/,
      )
    }
    try {
      const early = JSON.parse(intact)
      early.history.samples[0].tags[0].at = "2021-01-01T00:00:00Z"
      early.checksum = createHash("sha256").update(JSON.stringify(early.history)).digest("hex")
      writeFileSync(journal, JSON.stringify(early))
      assert.match(cli(log, 2).stderr, /Invalid tag history/)
      assert.throws(audit, /Invalid tag history/)
      writeFileSync(journal, intact.toString().replace("missing", "matched"))
      assert.match(cli(log, 2).stderr, /Invalid tag history/)
      assert.throws(audit, /Invalid tag history/)
    } finally {
      writeFileSync(journal, intact)
    }
    const history = join(env.DANUBE_STATE, "publications", original.revision)
    const executable = join(env.DANUBE_STATE, "objects", "artifacts", image.grant[4])
    const intactApp = readFileSync(executable)
    try {
      writeFileSync(executable, Buffer.alloc(intactApp.length))
      assert.throws(audit, /Reviewed scratch image differs from retained artifact/)
    } finally {
      writeFileSync(executable, intactApp)
    }
    checkOffline(
      history,
      changedManifest(confirmed.publication),
      /Publication differs from review|Publication prerequisite mismatch/,
    )
    const dependent = approved("dependent", "new", receipt, { prerequisite: confirmed.publication })
    const offset = reads.length
    await publish("dependent", dependent, undefined, "binary")
    for (const digest of [original.packed.config, original.packed.layer, original.packed.manifest])
      assert.ok(reads.slice(offset).some((path) => path.includes("/binary/") && path.endsWith(digest)))
    services = await serviceLab({
      home,
      bin,
      env,
      cli,
      registryPath,
      approved,
      publish,
      image,
      stable,
      trace,
      audit,
    })
    await services.exercise(duplicate, prerequisite, (value) => (fault = value))
    const paused = open(four.revision)
    const beforePause = writes.length
    fault = "pause"
    assert.match(await invoke("publish", paused, 2), /validation superseded/)
    assert.equal(writes.length, beforePause + 1)
    assert.ok(!writes.at(-1).includes("manifests"))
    cli(["unpause", component.registration, component.activation])
    assert.equal((await invoke("publish", paused, 1)).publication.verified_once, false)
    assert.equal(writes.length, beforePause + 1)
    const retired = open(paused.revision)
    const initial = JSON.parse(cli(["roster", "show"]).stdout)
    const removeSigner = structuredClone(initial.record.roster)
    delete removeSigner.members.find((m) => m.id === "robot").builder
    const input = join(home, "builder-role.json")
    const change = (prior, roster, offset) => {
      writeFileSync(
        input,
        JSON.stringify({ ...roster, observed: new Date(Date.now() + offset).toISOString() }),
      )
      return JSON.parse(cli(["roster", "set", prior, input]).stdout).revision
    }
    const lost = change(initial.revision, removeSigner, -2000)
    change(lost, initial.record.roster, -1000)
    assert.equal(JSON.parse(cli(command("show")).stdout).status, "superseded")
    assert.match(await invoke("publish", retired, 2), /current approved/)
    assert.deepEqual(
      JSON.parse(cli(command("verify", retired.revision, retired.revision)).stdout),
      retired.layout,
    )
    assert.equal(writes.length, beforePause + 1)
    const interrupted = open(retired.revision)
    const start = writes.length
    fault = "revoke"
    assert.match(await invoke("publish", interrupted, 2), /Roster suspended/)
    assert.equal(writes.length, start + 1)
    assert.ok(!writes.at(-1).includes("manifests"))
    const directory = JSON.parse(cli(["roster", "show"]).stdout)
    assert.equal(directory.suspended, true)
    const refresh = join(home, "refresh.json")
    writeFileSync(
      refresh,
      JSON.stringify({ ...directory.record.roster, observed: new Date().toISOString() }),
    )
    assert.match(cli(["roster", "set", directory.revision, refresh], 2).stderr, /suspended/)
    assert.match(cli(["roster", "resume", directory.revision, refresh], 2).stderr, /Stale/)
    const updated = JSON.parse(cli(["roster", "resume", directory.suspension, refresh]).stdout)
    assert.equal(updated.record.reset, true)
    assert.equal(JSON.parse(cli(command("show")).stdout).status, "superseded")
    assert.match(await invoke("publish", interrupted, 2), /current approved/)
    const stopped = (await invoke("reconcile", interrupted, 1)).publication
    assert.equal(stopped.verified_once, false)
    assert.equal(stopped.transfer.issued.length, 1)
    assert.equal(stopped.transfer.roster, directory.revision)
    assert.equal(writes.length, start + 1)
    // A prior publication cannot acquire an organization retroactively.
    // A fresh dependency and its consumer each need a scoped ballot.
    const organization = { name: "north" }
    const owner = {
      id: organization,
      registrations: ["api", "web", "contract"],
      members: ["ana", "dev"].map((name) => ({ person: { name }, active: true, period: 1 })),
      review_targets: ["contract", "scoped", "scoped-app"],
      review_signers: ["robot"],
    }
    const scopedRoster = {
      ...updated.record.roster,
      observed: new Date().toISOString(),
      check_organizations: [owner],
    }
    writeFileSync(input, JSON.stringify(scopedRoster))
    const set = ["roster", "set", updated.revision, input]
    const plan = JSON.parse(cli([...set, "--plan"]).stdout)
    cli([...set, "--expect", plan.digest])
    approved("scoped", "new", contract, {}, /unauthorized/)
    approved("scoped-app", "new", receipt, { organization, prerequisite }, /infeasible/)
    const baseReview = approved("scoped", "new", contract, { organization })
    const baseRelease = await publish("scoped", baseReview)
    assert.deepEqual(baseRelease.publication.organization, organization)
    const dependency = { organization, prerequisite: baseRelease.publication }
    const scopedReview = approved("scoped-app", "new", receipt, dependency)
    const scopedRelease = await publish("scoped-app", scopedReview, undefined, "scoped")
    assert.deepEqual(scopedRelease.publication.organization, organization)
    const journalPath = join(env.DANUBE_STATE, "publications", scopedReview.revision)
    checkOffline(journalPath, { organization: { name: "south" } }, /Publication differs from review/)
    audit()
    const total = writes.length
    restore()
    await services.restored()
    checkRestoredVisibility()
    assert.match(cli(["roster", "resume", directory.suspension, refresh], 2).stderr, /Stale/)
    assert.match(await invoke("publish", four, 2), /current approved/)
    const lostReceipt = historyOf("publish", four)
    assert.equal(lostReceipt.verified_once, false)
    assert.equal(lostReceipt.transfer.issued.length, lostReceipt.transfer.missing.length)
    assert.deepEqual(historyOf("binary", original), confirmed.publication)
    assert.deepEqual(historyOf("scoped-app", scopedReview), scopedRelease.publication)
    assert.deepEqual(
      await recover(scopedReview, 0, registryPath("scoped-app"), "scoped-app"),
      scopedRelease,
    )
    rmSync(join(home, four.revision), { recursive: true })
    rmSync(join(home, two.revision), { recursive: true })
    const beforeRecovery = reads.length
    assert.match(await invoke("reconcile", four, 2), /Missing local state/)
    assert.match(await recover(four, 2, registryPath("wrong")), /DANUBE_TEST_REGISTRY/)
    assert.equal(reads.length, beforeRecovery)
    fault = "corrupt"
    assert.match(await recover(four, 2), /content mismatch/)
    assert.deepEqual(historyOf("publish", four), lostReceipt)
    fault = ""
    const afterCrash = await recover(four)
    assert.equal(afterCrash.publication.verified_once, true)
    assert.equal(`sha256:${afterCrash.publication.manifest}`, four.layout.manifest)
    assert.deepEqual(await recover(two, 1), partial)
    assert.deepEqual(await invoke("reconcile", one), recovered)
    assert.deepEqual(await invoke("reconcile", three), complete)
    assert.deepEqual(await publish("binary", original, undefined, "contract", "reconcile"), confirmed)
    const priorReads = reads.length
    assert.deepEqual(JSON.parse(cli(log).stdout), stored)
    assert.equal(reads.length, priorReads)
    await moveTag("canary", Buffer.concat([manifestBytes, Buffer.from("\n")]))
    assert.equal((await tags(1)).sample.tags[0].state, "conflict")
    assert.deepEqual(
      JSON.parse(cli(["review", "verify", "binary", original.revision, original.revision]).stdout),
      original.layout,
    )
    rmSync(join(home, original.revision), { recursive: true })
    assert.deepEqual(await recover(original, 0, registryPath("binary"), "binary"), confirmed)
    fault = "gone"
    assert.deepEqual(await publish("application", secondApp, undefined, "wrong", "reconcile"), finished)
    assert.equal(writes.length, total)
    const final = trace.capture("reconciled")
    assert.equal(final.data.releases.publications.find((p) => p.revision === four.revision).verified, true)
    assert.equal(
      final.data.releases.publications.find((p) => p.revision === original.revision).samples,
      observed.length + 1,
    )
    console.log(
      "Passed: loopback OCI data and tested scratch publication, independent signed tag observations, exact Git origins, signed provenance, signer revocation, windows, prerequisite loss, source pause and roster suspension between writes, changed receipts, dropped replies and historical reconciliation after restore",
    )
  } finally {
    services?.close()
    relay.closeAllConnections()
    relay.close()
    if (registry.exitCode === null && registry.signalCode === null) {
      const exited = once(registry, "exit")
      registry.kill("SIGKILL")
      await exited
    }
  }
}
