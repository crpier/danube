import type { StageTiming, WaitingStage, HistoryStage } from "../src/history.ts"
import type { Branch } from "./execution.ts"
import history from "../../examples/clients/history.json" with { type: "json" }
import run from "../../examples/clients/run-184.json" with { type: "json" }
import inspection from "../../examples/clients/inspection.json" with { type: "json" }

import { estimate, type Sample } from "../src/estimate.ts"
export { estimate }

const names = {
  discover: "Discovery",
  build: "Build & test",
  shards: "Shards",
  deploy: "Deployment",
  docs: "Build docs",
  links: "Check links",
  api: "build[api]",
  web: "build[web]",
  apiSuite: "acceptance[1]",
  webSuite: "acceptance[2]",
  remaining: "Other shards",
}
type Key = keyof typeof names
type Lane = { label: string; timing: StageTiming }
type Stage = Lane & { parallel?: Lane[] }
const stage = (key: Key, timing: StageTiming, label = names[key]): Stage => ({ label, timing })
const pass = (key: Key, seconds: number, label?: string) =>
  stage(key, { key, state: "succeeded", seconds }, label)
const idle = (key: Key, state: WaitingStage) => stage(key, { key, state })
const failed = (key: Key, seconds: number) => stage(key, { key, state: "failed", seconds })
const past = (durationSeconds: number, ...stages: Stage[]) => ({ durationSeconds, stages })
const pair = (group: Stage, a: Lane, b: Lane): Stage => ({ ...group, parallel: [a, b] })
const built = (api: number, web: number, label?: string) =>
  pair(pass("build", Math.max(api, web), label), pass("api", api), pass("web", web))
const suites = (api: number, web: number) =>
  pair(pass("shards", Math.max(api, web)), pass("apiSuite", api), pass("webSuite", web))
const recorded = new Map([
  ["ship", past(188, pass("discover", 2), built(31, 58), pass("deploy", 97))],
  [
    "round",
    past(
      76,
      pass("discover", 3),
      { ...pass("build", 69), parallel: [pass("api", 69)] },
      idle("deploy", "skipped"),
    ),
  ],
  [
    "tax",
    past(
      53,
      pass("discover", 2),
      pair(failed("build", 35), failed("api", 31), pass("web", 35)),
      idle("deploy", "blocked"),
    ),
  ],
  ["receipt", past(374, pass("discover", 4), built(36, 63), suites(74, 109), pass("deploy", 112))],
  ["cart", past(179, pass("discover", 2), suites(79, 118), built(29, 56, "Compile & test"))],
  ["feed", past(318, pass("discover", 2), built(32, 54), suites(66, 95), pass("deploy", 105))],
  ["early", past(41, pass("build", 39, "Compile & test"))],
  ["guide30", past(42, pass("docs", 32), pass("links", 10))],
  ["guide29", past(48, pass("docs", 35), pass("links", 13))],
  ["guide28", past(38, pass("docs", 29), pass("links", 9))],
  ["guide27", past(44, pass("docs", 30), pass("links", 14))],
  ["guide26", past(33, pass("docs", 27), failed("links", 6))],
])
const samples = history.operator.flatMap(
  (row) =>
    recorded
      .get(row.id)
      ?.stages.flatMap((s) => [s, ...(s.parallel ?? [])])
      .flatMap(({ timing: t }) =>
        t.state === "succeeded" && t.seconds
          ? [
              {
                pipeline: row.pipelineId,
                key: t.key,
                seconds: t.seconds,
                profile: ["shards", "apiSuite", "webSuite"].includes(t.key) ? "64" : "standard",
              },
            ]
          : [],
      ) ?? [],
)
function running(key: Key, since: string, profile = "standard") {
  return stage(key, {
    key,
    state: key === "deploy" ? "dispatched" : "executing",
    since,
    estimate: estimate(samples, "p1", key, profile),
  })
}
const duration = (start: string, end: string) => Math.floor((Date.parse(end) - Date.parse(start)) / 1000)
const at = (index: number) => run.timeline[index]!.at
export function parentTiming(step: number, branch?: Branch) {
  const discovery = step === -3 ? running("discover", at(0)) : pass("discover", 2)
  let build: Stage,
    deploy = idle("deploy", "waiting")
  let durationSeconds: number | undefined
  if (branch) {
    const seconds =
      step === 4
        ? branch.finishedAt
          ? duration(inspection.retry.startedAt, branch.finishedAt)
          : undefined
        : 42
    build = stage("build", { key: "build", state: branch.state, seconds })
    deploy = idle("deploy", "blocked")
    if (branch.finishedAt) durationSeconds = duration(at(0), branch.finishedAt)
  } else if (step === -3) build = idle("build", "discovering")
  else if (step === -2 || step === 3) build = idle("build", "queued")
  else if (step === -1) build = running("build", run.operatorDetails.attempt.startedAt)
  else if (step < 3) build = stage("build", { key: "build", state: "awaiting_retry", seconds: 42 })
  else if (step === 4) build = running("build", inspection.retry.startedAt, "web-only")
  else {
    build = pass("build", 57)
    if (step === 5) deploy = idle("deploy", "awaiting_approval")
    if (step === 6) deploy = idle("deploy", "approved")
    if (step === 7) deploy = running("deploy", at(8))
    if (step === 8) {
      deploy = pass("deploy", duration(at(8), at(9)))
      durationSeconds = duration(at(0), at(9))
    }
  }
  if (step !== -3) {
    const api = step === -2 ? idle("api", "queued") : pass("api", 32)
    const web =
      step === -1
        ? running("web", run.operatorDetails.attempt.startedAt)
        : step === 4 && !branch
          ? running("web", inspection.retry.startedAt)
          : stage("web", { ...build.timing, key: "web" })
    build = pair(build, api, web)
  }
  return { stages: [discovery, build, deploy], durationSeconds }
}
export function linkedTiming(l: NonNullable<Branch["linked"]>) {
  const reuse = l.selection === "failed"
  const discovery = reuse
    ? idle("discover", "reused")
    : l.assignedAt
      ? pass("discover", duration(l.startedAt, l.assignedAt))
      : idle("discover", "queued")
  const build = !l.assignedAt
    ? idle("build", reuse ? "queued" : "waiting")
    : l.acceptedAt
      ? pass("build", duration(l.assignedAt, l.acceptedAt))
      : running("build", l.assignedAt, reuse ? "web-only" : "standard")
  const component = (key: "api" | "web") => {
    if (key === "api" && reuse) return idle(key, "reused")
    if (l.assignedAt && !l.acceptedAt) return running(key, l.assignedAt)
    return stage(key, { ...build.timing, key })
  }
  return [
    discovery,
    pair(build, component("api"), component("web")),
    idle("deploy", l.acceptedAt ? "awaiting_approval" : "waiting"),
  ]
}
function suiteTiming(assigned: number): Stage[] {
  const active = [
    running("apiSuite", "2026-12-20T14:32:07Z", "80"),
    running("webSuite", "2026-12-20T14:32:07Z", "80"),
  ].slice(0, assigned)
  // The full group is available in the run. Summarize unassigned members.
  return [
    pass("discover", 0),
    {
      ...idle("build", "waiting"),
      parallel: [
        ...active,
        { ...idle("remaining", "waiting"), label: `${inspection.shards.size - active.length} more` },
      ],
    },
  ]
}
const jobNames: Record<string, string> = {
  discover: "discover",
  deploy: "production",
  build: "build",
  docs: "docs",
  links: "links",
}
// These fictional runs have barriers between stages. The browser receives
// explicit edges so it can also draw selective dependencies.
function graph(stages: Stage[], suite: boolean): HistoryStage[] {
  let needs: string[] = []
  return stages.map((s) => {
    const nodes = (s.parallel ?? [s]).map(({ label, timing }) => ({
      label: suite && timing.key === "discover" ? "plan" : (jobNames[timing.key] ?? label),
      timing,
      needs,
    }))
    needs = nodes.map((n) => n.timing.key)
    return { key: s.timing.key, label: s.label, nodes }
  })
}
export function historyTiming(id: string, step: number, assigned: number, branch?: Branch) {
  const row =
    id === "r184"
      ? parentTiming(step, branch)
      : id === "r190"
        ? { stages: suiteTiming(assigned) }
        : id === "rerun" && branch?.linked
          ? { stages: linkedTiming(branch.linked) }
          : id === "r31"
            ? { stages: [idle("docs", "queued"), idle("links", "waiting")] }
            : recorded.get(id)
  if (row) return { ...row, stages: graph(row.stages, id === "r190") }
}
export function columns(pipeline: string, extended: boolean) {
  const keys: Key[] =
    pipeline === "p1"
      ? extended
        ? ["discover", "build", "shards", "deploy"]
        : ["discover", "build", "deploy"]
      : pipeline === "p2"
        ? ["docs", "links"]
        : []
  return keys.map((key) => ({ key, label: names[key] }))
}
