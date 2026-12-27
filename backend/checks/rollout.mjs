import assert from "node:assert/strict"
import { execFile, execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { promisify } from "node:util"
import { newPublicKey } from "./login-keys.mjs"

const hash = (value) => createHash("sha256").update(value).digest("hex")

// A disposable service owner with atomic compare-and-update and an
// independently queried operation history. No cloud credentials.
export async function serviceLab({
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
}) {
  const { scratch, evidence } = image
  const target = "binary"
  const [
    {
      validation: { subject },
    },
  ] = JSON.parse(cli(["candidate", "sources", evidence.candidate]).stdout)
  const registry = registryPath(target)
  const path = "/danube-lab/east/binary"
  const edgePath = "/danube-lab/east/edge"
  const previous = hash("prior service revision")
  const previous_manifest = stable.scratch.image.manifest
  const configuration = hash("fixed task configuration")
  const journal = (id) => join(env.DANUBE_STATE, "rollouts", id)
  const key = join(home, "service-observer")
  const pub = (name) => readFileSync(`${name}.pub`, "utf8").split(" ")[1]
  const observer = newPublicKey(key)
  const domain = "danube-service-observation-v1"
  const sign = (packet, purpose = domain, identity = key) =>
    execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", purpose, "-f", identity], {
      input: `${JSON.stringify(packet)}\n`,
      encoding: "utf8",
    })
  const view = (revision, manifest) => ({
    cluster: "east",
    service: target,
    container: "front",
    configuration,
    revision,
    desired: 2,
    deployments: 1,
    traffic_revision: revision,
    tasks: ["one", "two"].map((id) => ({ id, revision, manifest, healthy: true, serving: true })),
  })
  const before = () => view(previous, previous_manifest)
  let baseline = before()
  let destination = scratch.image.manifest
  const ops = new Map()
  const nonces = new Set()
  const observed = new Map()
  const preflights = new Map()
  let faultPhase = ""
  let faultProof = ""
  let saved
  const posts = []
  const edgePosts = []
  let edge, dependency, coordinated
  let live = before()
  let mode = ""
  let waiting
  let observe = (op) => op
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, undefined)
    const downstream = req.url === edgePath || req.url.startsWith(`${edgePath}/`)
    const endpoint = downstream ? edgePath : path
    const send = (body) => {
      const operation = req.headers["danube-operation"]
      const phase = req.headers["danube-phase"]
      const parent = req.headers["danube-parent"]
      const nonce = req.headers["danube-nonce"]
      for (const id of [operation, parent, nonce]) assert.match(id, /^[a-f0-9]{64}$/)
      assert.ok(!nonces.has(nonce))
      nonces.add(nonce)
      if (phase === "baseline") preflights.set(operation, parent)
      else if (phase === "operation") {
        assert.equal(req.url, `${endpoint}/operations/${operation}`)
        const { rollout } = JSON.parse(readFileSync(journal(operation)))
        assert.equal(parent, hash(`danube-rollout-v1:${JSON.stringify(rollout.decision)}`))
      } else if (phase === "inspection") {
        assert.equal(req.url, endpoint)
        const { rollout } = JSON.parse(readFileSync(journal(operation)))
        const pin = hash(`danube-rollout-v1:${JSON.stringify(rollout.decision)}`)
        assert.equal(parent, hash(`danube-serving-v1:${pin}:${JSON.stringify(rollout.receipt)}`))
      } else {
        assert.equal(phase, "current")
        assert.equal(parent, hash(JSON.stringify(observed.get(operation))))
      }
      const raw = JSON.stringify(body)
      const packet = {
        service: `127.0.0.1:${port}${endpoint}`,
        operation,
        phase,
        parent,
        nonce,
        body: hash(raw),
      }
      const fault = phase === faultPhase ? faultProof : ""
      if (fault === "phase") packet.phase = "other"
      if (fault === "parent") packet.parent = hash("stale")
      if (fault === "operation") packet.operation = hash("other")
      if (fault === "body") packet.body = hash("different")
      if (fault === "service") packet.service += "-other"
      const signature = sign(
        packet,
        fault === "purpose" ? "danube-review-v1" : domain,
        fault === "key" ? join(home, "reviewer-ana") : key,
      )
      if (phase === "operation") observed.set(operation, { nonce, signature })
      const encoded = Buffer.from(signature).toString("base64")
      const headers = { "content-type": "application/json" }
      if (fault !== "missing") headers["danube-signature"] = fault === "replay" ? saved : encoded
      if (fault === "duplicate") headers["danube-signature"] = [encoded, encoded]
      if (fault === "invalid") headers["danube-signature"] = "!"
      saved = encoded
      res.writeHead(200, headers).end(raw)
    }
    if (downstream && req.method === "GET" && req.url === edgePath) {
      if (req.headers["danube-phase"] === "current") return send(edge)
      assert.equal(req.headers["danube-dependency"], dependency.outcome.operation)
      if (mode === "single") return send(edge)
      const pair = { service: edge, dependency: structuredClone(live) }
      if (mode === "unhealthy") pair.dependency.tasks[0].healthy = false
      if (mode === "drift") pair.dependency.traffic_revision = previous
      if (mode === "swapped") pair.dependency.service = "other"
      return send(pair)
    }
    if (req.method === "GET" && req.url === path) {
      if (mode === "redirect") return res.writeHead(307, { location: "/other" }).end()
      if (mode === "pause") cli(["pause", subject.registration, subject.activation])
      return send(live)
    }
    if (req.method === "GET") {
      assert.match(req.url, /^\/danube-lab\/east\/(binary|edge)\/operations\/[a-f0-9]{64}$/)
      const op = ops.get(req.url.split("/").at(-1))
      if (!op) return res.writeHead(404).end()
      return send(observe(structuredClone(op)))
    }
    assert.equal(req.method, "POST")
    assert.equal(req.url, `${endpoint}/operations`)
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    const id = body.operation
    assert.equal(preflights.get(id), hash(JSON.stringify(body)))
    const { rollout } = JSON.parse(readFileSync(journal(id)))
    assert.equal(rollout.receipt, null)
    assert.equal(rollout.decision.publication.revision, id)
    if (downstream) {
      edgePosts.push(id)
      assert.deepEqual(rollout.decision.baseline, edge)
      assert.deepEqual(rollout.decision.dependency, live)
      assert.deepEqual(body, {
        operation: id,
        cluster: "east",
        service: "edge",
        container: "router",
        configuration: edge.configuration,
        previous: edge.revision,
        previous_manifest: edge.tasks[0].manifest,
        desired: 2,
        image: `${registryPath("edge")}@${previous_manifest}`,
        dependency,
      })
      assert.match(cli([...args(dependency.outcome.operation), "--history"], 2).stderr, /already owned/)
      assert.ok(!ops.has(id))
      // The owner checks both services at the instant of the update.
      // Simulate drift after the joint GET and retire the operation.
      const current = structuredClone(live)
      if (mode === "race") current.tasks[1].healthy = false
      if (
        !current.tasks.every(
          (t) =>
            t.healthy &&
            t.serving &&
            t.manifest === dependency.outcome.manifest &&
            t.revision === dependency.outcome.revision,
        )
      ) {
        ops.set(id, { request: body, deployment: "", state: "fenced", current: edge })
        return res.destroy()
      }
      const deployment = hash(`edge:${id}`)
      edge = {
        ...view(deployment, previous_manifest),
        service: "edge",
        container: "router",
        configuration: edge.configuration,
      }
      ops.set(id, { request: body, deployment, state: "succeeded", current: edge, dependency: current })
      return res.writeHead(202).end()
    }
    posts.push(id)
    assert.deepEqual(rollout.decision.baseline, baseline)
    assert.deepEqual(body, {
      operation: id,
      cluster: "east",
      service: target,
      container: "front",
      configuration,
      previous: baseline.revision,
      previous_manifest: baseline.tasks[0].manifest,
      desired: 2,
      image: `${registry}@${destination}`,
    })
    if (ops.has(id) || JSON.stringify(live) !== JSON.stringify(baseline)) return res.writeHead(409).end()
    if (mode === "fence") {
      // The service owner has permanently consumed the operation ID,
      // including for delayed duplicate requests. Lose the reply.
      ops.set(id, { request: body, deployment: "", state: "fenced", current: live })
      return res.destroy()
    }
    const deployment = hash(`deployment:${id}`)
    live = view(deployment, destination)
    ops.set(id, { request: body, deployment, state: "pending", current: live })
    if (mode === "kill") {
      waiting.resolve()
      return
    }
    if (mode === "lost") return res.destroy()
    res.writeHead(202).end()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = server.address().port
  const service = `127.0.0.1:${port}${path}`
  const test_service = {
    port,
    cluster: "east",
    container: "front",
    configuration,
    previous,
    previous_manifest,
    desired: 2,
    observer,
  }
  const opts = {
    cwd: home,
    timeout: 30000,
    env: {
      ...env,
      DANUBE_TEST_SERVICE: service,
      DANUBE_TEST_REGISTRY: registry,
      DANUBE_TEST_PREREQUISITE: registryPath("contract"),
    },
  }
  const args = (id) => ["review", "rollout", target, id]
  const history = (id, code) => JSON.parse(cli([...args(id), "--history"], code).stdout)
  const outcome = (r) => {
    const operation = r.decision.publication.revision
    const pin = JSON.parse(cli([...args(operation), "--outcome"]).stdout)
    const { observed, deployment } = r.receipt
    const digest = hash(`danube-rollout-v1:${JSON.stringify(r.decision)}`)
    assert.deepEqual(pin, {
      operation,
      state: deployment.state,
      observed,
      revision: deployment.current.revision,
      manifest: deployment.current.tasks[0].manifest,
      receipt: hash(`danube-serving-v1:${digest}:${JSON.stringify(r.receipt)}`),
    })
    return pin
  }
  const inventory = () => JSON.parse(audit("--delivery")).rollouts
  const intent = ({ decision: { publication, issued } }) => ({
    target,
    revision: publication.revision,
    manifest: publication.manifest,
    at: issued,
  })
  async function run(id, code, flag, setting = service) {
    const command = flag ? [...args(id), flag] : args(id)
    const result = await promisify(execFile)(bin, command, {
      ...opts,
      env: { ...opts.env, DANUBE_TEST_SERVICE: setting },
    }).catch((error) => error)
    assert.equal(result.code ?? 0, code, result.stderr || result.stdout)
    if (code === 2) {
      assert.equal(result.stdout, "")
      return result.stderr
    }
    return JSON.parse(result.stdout)
  }
  let pending
  const edgeArgs = (id) => ["review", "rollout", "edge", id]
  const visibility = (id) => JSON.parse(cli(["review", "visibility", "edge", id, "--history"]).stdout)
  async function deployEdge(id, code, ...flags) {
    const response = await promisify(execFile)(bin, [...edgeArgs(id), ...flags], {
      ...opts,
      env: {
        ...opts.env,
        DANUBE_TEST_SERVICE: `127.0.0.1:${port}${edgePath}`,
        DANUBE_TEST_REGISTRY: registryPath("edge"),
        DANUBE_TEST_PREREQUISITE: registry,
      },
    }).catch((error) => error)
    assert.equal(response.code ?? 0, code, response.stderr || response.stdout)
    if (code === 2) {
      assert.equal(response.stdout, "")
      return response.stderr
    }
    return JSON.parse(response.stdout)
  }
  async function coordinate(done) {
    const prerequisite = done.decision.publication
    dependency = { service: target, container: "front", configuration, desired: 2, outcome: outcome(done) }
    edge = {
      ...view(hash("edge previous"), scratch.image.manifest),
      service: "edge",
      container: "router",
      configuration: hash("router configuration"),
    }
    const config = {
      ...test_service,
      container: edge.container,
      configuration: edge.configuration,
      previous: edge.revision,
      previous_manifest: edge.tasks[0].manifest,
      dependency,
    }
    const settings = { scratch: stable.scratch, prerequisite, test_service: config }
    const reject = (change, pattern) =>
      approved(
        "edge",
        "new",
        stable.evidence,
        { ...settings, test_service: { ...config, ...change } },
        pattern,
      )
    for (const change of [
      { service: "other" },
      { outcome: { ...dependency.outcome, state: "fenced" } },
      { outcome: { ...dependency.outcome, operation: hash("different") } },
    ])
      reject({ dependency: { ...dependency, ...change } }, /infeasible/)
    for (const change of [
      { cluster: "west" },
      { observer: newPublicKey(join(home, "another-observer")) },
      { dependency: { ...dependency, configuration: hash("other") } },
      { dependency: { ...dependency, outcome: { ...dependency.outcome, receipt: hash("wrong") } } },
    ])
      reject(change, /Prior service outcome differs/)
    const start = approved("edge", "new", stable.evidence, settings)
    await publish("edge", start, undefined, "binary")
    assert.equal(visibility(start.revision).service, "unrecorded")
    for (mode of ["single", "unhealthy", "drift", "swapped"]) {
      assert.match(await deployEdge(start.revision, 2), /joint service baseline|dependency differs/)
      assert.match(cli([...edgeArgs(start.revision), "--history"], 2).stderr, /No recorded rollout/)
    }
    assert.deepEqual(edgePosts, [])
    mode = "race"
    assert.match(await deployEdge(start.revision, 2), /response unavailable/)
    const stopped = await deployEdge(start.revision, 1, "--observe")
    assert.equal(stopped.receipt.deployment.state, "fenced")
    assert.deepEqual(stopped.decision.dependency, live)
    const after = await deployEdge(start.revision, 0, "--outcome")
    assert.deepEqual(visibility(start.revision).outcome, after)
    const next = approved("edge", start.revision, stable.evidence, {
      ...settings,
      test_service: { ...config, after },
    })
    await publish("edge", next, undefined, "binary")
    mode = ""
    for (const change of [
      (d) => delete d.dependency,
      (d) => (d.dependency.tasks[0].healthy = false),
      (d) => (d.dependency.configuration = hash("drift")),
      (d) => (d.dependency.traffic_revision = previous),
    ]) {
      observe = (d) => {
        change(d)
        return d
      }
      assert.match(await deployEdge(next.revision, 2), /Unverified serving/)
      assert.equal((await deployEdge(next.revision, 3, "--history")).receipt, null)
      assert.equal(visibility(next.revision).service, "pending")
    }
    observe = (op) => op
    const updated = await deployEdge(next.revision, 0, "--observe")
    assert.deepEqual(updated.receipt.deployment.request.dependency, dependency)
    assert.deepEqual(updated.receipt.deployment.dependency, live)
    assert.deepEqual(updated.decision.dependency, live)
    assert.deepEqual(edgePosts, [start.revision, next.revision])
    const file = journal(next.revision)
    const intact = readFileSync(file)
    try {
      const changed = JSON.parse(intact)
      changed.rollout.decision.dependency.tasks[1].id = "substitute"
      changed.checksum = hash(JSON.stringify(changed.rollout))
      writeFileSync(file, JSON.stringify(changed))
      assert.match(
        cli([...edgeArgs(next.revision), "--history"], 2).stderr,
        /Invalid service observation signature/,
      )
      assert.throws(audit, /Invalid service observation signature/)
    } finally {
      writeFileSync(file, intact)
    }
    const latest = await deployEdge(next.revision, 0, "--outcome")
    assert.equal(visibility(next.revision).service, "resolved")
    assert.deepEqual(visibility(next.revision).outcome, latest)
    const inspected = await deployEdge(next.revision, 0, "--current")
    assert.deepEqual(inspected.outcome, latest)
    assert.deepEqual(inspected.service, edge)
    assert.deepEqual(inspected.dependency, live)
    assert.equal(inspected.service_matches, true)
    assert.equal(inspected.dependency_matches, true)
    for (mode of ["unhealthy", "drift"]) {
      const drift = await deployEdge(next.revision, 1, "--current")
      assert.equal(drift.service_matches, true)
      assert.equal(drift.dependency_matches, false)
    }
    for (mode of ["single", "swapped"]) {
      assert.match(await deployEdge(next.revision, 2, "--current"), /joint service|dependency inspection/)
    }
    mode = ""
    assert.deepEqual(readFileSync(file), intact)
    const waiting = approved("edge", next.revision, evidence, {
      scratch,
      prerequisite,
      test_service: {
        ...config,
        previous: latest.revision,
        previous_manifest: latest.manifest,
        after: latest,
      },
    })
    await publish("edge", waiting, undefined, "binary")
    coordinated = { stopped, updated, waiting: waiting.revision }
  }
  async function exercise(prior, prerequisite, fault) {
    const policy = { scratch, prerequisite, test_service }
    for (const change of [
      { desired: 0 },
      { desired: 17 },
      { cluster: "../test" },
      { previous: "latest" },
      { previous_manifest: scratch.image.manifest },
      { configuration: "unknown" },
      { observer: "invalid" },
      { observer: pub(join(home, "service")) },
      { observer: pub(join(home, "reviewer-ana")) },
    ])
      approved(
        target,
        prior.revision,
        evidence,
        { ...policy, test_service: { ...test_service, ...change } },
        /infeasible/,
      )
    approved(target, prior.revision, evidence, { test_service }, /infeasible/)
    approved(
      target,
      prior.revision,
      evidence,
      { ...policy, test_service: { ...test_service, observer: undefined } },
      /pinned observer/,
    )
    assert.match(await run(prior.revision, 2), /reviewed test service/)
    const prepare = async (previous, service = test_service, source = image) => {
      const next = approved(target, previous, source.evidence, {
        ...policy,
        scratch: source.scratch,
        test_service: service,
      })
      const { publication } = await publish(target, next)
      assert.deepEqual(publication.transfer.missing, [])
      assert.deepEqual(publication.transfer.issued, [])
      return next.revision
    }
    const older = approved(target, prior.revision, stable.evidence, {
      scratch: stable.scratch,
      prerequisite,
    })
    const original = (await publish(target, older)).publication
    assert.equal(`sha256:${original.manifest}`, previous_manifest)
    const first = await prepare(older.revision)
    assert.match(await run(first, 2, "--observe"), /No recorded rollout/)
    assert.match(await run(first, 2, undefined, `${service}-other`), /DANUBE_TEST_SERVICE/)
    fault("gone")
    assert.match(await run(first, 2), /Missing prerequisite/)
    fault("corrupt")
    assert.match(await run(first, 2), /content mismatch/)
    fault("")
    mode = "redirect"
    assert.match(await run(first, 2), /Unavailable service/)
    mode = ""
    faultPhase = "baseline"
    for (faultProof of [
      "missing",
      "invalid",
      "duplicate",
      "replay",
      "key",
      "purpose",
      "service",
      "operation",
      "parent",
      "phase",
      "body",
    ]) {
      assert.match(await run(first, 2), /Invalid service observation signature/)
      assert.match(await run(first, 2, "--history"), /No recorded rollout/)
    }
    faultPhase = ""
    mode = "pause"
    assert.match(await run(first, 2), /validation superseded before rollout/)
    cli(["unpause", subject.registration, subject.activation])
    mode = "lost"
    live.traffic_revision = hash("different")
    assert.match(await run(first, 2), /baseline differs/)
    live = before()
    assert.deepEqual(posts, [])
    assert.match(await run(first, 2), /response unavailable/)
    const uncertain = history(first, 3)
    assert.match(await run(first, 2, "--current"), /No verified service outcome/)
    assert.match(cli([...args(first), "--outcome"], 2).stderr, /No verified service outcome/)
    assert.deepEqual(inventory(), [intent(uncertain)])
    assert.deepEqual(await run(first, 3), uncertain)
    trace.capture("uncertain-service")
    trace.rewrite(journal(first), null, /History divergence: service rollout/)
    const premature = await prepare(first)
    assert.match(await run(premature, 2), /Unresolved rollout/)
    assert.match(await run(first, 2), /current approved/)
    const op = ops.get(first)
    op.state = "succeeded"
    for (faultPhase of ["operation", "current"]) {
      for (faultProof of ["missing", "replay", "parent", "purpose"]) {
        assert.match(await run(first, 2, "--observe"), /Invalid service observation signature/)
        assert.deepEqual(history(first, 3), uncertain)
      }
    }
    faultPhase = ""
    for (const alter of [
      (d) => (d.request.operation = premature),
      (d) => (d.current.tasks[0].manifest = ""),
      (d) => (d.current.tasks[1].manifest = previous_manifest),
      (d) => (d.current.tasks[1].healthy = false),
      (d) => (d.current.tasks = []),
      (d) => (d.current.deployments = 2),
      (d) => (d.current.traffic_revision = previous),
    ]) {
      observe = (d) => {
        alter(d)
        return d
      }
      assert.match(await run(first, 2, "--observe"), /Unexpected service operation|Unverified serving/)
      assert.deepEqual(history(first, 3), uncertain)
    }
    observe = (op) => op
    // A cached operation result is insufficient after a service replacement.
    live = before()
    assert.match(await run(first, 2, "--observe"), /Current service differs/)
    assert.deepEqual(history(first, 3), uncertain)
    op.state = "rolled_back"
    assert.match(await run(first, 2, "--observe"), /Unverified serving/)
    live = before()
    op.current = live
    const rollback = await run(first, 1, "--observe")
    assert.deepEqual(rollback.receipt.deployment, op)
    assert.equal((await run(first, 1, "--current")).service_matches, true)
    assert.deepEqual(history(first, 1), rollback)
    assert.deepEqual(inventory(), [])
    assert.deepEqual(posts, [first])
    assert.match(await run(premature, 2), /New service review required/)
    const after = outcome(rollback)
    // Recompute both local digests after stripping the observer. The
    // original review revision must still pin the observer independently.
    const signed = readFileSync(journal(first))
    try {
      const { rollout } = JSON.parse(signed)
      delete rollout.decision.service.observer
      delete rollout.decision.preflight
      delete rollout.receipt.operation
      delete rollout.receipt.current
      writeFileSync(journal(first), JSON.stringify({ rollout, checksum: hash(JSON.stringify(rollout)) }))
      const pin = hash(`danube-rollout-v1:${JSON.stringify(rollout.decision)}`)
      const receipt = hash(`danube-serving-v1:${pin}:${JSON.stringify(rollout.receipt)}`)
      approved(
        target,
        premature,
        evidence,
        { ...policy, test_service: { ...test_service, after: { ...after, receipt } } },
        /Prior service policy differs/,
      )
      assert.throws(audit, /Rollout differs from reviewed publication/)
    } finally {
      writeFileSync(journal(first), signed)
    }
    for (const change of [
      { receipt: hash("other") },
      { state: "succeeded" },
      { operation: older.revision },
    ]) {
      approved(
        target,
        premature,
        evidence,
        { ...policy, test_service: { ...test_service, after: { ...after, ...change } } },
        /Prior service outcome differs|Missing prior service rollout/,
      )
    }
    const refused = await prepare(premature, { ...test_service, after })
    mode = "fence"
    assert.match(await run(refused, 2), /response unavailable/)
    const tombstone = ops.get(refused)
    ops.delete(refused)
    assert.match(await run(refused, 2, "--observe"), /Unavailable service/)
    ops.set(refused, { ...tombstone, deployment: hash("unexpected deployment") })
    assert.match(await run(refused, 2, "--observe"), /Unverified serving/)
    assert.deepEqual(inventory(), [intent(history(refused, 3))])
    ops.set(refused, tombstone)
    const fenced = await run(refused, 1, "--observe")
    assert.deepEqual(fenced.receipt.deployment, tombstone)
    assert.deepEqual(await run(refused, 1), fenced)
    assert.deepEqual(inventory(), [])
    const retired = outcome(fenced)
    assert.equal(retired.state, "fenced")
    assert.equal(retired.revision, previous)
    const second = await prepare(refused, { ...test_service, after: retired })
    mode = "kill"
    waiting = Promise.withResolvers()
    const child = spawn(bin, args(second), { ...opts, stdio: ["ignore", "ignore", "inherit"] })
    const exit = once(child, "exit")
    try {
      await Promise.race([waiting.promise, exit.then(() => assert.fail("Exited before service update"))])
      assert.match(await run(second, 2), /already owned/)
    } finally {
      child.kill("SIGKILL")
      await exit
    }
    mode = ""
    assert.equal(history(second, 3).receipt, null)
    ops.get(second).state = "succeeded"
    const done = await run(second, 0)
    assert.deepEqual(done.receipt.deployment, ops.get(second))
    assert.deepEqual(await run(second, 0, "--observe"), done)
    const snapshot = readFileSync(journal(second))
    const current = await run(second, 0, "--current")
    assert.equal(current.endpoint, service)
    assert.deepEqual(current.outcome, outcome(done))
    assert.deepEqual(current.service, live)
    assert.equal(current.service_matches, true)
    assert.equal(current.dependency_matches, undefined)
    assert.notEqual(current.proof.nonce, done.receipt.current.nonce)
    faultPhase = "inspection"
    for (faultProof of ["replay", "phase", "parent", "key", "body"]) {
      assert.match(await run(second, 2, "--current"), /Invalid service observation signature/)
    }
    faultPhase = ""
    live = structuredClone(live)
    live.tasks[0].id = "replacement"
    assert.equal((await run(second, 0, "--current")).service_matches, true)
    live.tasks[0].healthy = false
    assert.equal((await run(second, 1, "--current")).service_matches, false)
    live.tasks[0].id = "two"
    assert.match(await run(second, 2, "--current"), /Invalid service inspection/)
    live = before()
    assert.equal((await run(second, 1, "--current")).service_matches, false)
    live = ops.get(second).current
    assert.deepEqual(readFileSync(journal(second)), snapshot)
    assert.deepEqual(posts, [first, refused, second])
    trace.capture("confirmed-service")
    const rehash = (value) => (value.checksum = hash(JSON.stringify(value.rollout)))
    const earlier = readFileSync(journal(first))
    try {
      // Even a structurally valid serving sample cannot replace the one
      // covered by the next ballot, including without an external pin.
      const substitute = JSON.parse(earlier)
      substitute.rollout.receipt.deployment.current.tasks[0].id = "replacement"
      rehash(substitute)
      writeFileSync(journal(first), JSON.stringify(substitute))
      assert.throws(
        () => audit("--delivery"),
        /Prior service outcome differs|Invalid service observation signature/,
      )
      assert.match(cli([...args(refused), "--outcome"], 2).stderr, /Prior service outcome differs/)
      const changed = JSON.parse(earlier)
      changed.rollout.receipt = null
      rehash(changed)
      writeFileSync(journal(first), JSON.stringify(changed))
      assert.throws(() => audit("--delivery"), /Prior service outcome differs|Overlapping service rollouts/)
      assert.match(cli([...args(refused), "--history"], 2).stderr, /Prior service outcome differs/)
    } finally {
      writeFileSync(journal(first), earlier)
    }
    trace.rewrite(
      journal(second),
      (value) => {
        value.rollout.receipt = null
        rehash(value)
      },
      /History divergence: service rollout/,
    )
    const intact = readFileSync(journal(second))
    try {
      for (const corrupt of [
        (r) => (r.decision.baseline.tasks[0].id = "substitute"),
        (r) => (r.receipt.operation.nonce = hash("unused")),
        (r) => (r.receipt.current.signature = r.decision.preflight.signature),
        (r) => (r.receipt.deployment.current.tasks[0].id = "substitute"),
      ]) {
        const invalid = JSON.parse(intact)
        corrupt(invalid.rollout)
        rehash(invalid)
        writeFileSync(journal(second), JSON.stringify(invalid))
        assert.match(cli([...args(second), "--outcome"], 2).stderr, /Invalid service observation signature/)
        assert.throws(audit, /Invalid service observation signature/)
      }
      const changed = JSON.parse(intact)
      changed.rollout.receipt.deployment.current.tasks[0].serving = false
      rehash(changed)
      writeFileSync(journal(second), JSON.stringify(changed))
      assert.match(cli([...args(second), "--history"], 2).stderr, /Invalid rollout history/)
      assert.throws(audit, /Invalid rollout history/)
    } finally {
      writeFileSync(journal(second), intact)
    }
    // A separate vote authorizes the previously tested bytes. No external
    // reset, new build, registry upload or reuse of the first approval.
    baseline = structuredClone(live)
    destination = previous_manifest
    const recovery = {
      ...test_service,
      previous: baseline.revision,
      previous_manifest: scratch.image.manifest,
      after: outcome(done),
    }
    approved(
      target,
      second,
      evidence,
      { ...policy, test_service: { ...test_service, after } },
      /New service review required/,
    )
    const third = await prepare(second, recovery, stable)
    await coordinate(done)
    assert.deepEqual(posts, [first, refused, second])
    const outstanding = await run(third, 3)
    assert.match(await deployEdge(coordinated.waiting, 2), /Unresolved rollout/)
    assert.equal(edgePosts.length, 2)
    // Both ballots were open at the same time. Local checksums alone
    // cannot make the upstream replacement precede the dependent issue.
    const journalBytes = readFileSync(journal(third))
    try {
      const changed = JSON.parse(journalBytes)
      changed.rollout.decision.issued = outstanding.decision.publication.transfer.at
      rehash(changed)
      writeFileSync(journal(third), JSON.stringify(changed))
      assert.throws(audit, /Service dependency superseded before issue/)
    } finally {
      writeFileSync(journal(third), journalBytes)
    }
    pending = { first, refused, second, third, rollback, fenced, done, outstanding }
    assert.equal(outstanding.decision.publication.candidate, original.candidate)
    assert.equal(outstanding.decision.publication.manifest, original.manifest)
    assert.deepEqual(posts, [first, refused, second, third])
    audit()
  }
  async function restored() {
    const { first, refused, second, third, rollback, fenced, done, outstanding } = pending
    assert.deepEqual(history(first, 1), rollback)
    assert.deepEqual(history(refused, 1), fenced)
    assert.deepEqual(history(second, 0), done)
    assert.deepEqual(history(third, 3), outstanding)
    assert.deepEqual(inventory(), [intent(outstanding)])
    assert.match(await run(third, 2), /current approved/)
    ops.get(third).state = "succeeded"
    const recovered = await run(third, 0, "--observe")
    assert.deepEqual(recovered.decision, outstanding.decision)
    assert.deepEqual(recovered.receipt.deployment, ops.get(third))
    assert.equal(outcome(recovered).manifest, previous_manifest)
    assert.equal((await run(third, 0, "--current")).service_matches, true)
    assert.equal((await run(second, 1, "--current")).service_matches, false)
    const drift = await deployEdge(coordinated.updated.decision.publication.revision, 1, "--current")
    assert.equal(drift.service_matches, true)
    assert.equal(drift.dependency_matches, false)
    for (const [result, code] of [
      [coordinated.stopped, 1],
      [coordinated.updated, 0],
    ]) {
      const id = result.decision.publication.revision
      assert.deepEqual(JSON.parse(cli([...edgeArgs(id), "--history"], code).stdout), result)
    }
    assert.equal(edgePosts.length, 2)
    console.log(
      JSON.stringify({
        exercise: "service-dependency",
        upstream: second,
        fenced: edgePosts[0],
        succeeded: edgePosts[1],
        blocked: coordinated.waiting,
      }),
    )
    assert.deepEqual(inventory(), [])
    assert.deepEqual(posts, [first, refused, second, third])
    audit()
    console.log(
      "Passed: signed service observations, live service and dependency drift, permanent no-effect fence, lost response, verified rollback, interrupted rollout, traffic, fresh recovery ballot, earlier bytes and single issue",
    )
  }
  return {
    exercise,
    restored,
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}
