// Input is restricted to visible successful attempts, newest first.
export type Sample = { pipeline: string; key: string; profile: string; seconds: number }
export function estimate(samples: Sample[], pipeline: string, key: string, profile: string) {
  const recent = samples
    .filter((s) => s.pipeline === pipeline && s.key === key && s.seconds > 0)
    .slice(0, 20)
  const exact = recent.filter((s) => s.profile === profile)
  const pool = exact.length >= 3 ? exact : recent
  if (!pool.length) return
  const sorted = pool.map((s) => s.seconds).sort((a, b) => a - b)
  const i = Math.floor(sorted.length / 2)
  const seconds = Math.round((sorted[i]! + sorted[Math.floor((sorted.length - 1) / 2)]!) / 2)
  const match = pool.every((s) => s.profile === profile) ? ("same" as const) : ("similar" as const)
  return { seconds, samples: pool.length, match }
}
