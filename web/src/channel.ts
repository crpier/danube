// A tapered channel between adjacent stages. Keep the two ends fixed on
// their jobs. Short or vertical links use the regular compact routing.
export function channel(x: number, y: number, end: number, target: number, key: string) {
  // Stable per dependency, even after filtering, resizing or a live update.
  let seed = 2166136261
  for (const c of key) seed = Math.imul(seed ^ c.charCodeAt(0), 16777619)
  const sample = (shift: number) => ((seed >>> shift) & 255) / 255
  const width = end - x
  const depth = Math.min(9, width * 0.056)
  const count = 6
  const phase = sample(0) * Math.PI * 2
  const folds = 1 + sample(8) * 1.25
  const level = (u: number, k: number) => {
    const envelope = Math.sin(Math.PI * u)
    const eddy = Math.sin(phase + u * folds * 2 * Math.PI)
    const thickness = 0.82 + 0.29 * Math.cos(phase + u * 11) + 0.13 * Math.sin(u * 19 + phase)
    return (
      y + (target - y) * u * u * (3 - 2 * u) + depth * envelope * (eddy * envelope * 0.72 + thickness * k)
    )
  }
  // Hermite segments keep the banks and fine internal currents tangent.
  const side = (k: number, reverse = false) => {
    const step = (reverse ? -1 : 1) / count
    const point = (u: number, offset = 0) => {
      const slope = (level(u + 0.001, k) - level(u - 0.001, k)) / 0.002
      return `${(x + width * (u + offset)).toFixed(2)} ${(level(u, k) + offset * slope).toFixed(2)}`
    }
    let path = reverse ? "" : `M${x} ${y}`
    for (let i = 0; i < count; i++) {
      const u = (reverse ? 1 : 0) + step * i
      path += ` C${point(u, step / 3)} ${point(u + step, -step / 3)} ${point(u + step)}`
    }
    return path
  }
  return {
    d: side(-0.25),
    bank: `${side(-1)}${side(1, true)}Z`,
    inner: `${side(-0.87)}${side(0.4, true)}Z`,
    strand: side(0.64),
    delay: -sample(16) * 7,
    speed: 5.2 + sample(24) * 2.8,
  }
}
