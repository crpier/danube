// Optional A04 extension: the unprivileged browser has no access to
// controller files, operator headers, or either private signing key.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { copyFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { enroll, readerAccount } from "./login-keys.mjs"
import { queuedRetry } from "./retry-history.mjs"
import { nginx, verifyIngress } from "./nginx.mjs"
import { withBrowser } from "../../web/checks/browser-login.mjs"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const controller = join(root, "danube-controller")

// Runs inside Chromium. Each subscription starts from a complete
// projection and checks its own scope. Page reload destroys this state.
function client() {
  const post = async (action, body, scope) => {
    const res = await fetch(`/dev/browser/${action}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Danube-Browser": "check-v1",
        ...(scope ? { "Danube-Scope": scope } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    })
    if (document.cookie || res.headers.has("Set-Cookie") || res.headers.get("Cache-Control") !== "no-store")
      throw new Error("Unexpected cookie exposure or cache policy")
    if (res.ok && scope && res.headers.get("Danube-Scope") !== scope) throw new Error("Changed scope")
    return res
  }
  window.send = async ({ action, body, scope }) => {
    const res = await post(action, body, scope)
    return {
      code: res.status,
      digest: res.headers.get(action === "stop" ? "Danube-Stop" : "Danube-Retry"),
      data: res.ok && res.status !== 204 ? await res.json() : null,
    }
  }
  window.watch = async ({ run, scope, query, slots }) => {
    const type = slots ? "slots" : query ? "activity" : "job"
    const res = await post(`${type}-events`, query ?? { kind: "status", run }, scope)
    if (!res.ok) throw new Error(`Stream failed: ${res.status}`)
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ""
    const next = async () => {
      for (;;) {
        const end = /\r?\n\r?\n/.exec(buffer)
        if (!end) {
          const part = await reader.read()
          if (part.done) throw new Error("Unexpected disconnect")
          buffer += part.value
          continue
        }
        const frame = buffer.slice(0, end.index)
        buffer = buffer.slice(end.index + end[0].length)
        if (frame.startsWith(":") || /^event: *view.current$/m.test(frame)) continue
        if (frame.match(/^event: *(.+)$/m)?.[1] !== `${type}.snapshot` || /^id:/m.test(frame))
          throw new Error("Unexpected event")
        return JSON.parse(frame.match(/^data: *(.+)$/m)[1])
      }
    }
    if (query) window.capacity = next
    else window.next = next
    return next()
  }
}

export async function browserPair({ home, state, cwd, cli, env, generation, pin, image, remember, vm }) {
  const linked = Boolean(env.DANUBE_LINK_DIR)
  const json = (...args) => JSON.parse(cli(args))
  const git = (...args) =>
    execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
      cwd,
      env,
      encoding: "utf8",
    }).trim()
  git("init", "-q", "-b", "main")
  const file = join(cwd, "danube/pipelines/pair.blood")
  copyFileSync(join(import.meta.dirname, "pair.blood"), file)
  writeFileSync(join(cwd, "response"), "200\n")
  git("add", ".")
  git("commit", "-qm", "reviewed")
  const args = [
    "activate",
    "pair",
    git("rev-parse", "HEAD"),
    "main",
    "--pipeline",
    "pair",
    "--input",
    "response",
  ]
  const { after } = json(...args, "--plan")
  const { activation } = json(...args, "--expect", after.activation)
  const validator = { registration: "pair", activation }
  const route = [pin, image, "--validation", "pair", activation]
  if (linked) json("workers", "invite", generation, "0", ...route)
  json("workers", "allow", generation, linked ? "1" : "0", ...route)
  writeFileSync(file, "invalid branch validator")
  writeFileSync(join(cwd, "response"), "503\n")
  git("commit", "-qam", "proposed")
  const check = { ...validator, commit: git("rev-parse", "HEAD") }
  let server
  const serve = async (dir, origin) => {
    server = spawn(controller, ["serve"], {
      cwd: dir,
      env: { ...env, DANUBE_CHECK_ORIGIN: origin },
      stdio: ["ignore", "pipe", "inherit"],
    })
    const [base] = await once(createInterface({ input: server.stdout }), "line", {
      signal: AbortSignal.timeout(10000),
    })
    env.DANUBE_PORT = "auto"
    return base
  }
  const stop = async () => {
    delete env.DANUBE_PORT
    if (!server || server.exitCode !== null || server.signalCode) return
    const exited = once(server, "exit")
    server.kill("SIGKILL")
    await exited
  }
  let run, retryQueued, raced
  const ingress = process.env.DANUBE_TEST_NGINX ? nginx : undefined
  const browser = { home, state, serve, stop, retry: true, allowStop: true, ingress }
  await withBrowser(browser, async ({ page, origin, restart }) => {
    if (ingress) await verifyIngress(page)
    run = json("poll", "pair").receipt.run
    remember?.(run)
    cli(["supervise", "--once"])
    const initial = json("status", run)
    const [api, web] = initial.jobs
    assert.equal(api.outcome, "succeeded")
    assert.equal(web.state, "awaiting_retry")
    const { attempt, decision } = web.failure
    const login = join(home, "reader")
    const member = readerAccount("ada", login)
    const monitorKey = join(home, "monitor-key")
    const monitor = readerAccount("sam", monitorKey)
    const organization = { name: "north" }
    const subject = { kind: "member", id: member.id }
    const recipe = after.stages[0].jobs.find((j) => j.id === "web").recipe
    const roster = join(home, "members.json")
    writeFileSync(
      roster,
      JSON.stringify({
        members: [member, monitor],
        observed: new Date().toISOString(),
        check_organizations: [
          {
            id: organization,
            registrations: ["pair"],
            members: [
              { person: { name: member.id }, active: true, period: 1, teams: [] },
              { person: { name: monitor.id }, active: true, period: 1, teams: ["operators"] },
            ],
          },
        ],
        check_readers: [
          {
            organization,
            subject,
            validator,
            directory: "registrations",
            follow: "latest",
            work: "concurrent",
            capacity: "dedicated",
            diagnostic: { job: "web", recipe },
          },
          { organization, validator, subject: { kind: "team", id: "operators" }, capacity: "slots_only" },
        ],
        observers: [
          {
            organization,
            subject,
            job: "web",
            client: "review",
            seconds: 180,
            id: "repeat",
            resource: { kind: "validation_retry", ...validator, run },
            retry: { attempt, decision },
          },
        ],
      }),
    )
    const install = ["roster", "set", "new", roster]
    json(...install, "--expect", json(...install, "--plan").digest)
    enroll(json, monitor, monitorKey)
    const { plan, revision } = enroll(json, member, login)
    const installation = plan.impact.invitation.installation
    const target = {
      person: member.id,
      organization,
      check,
      installation,
      browser: origin,
      diagnostic: { job: "web", access: "status" },
    }
    const sign = (action, request, key, person = member.id) => {
      const path = join(home, "request.json")
      writeFileSync(path, JSON.stringify(request), { mode: 0o600 })
      const exec = (...tail) =>
        JSON.parse(
          execFileSync(
            join(root, "danube"),
            ["checks", action, origin, installation.id, person, path, ...tail],
            {
              cwd: home,
              env: {
                PATH: "/usr/bin",
                HOME: "/nonexistent",
                DANUBE_STATE: "/nonexistent",
                DANUBE_PORT: "auto",
              },
              encoding: "utf8",
            },
          ),
        )
      const preview = exec("--plan")
      if (action === "sign-browser-stop") {
        const { scope, ...expected } = request
        assert.deepEqual(preview.statement, { ...expected, session: preview.statement.session })
        assert.notEqual(preview.statement.session, scope)
      } else assert.deepEqual(preview.request, request)
      return { digest: preview.digest, body: exec("--expect", preview.digest, "--key", key) }
    }
    const send = async (action, body, scope, code = 200, digest = null) => {
      const reply = await page.evaluate((q) => window.send(q), { action, body, scope })
      assert.equal(reply.code, code, action)
      assert.equal(reply.digest, digest)
      return reply.data
    }
    const enter = async (request = target) => {
      const challenge = await send("challenge", request)
      const receipt = await send("sign-in", sign("sign-browser", challenge, login).body)
      assert.deepEqual(receipt.login, request)
      return receipt.scope
    }
    const watch = (scope) => page.evaluate((q) => window.watch(q), { run, scope })
    const direct = async (scope) => ({
      verdict: await send("verdict", check, scope),
      status: await send("job", { kind: "status", run }, scope),
    })
    await page.evaluate(client)
    const query = { organization, follow: [validator], work: "concurrent" }
    const inventory = { ...query, capacity: "dedicated" }
    const activity = async (state) => {
      const request = { ...target, ...query, directory: "registrations" }
      const challenge = await send("challenge", request)
      const receipt = await send("sign-in", sign("sign-browser", challenge, login).body)
      const snapshot = await send("activity", query, receipt.scope)
      assert.equal("capacity" in snapshot.branches[0], false)
      await send("activity", inventory, receipt.scope, 403)
      const [{ latest, work }] = snapshot.branches
      assert.equal(latest.run, run)
      assert.equal(latest.state, state === "finished" ? "failed" : "pending")
      if (state === "finished") assert.deepEqual(work, { active: [], completed: latest })
      else {
        assert.equal(work.completed, null)
        assert.equal(work.active.length, 1)
        const [{ admitted, ...summary }] = work.active
        assert.ok(Number.isFinite(Date.parse(admitted)))
        assert.deepEqual(summary, {
          verdict: latest,
          cancelling: false,
          queued: 0,
          preparing: 0,
          running: 0,
          awaiting_retry: 0,
          [state]: 1,
        })
      }
      assert.ok(!JSON.stringify(snapshot).includes(api.attempt))
      await send("sign-out", {}, receipt.scope, 204)
    }
    await activity("awaiting_retry")
    const sibling = await send("challenge", { ...target, diagnostic: { job: "api", access: "status" } })
    await send("sign-in", sign("sign-browser", sibling, login).body, undefined, 401)
    const scope = await enter()
    const pending = await watch(scope)
    assert.deepEqual(pending, await direct(scope))
    assert.equal(pending.status.previous, attempt)
    assert.equal(pending.status.state, "awaiting_retry")
    const authorize = () => {
      const invitation = json(
        "access",
        "invite",
        member.id,
        revision,
        "review",
        run,
        "web",
        "180",
        "--organization",
        "north",
        "--retry",
        attempt,
        String(decision),
      )
      return sign("sign-browser-retry", { login: target, scope, invitation }, `${login}-signing`)
    }
    const orders = [authorize(), authorize()]
    const results = await Promise.all(
      orders.map(({ body }) =>
        page.evaluate((body) => window.send({ action: "retry", body, scope: body.request.scope }), body),
      ),
    )
    assert.deepEqual(results.map((r) => r.code).sort(), [201, 409])
    const i = results.findIndex((r) => r.code === 201)
    const { body, digest } = orders[i]
    const ack = results[i].data
    assert.equal(results[i].digest, digest)
    assert.equal(ack.revision, initial.revision + 1)
    const queued = await page.evaluate(() => window.next())
    assert.deepEqual(queued, await direct(scope))
    assert.equal(queued.status.state, "queued")
    assert.equal(queued.verdict.revision, ack.revision)
    await page.reload()
    await page.evaluate(client)
    assert.equal((await send("session", {})).scope, scope)
    assert.deepEqual(await send("retry", body, scope, 200, digest), ack)
    assert.deepEqual(await watch(scope), queued)
    await restart(() =>
      queuedRetry({
        state,
        cli,
        run,
        revision: ack.revision,
        signatureKey: `${login}-signing`,
        secrets: [scope, ...orders.map(({ body }) => body.request.invitation.challenge)],
      }),
    )
    await send("session", {}, undefined, 401)
    await send("retry", body, scope, 401)
    await activity("queued")
    const renewed = await enter({ ...target, ...inventory, directory: "registrations" })
    assert.notEqual(renewed, scope)
    assert.deepEqual(await watch(renewed), queued)
    const available = { slots: 1, reserved: 0, cleanup: 0 }
    // A separate browser context and team with only slot access. Even
    // possession of the exact commit cannot open a verdict session.
    const isolated = await page.context().browser().newPage()
    await isolated.goto(origin)
    await isolated.evaluate(client)
    const request = async (action, body, scope, code = 200) => {
      const reply = await isolated.evaluate((q) => window.send(q), { action, body, scope })
      assert.equal(reply.code, code, action)
      return reply.data
    }
    const asMonitor = async (fields, status = 200) => {
      const challenge = await request("challenge", {
        person: monitor.id,
        installation,
        organization,
        browser: origin,
        ...fields,
      })
      return request(
        "sign-in",
        sign("sign-browser", challenge, monitorKey, monitor.id).body,
        undefined,
        status,
      )
    }
    await asMonitor({ check }, 401)
    await asMonitor({ follow: [validator] }, 401)
    const resources = { organization, follow: [validator] }
    const { scope: monitorScope } = await asMonitor({ follow: [validator], capacity: "slots_only" })
    const observe = (dedicated) => ({ resources: [{ validator, dedicated }] })
    const usage = () => request("slots", resources, monitorScope)
    const nextUsage = () => isolated.evaluate(() => window.capacity())
    assert.deepEqual(await usage(), observe(available))
    for (const [action, body] of [
      ["verdict", check],
      ["job", { kind: "status", run }],
      ["branches", { follow: [validator] }],
      ["activity", inventory],
    ]) {
      await request(action, body, monitorScope, 403)
    }
    assert.deepEqual(
      await isolated.evaluate((q) => window.watch(q), {
        scope: monitorScope,
        query: resources,
        slots: true,
      }),
      observe(available),
    )
    const capacity = async () => page.evaluate(() => window.capacity())
    const inspect = async () => send("activity", inventory, renewed)
    const firstView = await page.evaluate((q) => window.watch(q), { scope: renewed, query: inventory })
    assert.deepEqual(firstView, await inspect())
    retryQueued = firstView.branches[0].capacity.dedicated.oldest_queued
    assert.ok(Date.parse(retryQueued) > Date.parse(firstView.branches[0].work.active[0].admitted))
    assert.deepEqual(firstView.branches[0].capacity, {
      dedicated: { ...available, oldest_queued: retryQueued, wait: "dispatch" },
    })
    await send("activity", query, renewed, 403)
    cli(["supervise", "--once"])
    for (const phase of ["preparing", "running", "finished"]) {
      const snapshot = await page.evaluate(() => window.next())
      const view = await capacity()
      assert.deepEqual(view.branches[0].latest, snapshot.verdict)
      assert.deepEqual(view.branches[0].capacity, {
        dedicated: { slots: 1, reserved: 1, cleanup: phase === "finished" ? 1 : 0 },
      })
      for (const hidden of [pin, generation, attempt, api.attempt, snapshot.status.attempt]) {
        if (hidden) assert.ok(!JSON.stringify(view).includes(hidden))
      }
      assert.equal(snapshot.status.state, phase)
      assert.equal(snapshot.status.previous, attempt)
      assert.equal(snapshot.status.job, "web")
      assert.ok(!JSON.stringify(snapshot).includes(api.attempt))
      if (phase === "finished") assert.deepEqual(snapshot, await direct(renewed))
    }
    // Neither cleanup nor approval changes advance the run revision.
    const released = await capacity()
    for (const row of [
      { slots: 1, reserved: 1, cleanup: 0 },
      { slots: 1, reserved: 1, cleanup: 1 },
      available,
    ]) {
      assert.deepEqual(await nextUsage(), observe(row))
    }
    assert.deepEqual(await usage(), observe(available))
    assert.deepEqual(released, await inspect())
    assert.deepEqual(released.branches[0].capacity, { dedicated: available })
    const revisionBefore = linked ? 2 : 1
    json("workers", "withdraw", generation, String(revisionBefore), pin)
    const withdrawn = await capacity()
    assert.deepEqual(await nextUsage(), observe(null))
    assert.deepEqual(await usage(), observe(null))
    assert.deepEqual(withdrawn, await inspect())
    assert.deepEqual(withdrawn.branches[0].capacity, { dedicated: null })
    assert.deepEqual(withdrawn.branches[0].latest, released.branches[0].latest)
    if (linked) json("workers", "invite", generation, String(revisionBefore + 1), ...route)
    json("workers", "allow", generation, String(revisionBefore + (linked ? 2 : 1)), ...route)
    assert.deepEqual(await capacity(), released)
    assert.deepEqual(await nextUsage(), observe(available))
    await request("sign-out", {}, monitorScope, 204)
    await request("slots", resources, monitorScope, 401)
    await isolated.close()
    assert.deepEqual(await inspect(), released)
    const done = json("status", run)
    const second = done.jobs[1]
    assert.deepEqual(done.jobs[0], api)
    assert.deepEqual(second.failure, { ...web.failure, choice: "retry" })
    assert.notEqual(second.attempt, attempt)
    assert.equal(second.outcome, "failed")
    for (const id of [attempt, second.attempt]) assert.equal(cli(["logs", id, "--service"]).trim(), "seeded")
    assert.equal(json("access", "history", run).events.filter((e) => e.action === "retry").length, 1)
    await send("sign-out", {}, renewed, 204)
    await activity("finished")
    // Two queued jobs compete for a single dedicated slot. The second
    // wait must survive the first job's report and retirement unchanged.
    const observer = await enter({
      ...inventory,
      directory: "registrations",
      person: member.id,
      installation,
      browser: origin,
    })
    const previous = await page.evaluate((q) => window.watch(q), { scope: observer, query: inventory })
    assert.deepEqual(previous, released)
    git("commit", "--allow-empty", "-qm", "observe the queue")
    const nextRun = json("poll", "pair").receipt.run
    remember?.(nextRun)
    const admitted = await capacity()
    const row = admitted.branches[0]
    assert.equal(row.latest.run, nextRun)
    const since = row.work.active[0].admitted
    assert.equal(row.work.active[0].queued, 2)
    assert.deepEqual(row.capacity.dedicated, { ...available, oldest_queued: since, wait: "dispatch" })
    cli(["supervise", "--once"])
    for (const wait of ["slots_full", "slots_full", "cleanup", "dispatch"]) {
      const {
        branches: [current],
      } = await capacity()
      assert.equal(current.latest.run, nextRun)
      assert.equal(current.work.active[0].queued, 1)
      assert.deepEqual(current.capacity.dedicated, {
        slots: 1,
        reserved: wait === "dispatch" ? 0 : 1,
        cleanup: wait === "cleanup" ? 1 : 0,
        oldest_queued: since,
        wait,
      })
    }
    for (const phase of ["preparing", "running", "awaiting_retry", "retired"]) {
      const view = await capacity()
      const current = view.branches[0]
      assert.equal(current.work.active[0][phase === "retired" ? "awaiting_retry" : phase], 1)
      assert.deepEqual(current.capacity.dedicated, {
        slots: 1,
        reserved: phase === "retired" ? 0 : 1,
        cleanup: phase === "awaiting_retry" ? 1 : 0,
      })
      if (phase === "retired") assert.deepEqual(view, await send("activity", inventory, observer))
    }
    cli(["cancel", nextRun])
    assert.equal((await capacity()).branches[0].latest.state, "cancelled")
    await send("sign-out", {}, observer, 204)

    // Two independently signed browser sessions race a whole-run stop
    // against one failed job's retry. No supervisor runs between decisions.
    git("commit", "--allow-empty", "-qm", "competing decisions")
    const contested = { ...validator, commit: git("rev-parse", "HEAD") }
    raced = json("poll", "pair").receipt.run
    remember?.(raced)
    cli(["supervise", "--once"])
    const pendingRun = json("status", raced)
    const failed = pendingRun.jobs[1].failure
    assert.equal(pendingRun.jobs[1].state, "awaiting_retry")
    const policy = json("roster", "show").record.roster
    policy.observed = new Date().toISOString()
    policy.observers[0].resource.run = raced
    policy.observers[0].retry = { attempt: failed.attempt, decision: failed.decision }
    policy.stops = [{ organization, validator, subject, run: raced }]
    writeFileSync(roster, JSON.stringify(policy))
    const update = ["roster", "set", revision, roster]
    const fresh = json(...update, "--expect", json(...update, "--plan").digest)
    const statusLogin = { ...target, check: contested }
    const retryScope = await enter(statusLogin)
    const invitation = json(
      "access",
      "invite",
      member.id,
      fresh.revision,
      "review",
      raced,
      "web",
      "180",
      "--organization",
      "north",
      "--retry",
      failed.attempt,
      String(failed.decision),
    )
    const retry = sign(
      "sign-browser-retry",
      { login: statusLogin, scope: retryScope, invitation },
      `${login}-signing`,
    )
    const stopper = await page.context().browser().newPage()
    await stopper.goto(origin)
    await stopper.evaluate(client)
    const post = (tab, action, body, scope) => tab.evaluate((q) => window.send(q), { action, body, scope })
    const exact = { person: member.id, organization, check: contested, installation, browser: origin }
    const challenge = await post(stopper, "challenge", exact)
    const session = await post(stopper, "sign-in", sign("sign-browser", challenge.data, login).body)
    assert.equal(session.code, 200)
    const stopScope = session.data.scope
    const stopAt = (revision) =>
      sign("sign-browser-stop", { login: exact, scope: stopScope, run: raced, revision }, `${login}-signing`)
    const initialStop = stopAt(pendingRun.revision)
    const cancel = (order) => post(stopper, "stop", order.body, stopScope)
    const repeat = () => post(page, "retry", retry.body, retryScope)
    // Alternate launch order across transports. Either request can win.
    const [stopped, retried] = linked
      ? (await Promise.all([repeat(), cancel(initialStop)])).reverse()
      : await Promise.all([cancel(initialStop), repeat()])
    assert.deepEqual([stopped.code, retried.code].sort(), [201, 409])
    const won = retried.code === 201
    assert.equal(json("status", raced).revision, pendingRun.revision + 1)
    let order = initialStop
    let receipt = stopped
    if (won) {
      assert.equal(retried.digest, retry.digest)
      assert.equal((await cancel(initialStop)).code, 409)
      const current = await post(stopper, "verdict", contested, stopScope)
      assert.equal(current.data.revision, retried.data.revision)
      order = stopAt(current.data.revision)
      receipt = await cancel(order)
    }
    assert.equal(receipt.code, 201)
    assert.equal(receipt.digest, order.digest)
    await stopper.reload()
    await stopper.evaluate(client)
    assert.deepEqual(await cancel(order), { ...receipt, code: 200 })
    const closed = json("status", raced)
    assert.equal(closed.conclusion, "cancelled")
    assert.equal(closed.revision, pendingRun.revision + (won ? 2 : 1))
    assert.deepEqual(closed.jobs[0], pendingRun.jobs[0])
    assert.equal(closed.jobs[1].failure.attempt, failed.attempt)
    assert.equal(json("diagnose", raced).browser_stop.digest, order.digest)
    assert.equal(
      json("access", "history", raced).events.filter((e) => e.action === "retry").length,
      Number(won),
    )
    await stopper.close()
    await send("sign-out", {}, retryScope, 204)
    console.log(
      JSON.stringify({
        exercise: "browser-pair",
        linked,
        ...(ingress ? { ingress: "nginx", protocol: "h2" } : {}),
        ...(vm ? { boot: vm.boot, worker: vm.worker, uid: vm.uid } : {}),
        run,
        first: attempt,
        second: second.attempt,
        api: api.attempt,
        raced,
        winner: won ? "retry" : "stop",
        stopRevision: closed.revision,
      }),
    )
  })
  execFileSync(controller, ["audit"], { env, cwd: state })
  const db = new DatabaseSync(join(state, "danube.db"), { readOnly: true })
  try {
    const queued = db
      .prepare("SELECT recorded FROM transitions WHERE run=? AND request_key LIKE 'retry-signed-%'")
      .all(run)
    assert.deepEqual(
      queued.map((row) => row.recorded),
      [retryQueued],
    )
    const rows = db.prepare("SELECT released FROM reservations WHERE run=?").all(run)
    assert.equal(rows.length, 3)
    assert.ok(rows.every((row) => row.released > 0))
    const claimed = db.prepare("SELECT released FROM reservations WHERE run=?").all(raced)
    assert.equal(claimed.length, 2)
    assert.ok(claimed.every((row) => row.released > 0))
    if (vm) {
      const all = db.prepare("SELECT run,attempt,released FROM reservations").all()
      assert.equal(all.length, 7)
      assert.ok(all.every((row) => row.released > 0))
      await vm.retired(new Map(all.map(({ attempt, run }) => [attempt, run])))
    }
  } finally {
    db.close()
  }
}

if (import.meta.main) {
  for (const runner of ["slots", "linked"])
    execFileSync(process.execPath, [join(import.meta.dirname, `${runner}.mjs`), "--browser-pair"], {
      stdio: "inherit",
    })
  if (process.env.DANUBE_TEST_WORKER_VM === "1")
    execFileSync(process.execPath, [join(import.meta.dirname, "slots.mjs"), "--browser-vm"], {
      stdio: "inherit",
    })
}
