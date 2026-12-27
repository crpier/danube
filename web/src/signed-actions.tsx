import { createMemo, createSignal, onSettled, Show } from "solid-js"
import { parseJSON } from "./json-input"
import { z } from "zod"
import type { Source } from "./feed"
import type { Session } from "./contracts"
import { digest, linkedCheck, token, subject, validator, type SignedCheck } from "./validation-values"

const org = z.strictObject({ name: token })
const login = z
  .strictObject({
    person: token,
    check: subject.optional(),
    organization: org,
    diagnostic: z
      .strictObject({ job: token.max(32), access: z.enum(["inspection", "detailed_inspection", "status"]) })
      .optional(),
    installation: z.strictObject({ id: digest }),
    browser: z.string(),
    directory: z.literal("registrations").optional(),
    follow: z.array(validator).min(1).max(50).optional(),
    invited_retry: z.literal(true).optional(),
    inspect_latest: z.literal(true).optional(),
  })
  .refine(
    (v) =>
      v.browser === location.origin &&
      (!v.inspect_latest || !!v.follow) &&
      (!v.invited_retry || v.diagnostic?.access === "inspection") &&
      (!v.follow ||
        (v.directory &&
          new Set(v.follow.map((x) => x.registration)).size === v.follow.length &&
          JSON.stringify(v).length <= (v.follow.length > 4 ? 7168 : 1536))) &&
      (v.directory ? !v.check && !v.diagnostic : !!v.check),
  )
const expiry = z.iso.datetime().refine((v) => Date.parse(v) > Date.now())
const challenge = z.strictObject({
  login,
  port: z.int().positive().max(65535),
  challenge: digest,
  expires: expiry,
})
const signature = z
  .string()
  .max(1024)
  .regex(/^-----BEGIN SSH SIGNATURE-----\n[A-Za-z0-9+/=\n]+-----END SSH SIGNATURE-----\n$/)
const claim = z.strictObject({ challenge: digest, signature })
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected request")
}
export function save(name: string, value: unknown) {
  const link = document.createElement("a")
  link.href = URL.createObjectURL(new Blob([JSON.stringify(value)], { type: "application/json" }))
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
function Upload(p: { label: string; accept: (value: unknown) => Promise<void> }) {
  const [busy, setBusy] = createSignal(false),
    [error, setError] = createSignal(false)
  return (
    <div>
      <label>
        {p.label}{" "}
        <input
          type="file"
          accept="application/json,.json"
          disabled={busy()}
          onChange={async (e) => {
            const file = e.currentTarget.files?.[0]
            e.currentTarget.value = ""
            if (!file) return
            setBusy(true)
            setError(false)
            try {
              requireMatch(file.size <= 12288)
              await p.accept(parseJSON(await file.text()))
            } catch {
              setError(true)
            } finally {
              setBusy(false)
            }
          }}
        />
      </label>
      <Show when={error()}>
        <p role="alert">File rejected or expired. Check the selection and try again.</p>
      </Show>
    </div>
  )
}
type Props = { source: Source; signal: AbortSignal }
type Selection = z.output<typeof login>
const blank = {
  person: "",
  organization: "",
  installation: "",
  registration: "",
  activation: "",
  commit: "",
  job: "",
  access: "verdict",
  follow: [] as z.output<typeof validator>[],
}
type Draft = typeof blank
function draftOf(s: Selection): Draft {
  return {
    ...blank,
    person: s.person,
    organization: s.organization.name,
    installation: s.installation.id,
    ...s.check,
    job: s.diagnostic?.job ?? "",
    follow: s.follow ?? [],
    access: s.follow
      ? s.inspect_latest
        ? "branch_jobs"
        : "branches"
      : s.invited_retry
        ? "inspect_retry"
        : s.directory
          ? "directory"
          : (s.diagnostic?.access ?? "verdict"),
  }
}
function selectionOf(d: Draft) {
  const base = {
    person: d.person,
    organization: { name: d.organization },
    installation: { id: d.installation },
    browser: location.origin,
  }
  const check = { registration: d.registration, activation: d.activation, commit: d.commit }
  return login.safeParse(
    d.access === "branches" || d.access === "branch_jobs"
      ? {
          ...base,
          directory: "registrations",
          follow: d.follow,
          ...(d.access === "branch_jobs" ? { inspect_latest: true } : {}),
        }
      : d.access === "inspect_retry"
        ? { ...base, check, diagnostic: { job: d.job, access: "inspection" }, invited_retry: true }
        : d.access === "directory"
          ? { ...base, directory: "registrations" }
          : {
              ...base,
              check,
              ...(d.access === "verdict" ? {} : { diagnostic: { job: d.job, access: d.access } }),
            },
  )
}
function Countdown(p: { expires: string }) {
  const remaining = () => Math.max(0, Math.ceil((Date.parse(p.expires) - Date.now()) / 1000))
  const [seconds, setSeconds] = createSignal(remaining())
  onSettled(() => {
    const timer = setInterval(() => setSeconds(remaining()), 500)
    return () => clearInterval(timer)
  })
  return (
    <p role="timer">
      {seconds()
        ? `Challenge expires in ${seconds()}s`
        : "Challenge expired. Download a new challenge and sign it again."}
    </p>
  )
}
export function SignedLogin(p: Props & { reset: () => void }) {
  const linked = linkedCheck(location.hash)
  const [draft, setDraft] = createSignal({ ...blank, ...linked })
  const [packet, setPacket] = createSignal<z.output<typeof challenge>>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const selection = createMemo(() => selectionOf(draft()).data)
  function edit(next: Draft) {
    setError("")
    setPacket(undefined)
    setDraft(next)
  }
  const field = (key: Exclude<keyof Draft, "follow">, label: string) => (
    <label>
      {label}
      <input
        type="text"
        spellcheck={false}
        autocomplete="off"
        value={draft()[key]}
        maxlength={96}
        onInput={(e) => edit({ ...draft(), [key]: e.currentTarget.value.trim() })}
      />
    </label>
  )
  async function begin(download: boolean) {
    const expected = selection()
    if (busy() || !expected) return
    setBusy(true)
    setError("")
    setPacket(undefined)
    try {
      const value = challenge.parse(await p.source.signedLogin?.("challenge", expected, p.signal))
      requireMatch(!p.signal.aborted && selection() === expected && same(value.login, expected))
      setPacket(value)
      if (download) save("challenge.json", value)
    } catch {
      setError("Challenge unavailable. Check your installation and selection.")
    } finally {
      setBusy(false)
    }
  }
  async function finish(value: unknown) {
    const proof = claim.parse(value),
      current = challenge.parse(packet())
    requireMatch(!busy() && current.challenge === proof.challenge && same(current.login, selection()))
    setBusy(true)
    setError("")
    try {
      const result = z
        .object({ login, expires: expiry, scope: digest })
        .parse(await p.source.signedLogin?.("sign-in", proof, p.signal))
      requireMatch(same(result.login, current.login) && !p.signal.aborted)
      p.reset()
    } catch {
      setPacket(undefined)
      setError(
        "Sign-in was not confirmed. Retry session first. If still signed out, check your grant and download a new challenge.",
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <section class="signed-login">
      <Show when={linked}>
        <p>Check selected from a link. Verify the registration and commit before signing.</p>
      </Show>
      <details>
        <summary>First time here? Enroll a login key</summary>
        <p>
          Ask your operator to verify your member identity and grant access. Confirm the installation ID
          independently. Give them only your separate Ed25519 login public key, never either private key.
        </p>
        <p>
          Need a login key? On a trusted Linux development machine, replace /private with a new directory
          under your home. This development key has no passphrase. Share only <code>login.pub</code>.
        </p>
        <pre>{`umask 077\nmkdir -m 700 /private && ssh-keygen -t ed25519 -N '' -f /private/login`}</pre>
        <p>
          Save their invitation in a private directory. On your signing machine, replace the placeholders and
          run:
        </p>
        <pre>{`umask 077\ndanube login accept INSTALLATION PERSON /private/invitation.json --key /private/login > /private/acceptance.json`}</pre>
        <p>
          If the invitation includes <code>member_key</code>, review and authorize the acceptance with{" "}
          <code>danube login authorize</code> on your member signing device. Return the authorized file,
          otherwise the acceptance, to your operator for enrollment. Invitations last at most five minutes.
        </p>
      </details>
      <p>
        Load your operator’s welcome file or enter your public details. Keep private keys outside the browser.
      </p>
      <fieldset disabled={busy()}>
        <Upload
          label="Login selection"
          accept={async (value) => {
            edit(blank)
            edit(draftOf(login.parse(value)))
          }}
        />
        <label>
          Or paste welcome JSON
          <input
            type="text"
            autocomplete="off"
            spellcheck={false}
            placeholder="Public selection only, not a key or enrollment invitation"
            onInput={(e) => {
              e.currentTarget.value = ""
            }}
            onPaste={(e) => {
              e.preventDefault()
              edit(blank)
              try {
                const text = e.clipboardData?.getData("text") ?? ""
                requireMatch(text.length <= 12288)
                edit(draftOf(login.parse(parseJSON(text))))
              } catch {
                setError(
                  "Invalid selection. Check the workspace address and use your operator’s welcome JSON.",
                )
              }
            }}
          />
        </label>
        <div class="login-fields">
          {field("person", "Member ID")}
          {field("organization", "Organization")}
          {field("installation", "Installation ID")}
          <label>
            Access
            <select
              aria-label="Access"
              value={draft().access}
              onChange={(e) => edit({ ...draft(), access: e.currentTarget.value })}
            >
              <Show when={draft().follow.length}>
                <option value="branches">Directory and followed branches</option>
                <option value="branch_jobs">Followed branches + listed jobs</option>
              </Show>
              <option value="directory">Pipeline directory only</option>
              <option value="verdict">Commit verdict</option>
              <option value="inspect_retry">Job inspection + separately invited retry</option>
              <option value="inspection">Job report and logs</option>
              <option value="detailed_inspection">Detailed job inspection</option>
              <option value="status">Job status / invited retry</option>
            </select>
          </label>
          <Show
            when={
              draft().access !== "directory" &&
              draft().access !== "branches" &&
              draft().access !== "branch_jobs"
            }
          >
            {field("registration", "Registration")}
            {field("activation", "Activation digest")}
            {field("commit", "Full Git commit")}
            <Show when={draft().access !== "verdict"}>{field("job", "Job name")}</Show>
          </Show>
        </div>
        <Show when={!selection()}>
          <p>
            Fill all visible fields. Use lowercase IDs, 64 hex digits for installation and activation, and a
            full 40- or 64-digit commit.
          </p>
        </Show>
        <Show when={selection()}>
          {(s) => (
            <p>
              Review: {s().person} · {s().organization.name} · {s().check?.registration ?? "Directory"}{" "}
              {s().diagnostic?.job} {s().diagnostic?.access}
              <br />
              <code>{s().check?.commit}</code>
              <Show when={s().invited_retry}>
                {" "}
                · Retry requires a separate invitation and member signature.
              </Show>
              <Show when={s().inspect_latest}>
                {" "}
                · Listed jobs and permitted evidence for the latest run only. No retry.
              </Show>
              <Show when={s().follow}>
                {" "}
                · Latest results:{" "}
                {s()
                  .follow?.map((v) => v.registration)
                  .join(", ")}
              </Show>
            </p>
          )}
        </Show>
        <p>
          For file-free sign-in, start this command in a private terminal first. Replace the placeholders
          using independently verified values. Keep the terminal and clipboard private.
        </p>
        <pre>danube checks sign-browser ORIGIN INSTALLATION PERSON - --review --key /private/login</pre>
        <button class="button" disabled={!selection()} onClick={() => void begin(false)}>
          Show challenge
        </button>{" "}
        <button class="button" disabled={!selection()} onClick={() => void begin(true)}>
          Download challenge
        </button>{" "}
        <button class="button" disabled={!selection()} onClick={() => save("selection.json", selection())}>
          Save selection
        </button>
        <Show when={packet()}>
          {(v) => (
            <>
              <Countdown expires={v().expires} />
              <label>
                Challenge JSON
                <input readonly value={JSON.stringify(v())} onFocus={(e) => e.currentTarget.select()} />
              </label>
              <p>
                Copy this line into the waiting Danube prompt, not your shell. Verify the entire request, then
                enter its digest. Paste only the final response JSON below.
              </p>
              <label>
                Paste the signed response
                <input
                  type="text"
                  autocomplete="off"
                  spellcheck={false}
                  onInput={(e) => {
                    e.currentTarget.value = ""
                  }}
                  placeholder="Paste response JSON here"
                  onPaste={(e) => {
                    e.preventDefault()
                    const text = e.clipboardData?.getData("text") ?? ""
                    void (async () => {
                      try {
                        requireMatch(text.length <= 12288)
                        await finish(parseJSON(text))
                      } catch {
                        setError(
                          "Response rejected. Use the signed response for the latest unexpired challenge.",
                        )
                      }
                    })()
                  }}
                />
              </label>
              <p>
                Using files instead? Replace <code>-</code> with the absolute path to the latest challenge.
                Redirect stdout to a private response file.
              </p>
              <Upload label="Signed login response" accept={finish} />
            </>
          )}
        </Show>
      </fieldset>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
    </section>
  )
}
const invitation = z.strictObject({
  purpose: z.literal("danube-job-retry-v1"),
  port: z.int().positive().max(65535),
  permission: z.strictObject({
    id: digest,
    scope: z.strictObject({
      client: token,
      run: token,
      job: token,
      seconds: z.int().positive(),
      logs: z.literal(false),
      tests: z.literal(false),
      retry: z.strictObject({ attempt: token, decision: z.int().positive() }),
      organization: org,
    }),
    expires: expiry,
    recipient: z.strictObject({ member: token, kind: z.literal("person"), roster: digest }),
    rule: token,
    pending: z.literal(true),
  }),
  challenge: digest,
})
const order = z.strictObject({ login, scope: digest, invitation })
const signed = z.strictObject({ request: order, signature })
async function fingerprint(request: unknown) {
  const bytes = new TextEncoder().encode(`danube-browser-retry-v2\n${JSON.stringify(request)}\n`)
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("")
}
export function Retry(p: Props & { viewer: Session; view: SignedCheck; done: () => void }) {
  const [packet, setPacket] = createSignal<z.output<typeof order>>()
  const [proof, setProof] = createSignal<z.output<typeof signed>>()
  const [busy, setBusy] = createSignal(false),
    [error, setError] = createSignal(false)
  const prepare = (value: unknown) => {
    const invite = invitation.parse(value),
      permission = invite.permission,
      target = permission.scope,
      job = p.view.status
    requireMatch(
      job &&
        (p.view.access === "status" || p.view.invited_retry) &&
        job.state === "awaiting_retry" &&
        target.run === job.run &&
        target.job === job.job &&
        target.retry.attempt === job.previous &&
        permission.recipient.member === p.viewer.actorId &&
        target.organization.name === p.viewer.organizations[0]?.id,
    )
    const selection = {
      person: p.viewer.actorId,
      check: p.view.verdict.subject,
      organization: target.organization,
      diagnostic: { job: job.job, access: p.view.access },
      ...(p.view.invited_retry ? { invited_retry: true } : {}),
      installation: { id: p.viewer.installationId },
      browser: location.origin,
    }
    return order.parse(p.source.retryPacket?.(selection, invite))
  }
  async function submit() {
    setBusy(true)
    setError(false)
    try {
      const body = signed.parse(proof())
      requireMatch(same(body.request, prepare(body.request.invitation)))
      const expected = await fingerprint(body.request)
      const result = await p.source.signedRetry?.(body, p.signal)
      requireMatch(result && result.digest === expected)
      const receipt = z.object({ run: token, attempt: token }).parse(result.receipt)
      const target = body.request.invitation.permission.scope
      requireMatch(receipt.run === target.run && receipt.attempt === target.retry.attempt)
      p.done()
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section>
      <h2>Retry original inputs</h2>
      <p>
        Requires a separate operator invitation and your member signature. Read access alone cannot retry.
      </p>
      <Upload
        label="Retry invitation"
        accept={async (value) => {
          setProof(undefined)
          setPacket(undefined)
          const q = prepare(value)
          setPacket(q)
          save("retry-request.json", q)
        }}
      />
      <Show when={packet()}>
        <p>
          Review and sign the downloaded request with <code>danube checks sign-browser-retry</code>.
        </p>
        <Upload
          label="Signed retry response"
          accept={async (value) => {
            setProof(undefined)
            const body = signed.parse(value)
            requireMatch(same(body.request, packet()))
            setProof(body)
          }}
        />
      </Show>
      <button class="button" disabled={!proof() || busy()} onClick={() => void submit()}>
        Retry failed attempt
      </button>
      <Show when={error()}>
        <p role="alert">Retry not confirmed. Check the run before submitting again.</p>
      </Show>
    </section>
  )
}
