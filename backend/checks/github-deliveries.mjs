import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const endpoint = "app/hook/deliveries?per_page=16"
const throttled = /GitHub App delivery inspection rate limit; retry at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/
const limitFile = (state) => join(state, "locks/github-delivery-limit-123")
const seconds = () => Math.floor(Date.now() / 1000)
function expire(state) {
  const now = seconds()
  writeFileSync(limitFile(state), JSON.stringify({ observed: now - 600, until: now - 1 }))
}
const next = `<https://api.github.com/${endpoint}&cursor=page%3D>; rel="next"`
const command = (name, activation, key) => ["pushes", name, activation, "--app-deliveries", "--key", key]
const attempt = {
  id: 100,
  guid: randomUUID(),
  redelivery: false,
  delivered_at: "2026-12-24T11:25:00.000Z",
  status_code: 503,
  event: "push",
  action: null,
  repository_id: 465,
  installation_id: 456,
  status: "untrusted diagnostic",
}

function listing(input, attempts, link = "", status = 200) {
  writeFileSync(join(input, "listing"), JSON.stringify({ attempts, link, status }))
}

export function branchDeliveries({ call, input, key, activation, record, state }) {
  const args = command("private", activation, key)
  const other = { ...attempt, id: 101, guid: randomUUID(), repository_id: 466 }
  listing(
    input,
    [
      other,
      { ...other, repository_id: 465, installation_id: 999 },
      { ...other, repository_id: null, installation_id: null },
      { ...attempt, id: 102, event: "ping" },
      attempt,
    ],
    next,
  )
  for (const flags of [
    ["--cursor", ""],
    ["--cursor", "x&status=failure"],
    ["--cursor", "%ZZ"],
    ["--cursor"],
  ]) {
    assert.match(call([...args, ...flags], 2, "listing"), /Usage:/)
    assert.equal(readFileSync(record, "utf8"), "")
  }
  for (const mode of ["different-app", "different-installation"]) {
    assert.match(call(args, 2, mode), /mismatch/)
    assert.equal(readFileSync(record, "utf8"), "repos/example/project/installation\n")
  }
  const page = call(args, 0, "listing")
  assert.equal(page.registration, "private")
  assert.equal(page.activation, activation)
  assert.ok(Number.isFinite(Date.parse(page.observed_at)))
  assert.equal(page.next, "page%3D")
  assert.deepEqual(page.items, [
    {
      attempt: {
        id: 100,
        delivery: `github-${attempt.guid}`,
        delivered_at: "2026-12-24T11:25:00Z",
        redelivery: false,
        status_code: 503,
        event: "push",
        action: null,
      },
      intake: null,
    },
  ])
  const requests = `repos/example/project/installation\n${endpoint}`
  assert.equal(readFileSync(record, "utf8"), `${requests}\n`)
  assert.ok(!JSON.stringify(page).includes(other.guid))
  listing(input, [other], next)
  const filtered = call(args, 0, "listing")
  assert.deepEqual(filtered.items, [])
  assert.equal(filtered.next, page.next)
  const more = [...args, "--cursor", page.next]
  call(more, 2, "listing")
  listing(input, [], `<https://api.github.com/${endpoint}&cursor=previous>; rel="prev"`)
  const empty = call(more, 0, "listing")
  assert.deepEqual(empty.items, [])
  assert.equal(empty.next, undefined)
  assert.equal(readFileSync(record, "utf8"), `${requests}&cursor=page%3D\n`)
  for (const link of [
    next.replace("api.github.com", "example.test"),
    `${next}, ${next}`,
    next.replace("16", "100"),
  ]) {
    listing(input, [], link)
    assert.match(call(args, 2, "listing"), /Invalid GitHub App delivery listing/)
  }
  for (const rows of [[attempt, attempt], [{ ...attempt, guid: "bad" }], Array(17).fill(other)]) {
    listing(input, rows)
    assert.match(call(args, 2, "listing"), /Invalid GitHub App delivery listing/)
  }
  listing(input, [attempt], "", 403)
  assert.match(call(args, 2, "listing"), /listing unavailable/)

  const read = ["pushes", "private", activation, "--delivery-scan"]
  const start = [...read, "--key", key]
  const advance = (report) => [...start, "--next", report.scan.revision]
  const revisit = (report, number) => [...read, "--page", String(number), "--expect", report.scan.revision]
  const file = join(state, "locks", `github-scan-${activation}`)
  assert.match(call(read, 2), /No delivery scan/)
  for (const flags of [["--next", "bad"], ["--restart"], ["--cursor", "other"]]) {
    assert.match(call([...start, ...flags], 2, "listing"), /Usage:/)
    assert.equal(readFileSync(record, "utf8"), "")
  }
  listing(input, [other, attempt], next)
  const first = call(start, 0, "listing")
  assert.deepEqual(first.items, page.items)
  assert.equal(first.scan.page, 1)
  assert.match(first.scan.revision, /^[a-f0-9]{64}$/)
  assert.deepEqual(call(read), first)
  const raw = readFileSync(file, "utf8")
  for (const excluded of [other.guid, "untrusted diagnostic", "PRIVATE KEY", key, "intake"]) {
    assert.ok(!raw.includes(excluded))
  }
  assert.match(call(start, 2, "listing"), /existing delivery scan/)
  assert.equal(readFileSync(record, "utf8"), "")
  listing(input, [attempt], "", 403)
  assert.match(call(advance(first), 2, "listing"), /listing unavailable/)
  assert.ok(!existsSync(limitFile(state)))
  // A failed advance must preserve the page even when the response has
  // a new continuation. Independent CLI invocations share the deadline.
  listing(input, [], next.replace("page%3D", "private-cursor"), 429)
  const before = seconds()
  const refusal = call(advance(first), 2, "listing")
  assert.match(refusal, throttled)
  assert.doesNotMatch(refusal, /private-cursor/)
  assert.equal(readFileSync(record, "utf8"), `${requests}&cursor=page%3D\n`)
  const limit = JSON.parse(readFileSync(limitFile(state)))
  assert.ok(limit.observed >= before && limit.observed <= seconds())
  assert.deepEqual(limit, { observed: limit.observed, until: limit.observed + 121 })
  for (const command of [args, more, advance(first), [...start, "--restart", first.scan.revision]]) {
    assert.match(call(command, 2, "listing"), throttled)
    assert.equal(readFileSync(record, "utf8"), "")
  }
  assert.deepEqual(call(read), first)
  assert.equal(readFileSync(file, "utf8"), raw)
  writeFileSync(limitFile(state), "{}")
  assert.match(call(args, 2, "listing"), /Invalid GitHub App delivery rate limit/)
  assert.equal(readFileSync(record, "utf8"), "")
  writeFileSync(limitFile(state), JSON.stringify({ observed: before + 600, until: before + 610 }))
  assert.match(call(advance(first), 2, "listing"), /Clock predates/)
  assert.equal(readFileSync(record, "utf8"), "")
  assert.equal(readFileSync(file, "utf8"), raw)
  expire(state)
  listing(input, [other], next.replace("page%3D", "after"))
  const second = call(advance(first), 0, "listing")
  assert.equal(readFileSync(record, "utf8"), `${requests}&cursor=page%3D\n`)
  assert.equal(second.scan.page, 2)
  assert.deepEqual(second.items, [])
  assert.equal(second.next, "after")
  assert.equal(second.scan.first_page, 1)
  assert.equal(second.scan.latest_page, 2)
  const earlier = call(revisit(second, 1))
  assert.deepEqual(earlier.items, first.items)
  assert.equal(earlier.observed_at, first.observed_at)
  assert.deepEqual(earlier.scan, { ...second.scan, page: 1 })
  assert.equal(earlier.next, undefined)
  assert.deepEqual(call(revisit(second, 2)), second)
  assert.match(call(revisit(first, 1), 2), /Stale/)
  for (const number of [0, "01", "-1", 257]) assert.match(call(revisit(second, number), 2), /Usage:/)
  assert.match(call(revisit(second, 3), 2), /not retained/)
  assert.equal(readFileSync(record, "utf8"), "")
  const serialized = readFileSync(file, "utf8")
  assert.ok(!serialized.includes("page%3D"))
  assert.ok(!serialized.includes(other.guid))
  // An older installation retained only the newest page and cursor hashes.
  const legacy = JSON.parse(serialized)
  delete legacy.data.earlier
  const save = ({ data }) => {
    const revision = createHash("sha256")
      .update(`danube-github-scan-v1:${JSON.stringify(data)}`)
      .digest("hex")
    writeFileSync(file, JSON.stringify({ revision, data }))
  }
  save(legacy)
  const old = call(read)
  assert.equal(old.scan.first_page, 2)
  assert.match(call(revisit(old, 1), 2), /not retained/)
  assert.deepEqual(call(revisit(old, 2)), old)
  for (const mutate of [
    (row) => (row.observed_at = "bad"),
    (row) => (row.attempts[0].event = "merge_group"),
    (row) => (row.attempts[0].delivery = "bad"),
    (row) => (row.page = 2),
  ]) {
    const damaged = JSON.parse(serialized)
    mutate(damaged.data.earlier[0])
    save(damaged)
    assert.match(call(read, 2), /Invalid GitHub delivery scan/)
  }
  writeFileSync(file, serialized)
  // Recover the latest page using no key, even if the previous advance
  // was retried after losing its output.
  assert.match(call(advance(first), 2, "listing"), /Stale/)
  assert.equal(readFileSync(record, "utf8"), "")
  assert.deepEqual(call(read), second)
  listing(input, [attempt], next)
  assert.match(call(advance(second), 2, "listing"), /Repeated/)
  assert.equal(readFileSync(record, "utf8"), `${requests}&cursor=after\n`)
  assert.deepEqual(call(read), second)
  listing(input, [attempt])
  const last = call(advance(second), 0, "listing")
  assert.equal(last.scan.page, 3)
  assert.equal(last.next, undefined)
  assert.deepEqual(call(revisit(last, 1)).items, first.items)
  assert.deepEqual(call(revisit(last, 2)).items, [])
  assert.match(call(advance(last), 2, "listing"), /no further page/)
  assert.equal(readFileSync(record, "utf8"), "")
  assert.match(call([...start, "--restart", first.scan.revision], 2, "listing"), /Stale/)
  const restart = call([...start, "--restart", last.scan.revision], 0, "listing")
  assert.equal(readFileSync(record, "utf8"), `${requests}\n`)
  assert.equal(restart.scan.page, 1)
  assert.match(call(revisit(last, 1), 2), /Stale/)
  assert.match(call(revisit(restart, 2), 2), /not retained/)
  assert.notEqual(restart.scan.revision, first.scan.revision)
  const original = readFileSync(file, "utf8")
  for (const change of [
    (data) => (data.registration = "another"),
    (data) => (data.page.next = "bad&url"),
    (data) => (data.page.attempts[0].event = "merge_group"),
    (data) => (data.page.attempts[0].delivery = "github-invalid"),
  ]) {
    const saved = JSON.parse(original)
    change(saved.data)
    saved.revision = createHash("sha256")
      .update(`danube-github-scan-v1:${JSON.stringify(saved.data)}`)
      .digest("hex")
    writeFileSync(file, JSON.stringify(saved))
    assert.match(call(read, 2), /Invalid GitHub delivery scan/)
  }
  writeFileSync(file, original.replace(attempt.guid, randomUUID()))
  assert.match(call(start, 2, "listing"), /Invalid GitHub delivery scan/)
  assert.equal(readFileSync(record, "utf8"), "")
  writeFileSync(file, original)
  assert.deepEqual(call(read), restart)
  // Keep the unresolved GUID on an earlier page through controller
  // bootstrap, the provider's eventual signed delivery and routing.
  listing(input, [attempt], next)
  const again = call([...start, "--restart", restart.scan.revision], 0, "listing")
  listing(input, [other])
  const end = call(advance(again), 0, "listing")
  const inspect = revisit(end, 1)
  assert.equal(call(inspect).items[0].intake, null)
  return { guid: attempt.guid, inspect, saved: readFileSync(file, "utf8"), file }
}

export function pullDeliveries({ call, input, key, pr, bin, state, activation, record }) {
  const args = command("review", pr, key)
  const reset = seconds() + 900
  writeFileSync(join(input, "reset"), String(reset))
  assert.match(call(args, 2, "listing-primary"), throttled)
  assert.equal(readFileSync(record, "utf8"), "repos/example/project/installation\n")
  assert.equal(JSON.parse(readFileSync(limitFile(state))).until, reset + 1)
  assert.match(call(command("private", activation, key), 2, "listing"), throttled)
  assert.equal(readFileSync(record, "utf8"), "")
  assert.equal(call(["pushes", "private", activation, "--delivery-scan"]).scan.page, 2)
  expire(state)
  const pull = { ...attempt, event: "pull_request", action: "ready_for_review", status_code: 204 }
  listing(input, [attempt, pull, { ...pull, id: 102, action: "closed" }])
  const { items } = call(args, 0, "listing")
  assert.equal(items.length, 1)
  assert.equal(items[0].attempt.action, "ready_for_review")
  assert.equal(items[0].intake, null)
  writeFileSync(join(input, "pause"), JSON.stringify({ bin, state, activation: pr }))
  assert.match(call(args, 2, "listing-interrupted"), /changed during GitHub observation/)
  const read = ["pushes", "review", pr, "--delivery-scan"]
  const start = [...read, "--key", key]
  listing(input, [pull], next)
  const first = call(start, 0, "listing")
  const file = join(state, "locks", `github-scan-${pr}`)
  const saved = readFileSync(file, "utf8")
  listing(input, [pull])
  const more = [...start, "--next", first.scan.revision]
  assert.match(call(more, 2, "listing-interrupted"), /changed during GitHub observation/)
  assert.equal(readFileSync(file, "utf8"), saved)
  assert.match(call(read, 2), /No delivery scan/)
  assert.match(call(more, 2, "listing"), /No delivery scan/)
  const restarted = call(start, 0, "listing")
  assert.equal(restarted.scan.page, 1)
  assert.notEqual(restarted.scan.revision, first.scan.revision)
}

export function tagDeliveries({ call, input, key, tagged, archived = false }) {
  const args = ["pushes", "tagged", tagged.activation]
  const history = call([...args, "--history"])
  assert.equal(history.items.length, 1)
  const { push, outcome } = history.items[0]
  assert.deepEqual(outcome, { kind: "tag_observed", approved: tagged.pin })
  assert.deepEqual(push.tag, { reference: tagged.pin.reference, action: "deleted" })
  assert.equal(push.before, tagged.pin.object)
  const guid = push.event.id.delivery.slice("github-".length)
  listing(input, [{ ...attempt, id: 101, guid, status_code: 202 }, attempt])
  const { items } = call(command("tagged", tagged.activation, key), 0, "listing")
  assert.equal(items.length, 2)
  assert.equal(items[1].intake, null)
  assert.deepEqual(items[0].intake, {
    subject: "0".repeat(40),
    received: push.received,
    archived,
    tag: push.tag,
    outcome,
  })
  const read = [...args, "--delivery-scan"]
  assert.match(call(read, 2), /No delivery scan/)
  const saved = call([...read, "--key", key], 0, "listing")
  assert.deepEqual(saved.items, items)
  assert.deepEqual(call(read), saved)
}

export function missingGroup({ call, input, key, queue }) {
  const guid = randomUUID()
  listing(input, [{ ...attempt, guid, event: "merge_group", action: "checks_requested" }])
  const { items } = call(command("queue", queue, key), 0, "listing")
  assert.equal(items[0].intake, null)
  assert.equal(items[0].attempt.delivery, `github-${guid}`)
  assert.equal(items[0].attempt.status_code, 503)
  assert.deepEqual(call(["pushes", "queue", queue]).pending, [])
  return guid
}

export function groupDeliveries({ call, input, key, queue, run, archived = false }) {
  const args = command("queue", queue, key)
  const history = ["pushes", "queue", queue, "--history"]
  const before = call(history)
  const known = before.items.find((row) => row.push.event.merge_group === "pr-2")
  const guid = known.push.event.id.delivery.slice("github-".length)
  const group = { ...attempt, guid, event: "merge_group", action: "checks_requested" }
  listing(input, [
    { ...group, redelivery: true, status_code: 202, id: 101 },
    group,
    { ...group, id: 102, guid: randomUUID(), status_code: 0 },
    { ...group, id: 103, guid: randomUUID(), action: "destroyed" },
  ])
  const { items } = call(args, 0, "listing")
  assert.equal(items.length, 3)
  assert.deepEqual(items[0].intake, items[1].intake)
  assert.equal(items[0].attempt.redelivery, true)
  assert.equal(items[1].attempt.status_code, 503)
  assert.equal(items[2].intake, null)
  assert.equal(items[0].intake.archived, archived)
  assert.equal(items[0].intake.merge_group, "pr-2")
  assert.deepEqual(items[0].intake.outcome, known.outcome)
  if (run) assert.equal(items[0].intake.outcome.run, run)
  else assert.equal(items[0].intake.outcome.kind, "pending")
  const read = ["pushes", "queue", queue, "--delivery-scan"]
  if (archived) assert.match(call(read, 2), /No delivery scan/)
  // Compare the original saved provider page with current local intake
  // both before and after the signed queue event was routed.
  const saved = !run || archived ? call([...read, "--key", key], 0, "listing") : call(read)
  assert.deepEqual(saved.items.slice(0, 2), items.slice(0, 2))
  assert.deepEqual(call(read), saved)
  assert.deepEqual(call(history), before)
}
