import fixture from "../../examples/clients/access.json" with { type: "json" }
import roster from "../../examples/approvals.json" with { type: "json" }
import installation from "../../examples/clients/setup.json" with { type: "json" }
import server from "../../examples/clients/server.json" with { type: "json" }
import environments from "../../examples/clients/environments.json" with { type: "json" }
import artifacts from "../../examples/clients/artifacts.json" with { type: "json" }
import type { AdminAction, AdminData, AdminKind, AdminView } from "../src/admin.ts"
import type { commerce } from "./commerce.ts"
import type { Branch } from "./execution.ts"

type Review = ReturnType<ReturnType<typeof commerce>["access"]>
export type AdminClock = {
  mode: string
  operator: boolean
  viewer: string
  step: number
  now: number
  branch?: Branch
  review: Review
}
type Event = AdminData<"administration">["events"][number]
type Decision = AdminData<"access">["people"][number]["scopes"][number]["decisions"][number]
type Team = keyof typeof fixture.teams
const name = (id: string) => id[0]!.toUpperCase() + id.slice(1)
const iso = (n: number) => new Date(n).toISOString()
const { qa, production } = environments
const { delegation, service } = fixture
const { operator, cliSession } = installation.existingDemo
const image = artifacts.receipts["api-v1"]
const fact = (action: string, result: Decision["result"], reason: string): Decision => ({
  action,
  result,
  reason,
})
export const accessCases = ["Standard access", "Ben rejoins", "Val suspended", "Owner missing"] as const
export const qaCases = qa.scenarios
type AccessCase = (typeof accessCases)[number]
type QAEvent =
  | "issue"
  | "send"
  | "withdraw"
  | "sessionEnd"
  | "registryEnd"
  | "stale"
  | "refresh"
  | "revoke"
  | "offline"
  | "online"
export const qaLabels = {
  issue: "Issue copy grant",
  send: "Lose copy reply",
  withdraw: "Withdraw export",
  sessionEnd: "Expire provider session",
  registryEnd: "Expire registry grant",
  stale: "Authority stale",
  refresh: "Refresh authority",
  revoke: "Revoke before observation",
  offline: "Provider unavailable",
  online: "Restore provider",
}
const labels = {
  grantLogs: "Grant log access",
  removeLogs: "Remove log access",
  revokeService: "Revoke Release monitor",
  revokeBinding: "Revoke binding",
  rotateBinding: "Rotate binding",
  observeCopy: "Observe destination",
  revokeSession: "Revoke CLI session",
  markRead: "Mark as read",
  retryNotification: "Retry delivery",
}
export function administration(
  clock: () => AdminClock,
  base: () => { viewer: string; generation: string; cursor: string },
  update: () => void,
) {
  let serial = 0,
    scene: AccessCase = "Standard access",
    granted = false,
    expired = false,
    revoked = false,
    expireOnConfirm = false
  let cliRevoked = false,
    interval = false,
    verifiedAt = clock().now,
    revision = fixture.revision
  let delivery: "failed" | "unknown" | "retry_scheduled" | "accepted" | "suppressed" = "failed"
  let attempts = 1,
    method = "Local passkey",
    signedInAs = "Operator"
  const seen = new Set<string>()
  const audit: Event[] = []
  const record = (
    subject: string,
    action: string,
    outcome: string,
    correlation: string,
    at = iso(clock().now),
    by = operator,
    extra: Partial<Event> = {},
  ) => {
    audit.unshift({
      id: `event-${++serial}`,
      at,
      actor: by,
      client: by === operator ? "browser-1" : "controller",
      subject,
      action,
      outcome,
      correlation,
      ...extra,
    })
    audit.splice(100)
  }
  record(
    "Store #181",
    "Deliver failure alert",
    "Failed · provider unavailable",
    "notice-181",
    "2026-12-20T13:40:00Z",
    "Notification worker",
  )
  record(
    "Commerce · p9",
    "Recheck reviewer",
    "Billing vote excluded · membership ended",
    "p9",
    "2026-12-20T14:03:00Z",
    "Directory sync",
  )
  function account(): AdminData<"account"> {
    const c = clock(),
      active = c.step >= 0 && c.step <= 2 && !c.branch,
      clientId = "browser-1"
    const sessions: AdminData<"account">["sessions"] = [
      {
        id: clientId,
        current: true,
        client: "This browser",
        scope: "Current account",
        method: c.mode === signedInAs ? method : "Local passkey",
        last: "14:25 UTC",
        idle: "14:55 UTC",
        absolute: "02:25 UTC tomorrow",
        state: "active",
      },
    ]
    const notifications: AdminData<"account">["notifications"] = []
    if (c.operator) {
      sessions.push({
        id: cliSession.id,
        current: false,
        client: "Danube CLI",
        scope: cliSession.scope,
        method: "Passkey via browser",
        last: cliSession.lastUsed,
        idle: cliSession.expires,
        absolute: "02:10 UTC tomorrow",
        state: cliRevoked ? "revoked" : c.now >= Date.parse("2026-12-20T14:50:00Z") ? "expired" : "active",
      })
      notifications.push({
        id: "notice-181",
        title: "Store #181 · Validation failed",
        link: { orgId: "o1", runId: "tax" },
        route: "Project email",
        status: delivery,
        attempts,
        canRetry: delivery === "failed" && attempts < 2,
        read: seen.has("notice-181"),
        reason:
          delivery === "failed"
            ? attempts === 1
              ? "Provider unavailable. The investigation is still open."
              : "Provider unavailable after retry. Check the delivery route."
            : delivery === "suppressed"
              ? "The email route lost authorization. No message was sent."
              : delivery === "unknown"
                ? "Acknowledgment lost. The provider may already have accepted the message."
                : delivery === "accepted"
                  ? "Provider accepted the retry. Recipient delivery remains unconfirmed."
                  : "Pending relevance and access checks.",
      })
      if (c.step >= 0)
        notifications.unshift({
          id: "notice-184",
          title: "Store #184 · Manual retry",
          route: "Inbox",
          link: { orgId: "o1", runId: "r184" },
          status: active ? "accepted" : "suppressed",
          attempts: 1,
          read: seen.has("notice-184"),
          canRetry: false,
          reason: active
            ? "Decision due by 14:42 UTC. No final failure alert."
            : "The decision closed. Further reminders stopped.",
        })
    }
    return {
      ...base(),
      kind: "account",
      name: c.operator ? operator : name(c.viewer),
      clientId,
      sessions,
      notifications,
    }
  }
  function access(): AdminData<"access"> {
    const c = clock(),
      review = c.review
    const stale = review.phase === "stale",
      suspended = scene === "Val suspended",
      orphan = scene === "Owner missing"
    const original = review.votes.some((v) => v.person === "ben")
    const teams = (Object.keys(fixture.teams) as Team[]).map((id) => ({
      ...fixture.teams[id],
      id,
      source: fixture.teams[id].source as "Local" | "Directory",
      members: roster.teams[id].filter(
        (who) => id !== "billing" || who !== "ben" || original || scene === "Ben rejoins",
      ),
    }))
    const member = (id: string, team: string) => teams.some((t) => t.id === team && t.members.includes(id))
    const voter = (slot: string) => review.votes.find((v) => v.slot === slot)?.person
    const ended = expired || c.now >= Date.parse(delegation.expires)
    const vote = (who: string, slot: string) => {
      const action = `Approve for ${name(slot)}`
      if (who === roster.defaults.requester)
        return fact(action, "denied", "Dev requested this deployment. The requester cannot vote.")
      if (stale) return fact(action, "paused", "Directory coverage expired. Handoff is paused.")
      if (who === "ben" && slot === "billing" && !original)
        return fact(
          action,
          "denied",
          scene === "Ben rejoins"
            ? "New membership period. Rejoining cannot restore the old vote."
            : "Ben left Billing. The previous vote lost eligibility before handoff.",
        )
      if (!member(who, slot)) return fact(action, "denied", `Requires continuous ${name(slot)} membership.`)
      if (voter(slot) === who)
        return fact(
          action,
          "recorded",
          `${name(who)} filled ${name(slot)}. One person can fill only one slot.`,
        )
      if (voter(slot)) return fact(action, "filled", `${name(voter(slot)!)} already filled ${name(slot)}.`)
      if (review.phase !== "review")
        return fact(action, "closed", `Review ${review.state.replaceAll("_", " ")}. No additional votes.`)
      return fact(
        action,
        "allowed",
        "Continuous membership since p9 opened. Distinct from the Orders reviewer.",
      )
    }
    const people = roster.users.map((id) => {
      const blocked = id === "val" && suspended
      const scope = (key: string, name: string, decisions: Decision[]) => ({
        id: key,
        name,
        decisions: blocked
          ? decisions.map((d) =>
              fact(d.action, "denied", "Local suspension overrides upstream membership and direct grants."),
            )
          : decisions,
      })
      const pipeline = (team: "orders" | "billing") => {
        const val = id === "val" && team === "billing",
          inherited = member(id, team)
        const row = (action: string, path?: string) =>
          path
            ? fact(action, "allowed", path)
            : !inherited
              ? fact(action, "denied", "No applicable grant.")
              : stale
                ? fact(action, "paused", "Directory verification required.")
                : fact(action, "allowed", `${name(team)} → Project operator → All project pipelines`)
        return scope(team, team === "billing" ? delegation.resource : service.resource, [
          row(
            "View status",
            val
              ? "Direct · g8 · Status viewer"
              : team === "orders" && member(id, "analytics")
                ? "Analytics → Status viewer → Orders / client-package"
                : undefined,
          ),
          val && granted && ended
            ? fact("Read job logs", "denied", "Temporary log access expired at 15:00 UTC.")
            : row("Read job logs", val && granted ? "Direct · Log reader until 15:00 UTC" : undefined),
          row("Retry validation"),
          fact(
            "Grant log access",
            id === "pat" && team === "billing" && !ended ? "allowed" : "denied",
            id === "pat" && team === "billing"
              ? ended
                ? "Delegation expired."
                : "d4 covers Val only. Pat cannot grant access to Pat."
              : "Requires an independent delegation.",
          ),
        ])
      }
      const reviewer = member(id, "orders") || member(id, "billing")
      return {
        id,
        name: name(id),
        suspended: blocked,
        direct: fixture.direct
          .filter((g) => g.subject === id)
          .map((g) => `${g.role} · ${g.resource} · ${g.id}`),
        scopes: [
          scope("commerce", "Commerce / production", [
            fact(
              "Read review packet",
              !reviewer ? "denied" : stale ? "paused" : "allowed",
              "Orders or Billing reviewer membership required.",
            ),
            vote(id, "orders"),
            vote(id, "billing"),
            fact("Deploy to production", "denied", "Only the protected deployment workload can deploy."),
            fact("Change reviewers", "denied", "Independent review under the current policy is required."),
          ]),
          pipeline("billing"),
          pipeline("orders"),
        ],
      }
    })
    return {
      ...base(),
      kind: "access",
      orgId: "o1",
      administrator: operator,
      revision,
      directory: stale ? "stale" : "verified",
      verifiedAt: iso(Math.min(verifiedAt, c.now)),
      teams,
      people,
      review: {
        id: fixture.review.approvalId,
        scopeId: "commerce",
        revision: review.revision,
        state: review.state,
        slots: ["orders", "billing"].map((id) => ({
          id,
          name: name(id),
          ...(voter(id) ? { reviewer: voter(id) } : {}),
        })),
        rule: "Two distinct reviewers, continuous membership and requester exclusion.",
      },
      delegation: {
        id: delegation.id,
        subject: "val",
        scopeId: "billing",
        target: "validate",
        teamName: fixture.teams.billing.name,
        comparison:
          "Adding Val to Billing would extend operator rights to all project pipelines and affect future production reviews. Directory managed · independent review required. Val would remain ineligible for p9.",
        resource: delegation.resource,
        expires: delegation.expires,
        state: ended ? "expired" : "active",
        grant: granted ? (ended ? "expired" : "active") : "absent",
        change: ended || suspended ? "none" : granted ? "remove" : "add",
      },
      service: {
        ...service,
        owner: orphan ? undefined : service.owner,
        state: revoked ? "revoked" : orphan ? "suspended" : "active",
      },
    }
  }
  const initial = () => ({
    asOf: Date.parse(qa.start),
    revision: qa.revision,
    version: qa.versions[0]!,
    issued: undefined as AdminData<"credentials">["issued"],
    revokedAt: undefined as string | undefined,
    exported: true,
    stale: false,
    offline: false,
    write: "none" as AdminData<"credentials">["write"],
  })
  let q = initial()
  function credentials(): AdminData<"credentials"> {
    return {
      ...base(),
      kind: "credentials",
      orgId: "o1",
      binding: qa.binding,
      owner: name(qa.owner),
      contact: "Platform on-call",
      recipient: qa.recipient,
      operation: qa.operation,
      destination: qa.destination,
      revision: q.revision,
      version: q.version,
      authority: q.stale ? "stale" : "current",
      provider: q.offline ? "unavailable" : "available",
      asOf: iso(q.asOf),
      ...(q.revokedAt ? { revokedAt: q.revokedAt } : {}),
      ...(q.issued ? { issued: q.issued } : {}),
      write: q.write,
      canRotate: !q.stale && !q.offline && !q.revokedAt && q.version === qa.versions[0],
      canRevoke: !q.stale && !q.revokedAt,
      events: audit.filter((e) => e.correlation === qa.operation),
    }
  }
  function policy(): AdminData<"environments"> {
    const c = clock(),
      step = c.step,
      blocked = !!c.branch
    return {
      ...base(),
      kind: "environments",
      project: "Store",
      orgId: "o1",
      policy: production.policy,
      workloads: [
        {
          id: "branch",
          runId: "round",
          number: 182,
          source: production.branch.source,
          definition: "D7",
          admitted: false,
          message: production.branch.workloadMessage,
          receipts: [production.branch.receipt],
          operations: [
            fact(
              "Read target status",
              "denied",
              "Branch jobs cannot discover this target, read its configuration or run a plan.",
            ),
            fact("Pull an image", "denied", "No network route or registry grant."),
            fact(
              "Request promotion",
              "denied",
              "Branch code, shared libraries and retries cannot authorize promotion.",
            ),
            fact("Publish or deploy", "denied", "Rejected before protected executor assignment."),
          ],
        },
        {
          id: "protected",
          runId: "r184",
          number: 184,
          source: "main",
          definition: "D7",
          admitted: true,
          message: "Only the admitted promotion workflow can request protected operations.",
          receipts: step < -1 ? [] : step < 5 ? ["api-v1"] : production.protected.receipts,
          operations: [
            fact("Read production", "denied", "Ordinary build scripts receive no production access."),
            fact("Offer candidate", "allowed", "A protected builder may submit receipts for evaluation."),
            fact(
              "Request promotion",
              blocked ? "closed" : step < 5 ? "paused" : "recorded",
              blocked
                ? "Validation stopped."
                : step < 5
                  ? "Waiting for both accepted images."
                  : step === 5
                    ? "Review p8 required from Release managers. No credentials issued."
                    : step === 6
                      ? "Approved · no grants before handoff."
                      : step === 7
                        ? "Operation d9 awaits provider verification."
                        : "Verified d9 · both running images match.",
            ),
            fact(
              "Deploy directly",
              "denied",
              "A separate deployer must recheck the complete approval and target.",
            ),
          ],
        },
      ],
      transfer: {
        id: qa.operation,
        source: qa.source,
        destination: qa.destination,
        receipt: qa.receipt,
        digest: image.digest,
        exported: q.exported,
        imported: true,
        canObserve: q.write === "unknown" && !q.stale && !q.offline,
        observer: qa.observer,
        writes: q.write === "none" ? 0 : 1,
        deployments: 0,
        state: q.write,
        ...(q.write === "verified" ? { observed: image.digest } : {}),
      },
    }
  }
  function read(kind: AdminKind): AdminView {
    switch (kind) {
      case "account":
        return account()
      case "access":
        return access()
      case "credentials":
        return credentials()
      case "environments":
        return policy()
      case "administration":
        return {
          ...base(),
          kind,
          name: operator,
          orgId: "o1",
          interval: interval ? "incomplete" : "complete",
          ...(interval ? { gap: "13:45–14:05 UTC" } : {}),
          events: audit.filter(
            (e) =>
              !(interval && e.at >= "2026-12-20T13:45:00Z" && e.at < "2026-12-20T14:05:00Z") &&
              !(e.correlation === "p9" && clock().review.votes.some((v) => v.person === "ben")),
          ),
          backup: {
            snapshot: server.health.backupAt,
            completed: "12:08 UTC",
            lastDrill: server.health.restoreTest,
            inventory: "verified",
          },
        }
    }
  }
  function options(): QAEvent[] {
    const result: QAEvent[] = [q.stale ? "refresh" : "stale", q.offline ? "online" : "offline"]
    const active = q.exported && !q.revokedAt && !q.stale && !q.offline
    if (active && !q.issued) result.push("issue")
    if (q.exported) result.push("withdraw")
    if (q.issued) {
      if (q.asOf < Date.parse(q.issued.sessionUntil)) {
        if (active && q.write === "none") result.push("send")
        result.push("sessionEnd")
      }
      if (q.asOf < Date.parse(q.issued.registryUntil)) result.push("registryEnd")
    }
    return result
  }
  function qaEvent(event: QAEvent) {
    if (event !== "revoke" && !options().includes(event)) return
    q.asOf += 1000
    switch (event) {
      case "issue":
        q.issued = {
          version: q.version,
          at: iso(q.asOf),
          sessionUntil: iso(q.asOf + qa.lifetimeSeconds.session * 1000),
          registryUntil: iso(q.asOf + qa.lifetimeSeconds.registry * 1000),
        }
        break
      case "send":
        q.write = "unknown"
        break
      case "withdraw":
        q.exported = false
        break
      case "stale":
      case "refresh":
        q.stale = event === "stale"
        break
      case "offline":
      case "online":
        q.offline = event === "offline"
        break
      case "sessionEnd":
        q.asOf = Date.parse(q.issued!.sessionUntil)
        break
      case "registryEnd":
        q.asOf = Date.parse(q.issued!.registryUntil)
        break
      case "revoke":
        q.revokedAt = iso(q.asOf)
        q.revision++
        break
    }
    record(
      qa.binding,
      qaLabels[event],
      event === "send" ? "Unknown · do not repeat" : event === "issue" ? `Issued ${q.version}` : "Recorded",
      qa.operation,
      iso(q.asOf),
      "Controller",
      { workload: qa.recipient, executor: "QA adapter" },
    )
  }
  function describe(a: AdminAction) {
    if (!clock().operator || ("orgId" in a && a.orgId !== "o1")) return
    const plan = (...effects: string[]) => ({ title: labels[a.operation], starts: 0 as const, effects })
    switch (a.operation) {
      case "markRead":
      case "retryNotification": {
        const n = account().notifications.find((n) => n.id === a.target)
        if (!n) return
        if (a.operation === "markRead" && !n.read)
          return plan(n.title, "Only your inbox changes. No change to execution or delivery.")
        if (a.operation === "retryNotification" && n.canRetry)
          return plan(
            n.title,
            `${n.route} · same event and recipient. Recheck access and relevance before delivery.`,
            "No run or deployment is repeated.",
          )
        return
      }
      case "revokeSession":
        if (account().sessions.some((s) => s.id === a.target && !s.current && s.state === "active"))
          return plan(
            `${operator} · ${cliSession.id} · ${cliSession.scope}`,
            "Stop further CLI reads. This browser and independently authorized runs continue.",
          )
        return
      case "grantLogs":
      case "removeLogs": {
        const d = access().delegation
        if (
          a.target !== d.target ||
          a.subject !== d.subject ||
          a.delegation !== d.id ||
          d.change !== (a.operation === "grantLogs" ? "add" : "remove")
        )
          return
        return plan(
          `${operator} → Val · ${d.resource} only · delegation ${d.id}`,
          `${a.operation === "grantLogs" ? "Add" : "Remove"} logs.read · expires at 15:00 UTC · no descendants`,
          "Keep independent status grant g8. No retry, team, production or reviewer rights.",
        )
      }
      case "revokeService":
        if (a.target === service.id && !revoked)
          return plan(
            `${service.name} · ${service.resource}`,
            "Stop new requests and sessions. No issued external grants or operations in flight.",
          )
        return
      case "rotateBinding":
      case "revokeBinding": {
        const b = credentials(),
          rotate = a.operation === "rotateBinding"
        if (a.target !== b.binding || a.revision !== b.revision || !(rotate ? b.canRotate : b.canRevoke))
          return
        return plan(
          `${b.recipient} · ${b.destination} · revision ${b.revision}`,
          rotate
            ? `${b.version} → ${qa.versions[1]} · same principal and scope for future grants.`
            : "Stop new grants and prevent further Danube use immediately.",
          q.issued
            ? `Issued ${q.issued.version} remains in history. Provider session until ${q.issued.sessionUntil.slice(11, 19)}, registry until ${q.issued.registryUntil.slice(11, 19)} UTC.`
            : "No issued grants.",
          q.write === "unknown"
            ? "Copy result unknown. Observe the destination separately."
            : "No repeat writes.",
        )
      }
      case "observeCopy":
        if (
          a.target === qa.operation &&
          a.receipt === qa.receipt &&
          q.write === "unknown" &&
          !q.offline &&
          !q.stale
        )
          return plan(
            `${qa.observer} · read only · ${qa.destination}`,
            image.digest,
            "Compare against the accepted receipt. No new copy or deployment.",
          )
    }
  }
  function commit(a: AdminAction, id: string) {
    const binding =
      a.operation === "rotateBinding" || a.operation === "revokeBinding" || a.operation === "observeCopy"
    if (binding) q.asOf += 1000
    switch (a.operation) {
      case "grantLogs":
      case "removeLogs":
        granted = a.operation === "grantLogs"
        revision++
        break
      case "revokeService":
        revoked = true
        revision++
        break
      case "revokeSession":
        cliRevoked = true
        break
      case "markRead":
        seen.add(a.target)
        break
      case "retryNotification":
        delivery = "retry_scheduled"
        break
      case "rotateBinding":
        q.version = qa.versions[1]!
        q.revision++
        break
      case "revokeBinding":
        q.revokedAt = iso(q.asOf)
        q.revision++
        break
      case "observeCopy":
        q.write = "verified"
        break
    }
    record(
      "subject" in a ? `Val · ${delegation.resource}` : a.target,
      labels[a.operation],
      `${id} · ${a.operation === "observeCopy" ? "Digest verified" : a.operation === "rotateBinding" ? q.version : "Recorded"}`,
      binding ? qa.operation : a.target,
      iso(binding ? q.asOf : clock().now),
      operator,
      a.operation === "observeCopy" ? { workload: qa.observer, executor: "QA adapter" } : {},
    )
  }
  return {
    read,
    describe,
    commit,
    options,
    get delivery() {
      return delivery
    },
    get gap() {
      return interval
    },
    selectAccess(next: AccessCase) {
      scene = next
      expired = granted = revoked = expireOnConfirm = false
      revision++
      verifiedAt = clock().now
      update()
    },
    expire() {
      expireOnConfirm = true
    },
    before(a: AdminAction) {
      if (expireOnConfirm && (a.operation === "grantLogs" || a.operation === "removeLogs")) {
        expireOnConfirm = false
        expired = true
        revision++
        record(
          "Val · Billing / validate",
          labels[a.operation],
          "Refused · delegation expired",
          "d4",
          delegation.expires,
        )
        update()
      }
    },
    selectQA(next: keyof typeof qa.scenarios) {
      q = initial()
      for (let i = audit.length - 1; i >= 0; i--)
        if (audit[i]!.correlation === qa.operation) audit.splice(i, 1)
      for (const event of qa.scenarios[next].events) qaEvent(event as QAEvent)
      update()
    },
    advance(event: QAEvent) {
      if (options().includes(event)) {
        qaEvent(event)
        update()
      }
    },
    deliver(result: "accepted" | "unknown" | "failed" | "suppressed") {
      if (delivery !== "retry_scheduled") return
      if (result !== "suppressed") attempts++
      delivery = result
      record(
        "Store #181",
        "Deliver failure alert",
        result,
        "notice-181",
        iso(clock().now),
        "Notification worker",
      )
      update()
    },
    signedIn(using: "Local passkey" | "OIDC" | "Additional verification", viewer: string) {
      method = using
      signedInAs = viewer
      record(
        "This browser",
        "Sign in",
        using,
        "browser-1",
        iso(clock().now),
        viewer === "Operator" ? operator : viewer,
        { client: "browser-1" },
      )
    },
    toggleGap() {
      interval = !interval
      update()
    },
    reset() {
      expireOnConfirm = false
    },
  }
}
