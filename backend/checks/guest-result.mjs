// Cut the real observer off at its result POST. Restart the controller
// through stdio and recover using only the signed host journal.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { meter } from "./metrics.mjs"

async function interruptResult({ root, home, state, worker, env, job, grant, delivered }) {
  const metrics = meter(home)
  const server = spawn(join(root, "danube-controller"), ["serve"], {
    cwd: state,
    env: { ...env, DANUBE_METRICS_FILE: metrics.file },
    stdio: ["ignore", "pipe", "inherit"],
  })
  const stopped = once(server, "exit")
  let observer, proxy, failure, request
  try {
    const [base] = await once(createInterface({ input: server.stdout }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    const before = await metrics.get(base)
    assert.equal(before.danube_guest_slot_held, 0)
    assert.ok(before.danube_guest_history_remaining > 0)
    assert.ok(before['danube_queued_jobs_by_capacity{capacity="guest"}'] > 0)
    const phases = []
    const observed = async (phase) => {
      const sample = await metrics.get(base)
      assert.equal(sample.danube_guest_history_remaining, before.danube_guest_history_remaining - 1)
      assert.equal(sample.danube_guest_qualification, 0)
      assert.ok(sample.danube_guest_slot_age_seconds > 0)
      assert.equal(sample[`danube_guest_${phase}`], 1)
      assert.equal(sample.danube_reservations, phase === "preparing" ? 0 : 1)
      assert.equal(sample.danube_cleanup_reservations, phase === "cleanup" ? 1 : 0)
      phases.push(phase)
    }
    const connection = join(state, ".connection.json")
    const access = JSON.parse(readFileSync(connection))
    proxy = createServer(async (req, res) => {
      try {
        let body = ""
        for await (const chunk of req) body += chunk
        const q = body && JSON.parse(body)
        const cut = q?.kind === "result"
        if (cut) {
          assert.equal(request, undefined)
          assert.deepEqual(q.id, job)
          request = q
        }
        if (!cut || delivered) {
          const response = await fetch(`http://127.0.0.1:${access.port}${req.url}`, {
            method: req.method,
            headers: { authorization: req.headers.authorization, "content-type": "application/json" },
            body: body || undefined,
          })
          const text = await response.text()
          if (q?.kind === "reserve") await observed("preparing")
          if (q?.kind === "ready") await observed("awaiting_result")
          if (cut) await observed("cleanup")
          if (!cut) {
            res.writeHead(response.status, {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(text),
            })
            res.end(text)
            return
          }
          assert.equal(response.status, 200)
          assert.equal(JSON.parse(text).fresh, true)
        }
        observer.kill("SIGKILL")
        res.destroy()
      } catch (error) {
        failure = error
        res.destroy()
      }
    })
    proxy.listen(0, "127.0.0.1")
    await once(proxy, "listening")
    writeFileSync(connection, JSON.stringify({ ...access, port: proxy.address().port }))
    observer = spawn(join(root, "danube"), ["guest", "probe", worker, "1", "--job", grant], {
      cwd: home,
      env: { ...env, DANUBE_PORT: "auto" },
      timeout: 30000,
    })
    let errors = ""
    observer.stderr.on("data", (chunk) => (errors += chunk))
    const [, signal] = await once(observer, "close")
    if (failure) throw failure
    assert.equal(signal, "SIGKILL", errors)
    assert.ok(request?.signature)
    assert.deepEqual(phases, ["preparing", "awaiting_result", ...(delivered ? ["cleanup"] : [])])
    return request
  } finally {
    if (observer && observer.exitCode === null && !observer.signalCode) observer.kill("SIGKILL")
    proxy?.closeAllConnections()
    proxy?.close()
    server.kill("SIGKILL")
    await stopped
  }
}

export function checkGuestTiming(timing, offer) {
  const { reserved, assigned, accepted, retired, usage, attempt } = offer
  const ns = (raw) => {
    const [whole, fraction = ""] = raw.slice(0, -1).split(".")
    return BigInt(Date.parse(`${whole}Z`)) * 1000000n + BigInt(fraction.padEnd(9, "0"))
  }
  const ms = (start, end) => (start && end ? Number((ns(end) - ns(start)) / 1000000n) : null)
  assert.equal(timing.run, offer.id.work.run)
  assert.equal(timing.terminal, Boolean(accepted || retired))
  assert.equal(timing.clock_regressed, false)
  assert.ok(timing.jobs[0].steps.every((step) => step.native === undefined))
  assert.deepEqual(timing.guest, {
    domain: offer.id.domain,
    attempt,
    reserved,
    assigned,
    ...(accepted ? { accepted, usage } : {}),
    ...(retired ? { retired } : {}),
    preparation_ms: ms(reserved, assigned),
    result_ms: ms(assigned, accepted),
    cleanup_ms: ms(accepted, retired),
    reserved_ms: ms(reserved, retired),
  })
  assert.equal(timing.totals.assigned_ms, 0)
  assert.equal(timing.totals.bound_ms, ms(assigned, timing.recorded.at(-1)))
  assert.equal(timing.totals.queued_ms, ms(timing.recorded[0], assigned))
  if (timing.terminal) assert.equal(timing.recorded.at(-1), accepted || retired)
}

export function wheelMeasurement(job, attempt, product) {
  const hash = (value) => createHash("sha256").update(value).digest("hex")
  const parts = [hash(attempt), job.input.artifact.digest]
  if (job.service === "wheel_files") parts.push(JSON.stringify(job.input.members))
  const purpose = job.service === "wheel_files" ? "danube-guest-wheel-files-v1" : "danube-guest-wheel-v1"
  return hash([purpose, ...parts, product.digest, product.bytes].join(":"))
}

export async function recoverResult(ctx) {
  const { guest, worker, job, grant, delivered, status, expire, cancel } = ctx
  const q = await interruptResult(ctx)
  const file = join(worker, `probe-${job.domain}.json`)
  const raw = readFileSync(file)
  const { journal } = JSON.parse(raw)
  assert.equal(journal.result_signature, q.signature)
  assert.equal(journal.attempt, q.attempt)
  assert.equal(journal.result.digest, q.digest)
  assert.deepEqual(journal.result.usage, q.usage)
  const pending = guest("inspect")
  assert.equal(pending.attempt, q.attempt)
  assert.equal(Boolean(pending.accepted), delivered)
  assert.equal(status().revision, delivered ? 4 : 3)
  const before = ctx.timings?.()
  if (before) checkGuestTiming(before, pending)
  rmSync(grant)
  const recover = () => guest("recover", worker, job.domain)
  if (q.product) {
    assert.deepEqual(journal.result.product, q.product)
    assert.equal(journal.result.data, undefined)
    assert.equal(q.data, undefined)
    if (!delivered) {
      const object = join(ctx.state, "objects", "artifacts", q.product.digest)
      const saved = readFileSync(object)
      try {
        writeFileSync(object, saved.subarray(1))
        assert.throws(recover, /refused guest result/)
        assert.deepEqual(guest("inspect"), pending)
        assert.equal(status().revision, 3)
      } finally {
        writeFileSync(object, saved)
      }
    }
  }
  if (expire) {
    await delay(Math.max(0, Date.parse(pending.reserved) + 20050 - Date.now()))
    const closed = recover()
    assert.ok(closed.retired && !closed.accepted)
    assert.equal(closed.usage, undefined)
    assert.equal(closed.digest, "")
    assert.equal(status().revision, 4)
    assert.equal(status().conclusion, "failed")
    assert.equal(status().jobs[0].logs, false)
    assert.deepEqual(recover(), closed)
    return
  }
  if (!delivered) {
    const changed = structuredClone(journal)
    changed.result_signature = readFileSync(join(ctx.state, "guest-profile.json.sig"), "utf8")
    const substitute = (journal) => {
      const checksum = createHash("sha256").update(JSON.stringify(journal)).digest("hex")
      writeFileSync(file, JSON.stringify({ journal, checksum }))
      assert.throws(recover, /guest result signature/)
      assert.deepEqual(guest("inspect"), pending)
      assert.equal(status().revision, 3)
    }
    substitute(changed)
    if (q.product) {
      // Recompute the public measurement and journal checksum as well.
      // The existing observer signature must still bind the first wheel.
      const other = structuredClone(journal)
      const hash = (value) => createHash("sha256").update(value).digest("hex")
      const file = other.result.product
      file.digest = hash("another wheel")
      other.result.digest = wheelMeasurement(job, q.attempt, file)
      substitute(other)
    }
    journal.result.usage.cpu_us += 1
    substitute(journal)
    writeFileSync(file, raw)
  }
  if (cancel) {
    assert.ok(!delivered && q.product)
    cancel()
    assert.equal(status().revision, 4)
    assert.deepEqual(guest("inspect"), pending)
    if (before) checkGuestTiming(ctx.timings(), pending)
  }
  const closed = recover()
  assert.ok(closed.retired && closed.accepted)
  assert.equal(closed.attempt, q.attempt)
  assert.deepEqual(closed.usage, q.usage)
  assert.equal(closed.digest, q.digest)
  assert.deepEqual(closed.product, q.product)
  assert.deepEqual(recover(), closed)
  assert.equal(guest("inspect"), null)
  assert.equal(status().revision, cancel ? 5 : 4)
  assert.equal(status().conclusion, cancel ? "cancelled" : "succeeded")
  if (before) {
    const after = ctx.timings()
    checkGuestTiming(after, closed)
    if (delivered) assert.deepEqual({ ...before, guest: after.guest }, after)
  }
}
