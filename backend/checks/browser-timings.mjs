import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { browserChecks } from "./browser-checks.mjs"
import { enroll, readerAccount } from "./login-keys.mjs"

export async function browserTimings({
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
}) {
  writeFileSync(
    join(cwd, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Checks",tasks:[
        ci.Task { id:"build",label:"Build",input:"version",testing:ci.json_tests(.Diagnostic),
            script:r#"echo private
                if printf '%s' "$1" | grep -qx before; then
                    echo '[{"name":"codec","result":"failed"},{"name":"codec","result":"passed"}]'
                else
                    echo '[{"name":"codec","result":"passed"}]'
                fi > "$DANUBE_REPORT""# },
        ci.Task { id:"sibling",label:"Separate",input:"version",testing:ci.json_tests(.Diagnostic),
            script:r#"echo '[{"name":"sibling","result":"passed"}]' > "$DANUBE_REPORT""# },
    ] })
}`,
  )
  const definition = commit("reviewed")
  const registration = "time"
  const args = ["activate", registration, definition, "main", "--input", "version"]
  const { after } = json(...args, "--plan")
  const { activation } = json(...args, "--expect", after.activation)
  const validator = { registration, activation }
  const submit = (text) => {
    const check = { ...validator, commit: commit(text) }
    const { receipt, source } = json("poll", registration)
    return { check, run: receipt.run, source }
  }
  const prior = submit("before")
  cli("supervise", "--once")
  const overlap = submit("overlap")
  const target = submit("target")
  const organization = { name: "north" }
  const key = join(home, "time-key")
  const member = readerAccount("ada", key)
  const file = join(home, "members.json")
  const diagnostic = { job: "build", recipe: after.stages[0].jobs[0].recipe, logs: true, tests: true }
  const roster = {
    members: [member],
    observed: new Date().toISOString(),
    check_organizations: [
      {
        id: organization,
        registrations: [registration],
        members: [{ person: { name: member.id }, active: true, period: 1, teams: [] }],
      },
    ],
    check_readers: [{ organization, validator, subject: { kind: "member", id: member.id }, diagnostic }],
  }
  const install = (revision) => {
    roster.observed = new Date().toISOString()
    writeFileSync(file, JSON.stringify(roster))
    const set = ["roster", "set", revision, file]
    return json(...set, "--expect", json(...set, "--plan").digest)
  }
  const { record } = install("new")
  const { revision } = enroll(json, member, key)
  const login = {
    person: member.id,
    organization,
    check: target.check,
    diagnostic: { job: "build", access: "timings", baseline: [prior.check.commit] },
  }
  await browserChecks({
    home,
    bin,
    cli,
    json,
    state,
    key,
    site: record.installation.id,
    login,
    serve,
    stop,
    async exerciseViewers({ begin, send, claim, sign, enter, origin, restart, watch }) {
      const subject = { ...login, browser: origin, installation: record.installation }
      const denied = await begin()
      await send("sign-in", claim(denied.p), 401, denied.token)
      const historyLogin = (baseline) => ({
        ...subject,
        diagnostic: { job: "build", access: "test_history", ...(baseline ? { baseline } : {}) },
      })
      const compare = historyLogin([prior.check.commit])
      const refused = await begin(compare)
      await send("sign-in", claim(refused.p), 401, refused.token)
      const detailed = { ...subject, diagnostic: { job: "build", access: "detailed_inspection" } }
      const deniedDetail = await begin(detailed)
      await send("sign-in", claim(deniedDetail.p), 401, deniedDetail.token)
      diagnostic.diagnosis = true
      diagnostic.timings = true
      diagnostic.test_history = true
      roster.check_readers[0].follow = "latest"
      install(revision)
      for (const baseline of [[prior.check.commit, prior.check.commit], [target.check.commit], ["bad"]])
        await send("challenge", { ...subject, diagnostic: { ...login.diagnostic, baseline } }, 400)
      const wrong = await begin()
      const signature = execFileSync(
        "/usr/bin/ssh-keygen",
        ["-q", "-Y", "sign", "-n", "danube-browser-check-v1", "-f", key],
        { input: JSON.stringify(wrong.p) + "\n", encoding: "utf8", stdio: "pipe" },
      )
      await send("sign-in", { challenge: wrong.p.challenge, signature }, 401, wrong.token)
      const pending = await begin()
      assert.equal(
        sign(pending.p).digest,
        createHash("sha256")
          .update(`danube-browser-timings-v1\n${JSON.stringify(pending.p)}\n`)
          .digest("hex"),
      )
      const reader = await enter(pending)
      const body = { kind: "timings", run: target.run }
      const get = async (who = reader, code = 200, request = body) => {
        const res = await send("job", request, code, who.token, who.scope)
        if (code === 200) {
          assert.equal(res.headers.get("danube-scope"), who.scope)
          return res.json()
        }
      }
      const basic = await enter(await begin({ ...subject, diagnostic: { job: "build", access: "status" } }))
      const inspect = { ...subject, diagnostic: { job: "build", access: "inspection" } }
      const inspection = await begin(inspect)
      assert.equal(
        sign(inspection.p).digest,
        createHash("sha256")
          .update(`danube-browser-inspection-v1\n${JSON.stringify(inspection.p)}\n`)
          .digest("hex"),
      )
      const viewer = await enter(inspection)
      const status = { kind: "status", run: target.run }
      const diagnosis = { kind: "diagnosis", run: target.run }
      await get(viewer, 403, diagnosis)
      await get(basic, 403, diagnosis)
      const detail = await begin(detailed)
      assert.equal(
        sign(detail.p).digest,
        createHash("sha256")
          .update(`danube-browser-detailed-inspection-v1\n${JSON.stringify(detail.p)}\n`)
          .digest("hex"),
      )
      const processReader = await enter(detail)
      assert.deepEqual(await get(processReader, 200, diagnosis), {
        status: await get(viewer, 200, status),
        attempts: [],
      })
      await get(processReader, 403, { ...diagnosis, run: prior.run })
      await get(processReader, 400, { ...diagnosis, job: "sibling" })
      await send("job-events", diagnosis, 403, processReader.token, processReader.scope)
      const stream = await watch(viewer, target.check, target.run)
      assert.deepEqual((await stream.next()).status, await get(viewer, 200, status))
      await stream.close()
      await get(viewer, 403)
      await get(viewer, 403, { ...status, run: prior.run })
      await send("output", { job: "build", run: target.run }, 403, viewer.token, viewer.scope)
      await get(basic, 403)
      await get(reader, 403, { ...body, kind: "status" })
      await get(reader, 403, { ...body, run: prior.run })
      await get(reader, 400, { ...body, job: "sibling" })
      await get(reader, 400, { ...body, baseline: [overlap.check.commit] })
      await send("job-events", body, 403, reader.token, reader.scope)
      const exact = await enter(await begin({ ...subject, diagnostic: { job: "build", access: "timings" } }))
      const late = await enter(
        await begin({ ...subject, diagnostic: { ...login.diagnostic, baseline: [overlap.check.commit] } }),
      )
      const read = await get()
      const historyChallenge = await begin(compare)
      assert.equal(
        sign(historyChallenge.p).digest,
        createHash("sha256")
          .update(`danube-browser-test-history-v1\n${JSON.stringify(historyChallenge.p)}\n`)
          .digest("hex"),
      )
      const history = await enter(historyChallenge)
      const query = { kind: "test_history", run: target.run }
      const testRead = (who = history, code = 200) => get(who, code, query)
      const single = await enter(await begin(historyLogin()))
      const competing = await enter(await begin(historyLogin([overlap.check.commit])))
      const reports = await enter(await begin({ ...subject, diagnostic: { job: "build", access: "tests" } }))
      await testRead(reader, 403)
      await testRead(reports, 403)
      await get(history, 403)
      await get(history, 403, { ...query, run: prior.run })
      await get(history, 400, { ...query, baseline: [overlap.check.commit] })
      await send("job-events", query, 403, history.token, history.scope)
      await testRead(competing, 409)
      const priorView = json("tests", prior.run, "build")
      const queued = await testRead()
      assert.deepEqual(queued, {
        run: target.run,
        job: "build",
        policy: priorView.policy,
        current: { commit: target.check.commit, state: "queued", outcome: null, attempts: [] },
        previous: [
          {
            commit: prior.check.commit,
            state: "finished",
            outcome: "succeeded",
            attempts: priorView.current.attempts,
          },
        ],
      })
      assert.deepEqual(
        queued.previous[0].attempts[0].cases.map((c) => c.result),
        ["failed", "passed"],
      )
      const direct = json("timings", target.run, "--estimates")
      assert.deepEqual(read, {
        run: target.run,
        job: "build",
        clock_regressed: false,
        steps: [{ phase: "queued", since: direct.recorded[0], elapsed_ms: null }],
        estimate: direct.estimates.jobs[0],
      })
      assert.equal(read.estimate.samples, 1)
      assert.deepEqual(await get(exact), { ...read, estimate: null })
      await get(late, 409)
      for (let i = 0; i < 2 && !json("timings", target.run).terminal; i++) cli("supervise", "--once")
      const final = json("timings", target.run)
      assert.equal(final.terminal, true)
      assert.equal(json("timings", overlap.run).terminal, true)
      await get(late, 409)
      await testRead(competing, 409)
      const completed = await testRead()
      const expected = json("tests", target.run, "build").current.attempts
      const observed = await get(viewer, 200, status)
      const { attempt } = observed
      assert.deepEqual(await get(processReader, 200, diagnosis), {
        status: observed,
        attempts: [{ attempt, exit_code: 0, memory: "no_kill", failed_cases: [] }],
      })
      assert.equal(attempt, expected[0].attempt)
      const report = { kind: "tests", run: target.run, attempt }
      const window = { run: target.run, job: "build", attempt, position: { kind: "tail" } }
      const logs = { kind: "logs", window }
      assert.deepEqual((await get(viewer, 200, report)).cases, expected[0].cases)
      assert.equal((await get(viewer, 200, logs)).records[0].text, "private")
      await get(basic, 403, report)
      await get(basic, 403, logs)
      await get(reports, 403, logs)
      await get(viewer, 403, query)
      const sibling = json("status", target.run).jobs[1].attempt
      await get(viewer, 404, { ...report, attempt: sibling })
      await get(viewer, 403, { kind: "logs", window: { ...window, job: "sibling", attempt: sibling } })
      await get(viewer, 404, { kind: "logs", window: { ...window, attempt: sibling } })
      assert.deepEqual(completed, {
        ...queued,
        current: {
          commit: target.check.commit,
          state: "finished",
          outcome: "succeeded",
          attempts: expected,
        },
      })
      assert.doesNotMatch(
        JSON.stringify(completed),
        /sibling|private|stdout|stderr|recorded|revision|source|worker|started/,
      )
      assert.ok(!JSON.stringify(completed).includes(prior.run))
      await get(history, 403, { kind: "tests", run: target.run, attempt: expected[0].attempt })
      assert.ok(final.jobs[0].steps.some((step) => step.native?.casket_us > 0))
      assert.ok(final.critical_path.length > 0)
      const steps = final.jobs[0].steps.map(({ from, native, ...step }) => ({
        ...step,
        since: final.recorded[from - 1],
      }))
      assert.deepEqual(await get(), { ...read, steps })
      assert.doesNotMatch(JSON.stringify(await get()), /sibling|private|stdout|stderr|recorded|revision/)
      const source = join(state, "objects", prior.source)
      renameSync(source, `${source}.held`)
      try {
        await get(reader, 409)
        await testRead(history, 409)
        writeFileSync(source, "altered comparison input")
        await get(reader, 409)
        await testRead(history, 409)
        assert.deepEqual(await testRead(single), { ...completed, previous: [] })
        assert.deepEqual(await get(exact), { ...read, steps, estimate: null })
      } finally {
        renameSync(`${source}.held`, source)
      }
      assert.deepEqual(await get(), { ...read, steps })
      await restart()
      await get(processReader, 401, diagnosis)
      await get(viewer, 401, logs)
      await get(reader, 401)
      await testRead(history, 401)
      const renewed = await enter(await begin(compare))
      assert.deepEqual(await testRead(renewed), completed)
      const resumed = await enter(await begin())
      const fresh = await enter(await begin(inspect))
      assert.deepEqual(await get(fresh, 200, status), observed)
      const selected = await begin({ ...inspect, follow: [validator] })
      assert.equal(
        sign(selected.p).digest,
        createHash("sha256")
          .update(`danube-browser-follow-inspection-v1\n${JSON.stringify(selected.p)}\n`)
          .digest("hex"),
      )
      const combined = await enter(selected)
      const pinned = await watch(combined, target.check, target.run)
      assert.deepEqual((await pinned.next()).status, observed)
      const branches = await watch(combined, { follow: [validator] })
      assert.equal((await branches.next()).branches[0].latest.run, target.run)
      assert.deepEqual(await get(combined, 200, report), await get(fresh, 200, report))
      assert.equal((await get(combined, 200, logs)).records[0].text, "private")
      await get(combined, 403, { ...status, run: overlap.run })
      assert.deepEqual(await get(resumed), { ...read, steps })
      cli("sessions", "revoke-person", member.id)
      await pinned.reset()
      await branches.reset()
      await get(fresh, 401, report)
      await get(fresh, 401, logs)
      await get(resumed, 401)
      await testRead(renewed, 401)
    },
  })
  await stop()
  execFileSync(controller, ["audit"], { env, cwd: state, stdio: "pipe" })
  console.log(
    "Passed: signed job inspection with and without branch activity, separate timing and history scopes, exact baseline, lost and altered evidence, late finish, restart, revocation and audit",
  )
}
