import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { newPublicKey } from "./login-keys.mjs"

// Two project teams control the people who can sign a cross-project import.
// The organization manager cannot appoint either representative alone.
export async function managedImports({
  home,
  state,
  consumer,
  share,
  cli,
  json,
  git,
  offline,
  status,
  imported,
  track,
  owners,
}) {
  const command = (...args) => json(home, ...args)
  const path = (name) => join(home, `projects-${name}`)
  const write = (file, value) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 })
  const roster = path("roster.json")
  const packet = path("packet.json")
  const people = ["manager", "producer", "consumer", "exporter", "importer"]
  const members = people.map((id) => ({
    id,
    kind: "person",
    active: true,
    key: owners?.keys.get(id) ?? newPublicKey(path(id)),
  }))
  const member = (name, team) => ({ person: { name }, period: 1, active: true, teams: [team] })
  const builds = { team: { name: "builders" } }
  const apps = { team: { name: "apps" } }
  const org = {
    id: { name: "north" },
    registrations: ["library", "app"],
    members: [member("manager", "admins"), member("producer", "builders"), member("consumer", "apps")],
    membership_team: { name: "admins" },
    managed_teams: [builds, apps],
    share_owners: [
      { registration: "library", team: builds.team },
      { registration: "app", team: apps.team },
    ],
  }
  const input = { observed: new Date().toISOString(), members, check_organizations: [org] }
  const save = () => write(roster, input)
  const apply = (...args) => command(...args, "--expect", command(...args, "--plan").digest)
  save()
  const custodians = ["left", "right"]
  const setup = custodians.flatMap((id) => {
    newPublicKey(path(id))
    return [id, `${path(id)}.pub`]
  })
  const proposal = command("recovery", "request", "new", roster, "setup", ...setup)
  const site = proposal.request.installation.id
  const sign = (id, args, body, ...flags) => {
    write(packet, body)
    const prefix = [...args, "sign", site, id, packet, ...flags]
    const { digest } = command(...prefix, "--plan")
    return command(...prefix, "--expect", digest, "--key", path(id))
  }
  const proofs = custodians.map((id) => {
    const file = path(`${id}.json`)
    write(file, sign(id, ["recovery"], proposal))
    return file
  })
  const setupHead = apply("recovery", "apply", packet, ...proofs)
  const blocked = () => cli(consumer, ["poll", "app"], /409/)
  blocked()
  const change = ["roster", "set", setupHead.revision, roster]
  const grant = { ...share, organization: org.id }
  input.observed = new Date().toISOString()
  input.shares = [grant]
  org.members.push(member("exporter", "builders"), member("importer", "apps"))
  save()
  const membership = (id, ...flags) => {
    const body = command("memberships", "request", roster, "north", id, ...flags)
    if (owners && flags.length) return owners.sign(site, body, flags[1])
    return sign(id, ["memberships"], body, ...flags)
  }
  org.membership_approval = await membership("manager")
  const direction = (side, id, offer, expected) => {
    const team = side === "export" ? "builders" : "apps"
    if (owners) return owners.sign(site, offer, team, expected)
    write(packet, offer)
    const prefix = ["shares", "sign", side, site, id, packet]
    const file = path("reviewed.json")
    write(file, expected)
    const checked = [...prefix, "--grant", "north", team, file]
    const plain = command(...prefix, "--plan")
    const plan = command(...checked, "--plan")
    assert.equal(plan.checked_grant, true)
    assert.deepEqual(plan.request, plain.request)
    assert.notEqual(plan.digest, plain.digest)
    const confirm = ["--expect", plan.digest, "--key", path(id)]
    cli(home, [...prefix, ...confirm], /differs from preview/)
    cli(home, [...checked, ...confirm.with(1, plain.digest)], /differs from preview/)
    cli(home, [...checked.with(-2, "other"), "--plan"], /activation grant or owner/)
    write(file, { ...expected, input: { ...expected.input, run: "other" } })
    cli(home, [...checked, ...confirm], /activation grant or owner/)
    write(file, expected)
    return command(...checked, ...confirm)
  }
  const approve = async (offer, expected) => ({
    exporter: await direction("export", "exporter", offer, expected),
    importer: await direction("import", "importer", offer, expected),
  })
  const offer = command("shares", "request", roster, "app", "upstream", "exporter", "importer")
  grant.approval = await approve(offer, share)
  for (const [rule, id] of [
    [builds, "producer"],
    [apps, "consumer"],
  ]) {
    save()
    cli(home, [...change, "--plan"], /stable roster identities/)
    blocked()
    rule.approval = await membership(id, "--team", rule.team.name)
  }
  save()
  const admitted = apply(...change)
  const tracked = track && json(consumer, ...track)
  const delivery = json(consumer, ...imported)
  assert.equal(delivery.event.import_decision.roster, admitted.revision)
  const run = delivery.run
  if (track) {
    assert.equal(tracked.run, run)
    assert.deepEqual(json(consumer, ...track), tracked)
    assert.equal(json(consumer, "poll", "app").receipt.run, run)
  }
  const why = ["delivery", "app", delivery.event.id.delivery, "--explain"]
  assert.equal(command(...why).producer.validation.run, share.input.run)
  const history = () => command("shares", run)
  assert.equal(history().approvals[0].roster, admitted.revision)

  // Keep the receipt and both valid share signatures. Replace a sponsorship
  // and point all decision references at the altered membership observation.
  const changed = structuredClone(admitted.record)
  changed.roster.check_organizations[0].managed_teams[1].approval.signature = builds.approval.signature
  const raw = JSON.stringify(changed)
  const revision = createHash("sha256").update(raw).digest("hex")
  writeFileSync(join(state, "objects", revision), raw, { mode: 0o600 })
  const pointer = join(state, "roster.json")
  const original = JSON.parse(readFileSync(pointer))
  const redirect = (id, count = 1) => {
    const db = new DatabaseSync(join(state, "danube.db"))
    assert.equal(db.prepare("UPDATE share_grants SET roster=? WHERE run=?").run(id, run).changes, count)
    db.close()
    write(pointer, { ...original, revision: id })
  }
  redirect(revision)
  cli(home, ["shares", run], /Cannot verify share history/)
  cli(home, why, /explanation unavailable/)
  cli(home, ["resume", run], /imports unavailable|directory recovery history/)
  redirect(admitted.revision)
  assert.equal(status(run).revision, 1)
  cli(home, ["supervise", "--once"])
  assert.equal(status(run).conclusion, "succeeded")
  if (track) {
    const { coverage } = json(consumer, ...track.with(2, "--tip"))
    assert.deepEqual(coverage.tracked, tracked)
    assert.equal(coverage.verdict.run, run)
  }
  assert.deepEqual(status(run).jobs[0].artifact, grant.input.artifact)
  const evidence = history()
  assert.deepEqual(
    evidence.decisions.map((e) => e.action),
    ["admit", "assign", "bind"],
  )
  assert.equal(evidence.approvals[0].exporter.person.name, "exporter")
  assert.equal(evidence.approvals[0].importer.person.name, "importer")
  const preview = [
    "candidate",
    "create",
    "--import",
    "copy",
    run,
    "check",
    grant.input.artifact.digest,
    "--plan",
  ]
  const product = command(...preview)
  redirect(revision, 3)
  try {
    assert.equal(status(run).conclusion, "succeeded")
    cli(home, preview, /Run evidence unavailable/)
    cli(home, ["artifact", run, "check"], /Run evidence unavailable/)
  } finally {
    redirect(admitted.revision, 3)
  }
  assert.deepEqual(command(...preview), product)
  org.members.at(-1).teams = []
  delete org.membership_approval
  delete builds.approval
  delete apps.approval
  input.shares = []
  input.observed = new Date().toISOString()
  save()
  const withdrawn = apply("roster", "set", admitted.revision, roster)
  // The old poll is an idempotent receipt lookup. A different commit
  // requires a fresh admission and must observe the withdrawal.
  assert.equal(json(consumer, "poll", "app").receipt.run, run)
  assert.deepEqual(command(...imported), delivery)
  assert.equal(command(...why).result.conclusion, "succeeded")
  if (track) {
    cli(consumer, track.with(2, "--tip"), /Cannot verify current check/)
    cli(
      consumer,
      ["deliver", "app", "fresh", share.consumer.activation, git(consumer, "rev-parse", "HEAD")],
      /conflict/,
    )
  }
  cli(
    consumer,
    ["verdict", "app", share.consumer.activation, git(consumer, "rev-parse", "HEAD")],
    /Cannot establish/,
  )
  git(consumer, "commit", "--allow-empty", "-qm", "Withdrawn share")
  blocked()
  if (track) {
    cli(consumer, track, /conflict/)
    assert.deepEqual(command("registration", "app", "--tips", share.consumer.activation).items, [tracked])
  }
  assert.deepEqual(history(), evidence)
  offline("audit")
  console.log(
    "Passed: independent project membership and transfer approvals, altered sponsorship refusal, exact import, withdrawal and historical replay",
  )
  let latest = withdrawn
  let prior = share
  return async (replacement) => {
    org.members.at(-1).teams = [apps.team.name]
    input.observed = new Date().toISOString()
    const renewed = { ...replacement, organization: org.id }
    // Keep both activations authorized during the handover. Both signatures
    // on the old observation must be renewed too.
    input.shares = [{ ...prior, organization: org.id }, renewed]
    if (latest === withdrawn) {
      save()
      org.membership_approval = await membership("manager")
      save()
      apps.approval = await membership("consumer", "--team", "apps")
    } else {
      delete org.membership_approval
      delete apps.approval
    }
    save()
    const request = ["shares", "request", roster, "app", "upstream", "exporter", "importer"]
    cli(home, request, /one unsigned share/)
    cli(home, [...request, "--activation", "unknown"], /Usage/)
    cli(home, [...request, "--activation", "f".repeat(64)], /Missing share/)
    for (const [i, grant] of input.shares.entries()) {
      const selected = [...request, "--activation", grant.consumer.activation]
      const offer = command(...selected)
      assert.deepEqual(offer.grant, grant)
      grant.approval = await approve(offer, i === 0 ? prior : replacement)
      save()
      cli(home, selected, /one unsigned share/)
    }
    latest = apply("roster", "set", latest.revision, roster)
    prior = replacement
    return latest
  }
}
