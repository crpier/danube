import { z } from "zod"
import { key, text } from "./contracts.ts"

const time = z.iso.datetime()
const count = z.int().nonnegative()
const base = { cursor: text, viewer: key, generation: key }
const auditEvent = z.strictObject({
  id: key,
  at: time,
  actor: text,
  client: text,
  subject: text,
  action: text,
  outcome: text,
  correlation: key,
  workload: text.optional(),
  executor: text.optional(),
})
const account = z.strictObject({
  ...base,
  kind: z.literal("account"),
  name: text,
  clientId: key,
  sessions: z
    .array(
      z.strictObject({
        id: key,
        client: text,
        method: text,
        scope: text,
        last: text,
        idle: text,
        absolute: text,
        current: z.boolean(),
        state: z.enum(["active", "revoked", "expired"]),
      }),
    )
    .min(1)
    .max(32),
  notifications: z
    .array(
      z.strictObject({
        id: key,
        title: text,
        reason: text,
        route: text,
        status: z.enum(["failed", "suppressed", "accepted", "unknown", "retry_scheduled", "pending"]),
        read: z.boolean(),
        attempts: count,
        link: z.strictObject({ orgId: key, runId: key }).optional(),
        canRetry: z.boolean(),
      }),
    )
    .max(100),
})
const installation = z.strictObject({
  ...base,
  kind: z.literal("administration"),
  name: text,
  orgId: key,
  backup: z.strictObject({
    snapshot: text,
    completed: text,
    lastDrill: text,
    inventory: z.enum(["verified", "incomplete"]),
  }),
  interval: z.enum(["complete", "incomplete"]),
  gap: text.optional(),
  events: z.array(auditEvent).max(100),
})
const decision = z.strictObject({
  action: text,
  result: z.enum(["allowed", "denied", "paused", "recorded", "filled", "closed"]),
  reason: text,
})
const person = z.strictObject({
  id: key,
  name: text,
  suspended: z.boolean(),
  direct: z.array(text).max(30),
  scopes: z
    .array(z.strictObject({ id: key, name: text, decisions: z.array(decision).min(1).max(30) }))
    .min(1)
    .max(30),
})
const team = z.strictObject({
  id: key,
  name: text,
  source: z.enum(["Local", "Directory"]),
  roles: z.array(text).max(20),
  members: z.array(key).max(100),
})
const access = z.strictObject({
  ...base,
  kind: z.literal("access"),
  orgId: key,
  administrator: text,
  revision: z.int().positive(),
  directory: z.enum(["verified", "stale"]),
  verifiedAt: time,
  people: z.array(person).min(1).max(100),
  teams: z.array(team).max(100),
  review: z.strictObject({
    id: key,
    scopeId: key,
    revision: count,
    state: text,
    slots: z
      .array(z.strictObject({ id: key, name: text, reviewer: key.optional() }))
      .min(1)
      .max(32),
    rule: text,
  }),
  delegation: z.strictObject({
    id: key,
    subject: key,
    scopeId: key,
    target: key,
    teamName: text,
    comparison: text,
    resource: text,
    expires: time,
    state: z.enum(["active", "expired"]),
    grant: z.enum(["absent", "active", "expired"]),
    change: z.enum(["add", "remove", "none"]),
  }),
  service: z.strictObject({
    id: key,
    name: text,
    owner: key.optional(),
    purpose: text,
    resource: text,
    action: text,
    state: z.enum(["active", "suspended", "revoked"]),
  }),
})
const environments = z.strictObject({
  ...base,
  kind: z.literal("environments"),
  project: text,
  orgId: key,
  policy: key,
  workloads: z
    .array(
      z.strictObject({
        id: key,
        runId: key,
        number: count,
        source: text,
        definition: key,
        admitted: z.boolean(),
        message: text,
        operations: z.array(decision).min(1).max(20),
        receipts: z.array(key).max(20),
      }),
    )
    .min(1)
    .max(40),
  transfer: z.strictObject({
    id: key,
    source: text,
    destination: text,
    receipt: key,
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    exported: z.boolean(),
    imported: z.boolean(),
    canObserve: z.boolean(),
    writes: z.union([z.literal(0), z.literal(1)]),
    deployments: z.literal(0),
    state: z.enum(["none", "unknown", "verified"]),
    observed: text.optional(),
    observer: text,
  }),
})
const credentials = z.strictObject({
  ...base,
  kind: z.literal("credentials"),
  orgId: key,
  binding: key,
  owner: text,
  contact: text,
  recipient: text,
  operation: key,
  destination: text,
  revision: z.int().positive(),
  version: key,
  authority: z.enum(["current", "stale"]),
  provider: z.enum(["available", "unavailable"]),
  revokedAt: time.optional(),
  asOf: time,
  issued: z.strictObject({ version: key, at: time, sessionUntil: time, registryUntil: time }).optional(),
  write: z.enum(["none", "unknown", "verified"]),
  canRotate: z.boolean(),
  canRevoke: z.boolean(),
  events: z.array(auditEvent).max(100),
})
export const adminViews = [account, installation, access, environments, credentials] as const
export type AdminView = z.output<(typeof adminViews)[number]>
export type AdminKind = AdminView["kind"]
export type AdminData<K extends AdminKind> = Extract<AdminView, { kind: K }>
export const adminActions = [
  z.strictObject({ operation: z.enum(["revokeSession", "markRead", "retryNotification"]), target: key }),
  z.strictObject({
    operation: z.enum(["grantLogs", "removeLogs"]),
    orgId: key,
    target: key,
    subject: key,
    delegation: key,
  }),
  z.strictObject({ operation: z.literal("revokeService"), orgId: key, target: key }),
  z.strictObject({
    operation: z.enum(["rotateBinding", "revokeBinding"]),
    orgId: key,
    target: key,
    revision: z.int().positive(),
  }),
  z.strictObject({ operation: z.literal("observeCopy"), orgId: key, target: key, receipt: key }),
] as const
export type AdminAction = z.output<(typeof adminActions)[number]>
export function adminArea(a: { operation: string }): AdminKind | undefined {
  switch (a.operation) {
    case "revokeSession":
    case "markRead":
    case "retryNotification":
      return "account"
    case "grantLogs":
    case "removeLogs":
    case "revokeService":
      return "access"
    case "rotateBinding":
    case "revokeBinding":
      return "credentials"
    case "observeCopy":
      return "environments"
  }
}
export function validateAdmin(v: AdminView, client: string, authorized: (org: string) => boolean) {
  function check(ok: unknown) {
    if (!ok) throw Error("Inconsistent administration view")
  }
  function unique(rows: { id: string }[]) {
    check(new Set(rows.map((r) => r.id)).size === rows.length)
  }
  if ("orgId" in v) check(authorized(v.orgId))
  if ("events" in v) unique(v.events)
  if (v.kind === "administration") check((v.interval === "incomplete") === !!v.gap)
  switch (v.kind) {
    case "account": {
      unique(v.sessions)
      unique(v.notifications)
      const current = v.sessions.filter((s) => s.current)
      check(
        v.clientId === client &&
          current.length === 1 &&
          current[0]!.state === "active" &&
          current[0]!.id === client,
      )
      for (const n of v.notifications) {
        if (n.link) check(authorized(n.link.orgId))
        if (n.canRetry) check(n.status === "failed" && n.attempts === 1)
      }
      break
    }
    case "access": {
      unique(v.people)
      unique(v.teams)
      const known = (id: string) => v.people.some((p) => p.id === id)
      unique(v.review.slots)
      check(v.people.some((p) => p.scopes.some((s) => s.id === v.review.scopeId)))
      for (const slot of v.review.slots) if (slot.reviewer) check(known(slot.reviewer))
      for (const t of v.teams) {
        check(t.members.every(known) && new Set(t.members).size === t.members.length)
      }
      for (const p of v.people) {
        unique(p.scopes)
        if (p.suspended) check(p.scopes.every((s) => s.decisions.every((d) => d.result === "denied")))
      }
      const d = v.delegation
      check(
        v.people
          .find((p) => p.id === d.subject)
          ?.scopes.some((s) => s.id === d.scopeId && s.name === d.resource),
      )
      if (d.state === "expired") check(d.grant !== "active")
      if (d.change !== "none")
        check(
          d.state === "active" &&
            v.people.some((p) => p.id === d.subject && !p.suspended) &&
            d.grant === (d.change === "add" ? "absent" : "active"),
        )
      if (v.service.state === "active")
        check(v.teams.some((t) => t.id === v.service.owner && t.members.length))
      break
    }
    case "environments": {
      unique(v.workloads)
      for (const w of v.workloads) if (!w.admitted) check(w.operations.every((d) => d.result === "denied"))
      const t = v.transfer
      if (t.canObserve) check(t.state === "unknown")
      check(
        (t.writes === 0) === (t.state === "none") &&
          (t.state === "verified") === (t.observed !== undefined),
      )
      if (t.observed) check(t.observed === t.digest)
      break
    }
    case "credentials": {
      check(v.events.every((e) => e.correlation === v.operation))
      if (v.revokedAt) check(Date.parse(v.revokedAt) <= Date.parse(v.asOf))
      if (v.revokedAt || v.authority === "stale") check(!v.canRotate && !v.canRevoke)
      if (v.provider === "unavailable") check(!v.canRotate)
      if (v.write !== "none") check(v.issued)
      const i = v.issued
      if (i) {
        const start = Date.parse(i.at)
        check(
          start <= Date.parse(v.asOf) &&
            start < Date.parse(i.sessionUntil) &&
            start < Date.parse(i.registryUntil),
        )
        if (v.revokedAt) check(start <= Date.parse(v.revokedAt))
      }
      break
    }
  }
}
