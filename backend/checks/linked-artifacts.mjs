import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createConnection, createServer } from "node:net"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { largeProduct } from "./large-product.mjs"
import { linkedShardRetry } from "./shard-retry.mjs"

if (import.meta.main) {
  for (const mode of ["--artifacts", "--large-artifacts", "--bulk-artifacts"]) {
    execFileSync(process.execPath, [join(import.meta.dirname, "linked.mjs"), mode], { stdio: "inherit" })
  }
}

// Interpose only on the private driver socket. Let the actual worker and
// forced command finish before closing the driver end without the answer.
async function relayTurn({ dir, bin, cwd, driver, inventory }, operation, bytes, interrupt) {
  const count = bytes / 1048576
  const tail = count - 1
  const remaining = (start) => Array.from({ length: count - start }, (_, i) => i + start)
  const path = join(dir, "link.sock")
  const real = join(dir, "real.sock")
  renameSync(path, real)
  let dropped = 0
  const indexes = []
  const uploaded = []
  let offer, staged, receipt
  let request
  let manifests = 0
  let supervisor
  const relay = createServer((client) => {
    const worker = createConnection(real)
    let discard = false
    let block, manifest, input
    createInterface({ input: client }).on("line", (line) => {
      const frame = JSON.parse(line)
      const { op } = frame
      if (inventory) inventory(operation, op)
      if (op.OfferInputs) {
        assert.ok(line.length < 1048576)
        offer = frame
        input = true
      }
      if (op.InputBlock) {
        const { index, content } = op.InputBlock
        assert.ok(line.length < 1400000)
        assert.equal(Buffer.from(content, "base64").length, 1048576)
        uploaded.push(index)
        if (operation === "upload" && index === 3) {
          request = frame
          discard = true
        }
        if (
          (operation === "upload-kill" && index === tail) ||
          (["block-import", "rewrite-import"].includes(operation) && index === 3)
        )
          input = true
      }
      if (op.PrepareInputs && operation === "rewrite-checkpoint") interrupt()
      if (op.PrepareInputs && operation === "prepare") discard = true
      if (operation === "prepare" && op.Prepare?.products?.length) {
        assert.ok(line.length > bytes)
        discard = true
      }
      if (operation === "result" && bytes <= 1048576 && op.Witness) discard = true
      if (op.WitnessParts) manifest = true
      if (op.ResultBlock) {
        request = frame
        block = op.ResultBlock.index
        indexes.push(block)
        if (operation === "result" && block === 5) discard = true
      }
      worker.write(line + "\n")
    })
    createInterface({ input: worker }).on("line", (line) => {
      if (input) {
        const { answer } = JSON.parse(line)
        if (answer === "Ok" && operation === "upload-kill") {
          supervisor.kill("SIGKILL")
          return client.end()
        }
        if (answer === "Ok" && ["block-import", "rewrite-import"].includes(operation)) interrupt()
        else if (answer.Prepared) receipt = answer.Prepared[0]
        else staged = answer.InputProgress.next
      }
      if (manifest) {
        const reply = JSON.parse(line)
        const { report, content, blocks } = reply.answer.Completed
        assert.equal(report.artifact.bytes, bytes)
        assert.equal(content, "")
        assert.equal(blocks.length, count)
        assert.ok(line.length < 1048576)
        manifests++
        if (operation === "substitute") {
          blocks[tail] = createHash("sha256").update(Buffer.alloc(1048576)).digest("hex")
          return client.write(JSON.stringify(reply) + "\n")
        }
      }
      if (block !== undefined) {
        const response = JSON.parse(line)
        const content = response.answer.Block[0]
        assert.equal(Buffer.from(content, "base64").length, 1048576)
        assert.ok(line.length < 1400000)
        if (operation === "substitute") {
          response.answer.Block[0] = Buffer.alloc(1048576).toString("base64")
          return client.write(JSON.stringify(response) + "\n")
        }
        if (operation === "corrupt") {
          response.answer.Block[0] = "B" + content.slice(1)
          return client.write(JSON.stringify(response) + "\n")
        }
        if (operation === "kill" && block === tail) {
          supervisor.kill("SIGKILL")
          return client.end()
        }
        if (operation === "rewrite-result" && block === tail) interrupt()
      }
      if (!discard) return client.write(line + "\n")
      const { answer } = JSON.parse(line)
      if (operation === "prepare") assert.ok(answer.Prepared)
      else if (operation === "upload") assert.equal(answer, "Ok")
      else if (block !== undefined) assert.equal(block, 5)
      else {
        assert.ok(answer.Completed)
        assert.ok(line.length > bytes + 1048576)
      }
      dropped++
      client.end()
    })
    worker.on("end", () => client.end())
    client.on("close", () => worker.destroy())
  })
  try {
    relay.listen(path)
    await once(relay, "listening")
    supervisor = spawn(bin, ["supervise", "--once"], { cwd, env: driver, timeout: 30000 })
    let log = ""
    supervisor.stderr.on("data", (chunk) => (log += chunk))
    const [exit, signal] = await once(supervisor, "close")
    if (operation === "rewrite-import") {
      assert.equal(exit, 2, log)
      assert.match(log, /Worker input changed after offer/)
      assert.deepEqual(uploaded, [0, 1, 2, 3])
      return
    }
    if (operation === "rewrite-checkpoint") {
      assert.equal(exit, 2, log)
      assert.match(log, /refused operation/)
      assert.equal(staged, count)
      assert.deepEqual(uploaded, [])
      return
    }
    if (operation === "block-import") {
      assert.equal(exit, 2, log)
      assert.match(log, /Artifact input transfer unavailable/)
      assert.deepEqual(uploaded, [0, 1, 2, 3])
      return
    }
    if (operation === "upload") {
      assert.equal(exit, 2, log)
      assert.match(log, /link interrupted/)
      assert.equal(staged, 0)
      assert.deepEqual(uploaded, [0, 1, 2, 3])
      assert.equal(dropped, 1)
      return { offer, request }
    }
    if (operation === "upload-kill") {
      assert.equal(signal, "SIGKILL", log)
      assert.equal(staged, 4)
      assert.deepEqual(uploaded, remaining(4))
      return
    }
    if (operation === "recover-prepared") {
      assert.equal(exit, 0, log)
      assert.deepEqual(uploaded, [])
      assert.match(receipt, /^[0-9a-f]{64}$/)
      return receipt
    }
    if (bytes > 1048576 && operation === "prepare") {
      assert.equal(staged, count, log)
      assert.deepEqual(uploaded, [])
    } else if (bytes > 1048576) assert.equal(manifests, 1, log)
    if (operation === "resume") {
      assert.equal(exit, 0, log)
      assert.deepEqual(indexes, [tail])
      return
    }
    if (operation === "kill") {
      assert.equal(signal, "SIGKILL", log)
      assert.deepEqual(indexes, remaining(5))
      return
    }
    assert.equal(exit, 2, log)
    if (operation === "rewrite-result") {
      assert.match(log, /transfer checkpoint changed/)
      assert.deepEqual(indexes, [tail])
      return
    }
    if (operation === "substitute") {
      assert.match(log, /Worker artifact mismatch/)
      assert.deepEqual(indexes, [tail])
      return
    }
    if (operation === "corrupt") {
      assert.match(log, /result block changed/)
      assert.deepEqual(indexes, [5])
      return
    }
    assert.match(log, /link interrupted/)
    if (operation === "result" && bytes > 1048576) assert.deepEqual(indexes, [0, 1, 2, 3, 4, 5])
    assert.equal(dropped, 1)
    return request
  } finally {
    await new Promise((resolve) => relay.close(resolve))
    renameSync(real, path)
  }
}

export async function linkedArtifacts({
  large,
  bulk,
  home,
  state,
  cwd,
  dir,
  bin,
  driver,
  cli,
  generation,
  pin,
  image,
  controller,
  verifier,
  admin,
  remember,
  reconnect,
}) {
  const json = (...args) => JSON.parse(cli(args))
  const budget = bulk ? "bulk_build" : large ? "large_build" : "build_artifacts"
  const mib = bulk ? 32 : large ? 8 : 1
  const invite = json("workers", "invite", generation, "0", pin, image)
  assert.equal(invite.history[0].change.invitation.target.link_budget, budget)
  const approved = json("workers", "allow", generation, "1", pin, image)
  assert.equal(approved.allowed[0].link_budget, budget)
  assert.match(approved.allowed[0].signature, /BEGIN SSH SIGNATURE/)
  const { data, digest, useImport } = largeProduct(cwd, true, mib * 1048576)
  const artifact = { digest, bytes: data.length }
  let inventory
  const turn = (operation, interrupt) =>
    relayTurn({ dir, bin, cwd, driver, inventory }, operation, data.length, interrupt)
  const parts = () =>
    readdirSync(dir)
      .filter((name) => name.startsWith("result-"))
      .sort()
  const workerDir = join(home, "worker")
  const inputs = () =>
    readdirSync(workerDir)
      .filter((name) => name.startsWith("input-"))
      .sort()
  const rawReply = (frame) =>
    execFileSync(bin, ["link-call", dir, pin], {
      input: JSON.stringify(frame),
      env: driver,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 15000,
      maxBuffer: 12582912,
    })
  const refused = (frame) => assert.equal(rawReply(frame), "refused")
  const partialUpload = async (run) => {
    const sent = await turn("upload")
    const current = json("status", run)
    assert.equal(current.revision, 2)
    assert.equal(current.jobs[0].attempt, sent.offer.op.OfferInputs[0].assignment.attempt)
    assert.equal(json("workers", "budget", pin).free, 0)
    assert.deepEqual(admin("status").held ?? [], [])
    assert.deepEqual(inputs(), [
      "input-0.part",
      "input-1.part",
      "input-2.part",
      "input-3.part",
      "input-owner",
    ])
    assert.deepEqual(readFileSync(join(workerDir, "input-0.part")), data.subarray(0, 1048576))
    return sent
  }
  const check = async (name, loss, ...args) => {
    const { run } = json("check", "--pipeline", name, "--enqueue", ...args)
    remember(run)
    let prior
    if (loss) {
      if (large && loss === "prepare") {
        const { request } = await partialUpload(run)
        const block = request.op.InputBlock
        const sendBlock = (patch) =>
          refused({ ...request, op: { InputBlock: { ...block, index: 4, ...patch } } })
        refused(request)
        refused({ ...request, op: { PrepareInputs: { transfer: block.transfer } } })
        sendBlock({ transfer: "f".repeat(64) })
        sendBlock({ index: 5 })
        sendBlock({ content: "B" + block.content.slice(1) })
        await reconnect()
        sendBlock({})
        const path = join(workerDir, "input-0.part")
        const alias = join(home, "linked-input")
        linkSync(path, alias)
        assert.match(cli(["supervise", "--once"], 2), /refused operation/)
        rmSync(alias)
        writeFileSync(path, Buffer.alloc(1048576))
        assert.match(cli(["supervise", "--once"], 2), /refused operation/)
        writeFileSync(path, data.subarray(0, 1048576))
        await turn("upload-kill")
        assert.equal(inputs().length, mib + 1)
        assert.deepEqual(admin("status").held ?? [], [])
        assert.equal(json("status", run).revision, 2)
        await reconnect()
        // The worker has confirmed the whole prefix in its offer reply.
        // It must still read and authenticate the last block before it
        // acquires a local slot or creates an attempt.
        const last = join(workerDir, `input-${mib - 1}.part`)
        try {
          await turn("rewrite-checkpoint", () => writeFileSync(last, Buffer.alloc(1048576)))
          assert.deepEqual(admin("status").held ?? [], [])
          assert.equal(json("status", run).revision, 2)
        } finally {
          writeFileSync(last, data.subarray(-1048576))
        }
        await reconnect()
      }
      const request = await turn(loss)
      const interrupted = json("status", run)
      assert.equal(interrupted.revision, loss === "result" ? 3 : 2)
      prior = admin("attempt", interrupted.jobs[0].attempt)
      assert.equal(prior.phase, loss === "result" ? "start_issued" : "prepared")
      assert.equal(json("workers", "budget", pin).free, 0)
      if (loss === "result") assert.ok(!existsSync(join(state, "objects/artifacts", digest)))
      if (request) {
        const changed = structuredClone(request)
        changed.op.ResultBlock.transfer = "f".repeat(64)
        refused(changed)
        refused({ ...request, op: { ResultBlock: { ...request.op.ResultBlock, index: mib } } })
        const sandbox = join(process.env.DANUBE_NATIVE_DIR, "attempts", prior.bound.container)
        const product = join(sandbox, digest)
        const record = readFileSync(join(sandbox, "result"))
        assert.ok(record.length < 1048576)
        assert.deepEqual(JSON.parse(record).record.product, artifact)
        assert.deepEqual(readFileSync(product), data)
        // After the signed observation a block request must recheck the
        // host's actual bytes before disclosing the requested interval.
        const edited = Buffer.from(data)
        edited[request.op.ResultBlock.index * 1048576] ^= 1
        writeFileSync(product, edited)
        try {
          refused(request)
        } finally {
          writeFileSync(product, data)
        }
        const alias = join(home, "linked-product")
        linkSync(product, alias)
        try {
          refused(request)
        } finally {
          rmSync(alias)
        }
        const block = JSON.parse(rawReply(request)).answer.Block[0]
        assert.deepEqual(Buffer.from(block, "base64"), data.subarray(5 * 1048576, 6 * 1048576))
        const q = { bound: prior.bound, job: "build", exporting: true, testing: null, service: "" }
        if (bulk) {
          assert.throws(() => rawReply({ ...request, op: { Witness: { 0: q } } }), {
            status: 2,
            stderr: /Bulk build products require block collection/,
          })
        } else {
          // A pre-segmentation driver can still collect an 8 MiB launch.
          // A pre-upgrade exit with inline bytes must also survive recovery.
          const observe = (op) => JSON.parse(rawReply({ ...request, op })).answer.Completed
          const full = observe({ Witness: { 0: q } })
          assert.deepEqual(Buffer.from(full.content, "base64"), data)
          assert.deepEqual(full.report.artifact, artifact)
          assert.equal(full.blocks, undefined)
          const old = JSON.parse(record).record
          delete old.product
          assert.ok(old.stdout.startsWith(`${digest}\n\n`))
          old.stdout = `${digest}\n${full.content}\n${old.stdout.slice(66)}`
          const sha = (v) => createHash("sha256").update(v).digest("hex")
          const launch = sha(readFileSync(join(sandbox, "launch")))
          const legacy = { record: old, digest: sha(`${launch}:${JSON.stringify(old)}`) }
          const exit = join(sandbox, "result")
          try {
            writeFileSync(exit, JSON.stringify(legacy))
            rmSync(product)
            const previous = observe({ WitnessParts: { 0: q } })
            assert.deepEqual(previous.report, full.report)
            assert.equal(previous.blocks.length, 8)
            assert.equal(previous.content, "")
            assert.equal(JSON.parse(rawReply(request)).answer.Block[0], block)
          } finally {
            writeFileSync(product, data)
            writeFileSync(exit, record)
          }
        }
        console.log(
          JSON.stringify({ exercise: "linked-product", run, bytes: data.length, exit: record.length }),
        )
      }
      await reconnect()
      if (request) refused(request)
    }
    if (large && loss === "result") {
      const sandbox = join(process.env.DANUBE_NATIVE_DIR, "attempts", prior.bound.container)
      const product = join(sandbox, digest)
      // Reconnect must recheck the whole product, including the saved
      // prefix, before serving a new manifest or permitting retirement.
      const edited = Buffer.from(data)
      edited[0] ^= 1
      writeFileSync(product, edited)
      try {
        assert.match(cli(["supervise", "--once"], 2), /refused operation/)
        assert.equal(json("status", run).revision, 3)
        assert.equal(json("workers", "budget", pin).free, 0)
      } finally {
        writeFileSync(product, data)
      }
      assert.equal(parts().length, 5)
      const path = join(dir, parts()[0])
      const original = readFileSync(path)
      assert.deepEqual(original, data.subarray(0, 1048576))
      const alias = join(home, "extra-link")
      linkSync(path, alias)
      assert.match(cli(["supervise", "--once"], 2), /Unsafe worker transfer checkpoint/)
      rmSync(alias)
      writeFileSync(path, Buffer.alloc(1048576))
      assert.match(cli(["supervise", "--once"], 2), /checkpoint changed/)
      writeFileSync(path, original)
      await turn("corrupt")
      assert.equal(parts().length, 5)
      await turn("kill")
      assert.equal(parts().length, mib - 1)
      assert.equal(json("status", run).revision, 3)
      assert.equal(json("workers", "budget", pin).free, 0)
      assert.ok(!existsSync(join(state, "objects/artifacts", digest)))
      await reconnect()
      await turn("substitute")
      assert.equal(json("status", run).revision, 3)
      assert.ok(!existsSync(join(state, "objects/artifacts", digest)))
      // The collector has consumed the entire saved prefix before it
      // requests the tail. Assembly must verify those same bytes again.
      const staging = join(state, "locks", `result-${prior.bound.attempt}`)
      const dest = join(state, "objects/artifacts", digest)
      try {
        await turn("rewrite-result", () => writeFileSync(path, Buffer.alloc(1048576)))
        assert.ok(!existsSync(staging))
        assert.ok(!existsSync(dest))
      } finally {
        writeFileSync(path, original)
      }
      writeFileSync(alias, "unrelated")
      linkSync(alias, staging)
      try {
        assert.match(cli(["supervise", "--once"], 2), /Unsafe worker transfer checkpoint/)
        assert.equal(readFileSync(staging, "utf8"), "unrelated")
      } finally {
        rmSync(staging)
        rmSync(alias)
      }
      writeFileSync(dest, "damaged")
      try {
        assert.match(cli(["supervise", "--once"], 2), /Stored worker result mismatch/)
        assert.equal(readFileSync(dest, "utf8"), "damaged")
      } finally {
        rmSync(dest)
      }
      assert.equal(json("status", run).revision, 3)
      assert.equal(json("workers", "budget", pin).free, 0)
      assert.equal(parts().length, mib - 1)
      writeFileSync(staging, "interrupted assembly")
      await turn("resume")
      assert.ok(!existsSync(staging))
      assert.ok(!existsSync(sandbox))
      assert.deepEqual(parts(), [])
      console.log(
        JSON.stringify({
          exercise: "linked-result-resume",
          run,
          saved: data.length - 1048576,
          repeated: 1048576,
        }),
      )
    } else if (large && loss === "prepare") {
      assert.deepEqual(inputs(), [])
      assert.equal(await turn("recover-prepared"), prior.bound.container)
      console.log(JSON.stringify({ exercise: "linked-input-resume", run, saved: data.length, repeated: 0 }))
    } else cli(["supervise", "--once"])
    const status = json("status", run)
    assert.equal(status.conclusion, "succeeded", JSON.stringify(status))
    if (prior) {
      assert.equal(status.jobs[0].attempt, prior.bound.attempt)
      assert.deepEqual(admin("attempt", prior.bound.attempt).bound, prior.bound)
    }
    for (const job of status.jobs) assert.equal(admin("attempt", job.attempt).phase, "retired")
    assert.equal(json("workers", "budget", pin).free, 1)
    return { run, jobs: status.jobs }
  }
  const phases = []
  if (large) {
    const old = await check(
      "package",
      undefined,
      "--input",
      "tools/pack.sh",
      "--input",
      "src/message.txt",
      "--input",
      "tests/expected.txt",
    )
    const retired = old.jobs[0].artifact.digest
    const preview = ["prune-artifact", retired]
    assert.equal(json(...preview).live, 1)
    inventory = (operation, op) => {
      if (operation === "result" && op.Watch && !phases.length) {
        assert.match(cli(preview, 2), /Cannot prune/)
        phases.push("lease")
      }
      if (operation === "result" && op.ResultBlock?.index === 2) {
        assert.equal(parts().length, 2)
        const held = json("workers", "budget", pin).held
        assert.equal(held.length, 1)
        const journal = join(state, "locks", `cleanup-${held[0].attempt}`)
        const raw = readFileSync(journal, "utf8")
        try {
          writeFileSync(journal, raw.replace(pin, "0".repeat(64)))
          assert.match(cli(preview, 2), /Cannot prune/)
        } finally {
          writeFileSync(journal, raw)
        }
        assert.equal(json("expire-artifact", old.run, "pack", retired, "0", "cleanup").expired, true)
        const plan = json(...preview)
        assert.equal(plan.live, 0)
        assert.equal(json(...preview, "--expect", plan.generation).present, false)
        assert.ok(!existsSync(join(state, "objects/artifacts", retired)))
        assert.deepEqual(json("workers", "budget", pin).held, held)
        phases.push("collect")
      }
      if (operation === "resume" && op.ResultBlock) {
        assert.match(cli(preview, 2), /Cannot prune/)
        phases.push("recover")
      }
    }
  }
  const producer = await check("large", "result")
  if (large) {
    assert.deepEqual(phases, ["lease", "collect", "recover"])
    console.log(JSON.stringify({ exercise: "linked-inventory", run: producer.run, phases }))
    inventory = undefined
  }
  const [build, verify] = producer.jobs
  assert.deepEqual(build.artifact, artifact)
  assert.equal(cli(["logs", build.attempt, "--tail", "1"]), "\x02".repeat(63))
  const stdout = ("\x03".repeat(63) + "\n").repeat(1024)
  const stderr = ("\x02".repeat(63) + "\n").repeat(1056)
  assert.equal(cli(["logs", build.attempt]), (stdout + stderr).trimEnd())
  const object = join(state, "objects/artifacts", digest)
  assert.deepEqual(readFileSync(object), data)
  useImport()
  const source = ["--import", "source", producer.run, "build", digest]
  const other = await check("large", "prepare", ...source)
  if (large) {
    const changed = json("check", "--pipeline", "large", "--enqueue", ...source).run
    remember(changed)
    const edited = Buffer.from(data)
    edited[4 * 1048576] = 123
    try {
      await turn("rewrite-import", () => writeFileSync(object, edited))
      assert.equal(inputs().length, 5)
      assert.deepEqual(admin("status").held ?? [], [])
    } finally {
      writeFileSync(object, data)
    }
    assert.equal(json("status", changed).revision, 2)
    assert.equal(json("workers", "budget", pin).free, 0)
    cli(["supervise", "--once"])
    assert.equal(json("status", changed).conclusion, "succeeded")
    assert.deepEqual(inputs(), [])
    console.log(
      JSON.stringify({ exercise: "linked-input-recheck", run: changed, withheld: data.length - 4194304 }),
    )
    const cancelled = json("check", "--pipeline", "large", "--enqueue", ...source).run
    remember(cancelled)
    const saved = join(home, "held-import")
    try {
      await turn("block-import", () => renameSync(object, saved))
      assert.equal(inputs().length, 5)
      assert.match(cli(["supervise", "--once"], 2), /imports unavailable/)
      assert.deepEqual(inputs(), [])
      assert.equal(json("status", cancelled).revision, 2)
      assert.equal(json("workers", "budget", pin).free, 0)
    } finally {
      if (existsSync(saved)) renameSync(saved, object)
    }
    const { offer, request } = await partialUpload(cancelled)
    const attempt = json("status", cancelled).jobs[0].attempt
    const worker = admin("status")
    const drained = admin("drain", worker.id, String(worker.revision))
    assert.deepEqual(inputs(), [])
    refused(offer)
    refused(request)
    admin("enable", worker.id, String(drained.revision))
    refused({ ...request, op: { InputBlock: { ...request.op.InputBlock, index: 4 } } })
    await partialUpload(cancelled)
    cli(["cancel", cancelled])
    assert.equal(json("workers", "budget", pin).free, 0)
    cli(["supervise", "--once"])
    assert.equal(admin("attempt", attempt).phase, "closed")
    assert.equal(json("workers", "budget", pin).free, 1)
    assert.deepEqual(inputs(), [])
    refused(offer)
    refused(request)
    assert.deepEqual(inputs(), [])
  }
  // The graph contains one import. The two mounts each consume a full
  // transfer allowance, so the driver must refuse before assigning a slot.
  useImport(true)
  const blocked = json("check", "--pipeline", "large", "--enqueue", ...source).run
  remember(blocked)
  assert.match(cli(["supervise", "--once"], 2), new RegExp(`inputs exceed ${mib} MiB per job`))
  assert.equal(json("status", blocked).revision, 1)
  assert.equal(json("workers", "budget", pin).free, 1)
  assert.deepEqual(admin("status").held ?? [], [])
  cli(["cancel", blocked])
  // Reconcile the supervisor's interrupted turn before unrelated work.
  cli(["supervise", "--once"])
  assert.equal(json("status", blocked).state, "finished")
  if (large) {
    // Two individually inline products cross the block boundary together.
    const pair = largeProduct(cwd, false, 524289)
    const first = await check("large")
    pair.useImport(true)
    await check("large", undefined, "--import", "source", first.run, "build", pair.digest)
    assert.deepEqual(inputs(), [])
  }
  copyFileSync(join(import.meta.dirname, "file-set.blood"), join(cwd, "danube/pipelines/sets.blood"))
  const files = await check("sets")
  assert.ok(files.jobs[0].artifact.bytes > 65536)
  const treeBytes = large ? 1048577 : 65536
  writeFileSync(
    join(cwd, "danube/pipelines/tree.blood"),
    readFileSync(join(import.meta.dirname, "tree-set.blood"), "utf8").replaceAll(
      "65535",
      String(treeBytes - 1),
    ),
  )
  const directory = await check("tree")
  const leaves = json("artifact", directory.run, "pack", "--list")
  assert.deepEqual(
    leaves.map(({ kind }) => kind),
    ["executable", "file", "file", "file", "directory"],
  )
  assert.equal(leaves[2].name, "data/pkg/app.bin")
  assert.equal(leaves[2].bytes, treeBytes)
  if (large) assert.ok(leaves[2].offset < 1048576 && leaves[2].offset + leaves[2].bytes > 1048576)
  if (!large) linkedShardRetry({ home, state, cwd, cli, source, admin, remember })
  json("workers", "withdraw", generation, "2", pin)
  const offline = (dir, ...args) =>
    execFileSync(controller, args, {
      cwd: dir,
      env: verifier,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 15000,
    }).trim()
  const audit = () => offline(state, "audit")
  audit()
  const db = new DatabaseSync(join(state, "danube.db"))
  try {
    const command = (key) =>
      db.prepare("SELECT command FROM transitions WHERE request_key=?").get(key).command
    const report = JSON.parse(command(`result-${build.attempt}`)).result
    const timing = json("timings", producer.run)
    assert.equal(timing.terminal, true)
    assert.equal(timing.jobs[0].steps.find((s) => s.phase === "bound").attempt, build.attempt)
    assert.match(report.signature, /BEGIN SSH SIGNATURE/)
    assert.deepEqual(report.artifact, artifact)
    assert.equal(report.stdout, "")
    assert.equal(report.stderr, stderr.slice(0, 2048))
    const sealed = `danube-stdout-v1 ${producer.run} build ${build.attempt}\n${stdout}`
    assert.equal(readFileSync(join(state, "objects", report.stdout_log), "utf8"), sealed)
    assert.equal(
      readFileSync(join(state, "objects", report.stderr_log), "utf8"),
      `danube-stderr-v1 ${producer.run} build ${build.attempt}\n${stderr}`,
    )
    // Replace both local pointers and supply well-formed bytes. The
    // worker's original result signature must still reject the edit.
    const altered = sealed.slice(0, -2) + "x\n"
    const pointer = createHash("sha256").update(altered).digest("hex")
    writeFileSync(join(state, "objects", pointer), altered)
    const key = `result-${build.attempt}`
    const original = command(key)
    const { graph } = db.prepare("SELECT graph FROM runs WHERE id=?").get(producer.run)
    const setPointer = (value) => {
      db.prepare("UPDATE transitions SET command=? WHERE request_key=?").run(
        original.replace(report.stdout_log, value),
        key,
      )
      db.prepare("UPDATE runs SET graph=? WHERE id=?").run(
        graph.replace(report.stdout_log, value),
        producer.run,
      )
    }
    setPointer(pointer)
    try {
      assert.throws(audit)
      cli(["candidate", "create", ...source, "--plan"], 2)
      cli(["artifact", producer.run, "build", "--out", "altered.bin"], 2)
      assert.ok(!existsSync(join(cwd, "altered.bin")))
      cli(["timings", producer.run], 2)
      cli(["timings", producer.run, "--estimates"], 2)
      cli(["logs", build.attempt], 2)
      cli(["logs", build.attempt, "--tail", "1"], 2)
      cli(["logs", "--page", producer.run, "build", build.attempt], 2)
      cli(["logs", "--search", producer.run, "x", "--job", "build"], 2)
    } finally {
      setPointer(report.stdout_log)
    }
    assert.equal(json("candidate", "create", ...source, "--plan").components[0].attempt, build.attempt)
    assert.equal(cli(["logs", build.attempt]), (stdout + stderr).trimEnd())
    assert.deepEqual(json("timings", producer.run), timing)
    assert.equal(
      json("logs", "--page", producer.run, "build", build.attempt).records.at(-1).id,
      "stderr-1056",
    )
    assert.deepEqual(json("logs", "--search", producer.run, "x", "--job", "build").hits, [])
    audit()
    for (const [job, input] of [
      [verify, { kind: "product", job: "build", slot: "data", artifact }],
      [other.jobs[0], { kind: "import", alias: "source", artifact }],
    ]) {
      const key = `bind-${job.attempt}`
      const raw = command(key)
      const { proof } = JSON.parse(raw)
      assert.match(proof.signature, /BEGIN SSH SIGNATURE/)
      assert.deepEqual(proof.inputs[1], input)
      assert.ok(raw.length < 32768)
      const change = db.prepare("UPDATE transitions SET command=? WHERE request_key=?")
      change.run(raw.replace(digest, "d".repeat(64)), key)
      assert.throws(audit)
      change.run(raw, key)
      audit()
    }
  } finally {
    db.close()
  }
  writeFileSync(object, data.subarray(1))
  assert.throws(audit)
  writeFileSync(object, data)
  const archive = join(home, "archive")
  const saved = offline(state, "backup", archive)
  const restored = join(home, "restored")
  mkdirSync(restored, { mode: 0o700 })
  offline(restored, "restore", archive, saved)
  offline(restored, "audit")
  assert.equal(
    cli(["logs", build.attempt], 0, { ...driver, DANUBE_STATE: restored }),
    (stdout + stderr).trimEnd(),
  )
  assert.deepEqual(readFileSync(join(restored, "objects/artifacts", digest)), data)
  console.log(
    JSON.stringify({
      exercise: "linked-artifacts",
      budget,
      run: producer.run,
      imported: other.run,
      files: files.run,
      artifact,
    }),
  )
}
