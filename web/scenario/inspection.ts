import sample from "../../examples/clients/inspection.json" with { type: "json" }
import run from "../../examples/clients/run-184.json" with { type: "json" }
import workspace from "../../examples/clients/workspace.json" with { type: "json" }
import type { LogQuery } from "../src/logs.ts"
import type { historical } from "./history.ts"
import artifacts from "../../examples/clients/artifacts.json" with { type: "json" }
import type { Branch } from "./execution.ts"
import execution from "../../examples/clients/execution.json" with { type: "json" }

type OutputReceipt = (typeof artifacts.receipts)["api-v1"]
export function linkedReceipts(linked: Branch["linked"]): Record<string, OutputReceipt> {
  if (linked?.state !== "awaiting_approval" || !linked.acceptedAt) return {}
  const common = {
    runId: execution.linked.id,
    run: execution.linked.number,
    attempt: 1,
    accepted: linked.acceptedAt.slice(11, 19),
  }
  const outputs: Record<string, OutputReceipt> = {
    "web-fresh": {
      ...artifacts.receipts["web-v2"],
      ...common,
      jobId: "new-web",
      attemptId: "aw191",
      coverage: "Checkout returned HTTP 200 on the rebuilt web image.",
    },
  }
  if (linked.selection === "all")
    outputs["api-fresh"] = {
      ...artifacts.receipts["api-v1"],
      ...common,
      jobId: "new-api",
      attemptId: "aa191",
    }
  return outputs
}
export function producer(receipt: string, i: OutputReceipt, startedAt: string) {
  return {
    kind: "attempt",
    id: i.attemptId,
    number: i.attempt,
    state: "finished",
    outcome: "succeeded",
    inspection: {
      jobId: i.jobId,
      worker: "worker-2",
      input: `source-${i.run}`,
      image: "builder-I3",
      startedAt,
      finishedAt: `2026-12-20T${i.accepted}Z`,
      outputReceipts: [receipt],
      services: [],
      readLogs: false,
      coverage: "complete",
      tests: [{ id: "check", attemptId: i.attemptId, name: i.check, result: "passed" }],
    },
  }
}
export function withProducer(rows: { kind: string; id: string }[]) {
  if (!rows.some((j) => j.id === "ja" && "artifactId" in j && j.artifactId === "api-v1")) return rows
  const a = producer("api-v1", artifacts.receipts["api-v1"], "2026-12-20T14:31:18Z")
  const result = rows.map((j) => (j.id === "ja" ? { ...j, attempts: [a.id] } : j))
  const later = result.findIndex((j) => j.id === "aw2")
  result.splice(later < 0 ? result.length : later, 0, a)
  return result
}
export function producerRun(raw: ReturnType<typeof historical>) {
  if (!("runId" in raw)) return raw
  const match = Object.entries(artifacts.receipts).find(([, a]) => a.runId === raw.runId)
  if (!match) return raw
  const [receipt, i] = match
  const a = producer(receipt, i, raw.historical.startedAt)
  return {
    ...raw,
    entities: [
      ...raw.entities,
      {
        kind: "job",
        id: i.jobId,
        label: i.job,
        state: "finished",
        conclusion: "succeeded",
        artifactId: a.inspection.outputReceipts[0],
        attempts: [a.id],
      },
      a,
    ],
  }
}

export function enrich(row: { kind: string; id: string; state?: string }) {
  if (row.kind !== "attempt") return row
  const first = row.id === "aw1"
  const finished = row.state === "finished"
  const { jobId, worker, input, image, startedAt, finishedAt, outputReceipts } = first
    ? run.operatorDetails.attempt
    : sample.retry
  return {
    ...row,
    inspection: {
      jobId,
      worker,
      input,
      image,
      startedAt,
      ...(finished ? { finishedAt } : {}),
      outputReceipts: finished ? outputReceipts : [],
      readLogs: true,
      services: first ? ["checkout"] : [],
      coverage: finished ? "complete" : "pending",
      tests: finished ? (first ? run.operatorDetails.tests : sample.retryTests) : [],
    },
  }
}
export function stagesAt(n: number) {
  return n === 0 ? sample.stagesAtOp14 : workspace.stagesAtOp17
}
export const rejection = {
  type: "run.changed",
  baseRevision: 6,
  revision: 7,
  cursor: "suite7",
  upsert: [],
  rejectedExpansion: sample.rejectedExpansion,
}
export function suite(rejected: boolean, assigned = sample.shards.running) {
  const { size, label, id } = sample.shards
  const running = Math.min(assigned, sample.shards.running)
  const members = Array.from({ length: size }, (_, i) => ({
    kind: "job",
    id: `shard${i + 1}`,
    label: `${label}[${i + 1}]`,
    state: i < running ? "executing" : "waiting",
  }))
  return {
    runId: "r190",
    number: 190,
    cursor: rejected ? "suite7" : "suite6",
    revision: rejected ? 7 : 6,
    ...(rejected ? { rejectedExpansion: sample.rejectedExpansion } : {}),
    stages: [
      { label: "Discovery", nodes: [{ id: "plan", needs: [] }] },
      { label: "Shards", nodes: [{ id, needs: ["plan"] }] },
    ],
    entities: [
      { kind: "run", id: "r190", state: "active", sourceCheck: "pending" },
      { kind: "job", id: "plan", label: "plan", state: "finished", conclusion: "succeeded" },
      { kind: "group", id, label, membership: "complete", members: members.map((m) => m.id) },
      ...members,
    ],
  }
}

export function createOutput() {
  const followers = new Set<() => void>()
  const revocations = new Set<() => void>()
  let revoked = false,
    epoch = 0
  let stopped = false
  function read(q: LogQuery, position: number) {
    const first = q.attempt === "aw1"
    if (
      revoked ||
      q.org !== "o1" ||
      q.run !== "r184" ||
      q.job !== "jw" ||
      (first ? position < 16 : q.attempt !== "aw2" || position < 19) ||
      (q.service !== null && (!first || q.service !== "checkout"))
    )
      return workspace.hidden
    const prefix = `${epoch}-${q.attempt}-${q.service ?? "job"}-`
    const complete = position >= (first ? 17 : 20)
    const all = q.service ? sample.serviceOutput : first ? sample.output : sample.retryOutput
    const rows = all.slice(epoch && first && !q.service ? 1 : 0, complete ? all.length : all.length - 1)
    const limit = 2
    let start = Math.max(0, rows.length - limit),
      end = rows.length
    if ("after" in q) {
      start = Number(q.after.slice(prefix.length))
      if (!Number.isInteger(start) || start < 0 || start > rows.length || q.after !== prefix + start)
        return workspace.expired
      end = Math.min(rows.length, start + limit)
    } else if ("around" in q || "before" in q) {
      const id = "around" in q ? q.around : q.before
      const index = rows.findIndex((r) => r.id === id)
      if (index < 0) return workspace.hidden
      end = index + Number("around" in q)
      start = Math.max(0, end - limit)
    }
    return {
      attemptId: q.attempt,
      service: q.service,
      records: rows.slice(start, end),
      after: start ? prefix + start : null,
      next: prefix + end,
      earlier: start > 0,
      more: end < rows.length,
      state: epoch || (!first && stopped) ? "incomplete" : complete ? "complete" : "streaming",
    }
  }
  return {
    read,
    listen(signal: AbortSignal, fn: () => void) {
      if (signal.aborted) return
      revocations.add(fn)
      signal.addEventListener("abort", () => revocations.delete(fn), { once: true })
    },
    follow(query: LogQuery, position: () => number, signal: AbortSignal, send: (v: unknown) => void) {
      if (signal.aborted || !("after" in query)) return
      const initial = query.after
      let after: string = initial
      function push() {
        const page = read({ ...query, after: after as typeof initial }, position())
        if ("next" in page) {
          if (!page.records.length && page.state === "streaming") return
          after = page.next
        }
        send(structuredClone(page))
      }
      followers.add(push)
      signal.addEventListener("abort", () => followers.delete(push), { once: true })
      push()
    },
    tick() {
      for (const f of [...followers]) f()
    },
    expire() {
      epoch++
      this.tick()
    },
    revoke() {
      revoked = true
      for (const f of [...revocations]) f()
    },
    reset() {
      stopped = false
      epoch = 0
      revoked = false
    },
    stop() {
      stopped = true
    },
    rewind() {
      stopped = false
      epoch = 0
    },
    get active() {
      return followers.size
    },
  }
}
