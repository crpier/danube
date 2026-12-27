import type { Wake } from "./ink-wake"
// Canvas fallback: use the same coordinate system and travelling double
// pulse as the mesh, but paint overlapping currents inside a single shore.
const { sin, cos, sqrt, PI } = Math
export function paintInk(
  c: CanvasRenderingContext2D,
  w: number,
  t: number,
  wake?: Wake,
  ribbon = false,
  braid = 0,
) {
  if (ribbon) t *= 0.38
  c.clearRect(0, 0, w, 300)
  const shore = new Path2D()
  const speed = 0.52 * Math.min(118, Math.max(36, w * 0.078))
  const travel = (time: number) => speed * (time + 0.042 * sin(3.45 * time))
  const dist = travel(t)
  const channel = (x: number) => 12 * sin(0.011 * x) + 5 * sin(0.023 * x + 0.7)
  const beat = (x: number) => {
    const phase = 3.45 * t - 0.011 * x
    return (0.5 + 0.5 * cos(phase)) ** 10 + 0.42 * (0.5 + 0.5 * cos(phase - 1.19)) ** 16
  }
  for (const side of ribbon && braid !== 0 ? [-1, 1] : [0]) {
    for (let i = 0; i < 320; i++) {
      const a = (2 * PI * i) / 320
      const x = w * (0.5 + 0.461 * cos(a) + 0.008 * sin(12 * a + t * 0.44))
      const center = 150 + channel(x) + 6 * cos(0.036 * x - 0.51 * t)
      const radius = 110 + 11 * sin(0.021 * x - 0.54 * t) + 6 * sin(0.051 * x - 0.35 * t) + 4 * beat(x)
      const y = center + radius * sin(a) * sqrt(1 + cos(a) ** 2) + 3.6 * sin(0.081 * x + 4 * a - 0.57 * t)
      if (ribbon) {
        const u = x / w
        const split =
          braid > 0 ? Math.exp(-(((u - 0.55) / 0.18) ** 2)) : Math.exp(-(((u - 0.29) / 0.19) ** 2))
        const fork = Math.abs(braid) * split
        const px = 0.18 * w + 0.81 * x
        const py =
          138 -
          43 * u +
          22 * sin(8 * u + 0.3 * t) +
          side * 44 * fork +
          (y - 150) * (0.13 + 0.51 * u) * (1 - 0.5 * fork)
        if (i === 0) shore.moveTo(px, py)
        else shore.lineTo(px, py)
      } else shore.lineTo(x, y)
    }
    shore.closePath()
  }
  c.save()
  c.clip(shore)
  c.fillStyle = "#570907"
  c.fillRect(0, 0, w, 300)
  for (let i = -2; i < 19; i++) {
    const line = new Path2D()
    const drift = dist * (1 - 0.47 * Math.min(1, ((18 * i - 150) / 104) ** 2))
    const height = (x: number) => {
      const u = x - drift
      const y =
        18 * i +
        channel(x) +
        10 * sin(0.014 * u + 0.29 * i) +
        6 * cos(0.035 * u + 0.21 * i - 0.17 * t) +
        3 * beat(x)
      return y - 1.1 * (wake?.sample(x, y) ?? 0)
    }
    for (let x = 0; x < w + 4; x += 4) line.lineTo(x, height(x))
    const glow = c.createLinearGradient(0, 0, w, 0)
    for (let j = 0; j <= 16; j++) {
      const v = 0.5 + 0.5 * sin(((j * w) / 16 - drift) * 0.014 + i * 2.7)
      glow.addColorStop(j / 16, `rgba(${60 + 157 * v},${4 + 30 * v},${7 + 12 * v},.68)`)
    }
    c.strokeStyle = glow
    c.lineWidth = 28
    c.stroke(line)
    c.strokeStyle = "#ff776525"
    c.lineWidth = 1.6
    c.stroke(line)
    for (let x = (drift + 137 * i + 400) % 260; x < w + 65; x += 260) {
      const glint = c.createLinearGradient(x - 65, 0, x, 0)
      glint.addColorStop(0, "#ffab8100")
      glint.addColorStop(0.94, "#ffb693ab")
      glint.addColorStop(1, "#ffab8100")
      c.beginPath()
      for (let j = x - 65; j <= x; j += 2) c.lineTo(j, height(j) + 6)
      c.strokeStyle = glint
      c.lineWidth = 1.1
      c.stroke()
    }
  }
  if (wake?.active) {
    // Trace short highlights along the displaced crests, within the shore.
    c.beginPath()
    for (let y = 4; y < 300; y += 5) {
      let drawing = false
      for (let x = 0; x < w; x += 4) {
        const h = wake.sample(x, y)
        if (h < 0.85) {
          drawing = false
          continue
        }
        if (drawing) c.lineTo(x, y - 1.65 * h + 2 * sin(x * 0.05 + y * 0.1))
        else c.moveTo(x, y - 1.65 * h + 2 * sin(x * 0.05 + y * 0.1))
        drawing = true
      }
    }
    c.strokeStyle = "#ffb18e9c"
    c.lineWidth = 2
    c.stroke()
  }
  c.strokeStyle = "#ef503cc4"
  c.lineWidth = 4
  c.stroke(shore)
  c.restore()
  return shore
}
