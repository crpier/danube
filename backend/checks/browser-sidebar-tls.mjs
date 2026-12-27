import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { promisify } from "node:util"
import { frames, openFeed, withBrowser } from "../../web/checks/browser-login.mjs"
import { nginx, verifyIngress } from "./nginx.mjs"

// Each Chromium context holds only its own host cookies. The test driver
// checks the challenge against its independent list before signing it.
async function post(page, action, body, scope, status = 200) {
  const response = await page.evaluate(
    async ({ action, body, scope }) => {
      const start = performance.now()
      const res = await fetch(`/dev/browser/${action}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Danube-Browser": "check-v1",
          ...(scope ? { "Danube-Scope": scope } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      })
      if (
        document.cookie ||
        res.headers.has("set-cookie") ||
        res.headers.get("cache-control") !== "no-store"
      ) {
        throw new Error("Unexpected cookie exposure or cache policy")
      }
      const data = res.ok ? await res.json() : null
      const end = performance.now()
      return {
        status: res.status,
        scope: res.headers.get("danube-scope"),
        data,
        at: performance.timeOrigin + end,
        duration: end - start,
      }
    },
    { action, body, scope },
  )
  assert.equal(response.status, status, action)
  if (scope && status === 200) assert.equal(response.scope, scope)
  return response
}

export async function sidebarTLS(options) {
  const { members, keys, all, login, browser, json, bin, cwd, env, commit } = options
  const ingress = process.env.DANUBE_TEST_NGINX ? nginx : undefined
  const subject = { registration: "activity" }
  await withBrowser({ ...options, ingress }, async ({ page, origin }) => {
    if (ingress) await verifyIngress(page)
    const viewers = []
    for (let i = 0; i < 20; i++) {
      const tab = i ? await page.context().browser().newPage() : page
      if (i) await tab.goto(origin)
      const registrations = i % 2 ? all.slice(1) : all.slice(0, 50)
      const follow = i % 2 ? registrations : registrations.toReversed()
      const query = { organization: login.organization, follow }
      const target = { ...login, ...query, person: members[i].id, browser: origin }
      const { data: packet } = await post(tab, "challenge", target)
      assert.deepEqual(packet.login, target)
      const signature = execFileSync(
        "/usr/bin/ssh-keygen",
        ["-q", "-Y", "sign", "-n", "danube-browser-activity-v1", "-f", keys[i]],
        { input: JSON.stringify(packet) + "\n", encoding: "utf8", stdio: "pipe" },
      )
      const { data: session } = await post(tab, "sign-in", { challenge: packet.challenge, signature })
      assert.deepEqual(session.login, target)
      const { scope } = session
      const direct = () => post(tab, "activity", query, scope)
      const { data: value } = await direct()
      assert.deepEqual(value.directory.registrations, registrations)
      assert.deepEqual(
        value.branches.map((row) => row.validator),
        follow,
      )
      await tab.evaluate(openFeed, { scope, subject, query })
      const feed = await frames(tab, subject, "view.current")
      assert.deepEqual(feed.events[0], { event: "activity.snapshot", data: value })
      viewers.push({ tab, scope, query, direct, value, team: i % 2, count: 1 })
    }
    assert.equal(new Set(viewers.map((v) => v.scope)).size, 20)
    // One direct read per distinct team view keeps the other requests
    // within the packaged listener's 24 simultaneous requests per IP.
    const change = async (validator, prior) => {
      const affected = viewers.filter((v) => v.query.follow.includes(validator))
      const teams = new Map(affected.map((v) => [v.team, v]))
      const args = prior ? ["cancel", prior] : ["poll", validator.registration]
      const { stdout } = await promisify(execFile)(bin, args, { env, cwd, timeout: 60000 })
      const run = prior ?? JSON.parse(stdout).receipt.run
      const direct = new Map()
      await Promise.all([...teams].map(async ([team, v]) => direct.set(team, await v.direct())))
      await Promise.all(
        affected.map(async (v) => {
          const feed = await frames(v.tab, subject, "activity.snapshot", ++v.count)
          const index = feed.events.findLastIndex((e) => e.event === "activity.snapshot")
          const { data } = feed.events[index]
          const reference = direct.get(v.team)
          assert.deepEqual(data, reference.data)
          const j = v.query.follow.indexOf(validator)
          const { latest } = data.branches[j]
          assert.equal(latest.run, run)
          assert.equal(latest.revision, prior ? 2 : 1)
          v.value.branches[j].latest = latest
          assert.deepEqual(data, v.value)
          assert.equal(feed.dom.length, v.count)
          const text = await v.tab.locator("body").innerText()
          assert.ok(text.includes(`${validator.registration}: ${run} / ${latest.revision} / ${latest.state}`))
          assert.ok(!text.includes(all[v.team ? 0 : 50].registration))
          browser.push({
            run,
            revision: latest.revision,
            dom: feed.dom.at(-1),
            at: feed.origin + feed.times[index] + feed.dom.at(-1),
            direct: reference.at,
            duration: teams.get(v.team) === v ? reference.duration : undefined,
          })
        }),
      )
      return run
    }
    commit("4.0.0")
    for (const v of [all[0], all[50], all[12], all[49]]) await change(v, await change(v))
    const removed = viewers.shift()
    json("sessions", "revoke-person", members[0].id)
    await frames(removed.tab, subject, "check.reset")
    assert.equal(await removed.tab.locator("body").innerText(), "")
    await post(removed.tab, "activity", removed.query, removed.scope, 401)
    await change(all[17], await change(all[17]))
    assert.equal(browser.length, 158)
    // Require a new cursor confirmation after the last replacement on
    // each stream. Earlier heartbeats cannot certify the final view.
    await Promise.all(
      viewers.map(async (v) => {
        await v.tab.waitForFunction(
          (key) => {
            const feed = globalThis.feeds[key]
            if (feed.error || feed.stale) throw new Error(feed.error ?? "Stale activity")
            return feed.events.at(-1).event === "view.current"
          },
          subject.registration,
          { timeout: 10000 },
        )
        assert.equal(
          await v.tab.evaluate((key) => globalThis.feeds[key].dom.length, subject.registration),
          v.count,
        )
      }),
    )
    for (const v of viewers) assert.deepEqual((await v.direct()).data, v.value)
    assert.deepEqual(await options.pressure(), { overflows: 0, timeouts: 0 })
  })
}
