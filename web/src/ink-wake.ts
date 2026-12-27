// A damped wave field in the river's 300-high coordinate system. Velocity
// persists between strokes; the pointer supplies pressure, never a new pose.
export type Point = { x: number; y: number }
export type Wake = ReturnType<typeof riverWake>
export function riverWake(width: number, ribbon = false) {
  const step = 1 / 90
  const columns = Math.min(640, Math.max(1, Math.floor(width / 5))) + 3
  const rows = 63
  const dx = Math.max(5, width / (columns - 3))
  const length = columns * rows
  let h = new Float32Array(length),
    v = new Float32Array(length)
  let nextH = h.slice(),
    nextV = v.slice()
  const pixels = new Uint8ClampedArray(length * 4)
  const bytes = new Uint8Array(pixels.buffer)
  const current = (ribbon ? 0.38 : 1) * 0.52 * Math.min(118, Math.max(36, width * 0.078))
  const drift = (current * step) / dx
  const horizontal = (145 / dx) ** 2 * step
  const vertical = (145 / 5) ** 2 * step
  let last: Point | undefined
  let idle = 10,
    remainder = 0

  // Apply a soft moving depression surrounded by a displaced rim. Smooth
  // across the sampled segment, but never bridge separate pointer strokes.
  // The shallow header maps more simulation units to each CSS pixel.
  const radius = ribbon ? 29 : 23
  const reach = 2.5 * radius
  function press(x: number, y: number, force: number) {
    const cx = x / dx + 1,
      cy = y / 5 + 1
    for (let j = Math.max(1, Math.floor(cy - reach / 5)); j <= Math.min(rows - 2, cy + reach / 5); j++) {
      for (
        let i = Math.max(1, Math.floor(cx - reach / dx));
        i <= Math.min(columns - 2, cx + reach / dx);
        i++
      ) {
        const r = (((i - cx) * dx) ** 2 + ((j - cy) * 5) ** 2) / (radius * radius)
        const k = j * columns + i
        v[k] = v[k]! + force * (r - 1) * Math.exp(-r)
      }
    }
  }
  function integrate() {
    for (let k = columns + 1; k < length - columns - 1; k++) {
      if (k % columns === 0 || k % columns === columns - 1) continue
      const center = h[k]!
      const wave =
        horizontal * (h[k - 1]! + h[k + 1]! - 2 * center) +
        vertical * (h[k - columns]! + h[k + columns]! - 2 * center)
      const velocity = v[k]! + drift * (v[k - 1]! - v[k]!)
      nextV[k] = (velocity + wave) * 0.955
      nextH[k] = (center + drift * (h[k - 1]! - center) + nextV[k]! * step) * 0.994
    }
    ;[h, nextH] = [nextH, h]
    ;[v, nextV] = [nextV, v]
  }
  function advance(dt: number, point?: Point, end = false) {
    if (end) last = undefined
    if (point) idle = 0
    else idle += dt
    if (idle > 3) {
      last = undefined
      return
    }
    remainder += Math.min(0.08, dt)
    const n = Math.floor(remainder / step)
    remainder -= n * step
    const distance = point && last ? Math.hypot(point.x - last.x, point.y - last.y) : 0
    const start = distance < 220 ? last : undefined
    for (let i = 1; i <= n; i++) {
      if (point) {
        const a = start ?? point
        const force = start ? 23 + Math.min(58, (distance / n) * 5) : 158 / n + 16
        press(a.x + ((point.x - a.x) * i) / n, a.y + ((point.y - a.y) * i) / n, force)
      }
      integrate()
    }
    if (point) last = point
    else if (idle > 0.12) last = undefined
  }
  // Height and both slopes in one linearly filtered texture lookup per vertex.
  function texture() {
    for (let k = columns; k < length - columns; k++) {
      pixels[4 * k] = 128 + 6 * h[k]!
      pixels[4 * k + 1] = 128 + (50 * (h[k + 1]! - h[k - 1]!)) / dx
      pixels[4 * k + 2] = 128 + 10 * (h[k + columns]! - h[k - columns]!)
    }
    return bytes
  }
  function sample(x: number, y: number) {
    if (x < 0 || x > width || y < 0 || y > 300 || idle > 3) return 0
    const u = x / dx + 1,
      w = y / 5 + 1,
      k = Math.floor(w) * columns + Math.floor(u)
    const a = u % 1,
      b = w % 1
    return (
      (1 - b) * ((1 - a) * h[k]! + a * h[k + 1]!) + b * ((1 - a) * h[k + columns]! + a * h[k + columns + 1]!)
    )
  }
  return {
    advance,
    texture,
    sample,
    columns,
    rows,
    get active() {
      return idle <= 3
    },
  }
}
