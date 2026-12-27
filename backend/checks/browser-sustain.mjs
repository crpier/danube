// One private output feed alongside 20 activity feeds. The selected log
// uses the last available personal slot with a full sidebar, or the last
// regular controller slot with the smaller views.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import * as native from "./native.mjs"

export function livePressure({ cwd, env, bin, json, commit, organization, person, jobs, wide }) {
  writeFileSync(
    join(cwd, "danube/pipelines/trace.blood"),
    String.raw`namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"verbose", label:"Trace", stdout:ci.log_only(),
        script:r#"i=0
while [ "$i" -lt 40 ]; do
  awk -v n="$i" 'BEGIN { for (i=1;i<=50;i++) printf "%063d\n", n*50+i }'
  sleep 0.1
  i=$((i+1))
done
sleep 0.4"# }
    plan.stages.push(ci.Stage { label:"Build",tasks:[task] })
}`,
  )
  const registration = "trace"
  const args = ["activate", registration, commit("1.0.1"), "main", "--pipeline", "trace"]
  const { after } = json(...args, "--plan")
  const { activation } = json(...args, "--expect", after.activation)
  const validator = { registration, activation }
  const job = "verbose"
  const rule = {
    organization,
    validator,
    subject: { kind: "member", id: person },
    diagnostic: { job, recipe: after.stages[0].jobs[0].recipe, logs: true, live: true },
  }
  return {
    rule,
    async exercise({
      viewers,
      validators,
      begin,
      enter,
      watch,
      send,
      origin,
      login,
      runCli,
      readLog,
      pages,
      reads,
      decoded,
      versus,
      distribution,
    }) {
      const gaps = [],
        fileToDecode = [],
        windows = [],
        intervals = [],
        batchTimes = []
      let running = true,
        changes = 0,
        expected = 0,
        rounds = 0
      const pressure = async () => {
        while (running) {
          const start = performance.now()
          await readLog()
          pages.push(performance.now() - start)
        }
      }

      // Independent registrations may commit in any order. Each reader
      // must receive exactly one changed row per authorized commit.
      const batch = async (sha, runs) => {
        const start = performance.now()
        const received = viewers.map(async (viewer) => {
          const pending = new Set(viewer.moving)
          expected += pending.size
          const ids = new Map()
          while (pending.size) {
            const value = await viewer.feed.next()
            const at = performance.timeOrigin + performance.now()
            const next = structuredClone(viewer.value)
            const index = value.branches.findIndex(
              ({ latest }, j) =>
                latest?.run !== next.branches[j].latest?.run ||
                latest?.revision !== next.branches[j].latest?.revision,
            )
            assert.ok(index >= 0)
            const v = viewer.follow[index]
            assert.ok(pending.delete(v), "duplicate or unauthorized activation")
            const { latest } = value.branches[index]
            assert.deepEqual(latest.subject, { ...v, commit: sha })
            assert.equal(latest.revision, runs ? 2 : 1)
            assert.equal(latest.state, runs ? "cancelled" : "pending")
            next.branches[index].latest = latest
            assert.deepEqual(value, next)
            viewer.value = value
            ids.set(v, { id: latest.run, at })
            decoded.push({ run: latest.run, revision: latest.revision, at })
          }
          return ids
        })
        const replies = new Map()
        const commands = validators.map(async (v) => {
          const id = runs ? runs.get(v) : JSON.parse(await runCli("poll", v.registration)).receipt.run
          if (runs) await runCli("cancel", id)
          // Compare each changed row with the first direct read after
          // acknowledgement. Other rows may still be changing.
          const times = new Map()
          await Promise.all(
            viewers
              .slice(0, 3)
              .filter((viewer) => viewer.follow.includes(v))
              .map(async (viewer) => {
                const before = performance.now()
                const reply = await viewer.direct()
                const now = performance.now()
                reads.push(now - before)
                const row = reply.branches[viewer.follow.indexOf(v)]
                assert.equal(row.latest.run, id)
                assert.equal(row.latest.revision, runs ? 2 : 1)
                times.set(viewer.i, { row, at: performance.timeOrigin + now })
              }),
          )
          replies.set(v, times)
          return [v, id]
        })
        const [frames, receipts] = await Promise.all([Promise.all(received), Promise.all(commands)])
        const confirmed = new Map(receipts)
        for (const [i, rows] of frames.entries()) {
          const viewer = viewers[i]
          for (const [v, { id, at }] of rows) {
            assert.equal(confirmed.get(v), id)
            const direct = replies.get(v).get(i === 0 ? 0 : i % 2 ? 1 : 2)
            assert.deepEqual(viewer.value.branches[viewer.follow.indexOf(v)], direct.row)
            versus.push(at - direct.at)
          }
        }
        changes += receipts.length
        batchTimes.push(performance.now() - start)
        // The first viewer follows two registrations. The next two cover
        // the full, distinct three-registration views for the two teams.
        await Promise.all(
          viewers.slice(0, 3).map(async (viewer) => {
            const before = performance.now()
            assert.deepEqual(await viewer.direct(), viewer.value)
            reads.push(performance.now() - before)
          }),
        )
        return confirmed
      }
      // Real concurrent drivers keep running while a separate HTTP client
      // rotates among the three signed views. Compare only exact revisions:
      // a direct read can skip transitions between requests.
      const drives = []
      const execute = async (runs) => {
        const start = performance.now()
        const final = 1 + jobs * 3
        const direct = new Map()
        let finished = false
        const observe = async () => {
          let i = 0
          do {
            const viewer = viewers[i++ % 3]
            const before = performance.now()
            const value = await viewer.direct()
            const at = performance.now()
            reads.push(at - before)
            assert.deepEqual(value.directory, viewer.value.directory)
            for (const [j, row] of value.branches.entries()) {
              if (j >= viewer.moving.length) {
                assert.deepEqual(row, viewer.value.branches[j])
                continue
              }
              assert.equal(row.latest.run, runs.get(viewer.follow[j]))
              const key = `${viewer.i}:${row.latest.run}:${row.latest.revision}`
              if (!direct.has(key)) direct.set(key, { row, at: performance.timeOrigin + at })
            }
          } while (!finished)
        }
        const receive = async (viewer) => {
          const events = []
          const count = viewer.moving.length * (final - 1)
          expected += count
          for (let n = 0; n < count; n++) {
            const value = await viewer.feed.next()
            const at = performance.timeOrigin + performance.now()
            const next = structuredClone(viewer.value)
            const j = value.branches.findIndex(
              ({ latest }, j) => latest.revision !== next.branches[j].latest.revision,
            )
            assert.ok(j >= 0 && j < viewer.moving.length)
            const latest = next.branches[j].latest
            latest.revision++
            assert.ok(latest.revision <= final)
            if (latest.revision === final) latest.state = "succeeded"
            assert.deepEqual(value, next)
            viewer.value = value
            const { run, revision } = latest
            decoded.push({ run, revision, at })
            events.push({
              key: `${viewer.i === 0 ? 0 : viewer.i % 2 ? 1 : 2}:${run}:${revision}`,
              row: value.branches[j],
              at,
            })
          }
          return events
        }
        const drivers = Promise.all([...runs.values()].map((run) => runCli("resume", run))).finally(() => {
          finished = true
        })
        const [frames] = await Promise.all([Promise.all(viewers.map(receive)), drivers, observe()])
        drives.push(performance.now() - start)
        changes += runs.size * (final - 1)
        for (const { key, row, at } of frames.flat()) {
          const comparison = direct.get(key)
          if (!comparison) continue
          assert.deepEqual(comparison.row, row)
          versus.push(at - comparison.at)
        }
        await Promise.all(viewers.slice(0, 3).map(async (v) => assert.deepEqual(await v.direct(), v.value)))
      }
      const epoch = async (n) => {
        const check = { ...validator, commit: commit(`5.${n}.0`) }
        const run = json("poll", registration).receipt.run
        const query = { job, run }
        const target = {
          person,
          organization,
          check,
          installation: login.installation,
          browser: origin,
          diagnostic: { job, access: "live" },
        }
        const session = await enter(await begin(target))
        const feed = await watch(session, { ...query, catch_up: true })
        assert.equal((await feed.next()).state, "waiting")
        await feed.next("view.current")
        await viewers[1].get("output", query, 403)
        const worker = promisify(execFile)(bin, ["supervise", "--once"], {
          cwd,
          env: { ...env, DANUBE_LOCAL_BUDGET: "live-build" },
          timeout: 30000,
        })
        let done = false,
          observer
        const trace = async () => {
          let last = 0,
            previous,
            firstLine,
            attempt,
            previousPreview = false,
            initialOmitted = 0,
            skipped = 0,
            recovered = 0,
            updates = 0
          for (;;) {
            const value = await feed.next()
            const now = performance.now()
            attempt ??= value.attempt
            assert.equal(value.attempt, attempt)
            const { total, records } = value.stdout
            assert.ok(total >= last && total <= 2000)
            assert.deepEqual(value.stderr, { total: 0, records: [] })
            if (value.state === "committed") {
              assert.equal(total, 2000)
              assert.equal(last, 2000)
              const reply = await send("output", query, 200, session.token, session.scope)
              assert.deepEqual(await reply.json(), value)
              intervals.push([firstLine, previous])
              windows.push({ updates, skipped, recovered, initialOmitted })
              done = true
              return
            }
            if (!previousPreview && value.state === "provisional") {
              initialOmitted = total - records.length
              previousPreview = true
            }
            if (!total) continue
            firstLine ??= now
            assert.equal(value.state, "provisional")
            const fileTime = observer?.source.get(total)
            if (fileTime !== undefined) fileToDecode.push(performance.timeOrigin + now - fileTime)
            assert.equal(records.length, Math.min(100, total))
            const extra = feed.catchup()?.stdout.records ?? []
            const combined = [...extra, ...records]
            recovered += extra.length
            skipped += Math.max(0, total - last - combined.length)
            for (const [i, row] of combined.entries()) {
              const num = total - combined.length + i + 1
              assert.deepEqual(row, {
                stream: "stdout",
                id: `stdout-${num}`,
                text: String(num).padStart(63, "0"),
              })
            }
            if (previous) gaps.push(now - previous)
            previous = now
            last = total
            updates++
          }
        }
        const churn = async () => {
          const id = await native.wait(() => native.byRun(run).find(native.started))
          observer = native.previewTimes(id)
          while (!done) {
            const sha = commit(`6.0.${++rounds}`)
            const runs = await batch(sha)
            if (jobs) await execute(runs)
            else await batch(sha, runs)
          }
        }
        try {
          await Promise.all([worker, trace(), churn()])
          await send("sign-out", {}, 204, session.token, session.scope)
          await feed.reset()
        } finally {
          done = true
          observer?.close()
          await worker.catch(() => {})
          native.erase(...native.byRun(run))
        }
      }
      const start = performance.now()
      const builds = async () => {
        try {
          for (let i = 0; i < (jobs ? 3 : 6); i++) await epoch(i)
        } finally {
          running = false
        }
      }
      await Promise.all([builds(), pressure(), pressure()])
      const elapsed = performance.now() - start
      assert.equal(decoded.length, expected)
      assert.equal(expected, rounds * 59 * (jobs ? 1 + jobs * 3 : 2))
      if (jobs) assert.ok(versus.length > rounds * 59)
      else assert.equal(versus.length, expected)
      assert.ok(fileToDecode.length >= (jobs ? 30 : 60))
      assert.ok(pages.length > 100)
      const activeMs = intervals.reduce((sum, [start, end]) => sum + end - start, 0)
      const concurrent = new Set(
        decoded
          .filter(({ at }) =>
            intervals.some(
              ([start, end]) => at >= performance.timeOrigin + start && at <= performance.timeOrigin + end,
            ),
          )
          .map(({ run, revision }) => `${run}:${revision}`),
      )
      assert.ok(activeMs > 0 && concurrent.size > 0)
      await Promise.all(
        viewers.map(async (v) => {
          await v.feed.next("view.current")
          assert.deepEqual(await v.direct(), v.value)
          if (!jobs || v.i !== 0) await v.feed.close()
        }),
      )
      if (jobs) {
        // Even an unchanged, repeatedly observed success needs all of its
        // original source evidence for each direct read and confirmation.
        const reader = viewers[0]
        const source = join(env.DANUBE_STATE, "objects", reader.value.branches[0].latest.source)
        const held = join(env.DANUBE_STATE, "held-source")
        renameSync(source, held)
        try {
          await reader.get("activity", undefined, 409)
          await reader.feed.reset()
        } finally {
          renameSync(held, source)
        }
        assert.deepEqual(await reader.direct(), reader.value)
      }
      console.log(
        JSON.stringify({
          exercise: jobs ? "simultaneous-jobs" : "simultaneous-output",
          ...(wide ? { branches: 50 } : {}),
          ...(jobs
            ? {
                jobs: rounds * jobs * 4,
                workerChangesPerSecond: Number(
                  ((rounds * jobs * 12 * 1000) / drives.reduce((a, b) => a + b)).toFixed(2),
                ),
              }
            : {}),
          elapsedMs: Math.ceil(elapsed),
          changes,
          changesPerSecond: Number(((changes * 1000) / elapsed).toFixed(2)),
          whileFollowing: {
            elapsedMs: Math.ceil(activeMs),
            changes: concurrent.size,
            changesPerSecond: Number(((concurrent.size * 1000) / activeMs).toFixed(2)),
          },
          windows,
          logGapMs: distribution(gaps),
          fileToDecodeMs: distribution(fileToDecode),
          fourCommandsAndReadsMs: distribution(batchTimes),
        }),
      )
      return windows
    },
  }
}
