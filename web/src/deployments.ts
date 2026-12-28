import { z } from "zod"
import { media, parseJSON, readText } from "./wire.ts"

const sha = z.string().regex(/^[a-f0-9]{40}$/)
const event = z.strictObject({
  commit: sha,
  current: sha,
  state: z.enum(["deployed", "rolled_back"]),
  kind: z.enum(["workspace", "full"]),
  at: z.iso.datetime({ precision: 0 }),
})
const history = z.strictObject({
  version: z.literal(1),
  current: sha,
  events: z
    .array(event)
    .max(20)
    .refine((rows) => rows.every((row, i) => !i || row.at <= rows[i - 1]!.at)),
})

// Optional public static file, independent of the controller session and protocol.
export async function readDeployments(signal: AbortSignal, send: typeof fetch = fetch) {
  const response = await send("/deployments.json", {
    method: "GET",
    mode: "same-origin",
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  })
  if (response.status !== 200 || media(response) !== "application/json") {
    await response.body?.cancel()
    return
  }
  return history.parse(parseJSON(await readText(response, 16384)))
}
