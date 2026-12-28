import { z } from "zod"

export const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
export const token = z.string().regex(/^[a-z0-9][a-z0-9-]{0,95}$/)
export const subject = z.strictObject({ registration: token, activation: digest, commit })
// A provider link can suggest a check, never an identity, scope or action.
export function linkedCheck(hash: string) {
  const match = /^#check\/([a-z0-9][a-z0-9-]{0,95})\/([0-9a-f]{64})\/([0-9a-f]{40})$/.exec(hash)
  if (!match || match[0] !== hash || /^0+$/.test(match[3]!)) return undefined
  return { registration: match[1]!, activation: match[2]!, commit: match[3]! }
}
export function matchesLink(link: z.output<typeof subject>, current: z.output<typeof subject>) {
  return (
    link.registration === current.registration &&
    link.activation === current.activation &&
    link.commit === current.commit
  )
}
export const verdict = z.strictObject({
  subject,
  definition: commit,
  state: z.enum(["pending", "succeeded", "failed", "cancelled"]),
  run: token,
  revision: z.int().positive().max(64),
  source: digest,
})
export const missing = z.strictObject({
  subject,
  definition: commit,
  state: z.literal("missing"),
  run: z.null(),
  revision: z.literal(0),
})
export const status = z
  .strictObject({
    run: token,
    job: token,
    attempt: token.nullable(),
    previous: token.nullable(),
    state: z.enum([
      "waiting",
      "queued",
      "preparing",
      "running",
      "stopping",
      "awaiting_retry",
      "finished",
      "cancelled",
      "blocked",
      "reused",
    ]),
    outcome: z.enum(["succeeded", "failed", "cancelled"]).nullable(),
  })
  .refine(({ attempt, previous, state, outcome }) => {
    if (previous && previous === attempt) return false
    switch (state) {
      case "finished":
        return !!outcome && (!!attempt || (outcome === "failed" && !!previous))
      case "reused":
        return !attempt && !previous && outcome === "succeeded"
      case "preparing":
      case "running":
      case "stopping":
        return !!attempt && !outcome
      case "awaiting_retry":
        return !attempt && !!previous && !outcome
      case "waiting":
      case "blocked":
        return !attempt && !previous && !outcome
      default:
        return !attempt && !outcome
    }
  })

// A borrowed success satisfies dependencies, but isn't a pass executed here.
export function jobResult(job: Pick<z.output<typeof status>, "state" | "outcome">) {
  return job.state === "reused" ? job.state : (job.outcome ?? job.state)
}

export const signedCheck = z
  .strictObject({
    verdict: z.union([verdict, missing]),
    status: status.nullable(),
    access: z.enum(["inspection", "detailed_inspection", "status"]).nullable(),
    invited_retry: z.literal(true).optional(),
  })
  .refine(
    (v) => (!v.invited_retry || v.access === "inspection") && (!v.status || v.status.run === v.verdict.run),
  )
export type SignedCheck = z.output<typeof signedCheck>

export const report = z.strictObject({
  coverage: z.enum(["complete", "invalid", "missing", "partial"]),
  policy: z.object({ role: z.enum(["diagnostic", "required"]), format: z.enum(["junit", "json"]) }),
  cases: z
    .array(
      z.strictObject({
        name: z.string().max(192),
        result: z.enum(["passed", "failed", "skipped"]),
        message: z.string().max(512).optional(),
        file: z.string().max(192).optional(),
        line: z.int().positive().optional(),
      }),
    )
    .max(32),
})

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected branch snapshot")
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
export const validator = subject.omit({ commit: true })
export const organization = z.strictObject({ name: token })
export const directory = z
  .strictObject({ organization, registrations: z.array(validator).max(64) })
  .refine(({ registrations }) =>
    registrations.every((v, i) => !i || registrations[i - 1]!.registration < v.registration),
  )
export const activity = z.strictObject({
  directory,
  branches: z
    .array(z.strictObject({ validator, latest: verdict.nullable() }))
    .min(1)
    .max(50),
})
export type Activity = z.output<typeof activity>
export function validateActivity(
  data: Activity,
  login: { follow?: z.output<typeof validator>[] | undefined; organization: { name: string } },
  previous?: Activity,
) {
  const { follow, organization } = login
  check(follow && same(data.directory.organization, organization) && data.branches.length === follow.length)
  for (const [i, { validator, latest }] of data.branches.entries()) {
    check(same(validator, follow[i]))
    if (latest) {
      check(
        latest.subject.registration === validator.registration &&
          latest.subject.activation === validator.activation,
      )
    }
    const old = previous?.branches[i]?.latest
    if (!old || same(old, latest)) continue
    check(latest)
    if (old.run !== latest.run) {
      check(old.subject.commit !== latest.subject.commit)
    } else {
      check(
        old.state === "pending" &&
          latest.revision > old.revision &&
          same(old.subject, latest.subject) &&
          latest.source === old.source &&
          latest.definition === old.definition,
      )
    }
  }
}

const timestamp = z.iso.datetime().refine((value) => Number.isFinite(Date.parse(value)))
export const publicRepo = z
  .string()
  .regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/)
  .refine((name) => ![".", ".."].includes(name.split("/")[1]!))
const cacheDecision = z.enum([
  "reused",
  "reused_output",
  "reused_parent",
  "disabled",
  "inputs_changed",
  "dependency",
  "retry",
  "no_match",
  "pending",
  "skipped",
])
export type CacheDecision = z.output<typeof cacheDecision>

// A reason can explain the recorded status, never replace it.
function matchesStatus(reason: CacheDecision, state: string) {
  switch (reason) {
    case "reused":
    case "reused_output":
    case "reused_parent":
      return state === "reused"
    case "pending":
      return state === "waiting"
    case "skipped":
      return state === "blocked" || state === "cancelled"
    default:
      return !["reused", "waiting", "blocked", "cancelled"].includes(state)
  }
}

const dashboardGraph = z.strictObject({
  context: z
    .strictObject({
      started: timestamp,
      finished: timestamp.optional(),
      pipeline: token.optional(),
      tracked: z.boolean(),
      revision: z.int().positive().max(64),
      title: z.string().min(1).max(256).optional(),
      repository: publicRepo.optional(),
      pulls: z
        .array(z.strictObject({ validator, number: z.int().positive() }))
        .max(64)
        .optional(),
    })
    .refine(
      (c) => (!c.finished || Date.parse(c.finished) >= Date.parse(c.started)) && (!c.pulls || !!c.repository),
    )
    .optional(),
  branch: z.string().min(1).max(1024),
  stages: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(512),
        nodes: z
          .array(z.strictObject({ id: token, needs: z.array(token).max(16), cache: cacheDecision.optional() }))
          .min(1)
          .max(16),
      }),
    )
    .min(1)
    .max(16),
})

const runJobs = z
  .strictObject({
    run: token,
    graph: dashboardGraph.optional(),
    jobs: z.array(z.strictObject({ status, access: z.enum(["status", "inspection"]) })).max(16),
  })
  .refine(({ run, jobs }) =>
    jobs.every(({ status: s }, i) => s.run === run && (!i || jobs[i - 1]!.status.job < s.job)),
  )
  .refine(({ graph, jobs }) => {
    return !graph || validTopology(graph, jobs.map((j) => j.status))
  })
function validTopology(graph: z.output<typeof dashboardGraph>, jobs: { job: string; state: string }[]) {
  const visible = new Map(jobs.map((j) => [j.job, j.state]))
  if (visible.size !== jobs.length) return false
  const seen = new Set<string>()
  for (const stage of graph.stages) {
    for (const { needs } of stage.nodes) {
      if (new Set(needs).size !== needs.length || needs.some((id) => !seen.has(id))) return false
    }
    for (const { id, cache } of stage.nodes) {
      const state = visible.get(id)
      if (!state || seen.has(id) || (cache && !matchesStatus(cache, state))) return false
      seen.add(id)
    }
  }
  return seen.size === visible.size
}
const pastRun = z
  .strictObject({
    number: z.int().positive(),
    started: timestamp,
    finished: z.union([timestamp, z.literal("")]),
    retry: z.boolean(),
    branch: z.string().min(1).max(160),
    pull: z.int().nonnegative(),
    tip: verdict,
    jobs: runJobs.shape.jobs,
    graph: dashboardGraph,
  })
  .refine(
    (row) =>
      row.graph.branch === row.branch &&
      row.jobs.every((j) => j.access === "status") &&
      runJobs.safeParse({ run: row.tip.run, graph: row.graph, jobs: row.jobs }).success,
  )
const historyPage = z
  .strictObject({ items: z.array(pastRun).max(16), before: z.int().nonnegative() })
  .refine(
    ({ items, before }) =>
      items.every((r, i) => !i || items[i - 1]!.number > r.number) &&
      new Set(items.map((r) => r.tip.run)).size === items.length &&
      (!before || items.at(-1)?.number === before),
  )
const buildGrant = z.strictObject({ key: digest, jobs: z.array(token).max(16) })
export const latestJobs = runJobs
  .safeExtend({ history: historyPage.optional(), build: buildGrant.optional() })
  .refine(
    ({ build, jobs }) =>
      !build ||
      (new Set(build.jobs).size === build.jobs.length &&
        build.jobs.every((id) => jobs.some((j) => j.status.job === id))),
  )
const runId = z.uuid().lowercase()
export const buildReceipt = z.strictObject({ run: runId, parent: runId }).refine((r) => r.run !== r.parent)
export type PastRun = z.output<typeof pastRun>
export type LatestJobs = z.output<typeof latestJobs>

export const runDurations = z
  .strictObject({
    run: token,
    revision: z.int().positive().max(64),
    milliseconds: z.int().nonnegative(),
    jobs: z
      .array(z.strictObject({ job: token, milliseconds: z.int().nonnegative(), active: z.boolean() }))
      .max(16)
      .optional(),
    stages: z
      .array(z.strictObject({ first: token, milliseconds: z.int().nonnegative(), active: z.boolean() }))
      .max(16),
  })
  .refine(
    (value) =>
      (!value.jobs ||
        (new Set(value.jobs.map((j) => j.job)).size === value.jobs.length &&
          value.jobs.every((j) => j.milliseconds <= value.milliseconds))) &&
      new Set(value.stages.map((s) => s.first)).size === value.stages.length &&
      value.stages.every((s) => s.milliseconds <= value.milliseconds),
  )

// Shared presentation needs neither a signed verdict nor an attempt selector.
export type DashboardTip = Omit<z.output<typeof verdict>, "definition" | "source">
export type DashboardRow = Omit<PastRun, "tip"> & { tip: DashboardTip }
export type DashboardPage = Omit<LatestJobs, "history"> & {
  history?: { items: DashboardRow[]; before: number }
}
const publishedCheck = z
  .strictObject({
    ...verdict.omit({ definition: true, source: true }).shape,
    state: z.enum(["succeeded", "failed", "cancelled"]),
    number: z.int().positive(),
    pull: z.int().nonnegative(),
    started: timestamp,
    finished: timestamp,
    graph: dashboardGraph.omit({ context: true }),
    jobs: z
      .array(
        z.strictObject({
          job: token,
          state: z.enum(["finished", "cancelled", "blocked", "reused"]),
          outcome: status.shape.outcome,
        }).refine((j) => j.state !== "reused" || j.outcome === "succeeded"),
      )
      .min(1)
      .max(16),
  })
  .refine(
    (r) =>
      Date.parse(r.started) <= Date.parse(r.finished) &&
      validTopology(r.graph, r.jobs),
  )
export const publishedChecks = z
  .strictObject({ repository: publicRepo, pipeline: token, checks: z.array(publishedCheck).max(12) })
  .refine(
    ({ checks }) =>
      checks.every((r, i) => !i || checks[i - 1]!.number > r.number) &&
      new Set(checks.map((r) => r.run)).size === checks.length,
  )
  .transform(({ repository, pipeline, checks }) => {
    const items: DashboardRow[] = checks.map(({ started, finished, graph, jobs, number, pull, ...tip }) => ({
      started,
      finished,
      number,
      pull,
      branch: graph.branch,
      retry: false,
      tip,
      graph: {
        ...graph,
        context: { repository, pipeline, started, finished, revision: tip.revision, tracked: false },
      },
      jobs: jobs.map((job) => ({
        access: "status",
        status: { ...job, attempt: null, previous: null, run: tip.run },
      })),
    }))
    const first = items.find((r) => !r.pull) ?? items[0]
    const page: DashboardPage | undefined = first && {
      run: first.tip.run,
      jobs: first.jobs,
      graph: first.graph,
      history: { items, before: 0 },
    }
    return { org: repository.split("/")[0]!, tip: first?.tip, page }
  })
