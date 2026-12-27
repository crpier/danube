import assert from "node:assert/strict"
import { createHash } from "node:crypto"

export async function watchInbox(base, token, status = 200, extra = {}) {
  const response = await fetch(`${base}/inbox/events`, {
    headers: { authorization: `Bearer ${token}`, ...extra },
    signal: AbortSignal.timeout(25000),
  })
  assert.equal(response.status, status)
  if (!response.ok) return response.body?.cancel()
  assert.match(response.headers.get("content-type"), /^text\/event-stream/)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let tail = "",
    cursor,
    at = 0
  async function next() {
    while (true) {
      while (!/\r?\n\r?\n/.test(tail)) {
        const { done, value } = await reader.read()
        assert.ok(!done)
        tail += value
        assert.ok(tail.length < 524288)
      }
      const [packet, ...rest] = tail.split(/\r?\n\r?\n/)
      tail = rest.join("\n\n")
      if (packet.startsWith(":")) continue
      assert.doesNotMatch(packet, /^id:/m)
      const data = packet.match(/^data: *(.+)$/m)[1]
      const kind = packet.match(/^event: *(.+)$/m)[1]
      if (kind === "inbox.snapshot") {
        cursor = "inbox." + createHash("sha256").update(`danube-inbox-v1:${data}`).digest("hex")
        return JSON.parse(data)
      }
      assert.equal(kind, "view.current")
      const current = JSON.parse(data)
      assert.deepEqual(current, { type: kind, cursor, confirmedAt: current.confirmedAt })
      assert.ok(Date.parse(current.confirmedAt) >= at)
      at = Date.parse(current.confirmedAt)
      return null
    }
  }
  return {
    async expect(page) {
      let actual = await next()
      while (actual === null) actual = await next()
      assert.deepEqual(actual, page)
      assert.equal(await next(), null)
    },
    async quiet() {
      const previous = at
      assert.equal(await next(), null)
      assert.ok(at - previous >= 3990 && at - previous < 5000)
    },
    close: () => reader.cancel(),
  }
}
