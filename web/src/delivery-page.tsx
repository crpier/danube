import { createSignal, createMemo, For, onSettled, Show, untrack, useContext } from "solid-js"
import type { context, DeliveryItem } from "./contracts"
import type { Delivery, DeliveryTarget, Operation, Packet } from "./delivery"
import type { FeedState } from "./feed"
import { locked, type Intent, type Outcome } from "./commands"
import { Workspace, clock } from "./workspace"
import { Badge, Dot, label, Unavailable } from "./ui"
import "./delivery.css"

type Kind = DeliveryTarget["kind"]
export const deliveryPath = (kind: Kind, r: DeliveryItem | Packet) =>
  `/orgs/${r.orgId}/${kind}s/${kind === "approval" ? r.approvalId : r.releaseId}`
const display = (s: string) => (s === "awaiting_approval" ? "Awaiting review" : label(s))
const status = (row: DeliveryItem, kind: Kind) =>
  kind === "approval" ? row.state : row.publication === "partial" ? "partial" : row.deployment
export function DeliveryPage(p: { kind: Kind; org?: string; id?: string }) {
  const w = useContext(Workspace)
  const items = () => w.deliveryIndex() ?? []
  const reviewing = p.kind === "approval"
  const title = reviewing ? "Approvals" : "Releases"
  const target = untrack(() => (p.org && p.id ? { kind: p.kind, org: p.org, id: p.id } : undefined))
  return (
    <section class="page delivery" data-still={w.deliveryIndex()?.length === 0 ? "" : undefined}>
      <h1>{title}</h1>
      <Show
        when={w.deliveryIndex()}
        fallback={<Unavailable status={w.activity().view ? "Unavailable" : w.activity().status} />}
      >
        <Show
          when={
            items().length &&
            (!target ||
              items().length > 1 ||
              deliveryPath(p.kind, items()[0]!) !== `/orgs/${target.org}/${target.kind}s/${target.id}`)
          }
        >
          <nav class="sections" aria-label={title}>
            <For each={items()} keyed={(r) => deliveryPath(p.kind, r)}>
              {(row) => (
                <a href={deliveryPath(p.kind, row())}>
                  <Dot state={status(row(), p.kind)} />
                  {row().name ? `${row().name} · ` : ""}
                  {reviewing && !row().name ? row().approvalId : row().releaseId}
                </a>
              )}
            </For>
          </nav>
        </Show>
        <Show
          when={target}
          fallback={
            <Show when={!items().length}>
              <p>No {title.toLowerCase()}.</p>
            </Show>
          }
        >
          {(t) => <Selected target={t()} />}
        </Show>
      </Show>
    </section>
  )
}
type Authority = ReturnType<typeof context.parse>
function Selected(p: { target: DeliveryTarget }) {
  const w = useContext(Workspace)
  const target = untrack(() => p.target)
  const [detail, set] = createSignal<FeedState<Delivery>>({ status: "Loading" })
  const [auth, authorize] = createSignal<Authority>()
  const summary = () =>
    w
      .deliveryIndex()
      ?.find(
        (i) =>
          i.orgId === target.org && (target.kind === "approval" ? i.approvalId : i.releaseId) === target.id,
      )
  const data = () => detail().view
  const packet = createMemo(() => {
    const v = data(),
      row = summary()
    return v?.access === "packet" &&
      row?.name &&
      v.approvalId === row.approvalId &&
      v.releaseId === row.releaseId
      ? v
      : undefined
  })
  const current = () => {
    const row = summary(),
      v = data()
    if (
      !row ||
      !v ||
      detail().status !== "Live" ||
      row.revision !== v.revision ||
      row.state !== v.state ||
      row.deployment !== v.deployment
    )
      return false
    return v.access === "status"
      ? !row.name
      : row.name === v.name &&
          row.publication === v.publication &&
          row.canReview === v.review.allowedActions.includes("review") &&
          row.needsRecovery === v.operations.some((o) => o.allowedActions.includes("reconcile"))
  }
  let reload = () => {}
  onSettled(() => {
    const local = new AbortController()
    reload = w.delivery(target, local.signal, set, authorize)
    return () => local.abort()
  })
  return (
    <Show
      when={data() && summary()}
      fallback={<Unavailable status={!summary() ? "Unavailable" : detail().status} retry={() => reload()} />}
    >
      <Show when={detail().transport === "Polling"}>
        <div class="notice">{label(target.kind)} detail · Polling</div>
      </Show>
      <Show when={!current()}>
        <div role="status" class="notice">
          {label(target.kind)} detail{" "}
          {detail().status === "Live" ? "updating" : detail().status.toLowerCase()} · decisions paused{" "}
          <button onClick={() => reload()}>Refresh</button>
        </div>
      </Show>
      <Show
        when={packet()}
        fallback={
          <div class="status-packet">
            <h2>{label(target.kind)} status</h2>
            <p>{target.kind === "approval" ? display(data()!.state) : `Deployment ${data()!.deployment}`}</p>
            <Show
              when={
                data()?.access === "status" &&
                data()?.state === "awaiting_approval" &&
                target.kind === "approval"
              }
            >
              <p>{remaining(data()!)}</p>
            </Show>
          </div>
        }
      >
        {(v) => (
          <ReviewPacket
            packet={v()}
            kind={target.kind}
            authority={auth()}
            live={current() && w.activity().status === "Live"}
          />
        )}
      </Show>
    </Show>
  )
}
function remaining(d: Delivery) {
  if (d.access === "status" && d.remaining)
    return d.remaining === 1 ? "One review remaining" : `${d.remaining} reviews remaining`
}
function description(v: Packet, reviewing: boolean) {
  if (v.state === "blocked")
    return v.evidence.result === "incomplete"
      ? [
          "Acceptance session resumed",
          `Missing shards: ${v.evidence.missing!.join(", ")}. The reservation stays held. ${v.evidence.waitingCandidate} must wait.`,
        ]
      : [
          "Acceptance evidence is inconclusive",
          `The target changed from ${v.evidence.generation} to ${v.evidence.endGeneration}. Passing reports cannot authorize promotion.`,
        ]
  if (v.state === "superseded")
    return [
      "Request superseded",
      "A replacement artifact needs a new review. This comparison preserves the original request.",
    ]
  if (v.state === "verification_required")
    return [
      "Membership verification required",
      "Review membership is stale. Dispatch is paused until current relationships are verified.",
    ]
  if (v.state === "expired")
    return ["Review expired", "The approval deadline passed before handoff. A new review is required."]
  if (v.state === "rejected") return ["Release rejected", v.review.reason ?? "Deployment is blocked."]
  if (v.state === "awaiting_approval") {
    const slot = v.review.eligibleSlots[0]
    return slot
      ? [`${label(slot)} needs your review`, `Voting as ${label(v.viewer)} applies to the entire rollout.`]
      : [
          "Review pending",
          `Waiting for ${v.binding.components
            .filter((c) => !v.review.votes.some((x) => x.slot === c.slot))
            .map((c) => c.name)
            .join(", ")}. You can’t vote.`,
        ]
  }
  if (v.review.handoff !== "dispatched")
    return [
      "Approved · awaiting dispatch",
      v.review.handoff === "queued"
        ? "The request is queued. Authorization is checked again at handoff."
        : "Waiting for capacity. No changes have been dispatched.",
    ]
  if (reviewing)
    return [
      "Approved · dispatched",
      "This comparison shows the versions at review time. Follow the release for current observations.",
    ]
  const op = v.operations.find((o) => !["waiting", "verified"].includes(o.state))
  if (!op)
    return v.deployment === "verified"
      ? [
          "Deployment verified",
          "All required versions were observed at the target. The reservation was released.",
        ]
      : ["Publication verified", "Waiting for rollout. No component has been deployed yet."]
  if (op.state === "conflict")
    return ["Target changed", "Investigate the unexpected generation. The reservation remains held."]
  if (op.state === "rolled_back")
    return [
      `${op.name} rolled back`,
      `${op.observed} is running. A new decision is required before another write.`,
    ]
  if (op.state === "reconciling")
    return [`Checking ${op.name}`, "Reading current state. No write will be repeated."]
  return [
    op.reason === "timeout" ? `${op.name} observation timed out` : `${op.name} reply lost`,
    op.kind === "channel"
      ? "The copy and version tag are verified. Check the channel before deployment."
      : `Check the running version of ${op.name}. Previously verified components stay untouched.`,
  ]
}
type Choice =
  | { action: "approve" | "reject" | "withdraw"; slot: Packet["review"]["eligibleSlots"][number] }
  | { action: "observe"; op: Operation }
type Pending = { choice: Choice; packet: Packet; authority: Authority }
function feedback(o: Outcome) {
  if (o.state === "unconfirmed")
    return "Confirmation pending. Check the original receipt before taking another action."
  if (o.state === "inspect_history")
    return "Receipt unavailable. Inspect the history below before taking another action."
  if (o.state === "refused")
    return o.code === "review_superseded"
      ? "The binding changed. No vote was recorded."
      : "Decision refused. Review the current state."
  if (o.state === "committed") {
    const r = o.receipt
    if (r.result === "vote_recorded") return `Vote recorded · ${r.commandId}`
    if (r.result === "vote_withdrawn") return `Vote withdrawn · ${r.commandId}`
    if (r.result === "observation_queued")
      return `Observation requested for ${r.operationId} · ${r.commandId}`
    return `Receipt · ${r.commandId}`
  }
  return o.state === "checking" ? "Checking receipt…" : "Sending…"
}
function ReviewPacket(p: { packet: Packet; kind: Kind; authority?: Authority; live: boolean }) {
  const w = useContext(Workspace)
  const reviewing = p.kind === "approval"
  const v = () => p.packet,
    b = () => v().binding,
    r = () => v().review,
    e = () => v().evidence
  const entry = () => w.deliveryEntry(v().orgId, v().releaseId)
  const [pending, open] = createSignal<Pending>()
  const [reason, edit] = createSignal("")
  const title = () => description(v(), reviewing)
  const state = () => (reviewing ? v().state : v().publication === "partial" ? "partial" : v().deployment)
  const own = () => r().votes.find((x) => x.person === v().viewer)
  const ready = (check: boolean) =>
    !!(
      p.live &&
      p.authority &&
      p.authority.orgId === v().orgId &&
      p.authority.features.includes(check ? "observe" : "review") &&
      Date.parse(p.authority.expiresAt) > w.time() &&
      (check || Date.parse(b().deadline) > w.time()) &&
      !locked(entry())
    )
  const choose = (choice: Choice) => {
    if (!ready(choice.action === "observe")) return
    edit("")
    open({ choice, packet: v(), authority: p.authority! })
  }
  const valid = (intent: Pending) =>
    ready(intent.choice.action === "observe") &&
    intent.packet.cursor === v().cursor &&
    intent.authority.context === p.authority?.context &&
    (intent.choice.action !== "reject" || !!reason().trim())
  let result!: HTMLDivElement
  function confirm(intent: Pending) {
    if (!valid(intent)) return
    const { choice, packet, authority } = intent
    const base = { orgId: packet.orgId, releaseId: packet.releaseId }
    let command: Intent
    if (choice.action === "observe")
      command = {
        ...base,
        operation: "observe",
        target: choice.op.id,
        body: { context: authority.context, expectedRevision: choice.op.revision },
      }
    else {
      const body = {
        context: authority.context,
        bindingId: packet.binding.id,
        expectedRevision: packet.review.revision,
        slot: choice.slot,
      }
      command =
        choice.action === "withdraw"
          ? { ...base, target: packet.approvalId, operation: "withdraw", body }
          : {
              ...base,
              target: packet.approvalId,
              operation: "vote",
              body: {
                ...body,
                decision: choice.action,
                ...(choice.action === "reject" ? { reason: reason().trim() } : {}),
              },
            }
    }
    open(undefined)
    edit("")
    void w.commands.submit(command)
    requestAnimationFrame(() => {
      if (result.isConnected) result.focus()
    })
  }
  return (
    <>
      <div class="title delivery-title">
        <h2>
          {v().name} · {v().releaseId} / Production
        </h2>
        <Show when={state() !== "waiting" && state() !== "awaiting_approval"}>
          <Badge state={state()} />
        </Show>
        <a class="button" href={deliveryPath(reviewing ? "release" : "approval", v())}>
          View {reviewing ? "release" : "approval"} <IconRight />
        </a>
        <p class="delivery-meta">
          <code>{b().target}</code>
        </p>
      </div>
      <div class="delivery-columns">
        <div>
          <div
            class={`delivery-alert ${state()}`}
            tabindex="-1"
            ref={(el) => {
              result = el
            }}
            role="status"
          >
            <strong>{title()[0]}</strong>
            <p>{title()[1]}</p>
            <Show when={entry()}>
              {(item) => (
                <div class="receipt">
                  <span>{feedback(item().outcome)}</span>
                  <Show when={item().outcome.state === "unconfirmed"}>
                    <button
                      class="button"
                      onClick={() => {
                        void w.commands.recover(v().orgId, `releases/${v().releaseId}`)
                        result.focus()
                      }}
                    >
                      Check receipt
                    </button>
                  </Show>
                </div>
              )}
            </Show>
          </div>
          <Show when={reviewing} fallback={<Rollout packet={v()} enabled={ready(true)} choose={choose} />}>
            <h3>Deployment order</h3>
            <div class="versions">
              <div class="column-labels">
                <span>Component</span>
                <span>At review</span>
                <span>Proposed</span>
                <span>Source</span>
              </div>
              <For each={b().components} keyed={(c) => c.slot}>
                {(c, i) => (
                  <div>
                    <b>
                      <span class="rank">{i() + 1}</span> {c().name}
                    </b>
                    <code>
                      <small>At review</small>
                      {c().current}
                    </code>
                    <code>
                      <small>Proposed</small>
                      {c().proposed}
                    </code>
                    <code>
                      <small>Source</small>
                      {c().source}
                    </code>
                  </div>
                )}
              </For>
            </div>
            <p>
              <Dot state="verified" /> Intermediate versions are compatible.
            </p>
          </Show>
          <h3>Evidence</h3>
          <div class="proof">
            <Dot state={e().result === "verified" ? "verified" : "blocked"} />
            <div>
              <b>
                Acceptance · {e().passedShards}/{e().requiredShards} shards passed
              </b>
              <p>
                {e().id} · {e().deploymentId} · {e().generation}
                {e().generation !== e().endGeneration ? ` → ${e().endGeneration}` : ""} · {e().config} ·{" "}
                {e().limit} concurrent
              </p>
            </div>
          </div>
          <div class="proof">
            <Dot state="verified" />
            <div>
              <b>Queue prerequisite verified</b>
              <p>{e().prerequisite}</p>
            </div>
          </div>
          <Show when={reviewing}>
            <div class="delivery-buttons">
              <For each={r().eligibleSlots}>
                {(slot) => (
                  <>
                    <button
                      class="button primary"
                      disabled={!ready(false)}
                      onClick={() => choose({ action: "approve", slot })}
                    >
                      Approve release for {label(slot)}
                    </button>
                    <button
                      class="button"
                      disabled={!ready(false)}
                      onClick={() => choose({ action: "reject", slot })}
                    >
                      Reject release
                    </button>
                  </>
                )}
              </For>
              <Show when={r().allowedActions.includes("withdraw_vote") && own()}>
                {(vote) => (
                  <button
                    class="button"
                    disabled={!ready(false)}
                    onClick={() => choose({ action: "withdraw", slot: vote().slot })}
                  >
                    Withdraw approval
                  </button>
                )}
              </Show>
            </div>
          </Show>
        </div>
        <div class="review-facts">
          <h3>Reviewers</h3>
          <For each={b().components} keyed={(c) => c.slot}>
            {(c) => {
              const vote = () => r().votes.find((x) => x.slot === c().slot)
              return (
                <div class="reviewer">
                  <Dot state={vote() ? "approved" : "awaiting_approval"} />
                  {c().name}
                  <b>
                    {vote()
                      ? label(vote()!.person)
                      : r().eligibleSlots.includes(c().slot)
                        ? `${label(v().viewer)} · You`
                        : "Open"}
                  </b>
                </div>
              )
            }}
          </For>
          <Show when={reviewing || r().eligibility}>
            <p>
              {r().eligibility} {reviewing ? "Distinct reviewers required. Requesters can’t vote." : ""}
            </p>
          </Show>
          <dl>
            <dt>Requested by</dt>
            <dd class="requester">{b().requester}</dd>
            <dt>Deadline</dt>
            <dd>
              {b().deadline.slice(0, 10)} · {clock(b().deadline).slice(0, 5)} UTC
            </dd>
          </dl>
          <details class="context-details">
            <summary>Request details</summary>
            <dl>
              <dt>Request</dt>
              <dd>
                {v().approvalId} · {b().id}
              </dd>
              <dt>Decision revision</dt>
              <dd>{r().revision}</dd>
              <dt>Target version</dt>
              <dd>{b().expectedGeneration}</dd>
              <dt>Publication</dt>
              <dd class="publication-ref">
                {b().registry}
                <span> · {b().publicationSubject}</span>
              </dd>
              <dt>Configuration</dt>
              <dd>{b().config}</dd>
              <dt>Policy</dt>
              <dd>{b().policy}</dd>
            </dl>
          </details>
          <h3>
            History <small>UTC</small>
          </h3>
          <For each={v().history} keyed={(h) => h.id}>
            {(h) => (
              <div class="audit-line">
                <time>{clock(h().at).slice(0, 5)}</time>
                {h().message}
              </div>
            )}
          </For>
        </div>
      </div>
      <Show when={pending()}>
        {(intent) => (
          <Confirm
            intent={intent()}
            valid={valid(intent())}
            reason={reason()}
            edit={edit}
            close={() => {
              open(undefined)
              edit("")
            }}
            submit={() => confirm(intent())}
          />
        )}
      </Show>
    </>
  )
}
function IconRight() {
  return <span aria-hidden="true">→</span>
}
// The first unmet prerequisite is the current step, not necessarily running.
// Publication and deployment only advance on verified observations.
function ReleaseProgress(p: { packet: Packet }) {
  const steps = createMemo(() => {
    const v = p.packet
    const stages = [
      { name: "Approval", text: display(v.state), done: v.state === "approved" },
      {
        name: "Handoff",
        text: v.review.handoff === "dispatched" ? "Dispatched" : label(v.review.handoff),
        done: v.review.handoff === "dispatched",
        waiting: v.review.handoff === "waiting_for_review",
      },
      {
        name: "Publication",
        text: label(v.publication),
        done: v.publication === "verified",
        waiting: v.publication === "waiting",
      },
      {
        name: "Deployment",
        text: label(v.deployment),
        done: v.deployment === "verified",
        waiting: v.deployment === "waiting",
      },
    ]
    const current = stages.findIndex((s) => !s.done)
    const interrupted =
      ["rejected", "expired", "superseded", "blocked"].includes(v.state) ||
      v.operations.some((o) => o.state === "rolled_back" || o.state === "conflict")
    return stages.map((s, i) => ({
      ...s,
      current: i === current,
      phase: s.done ? "done" : i !== current ? "next" : interrupted ? "blocked" : "current",
    }))
  })
  return (
    <div class="milestones" role="list" aria-label="Release progress">
      <For each={steps()} keyed={(s) => s.name}>
        {(step, index) => (
          <div role="listitem" aria-current={step().current ? "step" : undefined} data-phase={step().phase}>
            <span class="step-marker" aria-hidden="true">
              {step().done ? "✓" : step().phase === "blocked" ? "!" : index() + 1}
            </span>
            {step().name}
            <Show when={step().phase !== "next" || !step().waiting}>
              <b>{step().text}</b>
            </Show>
          </div>
        )}
      </For>
    </div>
  )
}

function Rollout(p: { packet: Packet; enabled: boolean; choose: (choice: Choice) => void }) {
  const v = () => p.packet
  const planned = (o: Operation) =>
    o.state === "waiting" && !o.observed && !o.receipt && !o.allowedActions.length
  return (
    <>
      <ReleaseProgress packet={v()} />
      <For each={["Deployment at target", "Publication"]}>
        {(name, i) => {
          const operations = createMemo(() =>
            v().operations.filter((o) => (o.kind === "component") === (i() === 0)),
          )
          const allPlanned = () => operations().length > 0 && operations().every(planned)
          return (
            <>
              <h3>
                {name}
                <Show when={allPlanned()}>
                  {" "}
                  <small>· Waiting</small>
                </Show>
              </h3>
              <Show when={i() === 1}>
                <p>{v().binding.registry}</p>
              </Show>
              <div class="observations">
                <For each={operations()} keyed={(o) => o.id}>
                  {(o) => (
                    <Show
                      when={planned(o())}
                      fallback={
                        <article>
                          <div class="title">
                            <b>{o().name}</b>
                            <Badge state={o().state} />
                          </div>
                          <div class="observed">
                            <span>
                              Requested<code>{o().subject}</code>
                            </span>
                            <span>
                              Observed<code>{o().observed ?? "—"}</code>
                            </span>
                            <span>
                              Receipt<code>{o().receipt ?? "—"}</code>
                            </span>
                          </div>
                          <Show when={o().allowedActions.includes("reconcile")}>
                            <button
                              class="button primary"
                              disabled={!p.enabled}
                              onClick={() => p.choose({ action: "observe", op: o() })}
                            >
                              Reconcile {o().name}
                            </button>
                          </Show>
                        </article>
                      }
                    >
                      <article class="planned-operation">
                        <b>{o().name}</b>
                        <code>
                          <span class="sr">Requested </span>
                          {o().subject}
                        </code>
                        <Show when={!allPlanned()}>
                          <span>Waiting</span>
                        </Show>
                      </article>
                    </Show>
                  )}
                </For>
              </div>
              <Show when={i() === 0 && v().targetClaim !== "waiting"}>
                <p>Target reservation: {v().targetClaim}</p>
              </Show>
            </>
          )
        }}
      </For>
    </>
  )
}
function Confirm(p: {
  intent: Pending
  reason: string
  edit: (v: string) => void
  valid: boolean
  close: () => void
  submit: () => void
}) {
  const { packet: v, choice: c } = untrack(() => p.intent)
  const action =
    c.action === "observe"
      ? `Check ${c.op.name}`
      : c.action === "withdraw"
        ? "Confirm withdrawal"
        : c.action === "reject"
          ? "Confirm rejection"
          : "Confirm approval"
  let dialog!: HTMLDialogElement
  onSettled(() => {
    dialog.showModal()
    return () => dialog.close()
  })
  return (
    <dialog
      class="confirm"
      aria-label={action}
      ref={(el) => {
        dialog = el
      }}
      onClose={p.close}
    >
      <h2>{action}</h2>
      <p>
        {v.name} · {v.releaseId} ·{" "}
        <code>
          {c.action === "observe" && c.op.kind !== "component" ? v.binding.registry : v.binding.target}
        </code>
      </p>
      {c.action === "observe" ? (
        <>
          <p>
            Read the current state of {c.op.name} and compare it with <code>{c.op.subject}</code>. No copy or
            deployment will be repeated.
          </p>
          <p>
            Operation {c.op.id} · revision {c.op.revision}
          </p>
        </>
      ) : (
        <>
          <p>
            As {label(v.viewer)}, you {c.action === "withdraw" ? "withdraw your vote for" : `${c.action} for`}{" "}
            {label(c.slot)}. This decision covers the complete rollout in order:
          </p>
          <ol>
            <For each={v.binding.components}>
              {(j) => (
                <li>
                  {j.name} ·{" "}
                  <code>
                    {j.current} → {j.proposed}
                  </code>
                </li>
              )}
            </For>
          </ol>
          <p>
            Publish <code>{v.binding.publicationSubject}</code> to <code>{v.binding.registry}</code> before
            rollout.
          </p>
          <p>
            Binding {v.binding.id} · {v.binding.expectedGeneration} · {v.binding.config} · {v.binding.policy}{" "}
            · decision {v.review.revision}
          </p>
          <p>
            {c.action === "approve"
              ? "Approval allows a separate handoff after final checks."
              : c.action === "withdraw"
                ? "The slot will reopen. Dispatch must wait."
                : "This stops the requested rollout."}
          </p>
          <Show when={c.action === "reject"}>
            <label>
              Reason for rejection
              <input
                required
                maxlength={400}
                value={p.reason}
                onInput={(e) => p.edit(e.currentTarget.value)}
              />
            </label>
          </Show>
        </>
      )}
      <Show when={!p.valid && (c.action !== "reject" || p.reason.trim())}>
        <p role="status">Decision changed or data is stale. Close and review again.</p>
      </Show>
      <div class="controls">
        <button class="button" onClick={() => dialog.close()}>
          Go back
        </button>
        <button class="button primary" disabled={!p.valid} onClick={p.submit}>
          {action}
        </button>
      </div>
    </dialog>
  )
}
