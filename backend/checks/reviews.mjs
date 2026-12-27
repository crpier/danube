import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { newPublicKey, enroll } from "./login-keys.mjs"
import { suiteObserver } from "./suite-observer.mjs"

export function acceptanceReview(home, joint, cli, receipt, damage) {
  const owner = suiteObserver(home, cli)
  const args = [
    "suite",
    "open",
    "qa",
    "new",
    "g1",
    "2",
    "600",
    ...owner.flags,
    "--pipeline",
    "paired",
    "--candidate",
    receipt.candidate,
  ]
  const { record } = JSON.parse(cli(args, 0, joint).stdout)
  cli(owner.sign(record, "claim"))
  const advance = ["suite", "run", "qa", record.session, "g1"]
  const partial = JSON.parse(cli([...advance, "--once"]).stdout)
  const path = join(home, "gated.json")
  const key = join(home, "reviewer-ana")
  const policy = {
    target: "gated",
    roster: JSON.parse(cli(["roster", "show"]).stdout).revision,
    requester: "dev",
    lifetime: 900,
    test_source: receipt.source,
    test_job: receipt.job,
    reviewers: [{ id: "ana", key: readFileSync(`${key}.pub`, "utf8").split(" ")[1] }],
    slots: [{ id: "release", people: ["ana"] }],
  }
  const write = (revision, patch = {}) =>
    writeFileSync(
      path,
      JSON.stringify({
        ...policy,
        acceptance: {
          target: "qa",
          generation: "g1",
          count: 2,
          template: record.suite.template,
          revision,
          max_age: 300,
          observer: owner.observer,
          ...patch,
        },
      }),
    )
  const review = (verb, ...args) => ["review", verb, "gated", ...args]
  const open = review("open", "new", path, receipt.candidate, receipt.run, receipt.job)
  write(partial.revision)
  assert.match(cli(open, 2).stderr, /does not satisfy/)
  const closing = JSON.parse(cli(advance, 3).stdout)
  write(closing.revision)
  assert.match(cli(open, 2).stderr, /does not satisfy/)
  const passed = JSON.parse(cli(owner.sign(closing.record, "confirm")).stdout)
  write(passed.revision, { observer: policy.reviewers[0].key })
  assert.match(cli(open, 2).stderr, /infeasible review policy/)
  for (const patch of [
    { generation: "g2" },
    { template: "b".repeat(64) },
    { count: 1 },
    { observer: undefined },
    { observer: owner.otherKey },
  ]) {
    write(passed.revision, patch)
    assert.match(cli(open, 2).stderr, /does not satisfy/)
  }
  write(passed.revision)
  const evidence = [receipt.run, ...passed.record.results.map((r) => r.run)]
  for (const run of evidence) {
    damage(run, () => {
      assert.equal(cli(open, 2).stdout, "")
      assert.ok(!existsSync(join(home, "state/reviews/gated")))
    })
  }
  const first = cli(open).stdout.trim()
  const ballot = join(home, "gated-ballot")
  const packet = cli(review("ballot", first, "ana", "release", "approve")).stdout
  assert.deepEqual(JSON.parse(packet).acceptance, JSON.parse(readFileSync(path)).acceptance)
  assert.equal(Date.parse(JSON.parse(packet).expires), Date.parse(record.suite.opened) + 300000)
  writeFileSync(ballot, packet)
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", "danube-review-v1", "-f", key, ballot])
  const vote = review("vote", ballot, `${ballot}.sig`)
  damage(evidence.at(-1), () => assert.equal(cli(vote, 2).stdout, ""))
  const accepted = cli(vote).stdout.trim()
  const bundle = "gated-oci"
  for (const run of evidence) {
    damage(run, () => {
      assert.equal(cli(review("export", accepted, bundle), 2).stdout, "")
      assert.ok(!existsSync(join(home, bundle)))
    })
  }
  const exported = cli(review("export", accepted, bundle)).stdout
  const blobs = join(home, bundle, "blobs/sha256")
  const manifest = JSON.parse(readFileSync(join(blobs, JSON.parse(exported).manifest.slice(7))))
  assert.equal(manifest.layers.at(-1).annotations["org.opencontainers.image.title"], "acceptance.json")
  assert.equal(manifest.layers.at(-1).digest, `sha256:${passed.revision}`)
  assert.deepEqual(JSON.parse(readFileSync(join(blobs, passed.revision))), passed.record)
  const retired = JSON.parse(cli(["suite", "invalidate", "qa", record.session]).stdout)
  assert.equal(retired.record.state, "invalidated")
  assert.equal(JSON.parse(cli(review("show")).stdout).status, "superseded")
  assert.equal(cli(vote).stdout.trim(), accepted)
  assert.match(cli(review("export", accepted, "blocked"), 2).stderr, /current approved/)
  assert.ok(!existsSync(join(home, "blocked")))
  assert.match(cli(review("open", accepted, ...open.slice(4)), 2).stderr, /superseded/)
  const verify = () => assert.equal(cli(review("verify", accepted, bundle)).stdout, exported)
  verify()
  const fresh = JSON.parse(cli([...args.slice(0, 3), retired.revision, ...args.slice(4)], 0, joint).stdout)
  cli(owner.sign(fresh.record, "claim"))
  const final = JSON.parse(cli(["suite", "run", "qa", fresh.record.session, "g1"], 3).stdout)
  const latest = JSON.parse(cli(owner.sign(final.record, "confirm")).stdout)
  assert.equal(latest.record.state, "passed")
  write(latest.revision)
  return () => {
    verify()
    assert.equal(JSON.parse(cli(review("show")).stdout).status, "closed")
    assert.equal(JSON.parse(cli(["suite", "show", "qa"]).stdout).record.state, "invalidated")
    assert.deepEqual(JSON.parse(cli(["suite", "show", "qa", latest.revision]).stdout), latest)
    assert.match(cli(review("open", accepted, ...open.slice(4)), 2).stderr, /superseded/)
    console.log(
      "Passed: acceptance-gated approval, command replay before voting and export, evidence age, invalidation and historical OCI verification after restore",
    )
  }
}

// Exercise the real review command with disposable reviewer keys. The
// candidates check supplies two separate producers and a successful suite.
export async function reviews(home, cli, receipt, serviceKey) {
  const command = (action, ...args) => ["review", action, "commerce", ...args]
  const review = (action, ...args) => cli(command(action, ...args)).stdout.trim()
  const refused = (action, ...args) => cli(command(action, ...args), 2).stderr
  const show = () => JSON.parse(review("show"))
  const keys = {}
  const reviewers = ["ana", "cam", "dev", "ben"].map((id) => {
    const path = join(home, `reviewer-${id}`)
    keys[id] = path
    execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path])
    return {
      id,
      key: readFileSync(`${path}.pub`, "utf8").split(" ")[1],
      teams: ["cam", "ben"].includes(id) ? ["clients"] : [],
    }
  })
  const service = join(home, "service")
  if (serviceKey) writeFileSync(`${service}.pub`, `ssh-ed25519 ${serviceKey} offline-signer\n`)
  else execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", service])
  const bot = { id: "robot", key: readFileSync(`${service}.pub`, "utf8").split(" ")[1], teams: ["clients"] }
  const members = [...reviewers, bot].map((who) => ({
    ...who,
    ...(who === bot ? { builder: "local_git" } : {}),
    active: true,
    kind: who === bot ? "service" : "person",
  }))
  keys.login = join(home, "ana-login")
  newPublicKey(keys.login)
  const enrollAna = (key) => enroll((...args) => JSON.parse(cli(args).stdout), members[0], key).revision
  const rosterPath = join(home, "roster-input.json")
  const observe = (previous, people, offset, code = 0) => {
    const observed = new Date(Date.now() + offset).toISOString()
    writeFileSync(rosterPath, JSON.stringify({ observed, members: people }))
    const result = cli(["roster", "set", previous, rosterPath], code)
    if (code) return result.stderr
    const receipt = JSON.parse(result.stdout)
    assert.equal(receipt.suspended, false)
    assert.equal(receipt.record.roster.observed, observed)
    assert.deepEqual(JSON.parse(cli(["roster", "show"]).stdout), receipt)
    return receipt.revision
  }
  assert.match(observe("new", members, -86401000, 2), /stale/)
  assert.match(observe("new", members, 60000, 2), /future/)
  observe("new", members, -60000)
  const opening = enrollAna(keys.login)
  assert.match(observe("new", members, -50000, 2), /Stale roster/)
  assert.match(observe(opening, members.slice(0, -1), -50000, 2), /stable roster/)
  assert.match(observe(opening, members, -70000, 2), /newer observation/)
  const promotedBot = structuredClone(members)
  promotedBot.at(-1).kind = "person"
  assert.match(observe(opening, promotedBot, -50000, 2), /stable roster/)
  const policy = {
    target: "commerce",
    roster: opening,
    requester: "dev",
    lifetime: 300,
    test_source: receipt.source,
    test_job: receipt.job,
    reviewers,
    slots: [
      { id: "api", people: ["ana", "cam", "dev"] },
      { id: "web", people: ["cam", "dev"] },
    ],
  }
  const policyPath = join(home, "policy.json")
  const write = (patch) => writeFileSync(policyPath, JSON.stringify({ ...policy, ...patch }))
  const subject = [policyPath, receipt.candidate, receipt.run, receipt.job]
  write({ roster: undefined })
  assert.match(refused("open", "new", ...subject), /pin the current roster/)
  for (const roster_max_age of [0, 86401]) {
    write({ roster_max_age })
    assert.match(refused("open", "new", ...subject), /infeasible/)
  }
  write({ roster_max_age: 30 })
  assert.match(refused("open", "new", ...subject), /Roster observation expired/)
  write({ reviewers: [...reviewers, bot] })
  assert.match(refused("open", "new", ...subject), /unauthorized/)
  write({ reviewers: [{ ...reviewers[0], teams: ["clients"] }, ...reviewers.slice(1)] })
  assert.match(refused("open", "new", ...subject), /unauthorized/)
  write({ reviewers: [reviewers[0], { ...reviewers[1], key: reviewers[0].key }, reviewers[2]] })
  assert.match(refused("open", "new", ...subject), /infeasible/)
  write({ test_source: "0".repeat(64) })
  assert.match(refused("open", "new", ...subject), /pinned clean/)
  write({ test_job: "another" })
  assert.match(refused("open", "new", ...subject), /pinned clean/)
  write({ target: "temporary", lifetime: 1 })
  const brief = cli(["review", "open", "temporary", "new", ...subject]).stdout.trim()
  const expiry = Date.parse(JSON.parse(cli(["review", "show", "temporary"]).stdout).expires)
  write({})
  const first = review("open", "new", ...subject)
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.equal(show().status, "waiting")
  assert.match(refused("ballot", first, "cam", "api", "approve"), /infeasible/)
  assert.match(refused("ballot", first, "dev", "web", "approve"), /Ineligible/)
  let number = 0
  const sign = (revision, who, slot, vote = "approve", signer = who, namespace = "danube-review-v1") => {
    const text = cli(command("ballot", revision, who, slot, vote)).stdout
    assert.deepEqual(JSON.parse(text).evidence, receipt)
    const path = join(home, `vote-${number++}.json`)
    writeFileSync(path, text)
    if (vote === "withdraw" || vote === "reject") {
      const record = `${path}.record`
      writeFileSync(record, cli(command("record", revision)).stdout)
      const args = command("sign", revision, who, slot, vote, record, path)
      const preview = JSON.parse(cli([...args, "--plan"]).stdout)
      assert.equal(preview.ballot.decision, vote)
      const signature = cli([...args, "--expect", preview.digest, "--key", keys[signer]]).stdout
      writeFileSync(`${path}.sig`, signature)
    } else {
      execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", namespace, "-f", keys[signer], path])
    }
    return [path, `${path}.sig`]
  }
  assert.match(refused("vote", ...sign(first, "ana", "api", "approve", "dev")), /signature/)
  assert.match(refused("vote", ...sign(first, "ana", "api", "approve", "login")), /signature/)
  assert.match(refused("vote", ...sign(first, "ana", "api", "approve", "ana", "other")), /signature/)
  const stale = sign(first, "cam", "web")
  const decision = sign(first, "ana", "api")
  const second = review("vote", ...decision)
  assert.match(refused("export", second, "pending"), /lacks required approvals/)
  assert.ok(!existsSync(join(home, "pending")))
  assert.equal(review("vote", ...decision), second)
  assert.match(refused("vote", ...stale), /Stale/)
  const third = review("vote", ...sign(second, "cam", "web"))
  assert.equal(show().status, "approved")
  const output = "candidate-oci"
  const dir = join(home, output)
  const exportReceipt = JSON.parse(review("export", third, output))
  assert.equal(exportReceipt.candidate, receipt.candidate)
  assert.equal(exportReceipt.revision, third)
  assert.equal(exportReceipt.components, 2)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  const verify = () => assert.deepEqual(JSON.parse(review("verify", third, output)), exportReceipt)
  verify()
  assert.deepEqual(JSON.parse(review("export", third, output)), exportReceipt)
  assert.match(refused("export", second, "old"), /current approved/)
  assert.match(refused("export", third, "../outside"), /directory name/)
  const layout = JSON.parse(readFileSync(join(dir, "oci-layout")))
  assert.equal(layout.imageLayoutVersion, "1.0.0")
  const index = JSON.parse(readFileSync(join(dir, "index.json")))
  assert.equal(index.schemaVersion, 2)
  assert.equal(index.manifests.length, 1)
  assert.equal(index.manifests[0].digest, exportReceipt.manifest)
  const path = (d) => join(dir, "blobs/sha256", d.digest.slice(7))
  const bytes = (d) => {
    const data = readFileSync(path(d))
    assert.equal(data.length, d.size)
    assert.equal(`sha256:${createHash("sha256").update(data).digest("hex")}`, d.digest)
    return data
  }
  const manifest = JSON.parse(bytes(index.manifests[0]))
  assert.equal(manifest.mediaType, "application/vnd.oci.image.manifest.v1+json")
  assert.equal(manifest.config.digest, `sha256:${third}`)
  assert.deepEqual(JSON.parse(bytes(manifest.config)).events, show().events)
  assert.equal(manifest.layers[0].digest, `sha256:${receipt.candidate}`)
  const candidate = JSON.parse(bytes(manifest.layers[0]))
  for (const [i, component] of candidate.components.entries()) {
    const layer = manifest.layers[i + 1]
    assert.equal(layer.annotations["org.opencontainers.image.title"], `${component.alias}.bin`)
    assert.equal(layer.digest, `sha256:${component.artifact.digest}`)
    assert.equal(bytes(layer).length, component.artifact.bytes)
  }
  if (process.env.DANUBE_ORAS) {
    const reference = `${dir}@${exportReceipt.manifest}`
    const oras = (...args) =>
      execFileSync(process.env.DANUBE_ORAS, args, { cwd: home, env: { HOME: home, PATH: "/usr/bin" } })
    assert.deepEqual(JSON.parse(oras("manifest", "fetch", "--oci-layout", reference)), manifest)
    oras("pull", "--oci-layout", "-o", "downloaded", reference)
    for (const layer of manifest.layers) {
      assert.deepEqual(
        readFileSync(join(home, "downloaded", layer.annotations["org.opencontainers.image.title"])),
        bytes(layer),
      )
    }
  }
  const part = manifest.layers[1]
  const good = bytes(part)
  writeFileSync(path(part), Buffer.alloc(good.length))
  assert.match(refused("export", third, output), /content mismatch/)
  assert.deepEqual(readFileSync(path(part)), Buffer.alloc(good.length))
  rmSync(path(part))
  symlinkSync(path(manifest.config), path(part))
  assert.match(refused("verify", third, output), /unsafe OCI/)
  rmSync(path(part))
  writeFileSync(path(part), good)
  writeFileSync(join(dir, "other"), "extra")
  assert.match(refused("verify", third, output), /inventory/)
  rmSync(join(dir, "other"))
  mkdirSync(join(home, "unfinished"), { mode: 0o700 })
  assert.match(refused("export", third, "unfinished"), /Missing local state/)
  assert.ok(!existsSync(join(home, "unfinished/index.json")))
  verify()
  assert.equal(review("vote", ...decision), second)
  assert.equal(show().events.length, 2)
  const fourth = review("vote", ...sign(third, "ana", "api", "withdraw"))
  assert.equal(show().status, "waiting")
  assert.match(refused("export", third, "withdrawn"), /lacks required approvals/)
  verify()
  assert.equal(review("vote", ...decision), second)
  assert.equal(show().revision, fourth)
  const fifth = review("vote", ...sign(fourth, "ana", "api", "reject"))
  assert.equal(show().status, "rejected")
  assert.match(refused("ballot", fifth, "cam", "web", "withdraw"), /closed/)
  const replacement = review("open", fifth, ...subject)
  assert.match(refused("vote", ...decision), /Stale/)
  assert.equal(show().approved.length, 0)
  review("close", replacement)
  assert.equal(show().status, "closed")
  assert.match(refused("ballot", replacement, "ana", "api", "approve"), /closed/)
  assert.equal(JSON.parse(review("show", third)).status, "historical")
  const blocked = review("open", replacement, ...subject)
  review("remove", blocked, "cam")
  assert.equal(show().status, "blocked")
  write({ slots: [policy.slots[0], { id: "web", teams: ["clients"] }] })
  const teamReview = review("open", show().revision, ...subject)
  const next = review("vote", ...sign(teamReview, "ben", "web"))
  const before = review("vote", ...sign(next, "ana", "api"))
  assert.equal(show().status, "approved")
  const old = sign(before, "ben", "web", "withdraw")
  const after = review("remove", before, "ben")
  assert.equal(review("remove", before, "ben"), after)
  assert.match(refused("vote", ...old), /Stale/)
  assert.equal(show().status, "waiting")
  assert.deepEqual(show().approved, [{ person: "ana", slot: "api" }])
  assert.deepEqual(show().removed, ["ben"])
  assert.match(refused("ballot", after, "ben", "web", "approve"), /Ineligible/)
  review("vote", ...sign(after, "cam", "web"))
  const manual = show()
  assert.equal(manual.status, "approved")
  // No review command sees the intermediate team loss. Its history
  // must still withdraw Ben's vote and freeze him out after reinstatement.
  const gated = review("open", manual.revision, ...subject)
  const api = review("vote", ...sign(gated, "ana", "api"))
  const signed = sign(api, "ben", "web")
  assert.equal(JSON.parse(readFileSync(signed[0])).roster, opening)
  const departed = structuredClone(members)
  departed.find((m) => m.id === "ben").teams = []
  const proposal = { observed: new Date(Date.now() - 30000).toISOString(), members: departed }
  writeFileSync(rosterPath, JSON.stringify(proposal))
  const set = ["roster", "set", opening, rosterPath]
  const plan = () => JSON.parse(cli([...set, "--plan"]).stdout)
  const pending = plan()
  assert.equal(pending.impact.reviews.find((r) => r.target === "commerce").revision, api)
  const approved = review("vote", ...signed)
  const oldWithdrawal = sign(approved, "ana", "api", "withdraw")
  assert.match(cli([...set, "--expect", pending.digest], 2).stderr, /differ from preview/)
  const expected = plan()
  assert.deepEqual(plan(), expected)
  const effect = expected.impact.reviews.find((r) => r.target === "commerce")
  assert.equal(effect.revision, approved)
  assert.equal(effect.before.votes.length, 2)
  assert.deepEqual(effect.after.votes, [{ person: "ana", slot: "api" }])
  assert.equal(effect.after.feasible, true)
  assert.deepEqual(
    effect.after.eligible.filter((v) => v.slot === "web"),
    [{ person: "cam", slot: "web" }],
  )
  assert.ok(effect.after.eligible.every((v) => v.person !== "dev"))
  assert.equal(show().status, "approved")
  const noReplacement = structuredClone(proposal)
  noReplacement.members.find((m) => m.id === "cam").teams = []
  writeFileSync(rosterPath, JSON.stringify(noReplacement))
  assert.equal(plan().impact.reviews.find((r) => r.target === "commerce").after.feasible, false)
  assert.match(cli([...set, "--expect", expected.digest], 2).stderr, /differ from preview/)
  writeFileSync(rosterPath, JSON.stringify(proposal))
  const removed = JSON.parse(cli([...set, "--expect", expected.digest]).stdout).revision
  const restored = observe(removed, members, -20000)
  assert.equal(show().status, "waiting")
  assert.equal(show().roster, restored)
  assert.deepEqual(show().approved, [{ person: "ana", slot: "api" }])
  assert.equal(review("vote", ...signed), approved)
  assert.match(refused("vote", ...oldWithdrawal), /Stale/)
  assert.match(refused("open", approved, ...subject), /Roster suspended or changed/)
  assert.match(refused("export", approved, "revoked"), /lacks required approvals/)
  assert.match(refused("ballot", approved, "ben", "web", "approve"), /Ineligible/)
  const substitute = sign(approved, "cam", "web")
  assert.equal(JSON.parse(readFileSync(substitute[0])).roster, restored)
  review("vote", ...substitute)
  const accepted = show()
  const intermediate = join(home, "state", "objects", removed)
  const original = readFileSync(intermediate)
  writeFileSync(intermediate, "{}")
  assert.match(refused("show"), /digest mismatch/)
  writeFileSync(intermediate, original)
  assert.deepEqual(show(), accepted)
  assert.equal(accepted.status, "approved")
  assert.match(refused("export", accepted.revision, output), /unsafe OCI|content mismatch|inventory/)
  verify()
  if (Date.now() <= expiry) await delay(expiry - Date.now() + 10)
  assert.equal(JSON.parse(cli(["review", "show", "temporary"]).stdout).status, "expired")
  assert.match(cli(["review", "ballot", "temporary", brief, "ana", "api", "approve"], 2).stderr, /expired/)
  // An up-to-date review can require a more recent membership observation
  // than the installation default. Keep the original absolute expiry.
  const recent = observe(restored, members, -8000)
  write({ target: "recent", roster: recent, roster_max_age: 11, slots: [policy.slots[0]] })
  const fresh = (action, ...args) => ["review", action, "recent", ...args]
  const live = () => JSON.parse(cli(fresh("show")).stdout)
  const opened = cli(fresh("open", "new", ...subject)).stdout.trim()
  const ballot = join(home, "recent.json")
  const packet = cli(fresh("ballot", opened, "ana", "api", "approve")).stdout
  assert.equal(JSON.parse(packet).roster_max_age, 11)
  writeFileSync(ballot, packet)
  execFileSync("/usr/bin/ssh-keygen", [
    "-q",
    "-Y",
    "sign",
    "-n",
    "danube-review-v1",
    "-f",
    keys.ana,
    ballot,
  ])
  const vote = fresh("vote", ballot, `${ballot}.sig`)
  const voted = cli(vote).stdout.trim()
  const current = live()
  assert.equal(current.status, "approved")
  const freshUntil = Date.parse(current.roster_expires)
  assert.ok(freshUntil < Date.parse(current.expires))
  const recentLayout = "recent-oci"
  const exported = cli(fresh("export", voted, recentLayout)).stdout
  await delay(Math.max(0, freshUntil - Date.now() + 10))
  assert.equal(live().status, "stale_roster")
  assert.equal(cli(vote).stdout.trim(), voted)
  assert.equal(cli(fresh("verify", voted, recentLayout)).stdout, exported)
  assert.match(cli(fresh("export", voted, "stale-oci"), 2).stderr, /current approved/)
  assert.ok(!existsSync(join(home, "stale-oci")))
  assert.match(cli(fresh("ballot", voted, "ana", "api", "approve"), 2).stderr, /Roster observation expired/)
  const withdrawal = fresh("ballot", voted, "ana", "api", "withdraw")
  assert.equal(JSON.parse(cli(withdrawal).stdout).roster, recent)
  // Rotating a login must preserve a valid vote made with the distinct
  // signing key, including when the roster is replayed after restore.
  const replacementKey = join(home, "ana-replacement")
  newPublicKey(replacementKey)
  const rotated = enrollAna(replacementKey)
  assert.equal(members[0].logins[0].state, "retired")
  assert.equal(live().status, "stale_roster")
  const refreshed = observe(rotated, members, -4000)
  const renewed = live()
  assert.equal(renewed.status, "approved")
  assert.equal(renewed.roster, refreshed)
  assert.equal(renewed.expires, current.expires)
  assert.equal(renewed.revision, voted)
  assert.equal(cli(fresh("export", voted, recentLayout)).stdout, exported)
  console.log("Passed: signed membership freshness, expiry, withdrawal, read-only verification and refresh")
  return () => {
    verify()
    const directory = JSON.parse(cli(["roster", "show"]).stdout)
    assert.equal(directory.suspended, true)
    write({ roster: directory.revision })
    assert.match(refused("open", accepted.revision, ...subject), /Roster suspended/)
    assert.match(refused("export", accepted.revision, "restored"), /current approved/)
    assert.equal(JSON.parse(cli(["review", "show", "temporary"]).stdout).revision, brief)
    assert.deepEqual(show(), { ...accepted, status: "closed" })
    assert.match(refused("ballot", accepted.revision, "ana", "api", "withdraw"), /closed/)
    console.log(
      "Passed: signed review slots, requester and service exclusion, matching, withdrawal, rejection, stale roster, intervening team revocation, replacement, expiry and suspended restore",
    )
  }
}
