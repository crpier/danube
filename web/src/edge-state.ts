// A connector describes the destination, not the success of its prerequisite.
// Unknown, skipped and not-yet-started states must never imply success.
export function edgeState(state: string) {
  switch (state) {
    case "executing":
    case "dispatched":
    case "reconciling":
      return "in-flight"
    case "failed":
    case "timed_out":
    case "rejected":
      return "edge-failure"
    case "retry_delay":
    case "awaiting_retry":
    case "awaiting_approval":
      return "edge-attention"
    case "succeeded":
    case "verified":
    case "approved":
    case "reused":
      return "edge-complete"
    default:
      return "pending"
  }
}
