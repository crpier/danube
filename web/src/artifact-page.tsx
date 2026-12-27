import { createSignal, createMemo, For, onSettled, Show, useContext } from "solid-js"
import { Workspace, clock } from "./workspace"
import { useResource } from "./resource-page"
import type { Artifact } from "./resources"
import { Badge, Dot, label, Unavailable } from "./ui"

const link = (i: Artifact) => `/orgs/${i.orgId}/artifacts/${i.id}`
export function Artifacts(p: { org?: string; id?: string }) {
  const w = useContext(Workspace)
  const view = useResource("artifacts")
  const items = () => view.data()?.items ?? []
  const selected = createMemo(() =>
    p.id ? items().find((i) => i.orgId === p.org && i.id === p.id) : undefined,
  )
  const results = createMemo(() =>
    items().filter((i) => {
      const term = w.artifactFilter().trim().toLowerCase()
      return [i.id, i.project, i.name, i.type, i.commit, i.digest, i.ref, `#${i.run}`, i.attemptId].some(
        (s) => s.toLowerCase().includes(term),
      )
    }),
  )
  return (
    <Show when={view.data()} fallback={<Unavailable status={view.empty()} />}>
      {(data) => (
        <section class="page resources">
          <div class="title">
            <h1>Artifacts</h1>
            <span class="count">{items().length}</span>
          </div>
          <div class="artifact-grid">
            <div>
              <label class="find-artifact">
                Search artifacts
                <input
                  type="search"
                  maxlength={256}
                  placeholder="Run, project, digest, revision…"
                  value={w.artifactFilter()}
                  onInput={(e) => w.filterArtifacts(e.currentTarget.value)}
                />
              </label>
              <div class="receipt-list">
                <For each={results()} keyed={link} fallback={<p>No matching receipts.</p>}>
                  {(item) => (
                    <a href={link(item())}>
                      <Dot
                        state={
                          item().payload === "available"
                            ? "verified"
                            : item().payload === "expired"
                              ? "expired"
                              : "blocked"
                        }
                      />
                      <div>
                        <strong>{item().name}</strong>
                        <small>
                          {item().project} #{item().run} · {item().id}
                        </small>
                      </div>
                      <small>{item().size}</small>
                    </a>
                  )}
                </For>
              </div>
              <Show when={data().missing.length}>
                <h2>Pending or missing outputs</h2>
                <For each={data().missing}>{(line) => <p>{line}</p>}</For>
              </Show>
            </div>
            <Show
              when={selected()}
              fallback={
                <div class="panel">
                  <h2>{p.id ? "Receipt unavailable" : "Select an artifact"}</h2>
                  <p>Receipts are available only for accepted outputs.</p>
                </div>
              }
            >
              {(item) => (
                <Show keyed when={link(item())}>
                  {(_key) => (
                    <Receipt item={item()} all={items()} cursor={data().cursor} live={view.live()} />
                  )}
                </Show>
              )}
            </Show>
          </div>
        </section>
      )}
    </Show>
  )
}
function Receipt(p: { item: Artifact; all: Artifact[]; cursor: string; live: boolean }) {
  const w = useContext(Workspace)
  const i = () => p.item
  const [message, set] = createSignal("")
  const [busy, wait] = createSignal(false)
  const [preview, show] = createSignal("")
  const local = new AbortController()
  onSettled(() => () => local.abort())
  async function download() {
    if (busy() || !p.live || !i().download) return
    wait(true)
    set("")
    const cursor = p.cursor
    try {
      const bytes = await w.download(i(), cursor, local.signal)
      if (local.signal.aborted || cursor !== p.cursor || !p.live || !i().download) return
      const a = document.createElement("a")
      a.href = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }))
      a.download = `${i().id}.json`
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1000)
      set("Digest verified · download requested")
    } catch {
      if (!local.signal.aborted) set("Download blocked. Refresh and check the receipt.")
    } finally {
      if (!local.signal.aborted) wait(false)
    }
  }
  return (
    <article class="artifact-detail">
      <div class="title">
        <h2>{i().name}</h2>
        <Badge state={i().payload} />
      </div>
      <p>
        {i().type} · {i().size} · {i().type === "OCI image" ? "OCI manifest · Linux x86-64" : "File digest"}
      </p>
      <div class="callout">
        <strong>{i().decision}</strong>
        <p>{i().use}</p>
        <Show when={i().eligible}>Meets target evidence requirements. Separate authorization applies.</Show>
      </div>
      <div class="digest">
        <code>{i().digest}</code>
        <button
          class="button"
          onClick={() =>
            navigator.clipboard.writeText(i().digest).then(
              () => set("Digest copied"),
              () => set("Select and copy the digest above."),
            )
          }
        >
          Copy digest
        </button>
      </div>
      <For each={p.all.filter((v) => v.digest === i().digest && link(v) !== link(i()))} keyed={link}>
        {(v) => (
          <p>
            Same bytes, separate authority:{" "}
            <a href={link(v())}>
              {v().id} · #{v().run} · {v().builder.level}
            </a>
          </p>
        )}
      </For>
      <h3>Producer · {i().id}</h3>
      <p>
        {i().project} / {i().pipeline} · {i().definition} · {i().ref} @ {i().commit}
      </p>
      <a
        class="button"
        href={`/orgs/${i().orgId}/runs/${i().runId}/jobs/${i().jobId}/attempts/${i().attemptId}`}
      >
        #{i().run} · {i().job} · Attempt {i().attempt} ({i().attemptId})
      </a>
      <p>
        Slot {i().slot} · accepted {clock(i().accepted)} UTC
      </p>
      <h3>Evidence · {label(i().evidence)}</h3>
      <p>
        {i().check} · {i().coverage}
      </p>
      <strong>
        {i().builder.level} · Verification: {i().verification}
      </strong>
      <details class="context-details">
        <summary>Builder and signer</summary>
        <p>
          {i().builder.id}
          <br />
          {i().builder.signer}
        </p>
      </details>
      <h3>Payload and retention</h3>
      <p>{i().retention}</p>
      <div class="fields">
        <Show when={i().download}>
          <button class="button primary" disabled={!p.live || busy()} onClick={download}>
            Download file
          </button>
        </Show>
        <Show when={i().importPreview}>
          <button class="button" disabled={!p.live} onClick={() => show(p.cursor)}>
            Preview import
          </button>
        </Show>
      </div>
      <Show when={p.live && preview() === p.cursor && i().importPreview}>
        {(a) => (
          <div class="panel">
            <strong>
              {a().consumer} · {a().outcome}
            </strong>
            <p>
              {i().id} · {a().reason}
            </p>
            No transfer created.
          </div>
        )}
      </Show>
      <p role="status">{message()}</p>
    </article>
  )
}
