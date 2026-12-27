import assert from "node:assert/strict"
import { execFile, execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { browserChecks } from "./browser-checks.mjs"
import { enroll, readerAccount } from "./login-keys.mjs"
import * as native from "./native.mjs"

export async function browserOutput({
  home,
  cwd,
  bin,
  env,
  cli,
  json,
  state,
  commit,
  serve,
  stop,
  controller,
  measure,
}) {
  const root = env.DANUBE_NATIVE_DIR
  for (const [origin, previews] of [
    [undefined, root],
    ["https://ci.example.test", cwd],
  ]) {
    const bad = spawnSync(controller, ["serve"], {
      env: { ...env, DANUBE_CHECK_ORIGIN: origin, DANUBE_BROWSER_PREVIEWS: previews },
      cwd: state,
      timeout: 5000,
      encoding: "utf8",
    })
    assert.equal(bad.status, 2)
    assert.match(bad.stderr, /private direct worker/)
  }
  const pipeline = join(cwd, "danube/pipelines/check.blood")
  writeFileSync(
    pipeline,
    String.raw`namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
  let task = ci.Task { id:"verbose", label:"Build",input:"version", stdout:ci.log_only(), retry:ci.manual_retry(300),
    script:r#"printf 'warning\r\n' >&2
printf 'first\n\n\316'
sleep 0.6
printf '\273\n'
case "$1" in
  burst*) sleep 0.6
    awk 'BEGIN { for (i=1;i<=150;i++) s=s i "\n"; printf "%s",s }'
    sleep 0.8
    awk 'BEGIN { for (i=1;i<=350;i++) s=s i "\n"; printf "%s",s }' >&2
    sleep 1 ;;
  overflow*) sleep 1; awk 'BEGIN { for (i=1;i<=2048;i++) printf "%063d\n",i }' ;;
  quiet*) sleep 3 ;;
  *) i=0
    while [ "$i" -lt 40 ]; do
      awk -v n="$i" 'BEGIN { for (i=1;i<=50;i++) printf "%063d\n", n*50+i }'
      sleep 0.1
      i=$((i+1))
    done
    sleep 1 ;;
esac
printf 'last'"# }
  plan.stages.push(ci.Stage { label:"Build",tasks:[task] })
}`,
  )
  const first = commit("reviewed")
  const registration = "stream"
  const args = ["activate", registration, first, "main", "--input", "version"]
  const { after } = json(...args, "--plan")
  const { activation } = json(...args, "--expect", after.activation)
  const validator = { registration, activation }
  const second = ["activate", "docs", ...args.slice(2)]
  const sibling = {
    registration: "docs",
    activation: json(...second, "--expect", json(...second, "--plan").after.activation).activation,
  }
  const follow = [validator, sibling]
  const organization = { name: "north" }
  const key = join(home, "output-key")
  const member = readerAccount("ada", key)
  const file = join(home, "members.json")
  const diagnostic = { job: "verbose", recipe: after.stages[0].jobs[0].recipe, logs: true }
  const roster = {
    members: [member],
    observed: new Date().toISOString(),
    check_organizations: [
      {
        id: organization,
        registrations: [registration, sibling.registration],
        members: [{ person: { name: member.id }, active: true, period: 1, teams: [] }],
      },
    ],
    check_readers: [
      { organization, validator, subject: { kind: "member", id: member.id }, diagnostic },
      { organization, validator: sibling, subject: { kind: "member", id: member.id }, follow: "latest" },
    ],
  }
  const install = (revision) => {
    writeFileSync(file, JSON.stringify(roster))
    const set = ["roster", "set", revision, file]
    return json(...set, "--expect", json(...set, "--plan").digest)
  }
  const { record } = install("new")
  const { revision } = enroll(json, member, key)
  const site = record.installation.id
  const login = {
    person: member.id,
    organization,
    check: { ...validator, commit: commit("busy") },
    diagnostic: { job: "verbose", access: "live" },
  }
  const run = json("poll", registration).receipt.run
  const query = { run, job: "verbose" }
  const history = { job: "verbose", access: "live_history" }
  const setup = { home, bin, cli, json, state, key, site, login, stop }
  await browserChecks({
    ...setup,
    serve,
    async exerciseViewers({ begin, send, claim, enter }) {
      const denied = await begin()
      await send("sign-in", claim(denied.p), 401, denied.token)
      roster.observed = new Date().toISOString()
      diagnostic.live = true
      const live = install(revision)
      const disabled = await enter(await begin())
      await send("output", query, 409, disabled.token, disabled.scope)
      const missing = await begin({ ...disabled.body.login, diagnostic: history })
      await send("sign-in", claim(missing.p), 401, missing.token)
      const noFollow = await begin({ ...disabled.body.login, follow })
      await send("sign-in", claim(noFollow.p), 401, noFollow.token)
      Object.assign(roster.check_readers[0], { follow: "latest", directory: "registrations" })
      diagnostic.live_history = true
      roster.observed = new Date().toISOString()
      install(live.revision)
    },
  })
  await stop()
  const supervise = () =>
    promisify(execFile)(bin, ["supervise", "--once"], {
      env: { ...env, DANUBE_LOCAL_BUDGET: "live-build" },
      cwd,
      timeout: 30000,
    })
  let active = run,
    worker,
    signChallenge
  const liveServer = (dir, origin) => serve(dir, origin, origin ? root : undefined)
  try {
    await browserChecks({
      ...setup,
      serve: liveServer,
      async exerciseViewers({ begin, enter, send, watch, sign, claim, origin }) {
        signChallenge = claim
        const wrong = await begin()
        const signature = execFileSync(
          "/usr/bin/ssh-keygen",
          ["-q", "-Y", "sign", "-n", "danube-browser-check-v1", "-f", key],
          { input: JSON.stringify(wrong.p) + "\n", encoding: "utf8", stdio: "pipe" },
        )
        await send("sign-in", { challenge: wrong.p.challenge, signature }, 401, wrong.token)
        await send("sign-in", claim(wrong.p), 401, wrong.token)
        const signed = await begin()
        assert.equal(
          sign(signed.p).digest,
          createHash("sha256")
            .update(`danube-browser-output-v1\n${JSON.stringify(signed.p)}\n`)
            .digest("hex"),
        )
        const reader = await enter(signed)
        const target = { ...login, browser: origin, installation: record.installation }
        const historyLogin = { ...target, diagnostic: history }
        const activity = { organization, follow }
        const combined = { ...target, directory: "registrations", follow }
        await send("challenge", { ...combined, follow: [sibling] }, 400)
        const withSidebar = async (check, pages) => {
          const scope = { ...combined, check, diagnostic: pages ? history : target.diagnostic }
          const purpose = pages
            ? "danube-browser-follow-live-history-v1"
            : "danube-browser-follow-output-v1"
          const others = pages
            ? ["danube-browser-follow-output-v1", "danube-browser-live-history-v1"]
            : ["danube-browser-output-v1", "danube-browser-activity-v1"]
          for (const other of others) {
            const { p, token } = await begin(scope)
            const signature = execFileSync(
              "/usr/bin/ssh-keygen",
              ["-q", "-Y", "sign", "-n", other, "-f", key],
              { input: JSON.stringify(p) + "\n", encoding: "utf8", stdio: "pipe" },
            )
            await send("sign-in", { challenge: p.challenge, signature }, 401, token)
          }
          const entry = await begin(scope)
          assert.equal(
            sign(entry.p).digest,
            createHash("sha256")
              .update(`${purpose}\n${JSON.stringify(entry.p)}\n`)
              .digest("hex"),
          )
          return enter(entry)
        }
        const mismatched = await begin(historyLogin)
        const tailOnly = execFileSync(
          "/usr/bin/ssh-keygen",
          ["-q", "-Y", "sign", "-n", "danube-browser-output-v1", "-f", key],
          { input: JSON.stringify(mismatched.p) + "\n", encoding: "utf8", stdio: "pipe" },
        )
        await send(
          "sign-in",
          { challenge: mismatched.p.challenge, signature: tailOnly },
          401,
          mismatched.token,
        )
        const pages = await begin(historyLogin)
        assert.equal(
          sign(pages.p).digest,
          createHash("sha256")
            .update(`danube-browser-live-history-v1\n${JSON.stringify(pages.p)}\n`)
            .digest("hex"),
        )
        const pager = await enter(pages)
        const sealed = await enter(
          await begin({ ...target, diagnostic: { job: "verbose", access: "logs" } }),
        )
        const get = async (action, body = query, status = 200, who = reader) => {
          const res = await send(action, body, status, who.token, who.scope)
          if (status === 200) {
            assert.match(res.headers.get("content-type"), /^application\/json/)
            return res.json()
          }
        }
        const collect = async (who, snapshot) => {
          let page = snapshot
          const result = { stdout: [], stderr: [] }
          const totals = { stdout: snapshot.stdout.total, stderr: snapshot.stderr.total }
          for (;;) {
            assert.equal(page.state, snapshot.state)
            assert.equal(page.attempt, snapshot.attempt)
            assert.equal(page.run, snapshot.run)
            assert.equal(page.job, snapshot.job)
            assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 27000)
            for (const stream of ["stdout", "stderr"]) {
              const { total, records } = page[stream]
              assert.equal(total, totals[stream])
              assert.ok(records.length <= 100 && (total === 0 || records.length > 0))
              totals[stream] -= records.length
              records.forEach((line, i) => {
                assert.equal(line.stream, stream)
                assert.equal(line.id, `${stream}-${totals[stream] + i + 1}`)
              })
              result[stream].unshift(...records.map((r) => r.text))
            }
            if (!totals.stdout && !totals.stderr) {
              assert.equal(page.earlier, undefined)
              return result
            }
            assert.ok(page.earlier && page.earlier.length <= 90)
            page = await get(
              "output",
              { job: snapshot.job, run: snapshot.run, before: page.earlier },
              200,
              who,
            )
          }
        }
        for (const name of ["output", "output-events"]) {
          await get(name, query, 403, sealed)
          await get(name, { ...query, job: "other" }, 403)
          await get(name, { ...query, run: "other" }, 403)
          await get(name, { ...query, attempt: "other" }, 400)
        }
        await get("output", { ...query, catch_up: true }, 400)
        await get("output-events", { ...query, catch_up: true }, 403, sealed)
        const feed = await watch(reader, query)
        const empty = await feed.next()
        assert.deepEqual(empty, {
          ...query,
          attempt: null,
          state: "waiting",
          stdout: { total: 0, records: [] },
          stderr: { total: 0, records: [] },
        })
        assert.deepEqual(await get("output"), empty)
        await feed.next("view.current")
        await get("output-events", query, 429)
        const extra = []
        for (let i = 0; i < 3; i++) {
          const other = await enter(await begin())
          const stream = await watch(other, query)
          assert.deepEqual(await stream.next(), empty)
          extra.push({ other, stream })
        }
        const spare = await enter(await begin())
        await get("output-events", query, 429, spare)
        assert.deepEqual(await get("output", query, 200, spare), empty)
        for (const { other, stream } of extra) {
          await get("sign-out", {}, 204, other)
          await stream.reset()
        }
        const admitted = await watch(spare, query)
        assert.deepEqual(await admitted.next(), empty)
        await admitted.close()
        worker = supervise()
        const samples = [],
          seen = new Map()
        let last, attempt
        for (;;) {
          const value = await feed.next()
          attempt ??= value.attempt
          assert.equal(value.attempt, attempt)
          assert.deepEqual(Object.keys(value).sort(), [
            "attempt",
            "job",
            "run",
            "state",
            "stderr",
            "stdout",
          ])
          if (value.state === "committed") {
            last = value
            break
          }
          if (value.state === "waiting") continue
          assert.equal(value.state, "provisional")
          if (!value.stdout.total) continue
          assert.deepEqual(value.stderr, {
            total: 1,
            records: [{ id: "stderr-1", stream: "stderr", text: "warning" }],
          })
          for (const row of value.stdout.records) {
            assert.equal(row.stream, "stdout")
            if (seen.has(row.id)) assert.equal(seen.get(row.id), row.text)
            seen.set(row.id, row.text)
          }
          samples.push({ at: performance.now(), lines: value.stdout.total })
          if (samples.length === 1) {
            assert.ok(native.byRun(run).some(native.started))
            assert.deepEqual(await get("output"), value)
          }
        }
        await worker
        assert.equal(seen.get("stdout-1"), "first")
        assert.equal(seen.get("stdout-2"), "")
        assert.equal(seen.get("stdout-3"), "λ")
        assert.equal(samples.at(-1).lines, 2003)
        for (let i = 1; i <= 2000; i++) {
          const text = seen.get(`stdout-${i + 3}`)
          if (text !== undefined) assert.equal(text, String(i).padStart(63, "0"))
        }
        assert.equal(last.stdout.total, 2004)
        assert.equal(last.stdout.records.length, 100)
        assert.deepEqual(last.stdout.records.at(-1), { id: "stdout-2004", stream: "stdout", text: "last" })
        assert.deepEqual(await get("output"), last)
        const current = await get("output", query, 200, pager)
        assert.ok(current.earlier)
        const previous = { ...query, before: current.earlier }
        await get("output", previous, 403)
        await get("output", previous, 403, sealed)
        await get("output-events", previous, 400, pager)
        await get("output", { ...query, before: "a".repeat(91) }, 400, pager)
        await get("output", { ...query, before: current.earlier.slice(1) }, 409, pager)
        const different = await enter(await begin(historyLogin))
        await get("output", previous, 409, different)
        await get("sign-out", {}, 204, different)
        const lines = await collect(pager, current)
        assert.deepEqual(lines.stderr, ["warning"])
        assert.deepEqual(lines.stdout, [
          "first",
          "",
          "λ",
          ...Array.from({ length: 2000 }, (_, i) => String(i + 1).padStart(63, "0")),
          "last",
        ])
        const window = { ...query, attempt, position: { kind: "tail" }, stream: "stdout" }
        await get("job", { kind: "logs", window }, 403)
        await get("job", { kind: "logs", window }, 403, pager)
        await get("sign-out", {}, 204, pager)
        await get("output", previous, 401, pager)
        const afterPages = await measure()
        assert.equal(afterPages.danube_browser_output_history_pages_total, 20)
        assert.ok(afterPages['danube_controller_phase_seconds_count{phase="browser_output"}'] >= 21)
        const page = await get("job", { kind: "logs", window }, 200, sealed)
        assert.deepEqual(last.stdout.records.slice(-50), page.records)
        const reconnected = await watch(spare, query)
        assert.deepEqual(await reconnected.next(), last)
        await reconnected.next("view.current")
        await reconnected.close()
        await feed.next("view.current")
        await get("sign-out", {}, 204)
        await feed.reset()
        await get("output", query, 401)
        assert.deepEqual(native.byRun(run), [])
        const gaps = samples.slice(1).map((row, i) => row.at - samples[i].at)
        console.log(
          JSON.stringify({
            exercise: "live-browser-output",
            snapshots: samples.length,
            distinct: seen.size,
            maxGapMs: Math.ceil(Math.max(...gaps)),
          }),
        )
        for (const scenario of [
          "quiet-sidebar",
          "quiet-revoke",
          "quiet-corrupt",
          "quiet-empty",
          "quiet-missing",
          "quiet-rollback",
          "quiet-cancel",
          "burst",
          "overflow",
        ]) {
          const check = { ...validator, commit: commit(scenario) }
          active = json("poll", registration).receipt.run
          const q = { ...query, run: active }
          const viewer =
            scenario === "quiet-sidebar"
              ? await withSidebar(check, false)
              : await enter(await begin({ ...target, check }))
          const historyViewer = scenario === "burst" ? await withSidebar(check, true) : undefined
          const beforeBurst = scenario === "burst" ? await measure() : null
          worker = supervise()
          const id = await native.wait(() => native.byRun(active).find(native.started))
          const stream = await watch(viewer, { ...q, catch_up: true })
          let current = await stream.next()
          while (!current.stdout.total) current = await stream.next()
          assert.equal(current.state, "provisional")
          if (scenario === "quiet-sidebar") {
            while (current.stdout.total < 3) current = await stream.next()
            const sidebar = await watch(viewer, activity)
            const original = await sidebar.next()
            assert.deepEqual(original.directory.registrations, [validator])
            assert.equal(original.branches[0].latest.run, active)
            assert.deepEqual(original, await get("activity", activity, 200, viewer))
            await get("activity-events", activity, 429, viewer)
            await get("output-events", q, 429, viewer)
            await get("events", check, 429, viewer)
            await get("output", { ...q, before: "a" }, 403, viewer)
            const newer = { ...validator, commit: commit("newer") }
            const next = json("poll", registration).receipt.run
            const changed = await sidebar.next()
            assert.equal(changed.branches[0].latest.run, next)
            assert.deepEqual(changed.branches[0].latest.subject, newer)
            assert.deepEqual(await get("output", q, 200, viewer), current)
            await get("output", { ...q, run: next }, 403, viewer)
            await get("verdict", newer, 403, viewer)
            const pending = await begin({ ...combined, check })
            cli("pause", sibling.registration, sibling.activation)
            cli("unpause", sibling.registration, sibling.activation)
            // Neither stream can wait for a direct read to discover revocation.
            await Promise.all([sidebar.reset(), stream.reset()])
            await send("sign-in", claim(pending.p), 401, pending.token)
            await get("output", q, 401, viewer)
            await get("activity", activity, 401, viewer)
            cli("cancel", next)
            console.log(JSON.stringify({ exercise: "pinned-output", active, next }))
          } else if (scenario === "burst") {
            const earlier = historyViewer
            assert.equal((await get("activity", activity, 200, earlier)).branches[0].latest.run, active)
            const walk = await watch(earlier, q)
            let snapshot = await walk.next()
            assert.ok(snapshot.stdout.total <= 3)
            while (snapshot.stdout.total < 153) snapshot = await walk.next()
            assert.ok(snapshot.earlier)
            while (current.stdout.total < 153) current = await stream.next()
            const out = stream.catchup()
            assert.equal(out.stdout.omitted, 0)
            assert.equal(out.stdout.records.length, 50)
            assert.deepEqual(
              [...out.stdout.records, ...current.stdout.records].map((r) => r.text),
              Array.from({ length: 150 }, (_, i) => String(i + 1)),
            )
            assert.deepEqual(await get("output", q, 200, viewer), current)
            while (current.stderr.total < 351) current = await stream.next()
            let second = await walk.next()
            while (second.stderr.total < 351) second = await walk.next()
            await walk.close()
            const prior = await collect(earlier, snapshot)
            assert.deepEqual(prior.stderr, ["warning"])
            assert.deepEqual(prior.stdout, [
              "first",
              "",
              "λ",
              ...Array.from({ length: 150 }, (_, i) => String(i + 1)),
            ])
            const both = await get("output", q, 200, earlier)
            const recovered = await collect(earlier, both)
            assert.deepEqual(recovered.stdout, prior.stdout)
            assert.deepEqual(recovered.stderr, [
              "warning",
              ...Array.from({ length: 350 }, (_, i) => String(i + 1)),
            ])
            const err = stream.catchup().stderr
            assert.equal(err.omitted, 150)
            assert.equal(err.records.length, 100)
            assert.deepEqual(
              [...err.records, ...current.stderr.records].map((r) => r.text),
              Array.from({ length: 200 }, (_, i) => String(i + 151)),
            )
            assert.deepEqual(await get("output", q, 200, viewer), current)
            await stream.close()
            const fresh = await enter(await begin({ ...target, check }))
            const newStream = await watch(fresh, { ...q, catch_up: true })
            assert.deepEqual(await newStream.next(), current)
            assert.equal(newStream.catchup(), undefined)
            const sealedTail = await newStream.next()
            assert.equal(sealedTail.state, "committed")
            await get("output", { ...q, before: both.earlier }, 409, earlier)
            const final = await collect(earlier, await get("output", q, 200, earlier))
            assert.deepEqual(final.stdout, [...recovered.stdout, "last"])
            assert.deepEqual(final.stderr, recovered.stderr)
            assert.equal(newStream.catchup(), undefined)
            await newStream.close()
            const afterBurst = await measure()
            const delta = (name) =>
              afterBurst[`danube_browser_output_${name}_total`] -
              beforeBurst[`danube_browser_output_${name}_total`]
            // Both subscribers skipped 300 lines across two bursts. Only
            // the first opted into supplements, recovering 50 + 100 lines.
            assert.equal(delta("supplemented_lines"), 150)
            assert.equal(delta("omitted_lines"), 450)
            assert.equal(delta("history_pages"), 7)
            console.log(
              JSON.stringify({
                exercise: "browser-output-gaps",
                supplemented: delta("supplemented_lines"),
                omitted: delta("omitted_lines"),
                pages: delta("history_pages"),
              }),
            )
          } else if (scenario === "overflow") {
            while (current.state !== "committed") current = await stream.next()
            assert.deepEqual(current.stdout, { total: 0, records: [] })
            assert.match(current.stderr.records[0].text, /exceeded worker limits/)
            await worker
            const { failure } = json("status", active).jobs[0]
            assert.equal(failure.attempt, current.attempt)
            cli("retry", active, q.job, failure.attempt, String(failure.decision))
            assert.deepEqual(await stream.next(), { ...empty, run: active })
            worker = supervise()
            let replacement
            do {
              replacement = await stream.next()
              assert.ok(replacement.attempt && replacement.attempt !== current.attempt)
            } while (!replacement.stdout.total)
            assert.equal(replacement.state, "provisional")
            assert.equal(replacement.stdout.records[0].text, "first")
            let final = await stream.next()
            while (final.state !== "committed") final = await stream.next()
            assert.deepEqual(final, { ...current, attempt: replacement.attempt })
            await stream.close()
          } else {
            const path = join(root, "attempts", id, "preview")
            const prior = scenario === "quiet-rollback" ? readFileSync(path) : undefined
            while (current.stdout.total < 3) current = await stream.next()
            if (scenario === "quiet-cancel") {
              cli("cancel", active)
              await stream.reset()
              await get("output", q, 409, viewer)
            } else if (scenario === "quiet-revoke") {
              cli("sessions", "revoke-person", member.id)
              await get("output", q, 401, viewer)
              await stream.reset()
            } else {
              const saved = join(root, "attempts", id, "held")
              const next = join(root, "attempts", id, "replacement")
              if (prior) {
                assert.notDeepEqual(prior, readFileSync(path))
                writeFileSync(next, prior)
              }
              if (scenario === "quiet-corrupt") {
                // Preserve inode, length and the advertised packet digest.
                const packet = readFileSync(path)
                writeFileSync(saved, packet)
                const offset = packet.indexOf("first")
                assert.ok(offset > 64)
                const fd = openSync(path, "r+")
                try {
                  assert.equal(writeSync(fd, "wrong", offset), 5)
                } finally {
                  closeSync(fd)
                }
              } else if (scenario === "quiet-missing") renameSync(path, saved)
              else {
                if (scenario === "quiet-empty") writeFileSync(next, "")
                writeFileSync(saved, readFileSync(path))
                renameSync(next, path)
              }
              try {
                if (scenario === "quiet-corrupt" || scenario === "quiet-empty")
                  await get("output", q, 409, viewer)
                await stream.reset()
              } finally {
                renameSync(saved, path)
              }
            }
          }
          await worker
          assert.deepEqual(native.byRun(active), [])
          const expected = { overflow: "failed", "quiet-cancel": "cancelled" }
          assert.equal(json("status", active).conclusion, expected[scenario] ?? "succeeded")
        }
      },
    })
    await stop()
    if (process.env.DANUBE_TEST_BROWSER === "1") {
      const { browserOutputTLS } = await import("../../web/checks/browser-output.mjs")
      const check = { ...validator, commit: commit("chromium") }
      active = json("poll", registration).receipt.run
      await browserOutputTLS({
        home,
        state,
        serve: liveServer,
        stop,
        login: { ...login, check, installation: record.installation, directory: "registrations", follow },
        signChallenge,
        run: active,
        supervise: () => (worker = supervise()),
      })
    }
    execFileSync(controller, ["audit"], { env, cwd: state })
    console.log(
      "Passed: live output scope, four streams, reconnect, complete lines, verified tail, revocation, corruption, rollback, cancellation and retry",
    )
  } finally {
    await worker?.catch(() => {})
    native.erase(...native.byRun(active))
  }
}
