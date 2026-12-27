import fixture from "../../examples/clients/setup.json" with { type: "json" }
import edges from "../../examples/clients/edge-cases.json" with { type: "json" }
import repo from "../../examples/clients/repository.json" with { type: "json" }
import {
  setupCommand,
  setupRef,
  type SetupCommand,
  type SetupRef,
  type SetupView,
  type Phase,
  type RecoveryView,
  stages,
} from "../src/setup.ts"
const { installation: h, firstCheck: run } = fixture
export const scenes = fixture.scenarios
type Scene = keyof typeof scenes
const actions = {
  register: "Register verified passkey",
  second: "Add second passkey",
  proof: "Verify independent recovery",
  signIn: "Sign in with passkey",
  expire: "Expire invitation",
  reissue: "Reissue locally",
  redeem: "Worker accepts invitation",
  reconcile: "Verify inventory",
  disconnect: "Disconnect worker",
  reconnect: "Reconnect same worker",
  fail: "Fail backup inventory",
  copy: "Verify backup inventory",
  drill: "Complete isolated restore drill",
  authorize: "Approve GitHub App access",
  assign: "Assign both jobs",
  finish: "Finish both attempts",
  clean: "Verify cleanup",
  noKvm: "Disable local KVM",
}
type Event = keyof typeof actions
export function setupDriver() {
  const listeners = new Set<() => void>()
  let context = 0,
    revision = 1,
    phase: Phase = "enroll",
    remote = false,
    noKvm = false,
    retry = false,
    replacement = false,
    secondKey = false,
    missingAccess = false,
    lose = false,
    smoked = false
  const receipts = new Map<string, SetupCommand>()
  function update(p: Phase) {
    revision++
    phase = p
    for (const notify of listeners) notify()
  }
  function reset(scene: Scene) {
    context++
    receipts.clear()
    lose = replacement = remote = secondKey = false
    noKvm = scene === "isolation"
    retry = scene === "incomplete"
    missingAccess = scene === "access"
    const p = scenes[scene].phase as Phase
    smoked = stages[p] >= 3
    update(p)
  }
  function read(): SetupView {
    const stage = stages[phase],
      owner = stage > 1 || phase === "project",
      maintainer = stage >= 2
    const offers: SetupView["offers"] = []
    const offer = (operation: SetupCommand["operation"], ...effects: string[]) =>
      offers.push({ operation, effects })
    const worker = remote ? h.remote : h.local
    const backup = retry ? h.backup.retry : h.backup.snapshot
    switch (phase) {
      case "owner":
        offer(
          "organization",
          `Create ${h.organization} · Owner: ${h.operator}`,
          "Use the one-time setup authority. Project maintenance is a separate grant.",
        )
        break
      case "project":
        offer(
          "project",
          `Grant ${h.operator} project maintenance on ${h.organization} / Catalog.`,
          "Manage checks only. No protected target grants.",
        )
        break
      case "worker":
        if (!noKvm)
          offer(
            "local",
            `${h.local} · isolated pool on the controller host`,
            "Trust this supervisor with host access. Use a disposable VM per attempt.",
          )
        offer(
          "remote",
          `${h.remote} · isolated pool on a separate host`,
          "One invitation, delivered through the restricted worker channel. Admission follows inventory verification.",
        )
        break
      case "ready":
        offer(
          "smoke",
          `Run one trusted VM probe on ${worker}.`,
          `Verify cleanup and accept ${h.smoke.name}. No project code.`,
        )
        break
      case "smoke":
        offer(
          "backup",
          `${h.backup.policy} · ${h.backup.destination}`,
          "Start the first snapshot. A complete inventory and a separate drill are required.",
        )
        break
      case "incomplete":
        offer("retry", "Keep B1 marked incomplete. Create B2 and verify all required objects.")
        break
      case "connect":
        if (!missingAccess)
          offer(
            "connect",
            `${repo.repository.name} · ${run.repository} · ${run.commit} · checks only`,
            "Discover danube/pipelines/*.blood. Start zero jobs. No publication or deployment grants.",
          )
        break
      case "discovered":
        offer(
          "enable",
          `Catalog / check · ${run.definition} · main @ ${run.commit}`,
          `Start #${run.number} once · API and Importer on disposable VMs.`,
          "Future pushes to main and pull requests trigger checks. No mandatory merge rule or deployment.",
        )
        break
    }
    const assigned = phase !== "queued",
      finished = phase === "cleanup" || phase === "passed"
    return {
      kind: "setup",
      phase,
      context: `setup-${context}`,
      revision,
      offers,
      replacement,
      secondKey,
      ...(phase === "enroll" || phase === "expired"
        ? { deadline: replacement ? h.invitation.replacementExpires : h.invitation.expires }
        : {}),
      ...(stage === 0
        ? {}
        : {
            status: {
              operator: h.operator,
              host: h.address,
              orgName: h.organization,
              owner,
              maintainer,
              localAvailable: !noKvm,
              grants: [
                "Installation operator",
                ...(owner ? [`${h.organization} owner`] : []),
                ...(maintainer ? ["Catalog maintainer"] : []),
              ],
              ...(maintainer && phase !== "worker"
                ? {
                    worker: {
                      id: worker,
                      remote,
                      cpu: h.cpu,
                      gib: h.gib,
                      slots: h.slots,
                      state:
                        phase === "invited"
                          ? "invited"
                          : phase === "inventory"
                            ? "checking"
                            : phase === "disconnected"
                              ? "offline"
                              : "ready",
                    },
                  }
                : {}),
              smoke: smoked,
              ...(phase === "restore" || stage >= 4 ? { backup } : {}),
              drilled: stage >= 4,
              repo: repo.repository.name,
              sourceAccess: stage === 5 || (phase === "connect" && !missingAccess),
              connected: stage === 5,
              commit: run.commit,
              definition: run.definition,
              ...(stage === 5 && phase !== "discovered"
                ? {
                    run: {
                      number: run.number,
                      deployments: 0,
                      releaseEligible: false,
                      jobs: run.jobs.map((j, i) => ({
                        name: j.name,
                        ...(assigned ? { attempt: `first-${i + 1}`, worker } : {}),
                        ...(finished ? { seconds: j.seconds } : {}),
                      })),
                    },
                  }
                : {}),
            },
          }),
    }
  }
  function transitions(): Partial<Record<Event, Phase>> {
    switch (phase) {
      case "enroll":
        return { register: "second", expire: "expired" }
      case "expired":
        return { reissue: "enroll" }
      case "used":
      case "login":
        return { signIn: "owner" }
      case "second":
        return { second: "recovery", proof: "login" }
      case "recovery":
        return { proof: "login" }
      case "worker":
        return noKvm ? {} : { noKvm: "worker" }
      case "invited":
        return { redeem: "inventory" }
      case "inventory":
        return { reconcile: smoked ? "smoke" : "ready", disconnect: "disconnected" }
      case "ready":
      case "smoke":
        return { disconnect: "disconnected" }
      case "disconnected":
        return { reconnect: "inventory" }
      case "copying":
        return retry ? { copy: "restore" } : { copy: "restore", fail: "incomplete" }
      case "restore":
        return { drill: "source" }
      case "source":
      case "connect":
        return phase === "source" || missingAccess ? { authorize: "connect" } : {}
      case "queued":
        return { assign: "running" }
      case "running":
        return { finish: "cleanup" }
      case "cleanup":
        return { clean: "passed" }
      default:
        return {}
    }
  }
  function event(e: Event) {
    const p = transitions()[e]
    if (!p) return
    if (e === "second") secondKey = true
    if (e === "reissue") replacement = true
    if (e === "noKvm") noKvm = true
    if (e === "authorize") missingAccess = false
    update(p)
  }
  function lookup(input: SetupRef) {
    const parsed = setupRef.safeParse(input)
    const saved = parsed.success && receipts.get(input.key)
    return saved && saved.context === input.context && saved.revision === input.revision
      ? { ...saved, result: "recorded" }
      : { error: "unavailable" }
  }
  async function submit(input: SetupCommand) {
    const parsed = setupCommand.safeParse(input)
    if (!parsed.success) return { error: "refused" }
    const c = parsed.data,
      prior = receipts.get(c.key)
    if (prior)
      return JSON.stringify(prior) === JSON.stringify(c)
        ? { ...prior, result: "recorded" }
        : { error: "refused" }
    const v = read()
    if (
      c.context !== v.context ||
      c.revision !== revision ||
      !v.offers.some((o) => o.operation === c.operation)
    )
      return { error: "refused" }
    const next: Record<SetupCommand["operation"], Phase> = {
      organization: "project",
      project: "worker",
      local: "invited",
      remote: "invited",
      smoke: "smoke",
      backup: "copying",
      retry: "copying",
      connect: "discovered",
      enable: "queued",
    }
    if (c.operation === "remote") remote = true
    if (c.operation === "smoke") smoked = true
    if (c.operation === "retry") retry = true
    receipts.set(c.key, c)
    update(next[c.operation])
    if (lose) {
      lose = false
      throw Error("Lost confirmation")
    }
    return { ...c, result: "recorded" }
  }
  return {
    read,
    submit,
    lookup: async (ref: SetupRef) => lookup(ref),
    reset,
    event,
    drop() {
      lose = !lose
    },
    get lost() {
      return lose
    },
    options: () => (Object.keys(transitions()) as Event[]).map((id) => ({ id, label: actions[id] })),
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
  }
}
export function recoveryDriver() {
  const sample = edges.cases.find((e) => e.id === "restored")!
  const checks = sample.expect.requires!.map((id) => ({
    id: id as RecoveryView["checks"][number]["id"],
    verified: false,
  }))
  let revision = 1
  return {
    read: (): RecoveryView => ({
      kind: "isolated_recovery",
      viewer: "recovery_operator",
      generation: "g5",
      revision,
      ordinarySignIn: false,
      dispatch: false,
      oldContextAccepted: false,
      backupAt: sample.given.backupAt!,
      lastKnownActivity: sample.given.lastKnownActivity!,
      checks: structuredClone(checks),
      publication: checks.find((c) => c.id === "provider_history")!.verified ? "verified" : "unknown",
      writes: 0,
      audit: checks.every((c) => c.verified) ? "reconciled" : "incomplete",
    }),
    next() {
      const c = checks.find((c) => !c.verified)
      if (c) {
        c.verified = true
        revision++
      }
    },
  }
}
