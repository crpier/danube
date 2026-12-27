import type { StageTiming, Results, HistoryStage } from "./history.ts"

export type Column = { key: string; label: string }

// Keep existing positions for the lifetime of a live comparison. A newer
// definition may rename or reorder stages, or discover entirely new keys.
export function alignStages(page: Results, previous: Column[] = []) {
  const incoming = new Map<string, string>()
  for (const column of page.stageColumns ?? []) incoming.set(column.key, column.label)
  for (const row of page.items) {
    for (const { label, key } of row.stages ?? []) {
      if (!incoming.has(key)) incoming.set(key, label)
    }
  }
  // Bound retained gaps even when an unbounded sequence of definitions
  // rotates through the first page. Keep every key in the actual page.
  const columns = new Map<string, string>()
  for (const c of previous) {
    if (previous.length <= 192 || incoming.has(c.key)) columns.set(c.key, c.label)
  }
  for (const [k, v] of incoming) columns.set(k, v)
  return [...columns].map(([key, label]) => ({ key, label }))
}
// An older definition may have a different topological order. Keep the
// dependency direction and label mismatched stages locally in that row.
export function placeStages(stages: HistoryStage[], columns: Column[]) {
  let start = 0
  return stages.map((s, i) => {
    const preferred = columns.findIndex((c) => c.key === s.key)
    const index = Math.max(start, Math.min(preferred, columns.length - stages.length + i))
    start = index + 1
    return { ...s, index, local: columns[index]?.label !== s.label || index !== preferred }
  })
}
export function duration(seconds: number) {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`
}
export const elapsed = (since: string, at: number) =>
  Math.max(0, Math.floor((at - Date.parse(since)) / 1000))

export function progress(t: StageTiming, at: number) {
  if (!("since" in t)) return
  const seconds = elapsed(t.since, at)
  const used = duration(seconds)
  const estimate = t.estimate
  if (!estimate) return { text: `${used} · No estimate`, reason: "No comparable stage history" }
  const over = seconds - estimate.seconds
  const n = estimate.samples
  return {
    text: over > 0 ? `${used} · ${duration(over)} over` : `${used} / ~${duration(estimate.seconds)}`,
    reason: `Estimated ${duration(estimate.seconds)} · Median of ${n} successful ${estimate.match === "same" ? "matching" : "similar"} stage${n === 1 ? "" : "s"}`,
    percent: Math.min(95, Math.floor((seconds * 100) / estimate.seconds)),
    over: over > 0,
  }
}
