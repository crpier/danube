import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { withBrowser } from "../../web/checks/browser-login.mjs"
import { enroll, readerAccount } from "./login-keys.mjs"
import { nginx } from "./nginx.mjs"

export async function inspection({
  home,
  cwd,
  bin,
  env,
  cli,
  json,
  state,
  git,
  serve,
  stop,
  controller,
  wheel,
}) {
  env.DANUBE_LOCAL_BUDGET = "build"
  env.DANUBE_IMAGE = "62ac3f2f48ceaee3c4216d5d73b805ec647abdc5de07afbf0f7bca0f7369a71d"
  cpSync(wheel, cwd, { recursive: true })
  const script = join(cwd, "tests/greeting.py")
  writeFileSync(script, 'for i in range(60): print("Greeting:", i)\n' + readFileSync(script, "utf8"))
  git("add", ".")
  git("commit", "-qm", "Package check")
  const connect = ["connect", "--repository", "river", "main"]
  json(...connect, "--expect", json(...connect, "--plan").id)
  const registration = "wheel"
  const files = [
    "pyproject.toml",
    "src/river/__init__.py",
    "src/river/py.typed",
    "tests/greeting.py",
    "tests/fixture.txt",
  ]
  const args = [
    "activate",
    registration,
    "--connection",
    "river",
    "--pipeline",
    "verify",
    "--input",
    "name.txt",
    ...files.flatMap((f) => ["--fixed", f]),
  ]
  const { after } = json(...args, "--plan")
  const { activation } = json(...args, "--expect", after.activation)
  const validator = { registration, activation }
  const activity = process.argv.includes("--activity")
  const additional = []
  if (activity) {
    for (const name of ["docs", "api"]) {
      const request = args.with(1, name)
      const pin = json(...request, "--plan").after.activation
      additional.push({ registration: name, activation: json(...request, "--expect", pin).activation })
    }
  }
  const [docs, api] = additional
  const key = join(home, "ada")
  const member = readerAccount("ada", key)
  const organization = { name: "north" }
  const job = "suite"
  const draft = [
    "roster",
    "first-reader",
    organization.name,
    member.id,
    `${key}-signing.pub`,
    registration,
    activation,
  ]
  const inspect = [
    ...draft,
    ...(activity ? ["--activity"] : []),
    "--job",
    job,
    "--tests",
    "--logs",
    "--diagnosis",
  ]
  const refused = (args, reason) => {
    const result = spawnSync(bin, args, { env, cwd, encoding: "utf8" })
    assert.equal(result.status, 2)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, reason)
  }
  refused(draft.with(-1, "0".repeat(64)), /current unpaused activation/)
  refused(draft.with(4, key), /signing public key/)
  refused([...draft, "--job", "unknown"], /activation preview/)
  refused([...inspect, "--logs"], /Usage/)
  refused([...inspect, "--activity"], /Usage/)
  cli("pause", registration, activation)
  refused(inspect, /current unpaused activation/)
  cli("unpause", registration, activation)
  const subject = { kind: "member", id: member.id }
  assert.deepEqual(json(...draft).check_readers, [{ organization, validator, subject }])
  writeFileSync(join(cwd, "name.txt"), "Delta\n")
  git("commit", "-qam", "Break the greeting")
  const check = { ...validator, commit: git("rev-parse", "HEAD") }
  const { run } = json("poll", registration, "--track", activation)
  cli("supervise", "--once")
  const suite = json("status", run).jobs[1]
  assert.equal(suite.state, "awaiting_retry", JSON.stringify(suite))
  const diagnostic = { job, recipe: after.stages[1].jobs[0].recipe, tests: true, logs: true, diagnosis: true }
  const file = join(home, "members.json")
  const proposal = json(...inspect)
  assert.deepEqual(proposal, {
    observed: proposal.observed,
    members: [member],
    check_organizations: [
      {
        id: organization,
        registrations: [registration],
        members: [{ person: { name: member.id }, active: true, period: 1 }],
      },
    ],
    check_readers: [
      {
        organization,
        validator,
        subject,
        diagnostic,
        ...(activity && { directory: "registrations", follow: "latest" }),
      },
    ],
  })
  if (activity) {
    proposal.check_organizations[0].registrations = ["api", "docs", registration]
    for (const v of additional)
      proposal.check_readers.push({
        organization,
        validator: v,
        subject,
        directory: "registrations",
        ...(v === docs && { follow: "latest" }),
      })
  }
  refused(["roster", "show"], /No installed roster/)
  writeFileSync(file, JSON.stringify(proposal))
  const set = ["roster", "set", "new", file]
  refused(set, /Preview organization access/)
  const { digest } = json(...set, "--plan")
  writeFileSync(file, JSON.stringify({ ...proposal, check_readers: [{ organization, validator, subject }] }))
  refused([...set, "--expect", digest], /differ from preview/)
  writeFileSync(file, JSON.stringify(proposal))
  const {
    record: { installation },
  } = json(...set, "--expect", digest)
  refused(inspect, /Existing roster/)
  enroll(json, member, key)
  const ingress = (options) => nginx({ ...options, inspection: true })
  await withBrowser({ home, state, serve, stop, ingress }, async ({ page, origin }) => {
    page.setDefaultTimeout(6000)
    const calls = []
    const errors = []
    page.on("pageerror", (e) => errors.push(e.message))
    page.on("request", (r) => {
      if (r.method() !== "POST") return
      calls.push({ path: new URL(r.url()).pathname, body: r.postDataJSON(), headers: r.headers() })
    })
    assert.equal(
      await page.evaluate(() => performance.getEntriesByType("navigation")[0].nextHopProtocol),
      "h2",
    )
    const button = (name) => page.getByRole("button", { name, exact: true })
    const visible = (locator) => locator.waitFor({ state: "visible" })
    const port = String(JSON.parse(readFileSync(join(state, ".connection.json"))).port)
    const lookup = (...question) => [
      "checks",
      port,
      member.id,
      ...question,
      "--organization",
      organization.name,
      "--installation",
      installation.id,
      "--key",
      key,
    ]
    const directory = lookup("--directory")
    const latest = (v) => lookup(v.registration, v.activation, "--latest")
    const result = (v, code) => {
      const read = spawnSync(bin, latest(v), { env, cwd })
      assert.equal(read.status, code, read.stderr.toString())
      return JSON.parse(read.stdout)
    }
    const signIn = async (target, useFile = false, details = false) => {
      const inputs = {
        person: member.id,
        organization: organization.name,
        installation: installation.id,
        ...(!useFile && target),
        job,
      }
      for (const [name, value] of Object.entries(inputs))
        await page.locator(`input[name="${name}"]`).fill(value)
      if (useFile) {
        const verdict = spawnSync(
          bin,
          activity ? latest(validator) : ["verdict", registration, activation, target.commit],
          { env, cwd },
        )
        assert.equal(verdict.status, 3)
        const field = page.getByLabel(/CLI verdict/)
        const choose = (buffer) =>
          field.setInputFiles({ name: "verdict.json", mimeType: "application/json", buffer })
        await choose(Buffer.from(JSON.stringify({ ...JSON.parse(verdict.stdout), person: "other" })))
        await visible(page.getByText(/Choose a current branch verdict/))
        assert.equal(await page.locator('input[name="commit"]').inputValue(), "")
        await choose(verdict.stdout)
      }
      const diagnosis = page.getByRole("checkbox", { name: /Include exit codes/ })
      assert.equal(await diagnosis.isChecked(), false)
      if (details) await diagnosis.check()
      const sidebar = page.getByRole("checkbox", { name: /Show accessible/ })
      assert.equal(await sidebar.count(), Number(activity))
      if (activity) {
        assert.equal(await sidebar.isChecked(), false)
        if (details) {
          await sidebar.check()
          const field = page.getByLabel(/CLI directory/)
          const choose = (content) =>
            field.setInputFiles({
              name: "directory.json",
              mimeType: "application/json",
              buffer: Buffer.from(JSON.stringify(content)),
            })
          await choose({ organization, registrations: [validator, validator] })
          await visible(page.getByText(/Choose a registration directory/))
          const entries = json(...directory)
          assert.deepEqual(entries, { organization, registrations: [api, docs, validator] })
          await choose(entries)
          await page.getByRole("checkbox", { name: /^docs / }).check()
          assert.equal(await page.getByRole("checkbox", { name: /^api / }).isChecked(), false)
        }
      }
      await button("Review request").click()
      if (details) await visible(page.getByText("Status, diagnosis, tests and saved logs"))
      await visible(page.getByText(target.commit, { exact: true }))
      const download = page.waitForEvent("download")
      await button("Download challenge").click()
      const path = join(home, "challenge.json")
      await (await download).saveAs(path)
      const sign = (...tail) =>
        execFileSync(bin, ["checks", "sign-browser", origin, installation.id, member.id, path, ...tail], {
          cwd: home,
          env: { PATH: "/usr/bin", HOME: "/nonexistent" },
          stdio: "pipe",
        })
      const plan = JSON.parse(sign("--plan"))
      assert.deepEqual(plan.request.login, {
        person: member.id,
        installation,
        organization,
        browser: origin,
        check: target,
        diagnostic: { job, access: details ? "detailed_inspection" : "inspection" },
        ...(activity && details && { directory: "registrations", follow: [validator, docs] }),
      })
      if (activity && details)
        assert.equal(
          plan.digest,
          createHash("sha256")
            .update(`danube-browser-activity-inspection-v1\n${JSON.stringify(plan.request)}\n`)
            .digest("hex"),
        )
      await page.getByLabel(/Choose signed response/).setInputFiles({
        name: "response.json",
        mimeType: "application/json",
        buffer: sign("--expect", plan.digest, "--key", key),
      })
    }
    const logs = () => calls.filter((c) => c.body.kind === "logs").map((c) => c.body.window)
    try {
      refused(directory.with(1, "auto"), /Usage/)
      refused(directory.with(-3, "0".repeat(64)), /refused/i)
      refused([...latest(validator), "--job", job, "status"], /Usage/)
      if (activity) {
        assert.equal(result(docs, 3), null)
        refused(latest(api), /refused/i)
        assert.deepEqual(result(validator, 3).subject, check)
      } else {
        refused(directory, /refused/i)
        refused(latest(validator), /refused/i)
      }
      const diagnosticArgs = [
        "checks",
        port,
        member.id,
        registration,
        activation,
        check.commit,
        "--organization",
        organization.name,
        "--key",
        key,
        "--job",
        job,
        "diagnose",
      ]
      const failed = {
        attempt: suite.failure.attempt,
        reason: "nonzero_exit",
        exit_code: 1,
        memory: "no_kill",
        failed_cases: [],
      }
      assert.deepEqual(json(...diagnosticArgs).attempts, [failed])
      await signIn(check, true, true)
      const sidebar = page.getByRole("region", { name: "Branch activity" })
      const current = async () => {
        if (!activity) return
        await visible(sidebar.getByText("wheel · Pending"))
        await visible(sidebar.getByText("docs · No runs"))
        await visible(sidebar.getByText("api", { exact: true }))
        await visible(sidebar.getByText(check.commit))
        assert.deepEqual(calls.filter((c) => c.path.endsWith("/activity-events")).at(-1).body, {
          organization,
          follow: [validator, docs],
        })
      }
      await current()
      const reason = page.getByText("Command failed · Exit code 1", { exact: true })
      await visible(reason)
      await visible(page.getByText("greeting", { exact: true }))
      await visible(page.getByText("Awaiting retry", { exact: true }))
      assert.deepEqual(logs(), [])
      assert.equal(await page.evaluate(() => document.cookie), "")
      await button("Logs").click()
      await visible(page.getByText(/AssertionError/).last())
      assert.equal(logs()[0].attempt, suite.failure.attempt)
      await button("Earlier").click()
      await visible(page.getByText(/Greeting: 0$/).last())
      await button("Later").click()
      await visible(page.getByText(/Greeting: 59$/).last())
      await page.getByRole("searchbox").fill("Greeting: 23")
      await button("Search").click()
      await visible(page.getByText(/Greeting: 23$/).last())
      assert.equal(await page.locator("pre div").count(), 1)
      await page.setViewportSize({ width: 360, height: 740 })
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      const before = logs().length
      // Interrupt only the current response reader. Subsequent requests
      // must recheck the session over HTTPS before reading any evidence.
      await page.addInitScript(() => {
        const request = window.fetch
        window.fetch = async (...args) => {
          const response = await request(...args)
          const drop =
            args[0] === "/dev/browser/job-events"
              ? "dropFeed"
              : args[0] === "/dev/browser/activity-events"
                ? "dropActivity"
                : undefined
          if (!drop || window[drop]) return response
          const reader = response.body.getReader()
          window[drop] = () => reader.cancel()
          return new Response(
            new ReadableStream({
              async pull(controller) {
                const { done, value } = await reader.read()
                if (done) controller.close()
                else controller.enqueue(value)
              },
              cancel() {
                return reader.cancel()
              },
            }),
            { status: response.status, headers: response.headers },
          )
        }
      })
      await page.reload()
      await visible(button("Resume"))
      assert.equal(await sidebar.count(), 0)
      assert.doesNotMatch(await page.innerText("body"), /Greeting|greeting|AssertionError/)
      await button("Resume").click()
      await current()
      await visible(page.getByText("greeting", { exact: true }))
      await visible(reason)
      if (activity) {
        const begin = calls.length
        const renewed = page.waitForRequest((r) => r.url().endsWith("/activity-events"))
        await page.evaluate(() => window.dropActivity())
        await renewed
        await current()
        await visible(reason)
        assert.deepEqual(
          calls.slice(begin).map((c) => c.path),
          ["/dev/browser/session", "/dev/browser/activity-events"],
        )
      }
      const reconnect = calls.length
      const evidence = page.waitForRequest(
        (r) => r.url().endsWith("/job") && r.postDataJSON().kind === "tests",
      )
      await page.evaluate(() => window.dropFeed())
      await evidence
      await visible(reason)
      await current()
      assert.equal(calls[reconnect].path, "/dev/browser/session")
      assert.equal(
        calls.slice(reconnect).filter((c) => c.path.endsWith("/activity-events")).length,
        Number(activity),
      )
      assert.deepEqual(
        calls
          .slice(reconnect)
          .filter((c) => !c.path.endsWith("/activity-events"))
          .map((c) => c.path.split("/").at(-1)),
        ["session", "verdict", "job-events", "job", "job"],
      )
      await visible(page.getByText("greeting", { exact: true }))
      cli("retry", run, job, suite.failure.attempt, String(suite.failure.decision))
      cli("supervise", "--once")
      const retry = json("status", run).jobs[1]
      assert.equal(retry.outcome, "failed")
      assert.deepEqual(json(...diagnosticArgs).attempts, [failed, { ...failed, attempt: retry.attempt }])
      await visible(page.getByRole("combobox"))
      await visible(reason)
      await visible(page.getByText("greeting", { exact: true }))
      assert.equal(logs().length, before)
      await button("Logs").click()
      await visible(page.getByText(/AssertionError/).last())
      assert.equal(logs().at(-1).attempt, retry.attempt)
      await page.getByRole("combobox").selectOption("first")
      await visible(reason)
      await visible(page.getByText("greeting", { exact: true }))
      await button("Logs").click()
      await visible(page.getByText(/AssertionError/).last())
      assert.equal(logs().at(-1).attempt, suite.failure.attempt)
      writeFileSync(join(cwd, "name.txt"), "Danube\n")
      git("commit", "-qam", "Fix the greeting")
      const corrected = { ...validator, commit: git("rev-parse", "HEAD") }
      const poll = () => json("poll", registration, "--track", activation)
      let admission
      if (activity) {
        await visible(sidebar.getByText("wheel · Failed"))
        assert.deepEqual(result(validator, 1).subject, check)
        const reads = calls.length
        cli("pause", api.registration, api.activation)
        await sidebar.getByText("Also accessible").waitFor({ state: "detached" })
        cli("unpause", api.registration, api.activation)
        await visible(sidebar.getByText("Also accessible"))
        admission = poll()
        await visible(sidebar.getByText("Different commit"))
        await visible(sidebar.getByText(corrected.commit))
        cli("supervise", "--once")
        await visible(sidebar.getByText("wheel · Passed"))
        assert.deepEqual(result(validator, 0).subject, corrected)
        await visible(page.locator("main").getByText(check.commit))
        await visible(page.getByText(/AssertionError/).last())
        assert.equal(await page.getByRole("combobox").inputValue(), "first")
        assert.equal(calls.length, reads)
      }
      await button("Sign out").click()
      await visible(button("Review request"))
      assert.doesNotMatch(await page.innerText("body"), /greeting|AssertionError|Delta/)
      const start = calls.length
      await signIn(corrected)
      if (!activity) {
        await visible(page.getByText(/Waiting for this commit/))
        admission = poll()
      }
      assert.notEqual(admission.run, run)
      await visible(page.getByText(admission.run, { exact: true }))
      const pageCount = logs().length
      if (!activity) cli("supervise", "--once")
      await visible(page.getByText("greeting", { exact: true }))
      assert.equal(await page.locator('[data-result="passed"]').count(), 1)
      assert.equal(logs().length, pageCount)
      assert.equal(
        calls.slice(start).some((c) => c.body.kind === "diagnosis" || c.path.endsWith("/activity-events")),
        false,
      )
      assert.doesNotMatch(await page.innerText("body"), /Exit code|Command failed/)
      assert.equal(json("status", admission.run).conclusion, "succeeded")
      cli("sessions", "revoke-person", member.id)
      await visible(button("Reload"))
      assert.doesNotMatch(await page.innerText("body"), /greeting|suite|ada|wheel/)
      assert.deepEqual(errors, [])
      for (const { path, headers } of calls) {
        assert.match(
          path,
          /^\/dev\/browser\/(session|challenge|sign-in|verdict|events|job|job-events|activity-events|sign-out)$/,
        )
        assert.equal(headers.authorization, undefined)
        assert.equal(headers["danube-browser"], "check-v1")
        if (/\/(job|events|job-events|activity-events|verdict|sign-out)$/.test(path))
          assert.match(headers["danube-scope"], /^[a-f0-9]{64}$/)
      }
      for (const path of [
        "/dev/browser/retry",
        "/dev/browser/stop",
        "/dev/browser/activity",
        ...(activity ? [] : ["/dev/browser/activity-events"]),
        "/dev/browser/session?extra",
        "/dev/run-history",
        "/web/assets/index.js",
      ]) {
        assert.equal(await page.evaluate(async (path) => (await fetch(path)).status, path), 404)
      }
    } catch (error) {
      console.error(
        errors,
        calls.map((c) => c.path),
        await page.innerText("aside"),
        (await page.innerText("body")).slice(-350),
      )
      throw error
    }
  })
  execFileSync(controller, ["audit"], { env, cwd: state, stdio: "pipe" })
  console.log({ inspection: run, commit: check.commit, attempt: suite.failure.attempt })
}
