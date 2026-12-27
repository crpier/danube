import { z } from "zod"
import { key, text } from "./contracts.ts"
import { bound } from "./feed.ts"

export const steps = ["Sign in", "Organization", "Worker", "Recovery", "Repository", "First check"]
export const stages = {
  missing: 0,
  enroll: 0,
  expired: 0,
  used: 0,
  second: 0,
  recovery: 0,
  login: 0,
  owner: 1,
  project: 1,
  worker: 2,
  invited: 2,
  inventory: 2,
  ready: 2,
  smoke: 2,
  disconnected: 2,
  backup: 3,
  copying: 3,
  incomplete: 3,
  restore: 3,
  source: 4,
  connect: 4,
  discovered: 5,
  queued: 5,
  running: 5,
  cleanup: 5,
  passed: 5,
} as const
export type Phase = keyof typeof stages
export const commands = {
  organization: "Create organization",
  project: "Grant project maintenance",
  local: "Invite local worker",
  remote: "Invite remote worker",
  smoke: "Request smoke test",
  backup: "Configure daily backups",
  retry: "Retry backup",
  connect: "Connect repository",
  enable: "Enable and run",
}
const op = z.enum(Object.keys(commands) as (keyof typeof commands)[])
const revision = z.int().positive()
const history = z.array(text).max(64)
export const setupRef = z.strictObject({ context: key, revision, key })
export const setupCommand = setupRef.extend({ operation: op })
export type SetupCommand = z.infer<typeof setupCommand>
export type SetupRef = z.infer<typeof setupRef> & { operation?: never }
export const setupReceipt = setupRef.extend({ operation: op, result: z.literal("recorded") })
const worker = z.strictObject({
  id: key,
  remote: z.boolean(),
  cpu: revision,
  gib: revision,
  slots: revision,
  state: z.enum(["invited", "checking", "offline", "ready"]),
})
const status = z.strictObject({
  operator: text,
  host: text,
  orgName: text,
  owner: z.boolean(),
  maintainer: z.boolean(),
  localAvailable: z.boolean(),
  worker: worker.optional(),
  smoke: z.boolean(),
  backup: key.optional(),
  drilled: z.boolean(),
  repo: text,
  sourceAccess: z.boolean(),
  connected: z.boolean(),
  definition: key,
  commit: key,
  grants: history,
  run: z
    .strictObject({
      number: revision,
      jobs: z
        .array(
          z.strictObject({
            name: text,
            attempt: key.optional(),
            worker: key.optional(),
            seconds: revision.optional(),
          }),
        )
        .length(2),
      deployments: z.literal(0),
      releaseEligible: z.literal(false),
    })
    .optional(),
})
export const setupView = z.strictObject({
  kind: z.literal("setup"),
  context: key,
  revision,
  phase: z.enum(Object.keys(stages) as Phase[]),
  deadline: text.optional(),
  replacement: z.boolean(),
  secondKey: z.boolean(),
  status: status.optional(),
  offers: z.array(z.strictObject({ operation: op, effects: z.array(text).min(1).max(8) })).max(2),
})
export type SetupView = z.infer<typeof setupView>
export const recoveryView = z.strictObject({
  kind: z.literal("isolated_recovery"),
  revision,
  viewer: z.literal("recovery_operator"),
  ordinarySignIn: z.literal(false),
  dispatch: z.literal(false),
  oldContextAccepted: z.literal(false),
  generation: key,
  backupAt: text,
  lastKnownActivity: text,
  checks: z
    .array(
      z.strictObject({
        id: z.enum(["current_policy", "worker_inventory", "provider_history"]),
        verified: z.boolean(),
      }),
    )
    .length(3),
  publication: z.enum(["unknown", "verified"]),
  writes: z.literal(0),
  audit: z.enum(["incomplete", "reconciled"]),
})
export type RecoveryView = z.infer<typeof recoveryView>
export const setupSchema = z.union([setupView, setupCommand, setupRef, setupReceipt, recoveryView])
export interface SetupSource {
  read(): unknown
  subscribe(fn: () => void): () => void
  submit(c: SetupCommand): Promise<unknown>
  lookup(ref: SetupRef): Promise<unknown>
}
export const permitted: Partial<Record<Phase, (keyof typeof commands)[]>> = {
  owner: ["organization"],
  project: ["project"],
  worker: ["local", "remote"],
  ready: ["smoke"],
  smoke: ["backup"],
  incomplete: ["retry"],
  connect: ["connect"],
  discovered: ["enable"],
}
export function decodeSetup(raw: unknown) {
  bound(raw)
  const v = setupView.parse(raw)
  const { phase: p, status: s } = v
  function check(ok: unknown) {
    if (!ok) throw Error("Inconsistent installation state")
  }
  check(!!s === stages[p] > 0)
  check(new Set(v.offers.map((o) => o.operation)).size === v.offers.length)
  for (const a of v.offers) check(permitted[p]?.includes(a.operation))
  if (!s) return v
  check(s.owner === (p !== "owner") && s.maintainer === stages[p] >= 2)
  check(s.grants.length === 1 + Number(s.owner) + Number(s.maintainer))
  if (!s.localAvailable)
    check(!v.offers.some((o) => o.operation === "local") && (!s.worker || s.worker.remote))
  const w = s.worker
  check(!!w === (stages[p] >= 2 && p !== "worker"))
  if (w)
    check(
      w.state ===
        (p === "invited"
          ? "invited"
          : p === "inventory"
            ? "checking"
            : p === "disconnected"
              ? "offline"
              : "ready"),
    )
  if (stages[p] >= 3 || p === "smoke") check(s.smoke)
  check(!!s.backup === (p === "restore" || stages[p] >= 4))
  check(s.drilled === stages[p] >= 4 && s.connected === (stages[p] === 5))
  if (!s.sourceAccess) check(!s.connected && !v.offers.some((o) => o.operation === "connect"))
  check(!!s.run === (s.connected && p !== "discovered"))
  if (s.run) {
    check(new Set(s.run.jobs.map((j) => (p === "queued" ? j.name : j.attempt))).size === 2)
    for (const job of s.run.jobs) {
      check(p === "queued" ? !job.attempt && !job.worker : job.attempt && job.worker === w?.id)
      check(!!job.seconds === (p === "cleanup" || p === "passed"))
    }
  }
  return v
}
export function decodeRecovery(raw: unknown) {
  bound(raw)
  const v = recoveryView.parse(raw)
  if (
    new Set(v.checks.map((c) => c.id)).size !== 3 ||
    v.checks.every((c) => c.verified) !== (v.audit === "reconciled") ||
    v.checks.some((c) => c.id === "provider_history" && c.verified) !== (v.publication === "verified")
  )
    throw Error("Invalid recovery evidence")
  return v
}
