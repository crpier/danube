import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { newPublicKey } from "./login-keys.mjs"

export async function serviceOwners({
  root,
  home,
  state,
  keys,
  members,
  rules,
  check_organizations,
  apply,
  ask,
  explain,
  sign,
  claim,
  get,
  cli,
  branch,
}) {
  const file = join(home, "service-proposal.json")
  const packet = join(home, "service-request.json")
  const json = (...args) => JSON.parse(cli(args))
  const show = () => json("roster", "show")
  const installation = show().record.installation.id
  const owner = "reviewer"
  keys.ingest = join(home, "ingest")
  const service = {
    id: "ingest",
    kind: "service",
    active: true,
    key: newPublicKey(keys.ingest),
    job_service: {
      organization: { name: "north" },
      owner: { name: "analysis" },
      client: "ci",
      management: "team",
      expires: new Date(Date.now() + 900000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    },
  }
  const job = service.job_service
  members.push(service)
  const rule = {
    ...rules.find((r) => r.id === "original"),
    id: "ingest-tests",
    logs: false,
    subject: { kind: "member", id: service.id },
  }
  rules.push(rule)
  const invite = () => ask(branch).with(2, service.id)
  const usage = ["access", "service", service.id]
  const propose = () => {
    writeFileSync(
      file,
      JSON.stringify({
        members,
        observers: rules,
        check_organizations,
        observed: new Date().toISOString(),
      }),
    )
    return json("services", "request", file, service.id, owner)
  }
  const approve = (q, pin, key = keys.reviewer, site = installation, mode = "services") => {
    writeFileSync(packet, JSON.stringify(q))
    const options = pin ? ["--expect", pin, "--key", key] : ["--plan"]
    return JSON.parse(
      execFileSync(join(root, "danube"), [mode, "sign", site, owner, packet, ...options], {
        cwd: home,
        env: { PATH: "/usr/bin", HOME: "/nonexistent", DANUBE_PORT: "auto", DANUBE_STATE: "/nonexistent" },
        stdio: "pipe",
        encoding: "utf8",
        timeout: 10000,
      }),
    )
  }
  assert.throws(apply, /Invalid, stale/)
  job.owner.name = "new-team"
  check_organizations[0].members[0].teams.push("new-team")
  assert.throws(propose, /owner membership/)
  check_organizations[0].members[0].teams.pop()
  job.owner.name = "analysis"
  const q = propose()
  assert.equal(q.owner.period, 2)
  assert.equal(q.roster, show().revision)
  assert.deepEqual(q.rules, [rule])
  assert.equal(q.key, service.key)
  const plan = approve(q)
  assert.deepEqual(plan.request, q)
  assert.throws(() => approve(q, null, null, "f".repeat(64)), /identity/)
  assert.throws(() => approve(q, null, null, installation, "readers"), /Invalid reader request/)
  assert.throws(() => approve(q, plan.digest, keys.ingest), /owner key/)
  const wider = structuredClone(q)
  wider.rules[0].logs = true
  assert.throws(() => approve(wider, plan.digest), /differs/)
  job.approval = approve(q, plan.digest)
  rule.logs = true
  assert.throws(() => apply(q.observed), /service signature/)
  rule.logs = false
  const original = service.key
  keys.fresh = join(home, "ingest-fresh")
  const fresh = newPublicKey(keys.fresh)
  service.key = fresh
  assert.throws(() => apply(q.observed), /service signature/)
  service.key = original
  apply(q.observed)
  const grant = claim(sign(invite(), "ingest"))
  assert.equal((await get("/job", grant.secret)).outcome, "succeeded")
  explain([...invite(), "--logs"], "insufficient_scope")
  const refuseAltered = (edit) => {
    const pointer = join(state, "roster.json")
    const head = readFileSync(pointer)
    const bad = show().record
    edit(bad.roster.members.at(-1).job_service)
    const raw = JSON.stringify(bad)
    const revision = createHash("sha256").update(raw).digest("hex")
    const path = join(state, "objects", revision)
    writeFileSync(path, raw, { flag: "wx" })
    try {
      writeFileSync(pointer, JSON.stringify({ ...JSON.parse(head), revision }))
      explain(invite().with(3, revision), "unavailable")
      cli(usage, 2)
    } finally {
      writeFileSync(pointer, head)
      rmSync(path)
    }
  }
  refuseAltered((bad) => {
    bad.approval = approve(wider, approve(wider).digest)
  })
  assert.throws(apply, /stable roster|Invalid, stale/)
  delete job.approval
  delete job.management
  assert.throws(apply, /stable roster/)
  job.management = "team"
  service.key = fresh
  job.retired = [original]
  const rotation = propose()
  job.approval = approve(rotation, approve(rotation).digest)
  apply(rotation.observed)
  refuseAltered((bad) => {
    delete bad.management
    delete bad.approval
  })
  await get("/job", grant.secret, 401)
  assert.match(claim(sign(invite(), "ingest"), 2), /401/)
  const active = claim(sign(invite(), "fresh"))
  assert.equal((await get("/job", active.secret)).outcome, "succeeded")
  assert.deepEqual(
    json(...usage).credentials.map((c) => c.reads),
    [1, 1],
  )
  service.active = false
  delete job.approval
  rules.pop()
  apply()
  await get("/job", active.secret, 401)
  assert.equal(json(...usage).state, "disabled")
  console.log(
    "Passed: independent owner approval of exact service rights, live signature checks, rotation and emergency disable",
  )
}
