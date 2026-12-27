import { createSignal, createMemo, createContext, For, Show, useContext } from "solid-js"
import type { JSX } from "@solidjs/web"
import { useLocation } from "@solidjs/router"
import { Workspace, clock } from "./workspace"
import { ChangeResult, useResource, useReview, type Review } from "./resource-page"
import type { AdminKind, AdminAction, AdminData, AdminView } from "./admin"
import { Badge, Icon, label, Unavailable } from "./ui"
import "./admin.css"

type Props<K extends AdminKind> = { v: AdminData<K>; controls: Review; section?: string; id?: string }
function Change(p: { controls: Review; action: AdminAction; label: string; disabled?: boolean }) {
  return (
    <button
      class="button"
      disabled={p.disabled || !p.controls.ready()}
      onClick={() => p.controls.review(p.action)}
    >
      {p.label}
    </button>
  )
}
function Nav(p: { links: [string, string][]; name: string }) {
  const location = useLocation()
  const active = createMemo(
    () =>
      p.links
        .filter(([s]) => location.pathname === s || location.pathname.startsWith(`${s}/`))
        .sort(([a], [b]) => b.length - a.length)[0]?.[0] ?? p.links[0]?.[0],
  )
  return (
    <nav class="admin-links" aria-label={p.name}>
      <For each={p.links} keyed={(item) => item[0]}>
        {(item) => (
          <a data-section={active() === item()[0] ? "current" : undefined} href={item()[0]}>
            {item()[1]}
          </a>
        )}
      </For>
    </nav>
  )
}
function choices(v: AdminView, section?: string, id?: string) {
  switch (v.kind) {
    case "account":
      return section === "sessions" || section === "notifications"
    case "administration":
      return !section || section === "backups" || section === "audit"
    case "credentials":
      return !id || v.binding === id
    case "environments":
      return !section || section === "qa" || v.workloads.some((w) => w.id === section)
    case "access":
      return (
        !section ||
        (section === "people" && (!id || v.people.some((p) => p.id === id))) ||
        (section === "teams" && (!id || v.teams.some((t) => t.id === id))) ||
        (section === "services" && (!id || v.service.id === id))
      )
  }
}
export function AdminPage(p: { kind: AdminKind; section?: string; org?: string; id?: string }) {
  return (
    <Show keyed when={JSON.stringify([p.kind, p.section, p.org, p.id])}>
      {(_key) => <AdminContent {...p} />}
    </Show>
  )
}
function AdminContent(p: { kind: AdminKind; section?: string; org?: string; id?: string }) {
  const view = useResource(p.kind)
  const controls = useReview(view.live)
  const data = () => view.data()
  const selected = createMemo(() => {
    const v = data()
    if (!v || (p.org && (!("orgId" in v) || v.orgId !== p.org)) || !choices(v, p.section, p.id)) return
    return v
  })
  return (
    <Show when={selected()} fallback={<Unavailable status={data() ? "Unavailable" : view.empty()} />}>
      {(v) => (
        <section class="page resources admin">
          <h1>{v().kind === "account" ? "My account" : "Administration"}</h1>
          <Show when={v().kind === "account"} fallback={<AdminNav data={v()} />}>
            <Nav
              name="My account"
              links={[
                ["/account/sessions", "My sessions"],
                ["/account/notifications", "Notifications"],
              ]}
            />
          </Show>
          <ChangeResult controls={controls} />
          <Show when={v().kind === "account"}>
            <Account v={v() as AdminData<"account">} section={p.section} controls={controls} />
          </Show>
          <Show when={v().kind === "administration"}>
            <Installation v={v() as AdminData<"administration">} section={p.section} controls={controls} />
          </Show>
          <Show when={v().kind === "access"}>
            <Access v={v() as AdminData<"access">} id={p.id} section={p.section} controls={controls} />
          </Show>
          <Show when={v().kind === "environments"}>
            <Environment v={v() as AdminData<"environments">} section={p.section} controls={controls} />
          </Show>
          <Show when={v().kind === "credentials"}>
            <Credentials v={v() as AdminData<"credentials">} controls={controls} />
          </Show>
        </section>
      )}
    </Show>
  )
}
function AdminNav(p: { data: AdminView }) {
  const w = useContext(Workspace)
  const links = createMemo(() => {
    const v = p.data
    const list: [string, string][] = []
    if (!("orgId" in v)) return list
    const has = (k: AdminKind) => w.viewer.resources?.includes(k)
    if (has("administration")) list.push(["/administration", "Installation"])
    const base = `/orgs/${v.orgId}`
    if (has("access")) list.push([`${base}/access`, "People and access"])
    if (has("environments")) list.push([`${base}/environments`, "Environments"])
    if (has("credentials")) list.push([`${base}/credentials`, "Credentials"])
    if (has("administration"))
      list.push(["/administration/backups", "Backups"], ["/administration/audit", "Audit"])
    return list
  })
  return <Nav name="Administration" links={links()} />
}
function Account(p: Props<"account">) {
  const w = useContext(Workspace)
  const titles = () => w.viewer.organizations.map((o) => o.name).join(" · ")
  const [failed, fail] = createSignal(false)
  return (
    <div class="resource-grid">
      <div>
        <Show
          when={p.section === "sessions"}
          fallback={
            <>
              <h2>Notifications · {p.v.notifications.filter((n) => !n.read).length} unread</h2>
              <For each={w.deliveryIndex()?.filter((i) => i.canReview || i.needsRecovery)}>
                {(i) => (
                  <p>
                    <a
                      href={`/orgs/${i.orgId}/${i.canReview ? `approvals/${i.approvalId}` : `releases/${i.releaseId}`}`}
                    >
                      {i.canReview ? "Review requested" : "Observation needed"} · {i.name}
                    </a>
                  </p>
                )}
              </For>
              <For each={p.v.notifications} keyed={(n) => n.id} fallback={<p>No recorded deliveries.</p>}>
                {(n) => (
                  <article class="panel">
                    <div class="title">
                      <h3>{n().title}</h3>
                      <Badge state={n().status} />
                    </div>
                    <p>
                      {n().route} · {n().attempts} delivery {n().attempts === 1 ? "attempt" : "attempts"} ·{" "}
                      {n().read ? "Read" : "Unread"} · {n().id}
                    </p>
                    <p>{n().reason}</p>
                    <div class="fields">
                      <Show when={n().link}>
                        {(s) => (
                          <a class="button" href={`/orgs/${s().orgId}/runs/${s().runId}`}>
                            View run
                          </a>
                        )}
                      </Show>
                      <Show when={!n().read}>
                        <Change
                          label="Mark as read"
                          controls={p.controls}
                          action={{ operation: "markRead", target: n().id }}
                        />
                      </Show>
                      <Show when={n().canRetry}>
                        <Change
                          label="Retry delivery"
                          controls={p.controls}
                          action={{ operation: "retryNotification", target: n().id }}
                        />
                      </Show>
                    </div>
                  </article>
                )}
              </For>
            </>
          }
        >
          <h2>
            {p.v.name} · Active sessions: {p.v.sessions.filter((s) => s.state === "active").length}
          </h2>
          <For each={p.v.sessions} keyed={(s) => s.id}>
            {(s) => (
              <article class="panel">
                <div class="title">
                  <h3>{s().client}</h3>
                  <Badge state={s().current ? "current" : s().state} />
                </div>
                <p>
                  {s().method} · {s().id} · {s().scope}
                </p>
                <p>
                  Last used {s().last} · Idle deadline {s().idle} · Absolute deadline {s().absolute}
                </p>
                <Show
                  when={s().current}
                  fallback={
                    <Show when={s().state === "active"}>
                      <Change
                        label="Revoke CLI session"
                        controls={p.controls}
                        action={{ operation: "revokeSession", target: s().id }}
                      />
                    </Show>
                  }
                >
                  <button class="button" onClick={() => void w.signOut().catch(() => fail(true))}>
                    Sign out
                  </button>
                  <Show when={failed()}>
                    <p role="alert">Sign-out unconfirmed. Verify this session before leaving.</p>
                  </Show>
                </Show>
              </article>
            )}
          </For>
        </Show>
      </div>
      <div class="side-facts">
        <h2>Account scope</h2>
        <p>
          {titles() || "No organizations"} · {p.v.viewer}
        </p>
        <Show
          when={p.section === "sessions"}
          fallback={
            <p>
              Delivery failures do not change a run. Retries recheck the recipient’s access and the original
              event. Unknown delivery requires inspection.
            </p>
          }
        >
          <p>Each session has an idle and an absolute deadline. Live updates cannot extend a session.</p>
          <p>Ending a session leaves independently authorized runs and prior decisions in history.</p>
        </Show>
      </div>
    </div>
  )
}
function Events(p: { items: AdminData<"administration">["events"] }) {
  const [query, filter] = createSignal("")
  const results = createMemo(() =>
    p.items.filter((e) => Object.values(e).join(" ").toLowerCase().includes(query().trim().toLowerCase())),
  )
  return (
    <>
      <div class="fields">
        <label>
          Search events
          <input
            type="search"
            maxlength={150}
            placeholder="Actor, action or receipt"
            value={query()}
            onInput={(e) => filter(e.currentTarget.value)}
          />
        </label>
        <span>
          {results().length} {results().length === 1 ? "event" : "events"}
        </span>
      </div>
      <For each={results()} keyed={(e) => e.id} fallback={<p>No matching events.</p>}>
        {(e) => (
          <article class="admin-row">
            <div>
              <code>{clock(e().at)} UTC</code>
              <small>{e().correlation}</small>
            </div>
            <div>
              <strong>
                {e().action} · {e().subject}
              </strong>
              <p>{e().outcome}</p>
              <small>
                {[e().actor, e().client, e().workload, e().executor].filter(Boolean).join(" → ")}
              </small>
            </div>
          </article>
        )}
      </For>
    </>
  )
}
export const HostLinks = createContext<(kind: "setup" | "recovery") => JSX.Element>()
function Installation(p: Props<"administration">) {
  const links = useContext(HostLinks)
  const w = useContext(Workspace),
    b = () => p.v.backup
  return (
    <>
      <Show when={!p.section}>
        <div class="resource-grid">
          <div>
            <h2>Installation · {w.viewer.installationId}</h2>
            <p>
              {p.v.name} · Installation operator · Generation {p.v.generation}
            </p>
            <div class="panel">
              <div class="title">
                <h3>Controller and workers</h3>
                <Badge state={w.server()?.health ?? "unavailable"} />
              </div>
              <p>
                {w.server()
                  ? `${w.server()!.workersOnline} of ${w.server()!.workersEnrolled} workers online`
                  : "Worker status unavailable"}
              </p>
              <div class="fields">
                <a href="/server/workers">Inspect workers</a>
                <a href="/server/health">Server health</a>
                <a href="/administration/backups">Backup · {b().snapshot}</a>
              </div>
            </div>
            <h2>Project administration</h2>
            <p>Project permissions are granted separately. Select an area to inspect the current scope.</p>
            <div class="admin-cards">
              <a href={`/orgs/${p.v.orgId}/access`}>
                <Icon name="user" />
                <strong>People and access</strong>
                <small>Trace grants, teams and services</small>
              </a>
              <a href={`/orgs/${p.v.orgId}/environments`}>
                <Icon name="branch" />
                <strong>Environments</strong>
                <small>Compare branch and protected workloads</small>
              </a>
              <a href={`/orgs/${p.v.orgId}/credentials`}>
                <Icon name="approval" />
                <strong>Credentials</strong>
                <small>Inspect bindings and remaining exposure</small>
              </a>
              <a href="/repositories">
                <Icon name="folder" />
                <strong>Repositories</strong>
                <small>Manage checks and discovery</small>
              </a>
            </div>
          </div>
          {links?.("setup")}
        </div>
      </Show>
      <Show when={p.section === "backups"}>
        <div class="resource-grid">
          <div>
            <h2>Latest backup</h2>
            <div class="panel">
              <Badge state={b().inventory} />
              <p>
                Snapshot {b().snapshot} · Completed {b().completed} · Generation {p.v.generation}
              </p>
              <strong>
                {b().inventory === "verified"
                  ? "Database and required objects verified"
                  : "Inventory incomplete · Recovery point unverified"}
              </strong>
              <p>Last isolated restore drill: {b().lastDrill}</p>
            </div>
            <div class="callout">
              Changes after {b().snapshot} are outside this copy. Reconcile later grants, revocations,
              assignments and provider writes separately.
            </div>
          </div>
          <div class="side-facts">
            <h2>Host recovery</h2>
            <p>Only a host operator can restore. Missing state stops startup.</p>
            <details>
              <summary>Recovery checklist</summary>
              <ol>
                <li>Fence the old controller and workers.</li>
                <li>Restore into empty paths. Verify keys and inventory.</li>
                <li>Establish a fresh generation and invalidate previous authority.</li>
                <li>Refresh access and inspect uncovered history.</li>
                <li>Reopen verified scopes independently.</li>
              </ol>
            </details>
            {links?.("recovery")}
          </div>
        </div>
      </Show>
      <Show when={p.section === "audit"}>
        <h2>Administration audit</h2>
        <p>Recent access, notification and transfer events · Actor → client → workload → executor.</p>
        <Show when={p.v.interval === "incomplete"}>
          <div class="callout bad">
            Incomplete interval · {p.v.gap}. Missing records cannot establish that no change occurred.
          </div>
        </Show>
        <Events items={p.v.events} />
      </Show>
    </>
  )
}
type Scope = AdminData<"access">["people"][number]["scopes"][number]
function Decisions(p: { items: Scope["decisions"] }) {
  return (
    <For each={p.items} keyed={(r) => r.action}>
      {(r) => (
        <div class="admin-row">
          <strong>{r().action}</strong>
          <div>
            <Badge state={r().result} />
            <p>{r().reason}</p>
          </div>
        </div>
      )}
    </For>
  )
}
function Access(p: Props<"access">) {
  const base = () => `/orgs/${p.v.orgId}/access`
  const [query, filter] = createSignal("")
  const [resource, set] = createSignal("")
  const d = () => p.v.delegation,
    s = () => p.v.service,
    r = () => p.v.review
  const person = () =>
    p.v.people.find((u) => u.id === p.id) ?? p.v.people.find((u) => u.id === d().subject) ?? p.v.people[0]!
  const scope = () =>
    person().scopes.find((v) => v.id === resource()) ??
    person().scopes.find((v) => v.id === d().scopeId && person().id === d().subject) ??
    person().scopes[0]!
  const team = () => p.v.teams.find((t) => t.id === p.id) ?? p.v.teams[0]
  return (
    <>
      <div class="title">
        <h2>People and access</h2>
        <Badge state={p.v.directory} />
      </div>
      <p>
        Acting administrator: {p.v.administrator} · Policy revision {p.v.revision} · Directory verified{" "}
        {clock(p.v.verifiedAt)} UTC
      </p>
      <Show when={p.v.directory === "stale"}>
        <div class="callout bad">
          Historical roster · Directory verification expired. Membership-dependent decisions are paused
          while activity remains available.
        </div>
      </Show>
      <Nav
        name="Access views"
        links={[
          [base(), "People"],
          [`${base()}/teams`, "Teams"],
          [`${base()}/services`, "Services"],
        ]}
      />
      <Show when={!p.section || p.section === "people"}>
        <div class="admin-columns">
          <div>
            <label class="find-artifact">
              Search people
              <input
                type="search"
                maxlength={100}
                value={query()}
                onInput={(e) => filter(e.currentTarget.value)}
              />
            </label>
            <div class="people-list">
              <For
                each={p.v.people.filter((u) => u.name.toLowerCase().includes(query().toLowerCase()))}
                keyed={(u) => u.id}
                fallback={<p>No matching people</p>}
              >
                {(u) => (
                  <a
                    href={`${base()}/people/${u().id}`}
                    data-selected={person().id === u().id ? "yes" : "no"}
                    onClick={() => set("")}
                  >
                    {u().name}
                  </a>
                )}
              </For>
            </div>
          </div>
          <div>
            <div class="title">
              <h3>Effective access · {person().name}</h3>
              <Show when={person().suspended}>
                <Badge state="suspended" />
              </Show>
            </div>
            <div class="fields">
              <label>
                Resource
                <select
                  aria-label="Resource"
                  value={scope().id}
                  onChange={(e) => set(e.currentTarget.value)}
                >
                  <For each={person().scopes} keyed={(s) => s.id}>
                    {(s) => <option value={s().id}>{s().name}</option>}
                  </For>
                </select>
              </label>
            </div>
            <p>
              Teams:{" "}
              <For
                each={p.v.teams.filter((t) => t.members.includes(person().id))}
                keyed={(t) => t.id}
                fallback={"None"}
              >
                {(t) => (
                  <a class="inline-team" href={`${base()}/teams/${t().id}`}>
                    {t().name}
                  </a>
                )}
              </For>
            </p>
            <For each={person().direct}>{(g) => <p>{g}</p>}</For>
            <Show when={scope().id === r().scopeId}>
              <div class="callout">
                <a href={`/orgs/${p.v.orgId}/approvals/${r().id}`}>Review {r().id}</a> · Revision{" "}
                {r().revision} · {label(r().state)}
                <p>
                  {r()
                    .slots.map((s) => `${s.name}: ${label(s.reviewer ?? "open")}`)
                    .join(" · ")}
                  . {r().rule}
                </p>
              </div>
            </Show>
            <Show when={person().id === d().subject && scope().id === d().scopeId}>
              <div class="panel">
                <strong>Log access · {d().grant}</strong>
                <p>
                  Delegation {d().id} · {d().state} · Ends {clock(d().expires)} UTC · One pipeline only
                </p>
                <details>
                  <summary>Compare {d().teamName} membership</summary>
                  <p>{d().comparison}</p>
                </details>
                <Show when={d().change !== "none"}>
                  <Change
                    controls={p.controls}
                    label={d().change === "add" ? "Preview log grant" : "Preview log removal"}
                    action={{
                      orgId: p.v.orgId,
                      operation: d().change === "add" ? "grantLogs" : "removeLogs",
                      target: d().target,
                      subject: d().subject,
                      delegation: d().id,
                    }}
                  />
                </Show>
              </div>
            </Show>
            <Decisions items={scope().decisions} />
          </div>
        </div>
      </Show>
      <Show when={p.section === "teams"}>
        <div class="admin-columns">
          <div class="people-list">
            <For each={p.v.teams}>
              {(t) => (
                <a data-selected={t.id === team()?.id ? "yes" : "no"} href={`${base()}/teams/${t.id}`}>
                  {t.name}
                </a>
              )}
            </For>
          </div>
          <Show when={team()}>
            {(t) => (
              <div>
                <h3>{t().name}</h3>
                <p>
                  {t().source} managed ·{" "}
                  {t().source === "Directory"
                    ? "Membership changes require upstream review."
                    : "Local membership policy applies."}
                </p>
                <For each={t().roles}>{(role) => <p>{role}</p>}</For>
                <h3>Members</h3>
                <div class="fields">
                  <For each={t().members}>
                    {(id) => (
                      <a class="button" href={`${base()}/people/${id}`}>
                        {label(id)}
                      </a>
                    )}
                  </For>
                </div>
                <p>Team membership alone cannot establish eligibility for a specific approval.</p>
              </div>
            )}
          </Show>
        </div>
      </Show>
      <Show when={p.section === "services"}>
        <article class="panel">
          <div class="title">
            <h3>{s().name}</h3>
            <Badge state={s().state} />
          </div>
          <p>
            {s().purpose} · {s().id}
          </p>
          <p>
            {s().action} · {s().resource} only
          </p>
          <p>
            Owner:{" "}
            <Show when={s().owner} fallback="Missing · requests suspended">
              {(id) => <a href={`${base()}/teams/${id()}`}>{label(id())}</a>}
            </Show>
          </p>
          <p>No outstanding provider credentials or in-flight operations.</p>
          <Show
            when={s().state !== "revoked"}
            fallback={<strong>New requests denied. Sessions closed.</strong>}
          >
            <Change
              controls={p.controls}
              label="Revoke service"
              action={{ operation: "revokeService", orgId: p.v.orgId, target: s().id }}
            />
          </Show>
        </article>
      </Show>
    </>
  )
}
function Environment(p: Props<"environments">) {
  const base = () => `/orgs/${p.v.orgId}`,
    t = () => p.v.transfer
  const w = () => p.v.workloads.find((i) => i.id === p.section) ?? p.v.workloads[0]!
  return (
    <>
      <h2>Environments · {p.v.project}</h2>
      <Nav
        name="Environment views"
        links={[
          ...p.v.workloads.map((i): [string, string] => [
            `${base()}/environments/${i.id}`,
            `#${i.number} · ${i.source}`,
          ]),
          [`${base()}/environments/qa`, "Artifact import"],
        ]}
      />
      <Show
        when={p.section !== "qa"}
        fallback={
          <>
            <div class="resource-grid">
              <div>
                <h3>Destination-initiated import · {t().id}</h3>
                <div class="callout">
                  <strong>
                    {t().source} → {t().destination}
                  </strong>
                  <p>
                    Export: {t().exported ? "allowed" : "revoked"} · Import:{" "}
                    {t().imported ? "allowed" : "denied"}
                  </p>
                  <a href={`${base()}/artifacts/${t().receipt}`}>{t().receipt}</a> ·{" "}
                  <code>{t().digest}</code>
                </div>
                <div class="title">
                  <h3>Copy result</h3>
                  <Badge state={t().state === "none" ? "pending" : t().state} />
                </div>
                <p>
                  {t().writes} {t().writes === 1 ? "write" : "writes"} · {t().deployments} deployments
                </p>
                <Show when={t().state === "unknown"}>
                  <p>
                    Reply lost. Inspect the exact destination through {t().observer}. Never repeat the
                    write.
                  </p>
                  <Change
                    label="Observe destination"
                    controls={p.controls}
                    disabled={!t().canObserve}
                    action={{
                      operation: "observeCopy",
                      target: t().id,
                      orgId: p.v.orgId,
                      receipt: t().receipt,
                    }}
                  />
                </Show>
                <Show when={t().observed}>
                  {(digest) => (
                    <p>
                      Observed digest matches the request · <code>{digest()}</code>
                    </p>
                  )}
                </Show>
              </div>
              <div class="side-facts">
                <h3>Separate import operation</h3>
                <p>
                  The destination requests an accepted receipt. Revocation stops further use. Existing
                  writes need independent verification.
                </p>
                <a href={`${base()}/credentials`}>Inspect credential binding</a>
              </div>
            </div>
          </>
        }
      >
        <div class="resource-grid">
          <div>
            <div class="title">
              <h3>Production admission</h3>
              <Badge state={w().admitted ? "admitted" : "denied"} />
            </div>
            <p>
              Operator view ·{" "}
              <a href={`${base()}/runs/${w().runId}`}>
                {p.v.project} #{w().number}
              </a>{" "}
              · {w().source} · {w().definition} · {p.v.policy}
            </p>
            <Decisions items={w().operations} />
          </div>
          <div class="side-facts">
            <h3>Workload response</h3>
            <div class="callout">{w().message}</div>
            <h3>Accepted inputs</h3>
            <div class="fields">
              <For each={w().receipts} fallback="Awaiting validation">
                {(id) => <a href={`${base()}/artifacts/${id}`}>{id}</a>}
              </For>
            </div>
            <p>
              Build commands never receive protected grants. Reviewers approve the exact inputs; a separate
              workload performs the rollout.
            </p>
          </div>
        </div>
      </Show>
    </>
  )
}
function Credentials(p: Props<"credentials">) {
  const v = () => p.v
  const pending = (end: string) => Date.parse(end) > Date.parse(v().asOf)
  const act = (operation: "rotateBinding" | "revokeBinding"): AdminAction => ({
    operation,
    orgId: v().orgId,
    target: v().binding,
    revision: v().revision,
  })
  return (
    <>
      <div class="title">
        <h2>Credentials · {v().binding}</h2>
        <Badge state={v().revokedAt ? "revoked" : v().authority === "stale" ? "stale" : v().provider} />
      </div>
      <p>
        Restricted metadata · Revision {v().revision} · As of {clock(v().asOf)} UTC
      </p>
      <div class="resource-grid">
        <div>
          <div class="panel">
            <h3>{v().recipient}</h3>
            <p>
              Owner: {v().owner} · Recovery: {v().contact}
            </p>
            <p>
              Copy to {v().destination} only ·{" "}
              <a href={`/orgs/${v().orgId}/environments/qa`}>Operation {v().operation}</a>
            </p>
            <strong>
              {v().revokedAt
                ? `Danube use stopped at ${clock(v().revokedAt!)} UTC`
                : `Current version · ${v().version}`}
            </strong>
            <p>
              Authority: {v().authority} · Provider: {v().provider}. Changes to principal, scope or target
              require independent policy review.
            </p>
            <div class="fields">
              <Show when={v().canRotate}>
                <Change label="Preview rotation" controls={p.controls} action={act("rotateBinding")} />
              </Show>
              <Show when={v().canRevoke}>
                <Change label="Preview revocation" controls={p.controls} action={act("revokeBinding")} />
              </Show>
            </div>
          </div>
          <h3>External exposure</h3>
          <Show when={v().issued} fallback={<p>No grants issued.</p>}>
            {(i) => (
              <>
                <p>
                  Issued {i().version} at {clock(i().at)} UTC · rotation preserves the version used.
                </p>
                <For
                  each={
                    [
                      ["Provider session", i().sessionUntil],
                      ["Registry grant", i().registryUntil],
                    ] as const
                  }
                  keyed={(row) => row[0]}
                >
                  {(row) => (
                    <div class="admin-row">
                      <strong>{row()[0]}</strong>
                      <div>
                        {clock(row()[1])} UTC · {pending(row()[1]) ? "Cleanup pending" : "Expired"}
                      </div>
                    </div>
                  )}
                </For>
              </>
            )}
          </Show>
        </div>
        <div class="side-facts">
          <h3>Copy result</h3>
          <p>
            {v().write === "none"
              ? "No write sent"
              : v().write === "unknown"
                ? "Unknown · observation required"
                : "Verified · exact digest observed"}
          </p>
          <a href={`/orgs/${v().orgId}/environments/qa`}>Inspect artifact import</a>
          <p>
            Provider expiry cannot establish whether a copy succeeded. The observer uses independent
            authority.
          </p>
        </div>
      </div>
      <h2>Binding activity</h2>
      <Events items={v().events} />
    </>
  )
}
