import repo from "../../examples/clients/repository.json" with { type: "json" }
import history from "../../examples/clients/history.json" with { type: "json" }
import workspace from "../../examples/clients/workspace.json" with { type: "json" }
import artifacts from "../../examples/clients/artifacts.json" with { type: "json" }
import server from "../../examples/clients/server.json" with { type: "json" }
import execution from "../../examples/clients/execution.json" with { type: "json" }
import { linkedReceipts } from "./inspection.ts"
import {
  action,
  resourceCommand,
  resourceLookup,
  type ResourceLookup,
  type Action,
  type Registration,
  type Projects,
  type ResourceCommand,
  type ResourcePlan,
  type ResourceReceipt,
  type Inputs,
  type Kind,
  type Server,
} from "../src/resources.ts"
import { activityView } from "../src/contracts.ts"
import { administration, type AdminClock } from "./admin.ts"
import { adminArea, type AdminAction } from "../src/admin.ts"

const { repository: r, enrollment, required, merge } = repo
const [check, soak] = repo.discovery
const iso = (n: number) => new Date(n).toISOString()
const at = (s: string) => `2026-12-20T${s}Z`
const stamp = (n: number) => iso(n).slice(11, 19)
const sources = (id: string) =>
  history.operator
    .filter((row) => row.pipelineId === id)
    .flatMap((row, i, all) =>
      all.findIndex((v) => v.ref === row.ref) === i ? [{ ref: row.ref, commit: row.commit }] : [],
    )
const original: Registration[] = history.registrations.map((p) => ({
  orgId: p.orgId,
  id: p.pipelineId,
  project: p.project,
  name: p.name,
  definition: p.configuration.definition,
  path: p.configuration.path,
  state: "active",
  manageable: false,
  owner: "Repository maintainers",
  input: p.pipelineId === "p1" ? "suite" : p.pipelineId === "p3" ? "duration" : "none",
  sources: sources(p.pipelineId === "p3" ? "p1" : p.pipelineId).sort(
    (a, b) => Number(b.ref === "main") - Number(a.ref === "main"),
  ),
}))
type Row = {
  id: string
  number: number
  pipelineId: string
  commit: string
  ref: string
  actor: string
  startedAt: string
  state: "queued" | "succeeded" | "failed"
  subject: string
  diagnostic?: string
  responsibility?: string
  definition: string
}
export const artifactCases = artifacts.importCases
type Access = keyof typeof artifactCases
export const repositoryEvents = [
  "Remove App access",
  "Restore App access",
  "Simulate required PR",
  "Merge soak",
  "Invalid update",
  "Miss a push",
  "Complete queued checks",
] as const
type Event = (typeof repositoryEvents)[number]
export function resources(clock: () => AdminClock, cursor: () => string, tick: () => void) {
  let version = 0,
    serial = 0,
    epoch = 0,
    access: Access = "granted",
    lose = false,
    invalidate = false
  const drained = new Set<string>()
  const runs: Row[] = []
  const plans = new Map<string, ResourcePlan>()
  const receipts = new Map<string, { c: ResourceCommand; receipt: ResourceReceipt }>()
  const pipelines = structuredClone(original)
  const repository: Projects["repository"] = {
    ...r,
    orgId: "o1",
    access: "available",
    isolation: enrollment.isolation,
    cpu: enrollment.cpuPerAttempt,
    gib: enrollment.gibPerAttempt,
    maxAttempts: enrollment.maxAttempts,
    contributors: enrollment.previews,
    helper: repo.helper,
    discovery: [],
    merged: false,
    trials: [],
    events: [],
    history: [],
  }
  const schedules = repo.schedules.map((s, i) => ({ ...s, id: `schedule${i}` }))
  const catalog = () => pipelines.filter((p) => p.manageable)
  const registration = (id: string) => pipelines.find((p) => p.id === id)
  const base = () => ({
    cursor: cursor(),
    viewer: clock().viewer,
    generation: workspace.session.generation,
  })
  const connected = () => repository.access === "connected"
  const enabled = () => registration(check!.registration)
  const when = () => clock().now
  function update() {
    version++
    tick()
  }
  const admin = administration(clock, base, update)
  function record(message: string) {
    repository.history.unshift(`${stamp(when())} · ${message}`)
    repository.history.splice(100)
  }
  function activate(def: (typeof repo.discovery)[number]) {
    const p: Registration = {
      orgId: "o1",
      id: def.registration,
      name: def.key,
      project: r.project,
      definition: def.definition,
      path: def.path,
      state: "active",
      manageable: true,
      input: def === check ? "none" : "database",
      owner: "Catalog maintainers",
      sources: [{ ref: r.branch, commit: repository.commit }],
    }
    pipelines.push(p)
    return p
  }
  function enqueue(p: Registration, ref: string, commit: string, subject: string, automatic = false) {
    const number =
      Math.max(
        p.project === "Store" ? 199 : p.project === "Docs" ? 31 : 0,
        ...runs.filter((t) => registration(t.pipelineId)?.project === p.project).map((t) => t.number),
      ) + 1
    const row: Row = {
      id: `start-${++serial}`,
      number,
      pipelineId: p.id,
      commit,
      ref,
      subject,
      actor: automatic ? "source" : "operator",
      definition: p.definition,
      state: "queued",
      startedAt: iso(when()),
      ...(automatic ? {} : { responsibility: "initiator" }),
    }
    runs.unshift(row)
    return row
  }
  function routing(commit: string, pipeline: string, reason: string, row?: Row) {
    repository.events.unshift({
      id: `event-${++serial}`,
      commit,
      pipeline,
      reason,
      ...(row ? { run: { id: row.id, number: row.number } } : {}),
    })
  }
  const queue = () => runs.filter((t) => t.state === "queued")
  const room = (id: string) => queue().filter((t) => t.pipelineId === id).length < 7
  function options() {
    const events: Event[] = []
    const p = enabled()
    if (!connected())
      events.push(repository.access === "missing" ? "Restore App access" : "Remove App access")
    else {
      if (p?.state === "active" && !repository.required) events.push("Simulate required PR")
      if (!repository.merged && room(check!.registration)) events.push("Merge soak")
      if (
        repository.commit === merge.commit &&
        p?.state === "active" &&
        !repository.invalid &&
        !repository.gap
      )
        events.push("Invalid update")
      if (
        repository.merged &&
        p?.state === "active" &&
        !repository.events.some((e) => e.commit === "C23") &&
        !repository.gap
      )
        events.push("Miss a push")
    }
    if (queue().length && isolatedCapacity() && !clock().branch?.linked?.blocked)
      events.push("Complete queued checks")
    return events
  }
  function event(e: Event) {
    if (!clock().operator || !options().includes(e)) return
    const p = enabled()
    switch (e) {
      case "Remove App access":
        repository.access = "missing"
        break
      case "Restore App access":
        repository.access = "available"
        break
      case "Simulate required PR": {
        const row = enqueue(p!, required.branch, required.source, "Required validation · Importer", true)
        row.state = "failed"
        row.diagnostic = required.active.error
        repository.required = {
          branch: required.branch,
          source: required.source,
          owner: required.owner,
          definition: required.active.definition,
          proposal: required.proposal.definition,
          jobs: required.active.jobs,
          proposedJobs: required.proposal.jobs,
          diagnostic: required.active.error,
          run: { id: row.id, number: row.number },
          trialPassed: false,
        }
        routing(required.source, check!.key, "Required validator failed", row)
        break
      }
      case "Merge soak": {
        repository.commit = merge.commit
        repository.merged = true
        activate(soak!)
        const row =
          p?.state === "active" ? enqueue(p, r.branch, merge.commit, "Push · merged soak", true) : undefined
        routing(
          merge.commit,
          check!.key,
          row ? "Push matched once" : p ? "Starts paused" : "No active registration",
          row,
        )
        routing(merge.commit, soak!.key, "Manual only · no matching subscription")
        record("Activated soak D1 · manual starts only")
        break
      }
      case "Invalid update":
        repository.commit = repo.invalid.source
        repository.invalid = `${repo.invalid.definition} rejected at ${repo.invalid.source} · ${repo.invalid.error}`
        routing(repository.commit, check!.key, "Invalid definition · D7 stays active")
        break
      case "Miss a push":
        repository.gap = "C23"
        break
      case "Complete queued checks":
        for (const row of queue()) row.state = "succeeded"
        break
    }
    for (const item of catalog()) item.sources = [{ ref: r.branch, commit: repository.commit }]
    update()
  }
  function workers() {
    const { step, branch } = clock()
    return server.workers.map((w) => {
      const id = `worker-${w.id}`,
        online =
          w.id !== 2 || step < 1 || step >= 4 || !!(branch?.linked && branch.linked.state !== "queued")
      const assignments: Server["workers"][number]["assignments"] = []
      if (w.id === 3 && step >= 2)
        for (const a of server.assignments.filter((a) => a.worker === 3))
          assignments.push({
            run: a.run,
            job: a.job,
            cpu: a.cpu,
            gib: a.gib,
            cleanup: false,
          })
      if (w.id === 2 && (step === -1 || (step === 4 && branch?.state !== "cancelled")))
        assignments.push({
          run: 184,
          job: "build[web]",
          cpu: 4,
          gib: 8,
          cleanup: branch?.state === "stopping",
        })
      if (w.id === 2 && branch?.linked?.state === "executing") {
        if (branch.linked.selection === "all")
          assignments.push({ run: 191, job: "build[api]", cpu: 4, gib: 8, cleanup: false })
        assignments.push({ run: 191, job: "build[web]", cpu: 4, gib: 8, cleanup: false })
      }
      return {
        ...w,
        id,
        online,
        draining: drained.has(id),
        canManage: online && (w.id === 1 || (w.id === 3 && step >= 2) || (step >= 4 && !branch?.linked)),
        assignments,
      }
    })
  }
  function isolatedCapacity() {
    return workers().some(
      (w) => w.pool === "isolated" && w.online && !w.draining && w.assignments.length < w.slots,
    )
  }
  function fleet() {
    const { step, branch } = clock(),
      hold = server.reservation
    const events = server.events.slice(0, step < 0 ? 1 : Math.min(step + 2, 7))
    if (branch && step === 4 && branch.state === "cancelled")
      events.push({ at: stamp(when()), message: "Cancellation cleanup confirmed" })
    return {
      ...base(),
      kind: "server",
      workers: workers(),
      health: { ...server.health, api: "Ready", controller: "Online" },
      dispatch: branch?.linked?.blocked
        ? "No eligible pool for #191"
        : isolatedCapacity()
          ? "Isolated capacity available"
          : "Waiting for isolated capacity",
      reservations: [
        {
          id: hold.id,
          owner: `Docs #${hold.owner} · succeeded`,
          waiting: "Docs #31 · preview",
          release: "Verified cleanup of the previous environment",
          since: hold.since,
          capacity: hold.capacity,
          workersHeld: hold.workersHeld,
          state: hold.state,
        },
        ...(step === 7
          ? [
              {
                id: "production",
                owner: "Store #184",
                waiting: "None",
                release: "Verified deployment",
                since: "14:36:10",
                capacity: 1,
                workersHeld: 0,
                state: "held",
              },
            ]
          : []),
      ],
      events,
      oldest: at(server.queue.docs.ready),
    }
  }
  function inventory() {
    const { step, branch } = clock()
    const linked = branch?.linked
    const accepted = { ...linkedReceipts(linked), ...artifacts.receipts }
    const items = Object.entries(accepted).flatMap(([id, i]) => {
      if ((id === "web-v2" && (step < 5 || branch)) || (id === "api-v1" && step < -1)) return []
      const file = i.type === "JSON file",
        preview = id === "api-preview",
        old = id === "routes-28"
      const fresh = i.runId === execution.linked.id
      const reused = id === "api-v1" && linked?.selection === "failed"
      const inReview = fresh || (reused && linked?.state === "awaiting_approval")
      const row = fresh ? execution.linked : history.operator.find((t) => t.id === i.runId)!
      const p = registration(row.pipelineId)!
      const c = artifactCases[access]
      const main = !file && !preview
      const use = preview
        ? "Validation only · production requires an admitted main build and Build L3"
        : file
          ? old
            ? `Imported by Store #${artifacts.pastImport.consumerRun} for ${artifacts.pastImport.job} at ${artifacts.pastImport.time} UTC`
            : c.detail
          : inReview
            ? `Production review required · Store #191${reused ? " · reused from #184" : ""}`
            : reused
              ? "Reused by Store #191 · waiting for web validation"
              : branch
                ? "Release blocked by the original run"
                : step < 5
                  ? "Waiting for web-v2 and passing validation"
                  : step === 5
                    ? "Production review required · p8"
                    : step === 6
                      ? "Approved · awaiting dispatch"
                      : step === 7
                        ? "Dispatched · awaiting verification"
                        : "Deployment verified"
      return [
        {
          ...i,
          id,
          accepted: at(i.accepted),
          orgId: p.orgId,
          runId: row.id,
          project: p.project,
          pipeline: p.name,
          definition: p.definition,
          commit: row.commit,
          ref: row.ref,
          builder: i.builder === "standard" ? artifacts.builders.standard : artifacts.builders.hardened,
          verification: "verified",
          payload: old ? "expired" : file && access === "quarantine" ? "quarantined" : "available",
          retention: old
            ? `Expired at ${artifacts.pastImport.expiredAt} UTC · receipt retained`
            : inReview || reused || (main && !branch && step < 8)
              ? "Store · held through release decision and verification"
              : "Project retention · until 27 Dec 14:00 UTC",
          evidence: !old && file && access === "expired" ? "expired" : "current",
          download: file && !old && access !== "quarantine" && access !== "restricted",
          decision: file
            ? old
              ? "Historical import"
              : c.decision
            : preview
              ? "Production denied"
              : branch && !inReview && !reused
                ? "Blocked"
                : "Production · Build L3 required",
          eligible: inReview || (main && !branch && step >= 5),
          use,
          ...(file && !old && access !== "restricted"
            ? {
                importPreview: {
                  allowed: access === "granted",
                  outcome: c.decision,
                  reason: c.detail,
                  consumer: "Store / check-links",
                },
              }
            : {}),
        },
      ]
    })
    return {
      ...base(),
      kind: "artifacts",
      items,
      missing:
        step < 5
          ? [
              step < -1 ? "API output pending" : "",
              branch
                ? "No accepted web output · validation stopped"
                : step < 0
                  ? "Web output pending"
                  : step === 3
                    ? "Retry reserved · no web output"
                    : step === 4
                      ? "Attempt 2 running · no web output"
                      : "Attempt 1 failed · no web output",
            ]
              .filter(Boolean)
              .map((reason) => `Store #184 · ${reason}`)
          : [],
    }
  }
  function read(kind: Kind, after: string) {
    if ((!clock().operator && kind !== "account") || cursor() !== after) return workspace.hidden
    return structuredClone(
      kind === "artifacts"
        ? inventory()
        : kind === "server"
          ? fleet()
          : kind === "projects"
            ? { ...base(), kind, repository, pipelines, schedules }
            : admin.read(kind),
    )
  }
  function describe(a: Action): Pick<ResourcePlan, "title" | "effects" | "starts" | "source"> | undefined {
    if (adminArea(a)) return admin.describe(a as AdminAction)
    const change = (title: string, ...effects: string[]) => ({ title, effects, starts: 0 as const })
    if (!("orgId" in a)) {
      const w = workers().find((w) => w.id === a.target)
      if (!w?.canManage || w.draining !== (a.operation === "admit")) return
      return change(
        `${w.draining ? "Resume" : "Drain"} ${w.id}`,
        w.draining
          ? "Allow new offers after placement checks."
          : "Stop new offers until explicitly resumed.",
        `${w.assignments.length} assignments preserved. Cleanup and reservations continue.`,
      )
    }
    const source = (ref: string, commit: string, definition: string) => ({ ref, commit, definition })
    const plan = (title: string, src: NonNullable<ResourcePlan["source"]>, ...effects: string[]) => ({
      title,
      source: src,
      effects: [...effects, "Disposable VM · checks only · no publication or deployment authority"],
      starts: 1 as const,
    })
    if (a.target === r.id && a.orgId === "o1") {
      if (a.operation === "connect" && repository.access === "available")
        return change(
          "Connect repository",
          `${r.provider} · ${r.name} (${r.id}) → ${r.project}`,
          `${r.branch} · danube/pipelines/*.blood · checks only · disposable VM`,
          "Scan definitions. No automatic starts or protected grants.",
        )
      if (!connected()) return
      if (a.operation === "enable" && !enabled())
        return plan(
          "Enable and run",
          source(r.branch, repository.commit, check!.definition),
          "Activate check · push to main, pull request and manual starts. Earlier events stay closed.",
        )
      if (
        a.operation === "repair" &&
        repository.gap &&
        enabled()?.state === "active" &&
        room(check!.registration)
      )
        return plan(
          "Repair missed push",
          source(r.branch, repository.gap, check!.definition),
          "Reconcile the current tip once. Earlier tags and intermediate commits are not reconstructed.",
        )
      if (a.operation === "tryProposal" && repository.required && !repository.required.trialPassed)
        return plan(
          "Try proposed check",
          source(required.branch, required.source, required.proposal.definition),
          "API only · Importer omitted. The required D7 verdict stays failed.",
        )
      if (a.operation === "trial" && !repository.merged)
        return plan(
          "Try branch definition",
          source(soak!.ref, soak!.commit, soak!.definition),
          describeInputs(a.inputs),
          "Trial only. No registration or required verdict.",
        )
      return
    }
    const p = registration(a.target)
    if (!p || a.orgId !== p.orgId) return
    if (a.operation === "start") {
      const ref = p.sources.find((s) => s.ref === a.ref)
      if (!ref || p.state !== "active" || a.inputs.kind !== p.input || !room(p.id)) return
      return plan(
        `Run ${p.project} / ${p.name}`,
        source(ref.ref, ref.commit, p.definition),
        describeInputs(a.inputs),
        "Queue one run. Worker assignment follows separately.",
      )
    }
    if (!p.manageable) return
    const name = `${p.name} · ${p.id}`
    if (p.state === "active") {
      if (a.operation === "pause")
        return change(`Pause ${name}`, "Stop future starts. Keep existing work and schedules.")
      if (a.operation === "schedule" && !p.schedule) {
        const s = schedules.find((s) => s.id === a.scheduleId)
        if (s)
          return change(
            `Add schedule · ${name}`,
            `${s.label} · ${s.cron}`,
            `Next: ${s.next.join(" · ")}`,
            `main · ${p.definition} · ${p.input === "database" ? "All / 1800 seconds" : "No inputs"}`,
            "Catalog scheduler · skip overlaps · latest missed start within 15 minutes only",
          )
      }
      if (a.operation === "removeSchedule" && p.schedule)
        return change(`Remove schedule · ${name}`, `${p.schedule} · keep existing work.`)
    }
    if (p.state === "paused" && a.operation === "retire")
      return change(
        `Retire ${name}`,
        "Remove schedules and grants. Preserve runs, history and the registration ID.",
      )
    if (p.state === "paused" && a.operation === "resume")
      return change(`Resume ${name}`, "Allow future starts. No catch-up runs.")
    if (p.state === "retired" && a.operation === "restore")
      return change(`Restore ${name}`, "Restore paused. No schedules or grants recovered.")
  }
  function preview(input: Action, after: string) {
    const parsed = action.safeParse(input)
    if (!clock().operator || !parsed.success || after !== cursor()) return workspace.hidden
    const details = describe(parsed.data)
    if (!details) return workspace.hidden
    const p = {
      ...base(),
      ...details,
      action: parsed.data,
      planId: `preview-${++serial}`,
      context: `manage-${epoch}`,
      expiresAt: iso(when() + 120000),
    }
    plans.set(p.planId, p)
    if (plans.size > 32) plans.delete(plans.keys().next().value!)
    return structuredClone(p)
  }
  function lookup(input: ResourceLookup) {
    if (!clock().operator || !resourceLookup.safeParse(input).success) return { error: "forbidden" }
    const stored = receipts.get(input.key)
    if (!stored || stored.c.planId !== input.planId || stored.c.context !== input.context)
      return { error: "expired" }
    return structuredClone(stored.receipt)
  }
  function commit(input: ResourceCommand) {
    const parsed = resourceCommand.safeParse(input)
    if (!clock().operator || !parsed.success) return { error: "forbidden" }
    const c = parsed.data,
      a = c.action
    const prior = receipts.get(c.key)
    if (prior)
      return JSON.stringify(prior.c) === JSON.stringify(c)
        ? structuredClone(prior.receipt)
        : { error: "key_reused" }
    const p = plans.get(c.planId)
    if (
      p &&
      adminArea(a) &&
      p.context === c.context &&
      p.cursor === cursor() &&
      JSON.stringify(p.action) === JSON.stringify(a)
    )
      admin.before(a as AdminAction)
    if (invalidate) {
      invalidate = false
      plans.clear()
      return { error: "preview_changed" }
    }
    if (
      !p ||
      p.context !== c.context ||
      p.cursor !== cursor() ||
      Date.parse(p.expiresAt) <= when() ||
      JSON.stringify(p.action) !== JSON.stringify(a) ||
      !describe(a)
    )
      return { error: "preview_changed" }
    const receipt: ResourceReceipt = { planId: p.planId, commandId: `mg-${++serial}`, summary: p.title }
    const queued = (item: Registration, description: string) => {
      const row = enqueue(item, p.source!.ref, p.source!.commit, description)
      receipt.run = { orgId: item.orgId, id: row.id, number: row.number }
      return row
    }
    if (adminArea(a)) admin.commit(a as AdminAction, receipt.commandId)
    else
      switch (a.operation) {
        case "connect":
          repository.access = "connected"
          repository.discovery = repo.discovery.map(({ registration, ...entry }) => entry)
          receipt.summary = "Connected · 0 jobs started"
          break
        case "enable":
          queued(activate(check!), "Initial check")
          break
        case "repair": {
          repository.commit = repository.gap!
          delete repository.gap
          for (const item of catalog()) item.sources = [{ ref: r.branch, commit: repository.commit }]
          routing(
            repository.commit,
            check!.key,
            "Recovered tip · queued once",
            queued(enabled()!, "Reconciled push"),
          )
          routing(repository.commit, soak!.key, "No matching push subscription")
          break
        }
        case "trial":
        case "tryProposal":
          repository.trials.unshift({
            id: `trial-${++serial}`,
            commit: p.source!.commit,
            definition: p.source!.definition,
            summary: p.effects[0]!,
            releaseEligible: false,
          })
          if (repository.trials.length > 100) {
            // Keep the paired proposal available while its required comparison is visible.
            repository.trials.splice(
              repository.trials.at(-1)?.definition === required.proposal.definition ? -2 : -1,
              1,
            )
          }
          if (a.operation === "tryProposal") repository.required!.trialPassed = true
          receipt.summary = "Trial passed · validation only"
          break
        case "start":
          queued(registration(a.target)!, `Manual · ${p.effects[0]}`)
          break
        case "drain":
          drained.add(a.target)
          break
        case "admit":
          drained.delete(a.target)
          break
        default: {
          const item = registration(a.target)!
          if (a.operation === "schedule") item.schedule = a.scheduleId
          if (a.operation === "removeSchedule" || a.operation === "retire") delete item.schedule
          if (a.operation === "pause" || a.operation === "restore") item.state = "paused"
          if (a.operation === "resume") item.state = "active"
          if (a.operation === "retire") item.state = "retired"
        }
      }
    if (a.target === r.id || registration(a.target)?.manageable) record(`${p.title} · ${receipt.commandId}`)
    receipts.set(c.key, { c, receipt })
    plans.delete(p.planId)
    update()
    if (lose) {
      lose = false
      throw Error("Lost management reply")
    }
    return structuredClone(receipt)
  }
  return {
    admin,
    read,
    preview,
    commit,
    lookup,
    options,
    event,
    queue,
    runs,
    catalog,
    registration,
    get assignedShards() {
      return workers()
        .flatMap((w) => w.assignments)
        .filter((a) => a.run === 190).length
    },
    get version() {
      return version
    },
    get lost() {
      return lose
    },
    drop() {
      lose = !lose
    },
    race() {
      invalidate = true
    },
    policy(value: Access) {
      if (clock().operator && Object.hasOwn(artifactCases, value)) {
        access = value
        update()
      }
    },
    download(org: string, id: string, after: string) {
      if (
        !clock().operator ||
        cursor() !== after ||
        org !== "o2" ||
        id !== artifacts.sample.receipt ||
        !inventory().items.find((i) => i.id === id)?.download
      )
        return workspace.hidden
      return artifacts.sample.payload
    },
    viewerChanged() {
      admin.reset()
      plans.clear()
      receipts.clear()
      epoch++
      lose = false
      invalidate = false
      access = "granted"
      drained.clear()
    },
    replay() {
      plans.clear()
      drained.clear()
    },
    sidebar(raw: unknown) {
      const v = activityView.parse(raw)
      const added = catalog().map((p) => ({
        kind: "pipeline" as const,
        id: p.id,
        orgId: p.orgId,
        projectId: "catalog",
        project: p.project,
        name: p.name,
        activeRuns: 0,
        queuedJobs: 0,
        latest: null,
        visibleRuns: [],
      }))
      const active = queue()
      return {
        ...v,
        revision: v.revision + version,
        cursor: `${v.cursor}-resources${version}`,
        window: { ...v.window, order: [...v.window.order, ...added.map((p) => p.id)] },
        entities: [...v.entities, ...added].map((e) => {
          if (e.kind === "activity")
            return {
              ...e,
              pipelines: e.pipelines + added.length,
              activeRuns: e.activeRuns + active.length,
              queuedJobs: (e.queuedJobs ?? 0) + active.length,
            }
          if (e.kind === "server") return { ...e, queuedJobs: e.queuedJobs + active.length }
          const extra = active.filter((t) => t.pipelineId === e.id)
          return {
            ...e,
            activeRuns: e.activeRuns + extra.length,
            queuedJobs: (e.queuedJobs ?? 0) + extra.length,
            latest: runs.find((t) => t.pipelineId === e.id)?.id ?? e.latest,
            visibleRuns: [
              ...e.visibleRuns,
              ...extra.map((t) => ({
                id: t.id,
                number: t.number,
                ref: `refs/heads/${t.ref}`,
                startedAt: t.startedAt,
                state: "active",
                reason: "queued",
              })),
            ],
          }
        }),
      }
    },
    waits() {
      return queue().map((t) => ({
        orgId: registration(t.pipelineId)!.orgId,
        runId: t.id,
        number: t.number,
        jobId: "check",
        label: registration(t.pipelineId)!.name,
        reason: "capacity",
        explanation: "Awaiting isolated dispatch. Cooperative Casket cannot satisfy this request.",
        workerHeld: false,
        ready: t.startedAt,
        cpu: 4,
        gib: 8,
      }))
    },
    directory() {
      return [
        ...history.registrations,
        ...catalog().map((p) => ({
          orgId: p.orgId,
          projectId: "catalog",
          project: p.project,
          pipelineId: p.id,
          name: p.name,
          defaultRef: r.branch,
          configuration: {
            path: p.path,
            definition: p.definition,
            purpose: p.name === "check" ? "Validate the API and importer." : "Exercise database backends.",
            triggers:
              p.state !== "active"
                ? [p.state]
                : [
                    ...(p.name === "check" ? ["Push to main", "Pull request"] : []),
                    "Manual",
                    ...schedules.filter((s) => s.id === p.schedule).map((s) => s.label),
                  ],
            inputs:
              p.input === "database"
                ? ["Database backend", "Duration · 30–1800 seconds"]
                : ["Source branch"],
          },
        })),
      ]
    },
    detail(org: string, id: string) {
      const row = runs.find((t) => t.id === id)
      if (!row || registration(row.pipelineId)?.orgId !== org) return
      const state =
        row.state === "queued"
          ? { state: "active", sourceCheck: "pending" }
          : {
              state: "finished",
              sourceCheck: row.state === "failed" ? "failed" : "passed",
              conclusion: row.state,
            }
      const info = {
        pipelineId: row.pipelineId,
        projectId: registration(row.pipelineId)!.project.toLowerCase(),
        ref: row.ref,
        startedAt: row.startedAt,
      }
      return {
        runId: id,
        number: row.number,
        revision: row.state === "queued" ? 1 : 2,
        cursor: `${id}-${row.state}`,
        ...(row.state === "queued"
          ? {
              about: {
                ...info,
                definition: row.definition,
                sourceRevision: row.commit,
                trigger: row.subject,
              },
            }
          : {
              historical: {
                ...info,
                commit: row.commit,
                subject: row.subject,
                actor: row.actor,
                ...(row.diagnostic ? { diagnostic: row.diagnostic } : {}),
              },
            }),
        entities: [{ kind: "run", id, ...state }],
      }
    },
  }
}
function describeInputs(i: Inputs) {
  switch (i.kind) {
    case "none":
      return "No additional inputs"
    case "duration":
      return `${i.minutes} minutes`
    case "suite":
      return `${i.suite} suite`
    case "database":
      return `${i.backend} · ${i.seconds} seconds · ${i.backend === "All" ? 4 : 2} variants${i.seconds < 1800 || i.backend !== "All" ? " · reduced coverage versus defaults" : ""}`
  }
}
