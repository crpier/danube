// Design contract for values after decoding. Brands are local to TypeScript.
// JSON carries ordinary strings and numbers. Only a decoder may construct these.
declare const brand: unique symbol
type Tagged<T, Name extends string> = T & { readonly [brand]: Name }
export type Id<Kind extends string> = Tagged<string, `id:${Kind}`>
export type Revision<Kind extends string> = Tagged<number, `revision:${Kind}`>
export type Cursor<Feed extends string> = Tagged<string, `cursor:${Feed}`>
export type Instant = Tagged<string, "utc">
export type Scope = Readonly<{
  installation: Id<"installation">
  generation: Id<"generation">
  actor: Id<"actor">
  client: Id<"client">
  delegation?: Id<"delegation">
  epoch: Revision<"local authorization">
}>
export type Feed = "activity" | "run" | "approval" | "release"
export type Selection<F extends Feed> = Readonly<{
  scope: Scope
  query: Id<`query:${F}`>
  epoch: Revision<`local selection:${F}`>
}> &
  (F extends "activity" ? { org?: Id<"org"> } : { org: Id<"org">; resource: Id<F> })
export type Position<F extends Feed> = Readonly<{ revision: Revision<F>; cursor: Cursor<F> }>
export type ActivityWindow = Readonly<{
  order: readonly Id<"pipeline">[]
  pinned: readonly Id<"pipeline">[]
  anchor: Id<"pipeline"> | null
}>
export type Membership = Readonly<{ window: ActivityWindow; next: Cursor<"activity list"> | null }>
export type Snapshot<F extends Feed, Entity> = Position<F> & { readonly entities: readonly Entity[] }
export type Change<F extends Feed, Entity> = Position<F> &
  Readonly<{
    type: `${F}.changed`
    baseRevision: Revision<F>
    upsert: readonly Entity[]
    remove?: readonly string[]
  }> &
  (F extends "activity" ? Membership | { window?: never; next?: never } : { window?: never; next?: never })
export type Current<F extends Feed> = Readonly<{
  type: "view.current"
  cursor: Cursor<F>
  confirmedAt: Instant
}>
export type Reset = { type: "view.reset"; reason: "reauthorize" | "cursor_expired" | "resnapshot" }
export type FeedPage<F extends Feed, Entity> = {
  readonly events: readonly Change<F, Entity>[]
  readonly next: Cursor<F>
} & ({ hasMore: true; current?: never } | { hasMore: false; current?: Current<F> })
export interface ViewSource<F extends Feed, Entity, View extends Snapshot<F, Entity>> {
  read(selection: Selection<F>, signal: AbortSignal): Promise<View>
  follow(
    selection: Selection<F>,
    after: Cursor<F>,
    signal: AbortSignal,
  ): AsyncIterable<Change<F, Entity> | Current<F> | Reset>
  page(selection: Selection<F>, after: Cursor<F>, signal: AbortSignal): Promise<FeedPage<F, Entity>>
}
export type JobDecision = Readonly<{
  context: Id<"context">
  expectedDecisionRevision: Revision<"job decision">
}>
export type ApprovalVote = Readonly<{
  context: Id<"context">
  expectedRevision: Revision<"approval decision">
  bindingId: Id<"binding">
  slot: Id<"slot">
  decision: "approve" | "reject"
  reason?: string
}>
export type Observation = Readonly<{
  context: Id<"context">
  expectedRevision: Revision<"operation">
}>
type JobReceipt = { jobId: Id<"job">; decisionRevision: Revision<"job decision"> }
type Operations = {
  withdraw: [
    Id<"approval">,
    Omit<ApprovalVote, "decision" | "reason">,
    {
      result: "vote_withdrawn"
      approvalId: Id<"approval">
      revision: Revision<"approval decision">
      state: "awaiting_approval"
    },
  ]
  cancel: [
    Id<"run">,
    Readonly<{ context: Id<"context">; expectedControlRevision: Revision<"run control"> }>,
    {
      result: "stop_requested"
      runId: Id<"run">
      controlRevision: Revision<"run control">
      cleanup: "unconfirmed"
    },
  ]
  rerun: [
    Id<"run">,
    Readonly<{ context: Id<"context">; planId: Id<"plan">; selection: "failed" | "all" }>,
    {
      result: "rerun_queued"
      runId: Id<"run">
      newRunId: Id<"run">
      number: number
      inheritedApprovals: 0
    },
  ]
  retry: [
    Id<"job">,
    JobDecision,
    JobReceipt & { result: "retry_queued"; reservedAttemptNumber: number; attemptId?: never },
  ]
  finishFailed: [
    Id<"job">,
    JobDecision,
    JobReceipt & { result: "failure_committed"; reservedAttemptNumber?: never },
  ]
  vote: [
    Id<"approval">,
    ApprovalVote,
    {
      result: "vote_recorded"
      approvalId: Id<"approval">
      revision: Revision<"approval decision">
      state: "awaiting_approval" | "approved" | "rejected"
    },
  ]
  observe: [
    Id<"operation">,
    Observation,
    { result: "observation_queued"; operationId: Id<"operation">; revision: Revision<"operation"> },
  ]
}
export type Operation = keyof Operations
type Reference = Readonly<{ scope: Scope; org: Id<"org">; key: Id<"command key"> }>
export type Envelope<K extends Operation = Operation> = {
  [P in K]: Reference & Readonly<{ operation: P; target: Operations[P][0]; body: Operations[P][1] }>
}[K]
export type Receipt<K extends Operation> = Readonly<{ commandId: Id<"command"> } & Operations[K][2]>
export type Problem = Readonly<{
  type: string
  title: string
  status: number
  requestId: string
  code: string
}>
export type Recovery<K extends Operation> = Reference & { operation: K; context: Id<"context"> }
export type Outcome<K extends Operation> =
  | { kind: "committed"; receipt: Receipt<K> }
  | { kind: "refused"; problem: Problem }
  | { kind: "unconfirmed"; recovery: Recovery<K> }
  | { kind: "inspect_history"; problem: Problem }
export interface Commands {
  submit<K extends Operation>(command: Envelope<K>, signal: AbortSignal): Promise<Outcome<K>>
  lookup<K extends Operation>(reference: Recovery<K>, signal: AbortSignal): Promise<Outcome<K>>
}
