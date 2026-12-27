import sample from "../../examples/clients/execution.json" with { type: "json" }
import run from "../../examples/clients/run-184.json" with { type: "json" }
import w from "../../examples/clients/workspace.json" with { type: "json" }
import {
  envelope,
  lookup,
  previewQuery,
  type ExecutionCommand as Command,
  type ExecutionLookup as Lookup,
  type PreviewQuery,
} from "../src/commands.ts"
import type { Mode } from "./driver.ts"
import { linkedReceipts, producer } from "./inspection.ts"

export type Branch = {
  revision: number
  state: "failed" | "stopping" | "cancelled"
  closure?: "operator_closed" | "window_expired"
  finishedAt?: string
  linked?: {
    selection: "failed" | "all"
    startedAt: string
    assignedAt?: string
    acceptedAt?: string
    state: "queued" | "executing" | "awaiting_approval"
    blocked: boolean
    revision: number
  }
}
type Clock = { mode: Mode; step: number; now: number }
const problem = (code: string, status = 409) => ({
  status,
  code,
  title: "Execution request refused",
  type: `urn:danube:${code}`,
  requestId: "req4",
})
const deadline = Date.parse(run.diagnosisAtOp17.retryDeadline)
const allowed = (clock: Clock, org: string, id: string) =>
  clock.mode === "Operator" && org === "o1" && id === "r184"
const fingerprint = (c: Command) => JSON.stringify([c.operation, c.runId, c.target, c.body])
export function execution(clock: () => Clock, move: (step: number, at: number) => void, tick: () => void) {
  let branch: Branch | undefined
  const receipts = new Map<string, { request: Command; reply: unknown }>()
  const plans = new Map<string, { selection: string; expires: number }>()
  let lose = false,
    race = false,
    expired = false,
    invalidateNext = false,
    serial = 0
  function preview(input: PreviewQuery) {
    const query = previewQuery.safeParse(input)
    if (
      !query.success ||
      expired ||
      !allowed(clock(), input.orgId, input.runId) ||
      branch?.state !== "failed" ||
      branch.linked
    )
      return w.hidden
    const { selection } = query.data
    const planId = `plan${++serial}`,
      expires = clock().now + 120000
    plans.set(planId, { selection, expires })
    if (plans.size > 16) plans.delete(plans.keys().next().value!)
    const all = selection === "all"
    return {
      ...query.data,
      planId,
      definition: "D7",
      sourceRevision: "91bd7f2",
      inheritedApprovals: 0,
      expiresAt: new Date(expires).toISOString(),
      jobs: [
        {
          id: "jd",
          label: "discover",
          action: all ? "execute" : "reuse",
          reason: all ? "Selected for rebuild" : "Same pinned inputs · discovery result verified",
        },
        {
          id: "ja",
          label: "build[api]",
          action: all ? "execute" : "reuse",
          reason: all ? "Selected for rebuild" : "api-v1 · verified receipt and available bytes",
        },
        { id: "jw", label: "build[web]", action: "execute", reason: "Failed assertion · fresh workspace" },
        {
          id: "gp",
          label: "production",
          action: "unknown",
          reason: "Requires new evidence, policy checks and approval",
        },
      ],
    }
  }
  function transition(c: Command) {
    const { step, now } = clock()
    if (c.operation === "rerun") {
      if (invalidateNext) {
        plans.clear()
        invalidateNext = false
      }
      const plan = plans.get(c.body.planId)
      if (
        c.target !== "r184" ||
        branch?.state !== "failed" ||
        branch.linked ||
        !plan ||
        plan.selection !== c.body.selection ||
        now >= plan.expires
      )
        return problem("plan_changed")
      branch = {
        ...branch,
        revision: branch.revision + 1,
        linked: {
          selection: c.body.selection,
          startedAt: new Date(now).toISOString(),
          state: "queued",
          blocked: false,
          revision: 1,
        },
      }
      return sample.rerun
    }
    if (c.operation === "cancel") {
      if (c.target !== "r184" || c.body.expectedControlRevision !== 2 || step < 0 || step > 4 || branch)
        return problem("stale_control")
      branch = { state: "stopping", revision: 1 }
      return sample.cancel
    }
    if (c.target !== "jw") return w.hidden
    if (branch?.closure === "window_expired") return problem("retry_closed")
    if (branch || step < 0 || step > 2 || c.body.expectedDecisionRevision !== 3)
      return problem("stale_decision")
    if (race || now >= deadline) {
      race = false
      move(step, deadline)
      branch = {
        state: "failed",
        revision: 1,
        closure: "window_expired",
        finishedAt: new Date(deadline).toISOString(),
      }
      return problem("retry_closed")
    }
    if (c.operation === "finishFailed") {
      branch = {
        state: "failed",
        revision: 1,
        closure: "operator_closed",
        finishedAt: new Date(now).toISOString(),
      }
      return run.finishFailed.response
    }
    move(3, Date.parse(run.retry.now))
    return run.retry.response
  }
  function submit(input: Command) {
    const parsed = envelope.safeParse(input)
    if (!parsed.success) return problem("invalid_command", 400)
    const c = parsed.data
    if (!allowed(clock(), c.orgId, c.runId)) return w.hidden
    const prior = receipts.get(c.key)
    if (prior)
      return fingerprint(prior.request) === fingerprint(c)
        ? structuredClone(prior.reply)
        : problem("key_reused")
    if (expired || c.body.context !== w.context.context || clock().now >= Date.parse(w.context.expiresAt))
      return problem("context_expired")
    const reply = transition(c)
    receipts.set(c.key, { request: c, reply })
    const drop = lose
    lose = false
    tick()
    if (drop) throw Error("Simulated lost reply")
    return structuredClone(reply)
  }
  function recover(q: Lookup) {
    if (!lookup.safeParse(q).success || !allowed(clock(), q.orgId, q.runId)) return w.hidden
    const prior = receipts.get(q.key)
    if (!prior) return expired ? problem("context_expired") : w.hidden
    const c = prior.request
    if (c.operation !== q.operation || c.target !== q.target || c.body.context !== q.context)
      return w.hidden
    return structuredClone(prior.reply)
  }
  function advance() {
    if (!branch) return false
    if (branch.state === "stopping")
      branch = { state: "cancelled", revision: 2, finishedAt: new Date(clock().now + 3000).toISOString() }
    else if (branch.linked && !branch.linked.blocked && branch.linked.state !== "awaiting_approval") {
      const l = branch.linked
      const at = new Date(clock().now + 3000).toISOString()
      branch = {
        ...branch,
        revision: branch.revision + 1,
        linked: {
          ...l,
          revision: l.revision + 1,
          ...(l.state === "queued" ? { assignedAt: at } : { acceptedAt: at }),
          state: l.state === "queued" ? "executing" : "awaiting_approval",
        },
      }
    } else return true
    move(clock().step, clock().now + 3000)
    tick()
    return true
  }
  return {
    get branch() {
      return branch
    },
    get canAdvance() {
      return (
        !branch ||
        branch.state === "stopping" ||
        !!(branch.linked && !branch.linked.blocked && branch.linked.state !== "awaiting_approval")
      )
    },
    get lost() {
      return lose
    },
    get racing() {
      return race
    },
    preview,
    submit,
    recover,
    advance,
    toggleLoss() {
      lose = !lose
    },
    toggleRace() {
      race = !race
    },
    expire() {
      expired = true
      receipts.clear()
    },
    invalidate() {
      invalidateNext = true
    },
    togglePool() {
      if (!branch?.linked || branch.linked.state !== "queued") return
      branch = {
        ...branch,
        revision: branch.revision + 1,
        linked: { ...branch.linked, blocked: !branch.linked.blocked },
      }
      tick()
    },
    reset() {
      receipts.clear()
      plans.clear()
      branch = undefined
      lose = false
      race = false
      expired = false
      invalidateNext = false
    },
  }
}

type Row = { kind: string; id: string }
export function controlled(row: Row, step: number) {
  return row.kind === "run" && step >= 0 && step <= 4
    ? { ...row, controlRevision: 2, allowedActions: ["cancel"] }
    : row
}
export function parentRows(rows: Row[], branch: Branch, step: number) {
  const { state, closure, linked } = branch
  const failed = state === "failed",
    stopping = state === "stopping"
  const active = step === 4
  const replacements = new Map<string, Row>(run.failureBranch.operator.upsert.map((e) => [e.id, e]))
  return rows.map((row) => {
    if (row.kind === "run")
      return {
        ...row,
        state: stopping ? "stopping" : "finished",
        ...(stopping ? {} : { conclusion: state }),
        sourceCheck: stopping ? "pending" : "failed",
        controlRevision: 3,
        allowedActions: failed && !linked ? ["preview_linked_rerun"] : [],
        ...(failed
          ? { closure, ...(linked ? { linked: "rerun" } : {}) }
          : { cleanup: stopping ? "unconfirmed" : "confirmed", workerHeld: stopping && active }),
      }
    if (failed) return replacements.get(row.id) ?? row
    if (row.id === "jw")
      return {
        kind: "job",
        id: "jw",
        label: "build[web]",
        state: stopping ? "stopping" : "finished",
        ...(stopping ? {} : { conclusion: "cancelled" }),
        attempts: active ? ["aw1", "aw2"] : ["aw1"],
      }
    if (row.id === "gp")
      return { kind: "gate", id: "gp", label: "production", state: "blocked", blockedBy: ["jw"] }
    if (row.id === "aw2") {
      const attempt = row as Row & { inspection: object }
      return stopping
        ? { ...attempt, state: "stopping" }
        : {
            ...attempt,
            state: "finished",
            outcome: "cancelled",
            inspection: { ...attempt.inspection, coverage: "missing", finishedAt: branch.finishedAt },
          }
    }
    return row
  })
}
export function linkedRun(l: NonNullable<Branch["linked"]>) {
  const passed = l.state === "awaiting_approval",
    queued = l.state === "queued",
    reuse = l.selection === "failed"
  const waiting = queued ? "queued" : "executing"
  const produced = Object.entries(linkedReceipts(l)).map(([id, i]) => producer(id, i, l.assignedAt!))
  const job = (id: string, label: string, reused: boolean, afterDiscovery: boolean, receipt?: string) => {
    const completed = reused || passed || (!afterDiscovery && !queued)
    const attempt = produced.find((a) => a.inspection.jobId === id)
    return {
      kind: "job",
      id,
      label,
      ...(attempt ? { attempts: [attempt.id] } : {}),
      state: completed ? "finished" : queued && !reuse && afterDiscovery ? "waiting" : waiting,
      ...(completed ? { conclusion: "succeeded", ...(receipt ? { artifactId: receipt } : {}) } : {}),
      ...(reused
        ? {
            reusedFrom: {
              runId: "r184",
              jobId: id === "new-api" ? "ja" : "jd",
              attemptId: id === "new-api" ? "aa1" : "discovery-first",
            },
          }
        : {}),
    }
  }
  return {
    runId: "rerun",
    number: 191,
    revision: l.revision,
    cursor: `linked${l.revision}`,
    about: { ...w.aboutAtOp17, trigger: "linked_rerun", startedAt: l.startedAt },
    stages: [
      { label: "Discovery", nodes: [{ id: "new-plan", needs: [] }] },
      {
        label: "Build & test",
        nodes: [
          { id: "new-api", needs: ["new-plan"] },
          { id: "new-web", needs: ["new-plan"] },
        ],
      },
      { label: "Deployment", nodes: [{ id: "new-gate", needs: ["new-api", "new-web"] }] },
    ],
    entities: [
      {
        kind: "run",
        id: "rerun",
        parent: "r184",
        state: "active",
        sourceCheck: passed ? "passed" : "pending",
      },
      job("new-plan", "discover", reuse, false),
      job("new-api", "build[api]", reuse, true, reuse ? "api-v1" : "api-fresh"),
      job("new-web", "build[web]", false, true, "web-fresh"),
      {
        kind: "gate",
        id: "new-gate",
        label: "production",
        ...(passed
          ? {
              state: "awaiting_approval",
              approvalId: "p-new",
              artifactIds: [reuse ? "api-v1" : "api-fresh", "web-fresh"],
            }
          : { state: "waiting", waitingFor: reuse ? ["new-web"] : ["new-api", "new-web"] }),
      },
      ...produced,
    ],
  }
}
export function queueItems(step: number, b?: Branch) {
  const q = sample.queue,
    l = b?.linked
  return [
    q.docs,
    ...(!b && step === 3 ? [q.retry] : []),
    ...(!b && step === -2
      ? ["api", "web"].map((name) => ({
          ...q.retry,
          jobId: name === "api" ? "ja" : "jw",
          label: `build[${name}]`,
          explanation: "Waiting for a compatible worker.",
        }))
      : []),
    ...(b?.state === "stopping" && step === 4 ? [q.cleanup] : []),
    ...(l?.state === "queued"
      ? [
          {
            ...q.linked,
            ...(l.selection === "all" ? { jobId: "new-plan", label: "discover" } : {}),
            ...(l.blocked ? q.impossible : {}),
          },
        ]
      : []),
  ]
}
