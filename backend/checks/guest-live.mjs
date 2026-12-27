// Watch an actual disposable job from before assignment. Compare every
// live frame with the same viewer's subsequent replay and final snapshot.
import assert from "node:assert/strict"
import { execFile, execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { readFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"

const execute = promisify(execFile)

async function subscribe(base, viewer, run) {
  const start = performance.now()
  const response = await fetch(`${base}/runs/${run}/events`, {
    headers: { authorization: `Bearer ${viewer}`, "last-event-id": `${run}.1` },
    signal: AbortSignal.timeout(15000),
  })
  assert.equal(response.status, 200)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  return async (last) => {
    const changes = []
    let text = ""
    try {
      for (let revision = 2; revision <= last; revision++) {
        while (!/\r?\n\r?\n/.test(text)) {
          const { value, done } = await reader.read()
          assert.ok(!done)
          text += value
          assert.ok(text.length < 65536)
        }
        const [packet, ...rest] = text.split(/\r?\n\r?\n/)
        text = rest.join("\n\n")
        const change = JSON.parse(packet.match(/^data: *(.+)$/m)[1])
        assert.equal(change.type, "run.changed")
        assert.equal(change.revision, revision)
        assert.equal(change.cursor, `${run}.${revision}`)
        assert.equal(packet.match(/^id: *(.+)$/m)[1], change.cursor)
        changes.push(change)
      }
      return changes
    } catch (cause) {
      const elapsed = Math.round(performance.now() - start)
      throw new Error(`Run ${run}: waiting for revision ${changes.length + 2} after ${elapsed} ms`, {
        cause,
      })
    } finally {
      await reader.cancel().catch(() => {})
    }
  }
}

export async function guestLive({
  ctl,
  cli,
  state,
  worker,
  env,
  home,
  guest,
  submit,
  install,
  command,
  pin,
}) {
  const server = spawn(ctl, ["serve"], { cwd: state, env, stdio: ["ignore", "pipe", "inherit"] })
  const shutdown = once(server, "exit")
  let step = "controller startup"
  try {
    const [base] = await once(createInterface({ input: server.stdout }), "line", {
      signal: AbortSignal.timeout(5000),
    })
    const { viewer, worker: authority } = JSON.parse(readFileSync(join(state, ".connection.json")))
    env.DANUBE_PORT = "auto"
    for (const outcome of ["succeeded", "failed", "cancelled"]) {
      step = `${outcome}: admission and subscription`
      const run = submit(outcome === "cancelled" ? "2" : "60", `live-${outcome}`)
      let changes
      if (outcome !== "cancelled") {
        const grant = guest("grant", run)
        const [selected] = guest("batch", "60", "--ready", pin, "1").grants
        assert.deepEqual(selected.work, grant.work)
        assert.notEqual(selected.domain, grant.domain)
        install(grant)
        if (outcome === "succeeded") {
          const file = join(state, "guest-profile.json.sig")
          renameSync(file, file + ".offline")
          try {
            assert.throws(() => guest("grant", run), /profile unavailable/)
            assert.equal(submit("60", `live-${outcome}`), run)
            assert.throws(() => submit("60", "offline-profile"), /409/)
          } finally {
            renameSync(file + ".offline", file)
          }
          // Subscribe immediately before dispatch. Grant construction and
          // offline profile checks are synchronous and cannot emit events.
          step = `${outcome}: live probe and revisions 2–4`
          const live = await subscribe(base, viewer, run)
          // Wait for disposal even when the stream fails.
          const [frames, probe] = await Promise.allSettled([
            live(4),
            execute(cli, command, { cwd: home, env, timeout: 40000, encoding: "utf8" }),
          ])
          if (probe.status === "rejected") throw probe.reason
          if (frames.status === "rejected") throw frames.reason
          assert.ok(JSON.parse(probe.value.stdout).accepted)
          changes = frames.value
        } else {
          step = `${outcome}: reservation`
          const live = await subscribe(base, viewer, run)
          const child = spawn(cli, command, { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] })
          const exit = once(child, "exit")
          try {
            const [line] = await once(createInterface({ input: child.stderr }), "line", {
              signal: AbortSignal.timeout(5000),
            })
            assert.equal(line, `Guest reserved: ${grant.domain}`)
            const end = Date.now() + 7000
            const journal = join(worker, `probe-${grant.domain}.json`)
            while (!JSON.parse(readFileSync(journal)).journal.attempt) {
              assert.ok(Date.now() < end)
              await delay(3)
            }
            child.kill("SIGKILL")
            assert.equal((await exit)[1], "SIGKILL")
            // Repeat the exact handoff before retirement. The next live
            // frame must still be revision four, with no second dispatch.
            const assigned = guest("inspect", grant.domain)
            const { id, policy, reserved, deadline, observer, boot, boot_policy } = assigned
            const packet = { id, policy, reserved, deadline, observer, boot, boot_policy }
            const signature = execFileSync(
              "/usr/bin/ssh-keygen",
              ["-q", "-Y", "sign", "-n", "danube-guest-ready-v1", "-f", join(worker, "observer")],
              { input: JSON.stringify(packet) + "\n", encoding: "utf8" },
            )
            step = `${outcome}: replay signed readiness`
            const response = await fetch(`${base}/workers/probes`, {
              method: "POST",
              headers: { authorization: `Bearer ${authority}`, "content-type": "application/json" },
              body: JSON.stringify({ kind: "ready", id, boot, signature }),
              signal: AbortSignal.timeout(5000),
            })
            assert.equal(response.status, 200)
            assert.deepEqual(await response.json(), { offer: assigned, fresh: false })
            const closed = guest("recover", worker, grant.domain)
            assert.ok(closed.retired && closed.attempt && !closed.accepted)
            step = `${outcome}: live revisions 2–4`
            changes = await live(4)
          } finally {
            if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
          }
        }
      } else {
        const live = await subscribe(base, viewer, run)
        step = `${outcome}: live revision 2`
        changes = await live(2)
      }
      const last = outcome === "cancelled" ? 2 : 4
      step = `${outcome}: replay revisions 2–${last}`
      const replay = await subscribe(base, viewer, run)
      assert.deepEqual(changes, await replay(last))
      step = `${outcome}: final snapshot`
      const current = await fetch(`${base}/runs/${run}`, {
        headers: { authorization: `Bearer ${viewer}` },
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(current.status, 200)
      const view = await current.json()
      assert.equal(view.revision, last)
      assert.deepEqual(view.entities, changes.at(-1).upsert)
      assert.equal(view.entities[0].conclusion, outcome)
      const attempts = changes.flatMap((c) => c.upsert.filter((e) => e.kind === "attempt"))
      assert.deepEqual(
        attempts.map((a) => a.state),
        outcome === "cancelled" ? [] : ["preparing", "running", "finished"],
      )
      for (const attempt of attempts) {
        assert.match(attempt.inspection.worker, /^guest-[a-f0-9]{64}$/)
        assert.match(attempt.inspection.image, /^[a-f0-9]{64}$/)
      }
      if (outcome === "failed") {
        assert.equal(attempts.at(-1).reason.code, "guest_lost")
        assert.equal(attempts.at(-1).reason.exitCode, undefined)
        assert.equal(attempts.at(-1).inspection.readLogs, false)
      }
    }
    console.log("Guest jobs: live assignment, binding, report, loss and queue expiry matched SSE replay")
  } catch (error) {
    throw new Error(`Guest event qualification failed during ${step}`, { cause: error })
  } finally {
    delete env.DANUBE_PORT
    server.kill("SIGKILL")
    await shutdown
  }
}
