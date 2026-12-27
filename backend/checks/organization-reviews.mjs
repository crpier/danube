import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { projectOwners } from "./owner-vm.mjs"

// Use a separate copy: assigning a target and its Git sources is permanent.
export async function organizationReviews({ home, bin, env, cli, server, receipt, sources, attestations }) {
  const original = env.DANUBE_STATE
  const state = join(home, "organization-reviews")
  cpSync(original, state, { recursive: true })
  env.DANUBE_STATE = state
  let hosts
  try {
    const json = (...args) => JSON.parse(cli(args).stdout)
    const file = join(home, "organization-roster.json")
    const { roster } = json("roster", "show").record
    if (process.env.DANUBE_TEST_REVIEW_VM === "1") hosts = await projectOwners(home, bin, "reviews")
    const [api, web, backup] = hosts ? ["api-owner", "web-owner", "web-backup"] : ["ana", "ben", "cam"]
    if (hosts) {
      for (const id of [api, web, backup])
        roster.members.push({
          id,
          kind: "person",
          active: true,
          key: hosts.keys.get(id),
          teams: id === api ? [] : ["clients"],
        })
    }
    const north = { name: "north" }
    const south = { name: "south" }
    const person = (name, teams = []) => ({ person: { name }, active: true, period: 1, teams })
    const incumbent = person(web)
    const dev = person("dev")
    const owner = {
      id: north,
      registrations: ["api"],
      review_targets: ["paired"],
      members: [dev, incumbent, person(api), person(backup, ["clients"])],
    }
    const other = { id: south, registrations: ["other"], members: [person(web, ["clients"])] }
    roster.check_organizations = [owner, other]
    const plan = () => {
      roster.observed = new Date().toISOString()
      writeFileSync(file, JSON.stringify(roster))
      const args = ["roster", "set", json("roster", "show").revision, file]
      const { digest, impact } = json(...args, "--plan")
      return {
        review: impact.reviews.find((r) => r.target === "paired"),
        apply: () => json(...args, "--expect", digest).revision,
      }
    }
    const key = (id) => roster.members.find((m) => m.id === id).key
    const policy = {
      target: "paired",
      organization: north,
      requester: "dev",
      lifetime: 600,
      sources,
      roster: plan().apply(),
      test_source: receipt.source,
      test_job: receipt.job,
      reviewers: [
        { id: api, key: key(api) },
        { id: web, key: key(web), teams: ["clients"] },
        { id: backup, key: key(backup), teams: ["clients"] },
      ],
      slots: [
        { id: "api", people: [api] },
        { id: "web", teams: ["clients"] },
      ],
    }
    const path = join(home, "paired-policy.json")
    const command = (verb, ...args) => ["review", verb, policy.target, ...args]
    const show = (...args) => json(...command("show", ...args))
    const open = (changes, code = 2, prior = "new") => {
      writeFileSync(path, JSON.stringify({ ...policy, ...changes }))
      const result = cli(command("open", prior, path, receipt.candidate, receipt.run, receipt.job), code)
      return code ? result.stderr : result.stdout.trim()
    }
    assert.match(open({ sources: [] }), /infeasible/)
    assert.equal(json("review", "show", "commerce").status, "superseded")
    incumbent.teams = ["clients"]
    policy.roster = plan().apply()
    assert.match(open({}), /unauthorized/) // web still has no owner
    owner.registrations.push("web")
    incumbent.teams = []
    policy.roster = plan().apply()
    assert.match(open({}), /unauthorized/) // same team globally and in south
    incumbent.teams = ["clients"]
    policy.roster = plan().apply()
    assert.match(open({ organization: undefined }), /unauthorized/)
    assert.match(open({ organization: south }), /unauthorized/)
    assert.match(open({ requester: "robot" }), /unauthorized/)
    other.review_targets = ["paired"]
    assert.throws(plan, /Invalid, stale/)
    owner.review_targets = []
    assert.throws(plan, /stable roster/)
    owner.review_targets = ["paired"]
    delete other.review_targets

    other.review_signers = ["robot"]
    policy.roster = plan().apply()
    assert.match(open({ attestations }), /unauthorized/)
    owner.review_signers = ["robot"]
    policy.roster = plan().apply()
    const first = open({ attestations }, 0)
    const sign = async (revision, id, seat) => {
      const raw = cli(command("ballot", revision, id, seat, "approve")).stdout
      assert.deepEqual(JSON.parse(raw).organization, north)
      const record = cli(command("record", revision)).stdout
      assert.equal(createHash("sha256").update(record.slice(0, -1)).digest("hex"), revision)
      const ballot = join(home, `paired-${id}-${revision}`)
      const input = `${ballot}.record`
      writeFileSync(input, record)
      writeFileSync(ballot, raw)
      const args = command("sign", revision, id, seat, "approve", input, ballot)
      const invoke = (args, code = 0) => {
        const p = spawnSync(bin, args, {
          cwd: home,
          env: { PATH: "/usr/bin", HOME: "/nonexistent" },
          encoding: "utf8",
          timeout: 5000,
        })
        assert.equal(p.status, code, p.stderr)
        if (code) assert.equal(p.stdout, "")
        return p.stdout
      }
      const preview = JSON.parse(invoke([...args, "--plan"]))
      assert.deepEqual(preview.policy, JSON.parse(record).policy)
      assert.deepEqual(preview.ballot, JSON.parse(raw))
      const confirm = [...args, "--expect", preview.digest, "--key", join(home, `reviewer-${id}`)]
      invoke([...args.with(6, "reject"), "--plan"], 2)
      invoke([...args.with(3, "a".repeat(64)), "--plan"], 2)
      invoke([...args.with(4, "dev"), "--plan"], 2)
      invoke([...args.with(5, seat === "api" ? "web" : "api"), "--plan"], 2)
      invoke(confirm.with(-1, join(home, "reviewer-dev")), 2)
      invoke(confirm.with(10, "0".repeat(64)), 2)
      writeFileSync(input, record.replace('"north"', '"south"'))
      invoke([...args, "--plan"], 2)
      writeFileSync(input, record)
      writeFileSync(ballot, raw.trimEnd())
      invoke([...args, "--plan"], 2)
      writeFileSync(ballot, raw.replace('"north"', '"south"'))
      invoke([...args, "--plan"], 2)
      writeFileSync(ballot, raw.replace(JSON.parse(raw).roster, "f".repeat(64)))
      invoke(confirm, 2)
      writeFileSync(ballot, raw)
      const signature = hosts ? await hosts.sign(revision, id, seat, record, raw) : invoke(confirm)
      writeFileSync(`${ballot}.sig`, signature)
      return command("vote", ballot, `${ballot}.sig`)
    }
    const initial = await sign(first, api, "api")
    const valid = readFileSync(initial[3], "utf8")
    writeFileSync(initial[3], valid.replace('"north"', '"south"'))
    assert.match(cli(initial, 2).stderr, /changed ballot/)
    writeFileSync(initial[3], valid)
    const one = cli(initial).stdout.trim()
    cli(command("record", first), 2)
    const voted = cli(await sign(one, web, "web")).stdout.trim()
    assert.equal(show().status, "approved")
    incumbent.active = false
    incumbent.teams = []
    const departed = plan()
    assert.deepEqual(departed.review.after.votes, [{ person: api, slot: "api" }])
    assert.equal(departed.review.after.feasible, true)
    departed.apply()
    assert.match(cli(command("export", voted, "missing-reviewer"), 2).stderr, /lacks required approvals/)
    const stale = await sign(voted, backup, "web")
    incumbent.active = true
    incumbent.period++
    incumbent.teams = ["clients"]
    plan().apply()
    assert.equal(show().status, "waiting")
    assert.match(cli(stale, 2).stderr, /changed ballot/)
    assert.match(cli(command("ballot", voted, web, "web", "approve"), 2).stderr, /Ineligible/)
    const vote = await sign(voted, backup, "web")
    const replacement = cli(vote).stdout.trim()
    assert.equal(cli(vote).stdout.trim(), replacement)
    assert.deepEqual(show().approved, [
      { person: api, slot: "api" },
      { person: backup, slot: "web" },
    ])
    assert.deepEqual(show().evidence, receipt)
    assert.deepEqual(show().policy.sources, sources)
    assert.equal(show().status, "approved")
    if (hosts) {
      assert.deepEqual(
        hosts.signed.map((s) => s.person),
        [api, web, backup, backup],
      )
      console.log(
        JSON.stringify({
          exercise: "offline-review",
          signed: hosts.signed,
          replacement,
          candidate: receipt.candidate,
        }),
      )
    }
    dev.active = false
    const suspended = plan()
    assert.equal(suspended.review.after.continuous, false)
    suspended.apply()
    dev.active = true
    dev.period++
    policy.roster = plan().apply()
    assert.equal(show().status, "superseded")
    assert.match(cli(command("export", replacement, "revoked-pair"), 2).stderr, /current approved/)
    const renewed = open({ attestations }, 0, replacement)
    assert.equal(show().status, "waiting")
    // Keep a valid object digest and point an unowned target at the
    // rewritten opening, with and without explicit source identities.
    const offline = (...args) =>
      execFileSync(server, args, { cwd: state, env, encoding: "utf8", stdio: "pipe" }).trim()
    const altered = JSON.parse(readFileSync(join(state, "objects", renewed)))
    altered.policy.target = "trial"
    altered.previous = "new"
    delete altered.policy.organization
    const head = join(state, "reviews", "trial")
    for (const reason of [/Invalid opening membership/, /omitted an owned source/]) {
      const raw = JSON.stringify(altered)
      const revision = createHash("sha256").update(raw).digest("hex")
      const object = join(state, "objects", revision)
      writeFileSync(object, raw, { flag: "wx" })
      writeFileSync(head, JSON.stringify({ revision, closed: false }), { flag: "wx" })
      try {
        assert.throws(() => offline("audit"), reason)
        assert.match(cli(["review", "show", "trial", revision], 2).stderr, reason)
      } finally {
        rmSync(head)
        rmSync(object)
      }
      delete altered.policy.sources
      delete altered.policy.attestations
    }
    owner.review_signers = []
    const withdrawal = plan()
    assert.equal(withdrawal.review.after.continuous, false)
    withdrawal.apply()
    owner.review_signers = ["robot"]
    plan().apply()
    assert.equal(show().status, "superseded")
    offline("audit")
    const archive = join(home, "paired-archive")
    const pin = offline("backup", archive)
    rmSync(state, { recursive: true })
    mkdirSync(state, { mode: 0o700 })
    offline("restore", archive, pin)
    assert.equal(show().revision, renewed)
    assert.equal(show().status, "closed")
    assert.deepEqual(show(replacement).policy.organization, north)
    offline("audit")
    console.log(
      "Passed: scoped review ownership, signed ballots, local teams, reentry, requester removal and restore",
    )
  } finally {
    env.DANUBE_STATE = original
    await hosts?.stop()
  }
}
