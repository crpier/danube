import { z } from "zod"
import { header, text } from "./contracts.ts"

import { limit, parseJSON } from "./json-input.ts"
export { limit, parseJSON }
const encoder = new TextEncoder()
const decoder = () => new TextDecoder("utf-8", { fatal: true })
function requireWire(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid controller response")
}

export function media(response: Response) {
  return response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()
}
export async function readText(response: Response, max = limit, preserveBOM = false) {
  requireWire(response.body)
  const reader = response.body.getReader(),
    utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: preserveBOM })
  let length = 0,
    value = ""
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) return value + utf8.decode()
      length += part.value.byteLength
      requireWire(length <= max)
      value += utf8.decode(part.value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export type EventRecord = { event?: string; id?: string; data: unknown }
// Decode complete, blank-line-terminated records. A partial record at EOF
// never advances the resume position. CR, LF and CRLF may cross chunks.
export async function readEvents(
  response: Response,
  signal: AbortSignal,
  receive: (r: EventRecord, raw: string) => void | Promise<void>,
  retry: (ms: number) => void,
) {
  requireWire(response.body && media(response) === "text/event-stream")
  const reader = response.body.getReader(),
    utf8 = decoder()
  let bytes = 0,
    line = "",
    cr = false,
    event: string | undefined,
    id: string | undefined
  let data: string[] = []
  function finish() {
    if (line === "") {
      const raw = data.join("\n")
      const pending = data.length ? receive({ event, id, data: parseJSON(raw) }, raw) : undefined
      bytes = 0
      event = id = undefined
      data = []
      return pending
    } else if (!line.startsWith(":")) {
      const at = line.indexOf(":")
      const field = at < 0 ? line : line.slice(0, at)
      const value = at < 0 ? "" : line.slice(at + 1).replace(/^ /, "")
      if (field === "data") {
        requireWire(data.length < 4096)
        data.push(value)
      }
      if (field === "event") {
        requireWire(event === undefined)
        event = value
      }
      if (field === "id") {
        requireWire(id === undefined && !value.includes("\0"))
        id = value
      }
      if (field === "retry" && /^\d+$/.test(value)) retry(Math.min(30000, Math.max(250, Number(value))))
    }
    line = ""
  }
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    while (!signal.aborted) {
      const part = await reader.read()
      if (part.done) {
        utf8.decode()
        return
      }
      const chunk = part.value
      let start = 0
      for (let i = 0; i < chunk.length && !signal.aborted; i++) {
        const ch = chunk[i]
        if (cr && ch === 10) {
          start = i + 1
          cr = false
          continue
        }
        cr = ch === 13
        requireWire(++bytes <= limit)
        if (cr || ch === 10) {
          line += utf8.decode(chunk.subarray(start, i))
          start = i + 1
          const pending = finish()
          if (pending) await pending
        }
      }
      if (start < chunk.length && !signal.aborted)
        line += utf8.decode(chunk.subarray(start), { stream: true })
    }
  } finally {
    signal.removeEventListener("abort", cancel)
    cancel()
  }
}

const page = z.object({
  events: z.array(z.unknown()).max(512),
  next: text,
  hasMore: z.boolean(),
  current: z.unknown().optional(),
})
export function decodeChanges(raw: unknown, kind: string, after: string) {
  const p = page.parse(raw)
  let cursor = after
  for (const item of p.events) {
    const h = header.parse(item)
    requireWire("baseRevision" in h && h.type === `${kind}.changed` && h.cursor !== cursor)
    cursor = h.cursor
  }
  requireWire(cursor === p.next && (!p.hasMore || (p.events.length && p.current === undefined)))
  if (p.current !== undefined) {
    const h = header.parse(p.current)
    requireWire(h.type === "view.current" && h.cursor === cursor)
  }
  return p
}
export function decodeEvent(r: EventRecord, kind: string) {
  const h = header.parse(r.data)
  requireWire(r.event === undefined || r.event === h.type)
  if ("baseRevision" in h) requireWire(h.type === `${kind}.changed` && r.id === h.cursor)
  else requireWire(r.id === undefined)
  return h
}
