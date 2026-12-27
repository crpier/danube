import type { Source } from "../src/feed"
import type { Action, Management, Projects, ResourceCommand, ResourceLookup } from "../src/resources"

declare const source: Source
declare const signal: AbortSignal
declare const command: ResourceCommand
declare const lookup: ResourceLookup
declare const result: Management
declare const trial: Projects["repository"]["trials"][number]
const repo = { orgId: "o1", target: "repo-304" }

source.lookupResource(lookup, signal)
// @ts-expect-error Recovery must exclude the original action, even for an already typed command.
source.lookupResource(command, signal)
// @ts-expect-error A lookup cannot start work.
source.manage(lookup, signal)
// @ts-expect-error Only a confirmed result contains a receipt.
result.receipt
// @ts-expect-error Trial output cannot confer release authority.
trial.releaseEligible = true
// @ts-expect-error Starts require an explicit input variant, including no-input definitions.
const missing: Action = { operation: "start", ...repo, ref: "main" }
// @ts-expect-error Only database inputs are valid for the recorded branch trial.
const wrong: Action = { operation: "trial", ...repo, inputs: { kind: "duration", minutes: 60 } }
// @ts-expect-error Schedule creation requires a selected schedule.
const incomplete: Action = { operation: "schedule", ...repo }
