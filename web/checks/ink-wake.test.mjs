import { test } from "node:test"
import assert from "node:assert/strict"
import { riverWake } from "../src/ink-wake.ts"

test("a second stroke leaves the first wake propagating instead of replacing it", () => {
  const a = riverWake(1000),
    b = riverWake(1000)
  for (const w of [a, b]) w.advance(1 / 30, { x: 300, y: 150 })
  a.advance(1 / 30, { x: 460, y: 150 }, true)
  b.advance(1 / 30)
  assert.ok(a.sample(300, 150) < -1)
  assert.equal(a.sample(300, 150), b.sample(300, 150))
  assert.ok(a.sample(460, 150) < -1)
  assert.equal(a.sample(380, 150), b.sample(380, 150))
  for (let i = 0; i < 100; i++) a.advance(1 / 30)
  assert.equal(a.active, false)
  assert.equal(a.sample(460, 150), 0)
})

test("moving pressure follows the stroke between samples and settles after release", () => {
  const w = riverWake(1200)
  w.advance(1 / 60, { x: 200, y: 150 })
  w.advance(0.075, { x: 320, y: 150 })
  assert.ok(w.sample(260, 150) < -0.5)
  for (let i = 0; i < 25; i++) w.advance(1 / 60, { x: 320 + 4 * i, y: 150 })
  const low = w.sample(400, 150)
  assert.ok(low < -3)
  w.advance(1 / 60)
  assert.ok(w.sample(400, 150) < -1)
  for (let i = 0; i < 90; i++) w.advance(1 / 60)
  assert.ok(Math.abs(w.sample(400, 150)) < 0.5)
})
