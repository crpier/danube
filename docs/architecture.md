# From a commit to a test report

The CLI selects a source snapshot. The evaluator runs the compiled Blood
pipeline in Wasmtime, and the controller records the plan and dispatches jobs.
The worker receives the assigned inputs, not implicit access to the repository.

| Component | Responsibility |
| --- | --- |
| [CLI](../backend/local/) | Preview a snapshot, submit work and retrieve evidence. |
| [Evaluator](../backend/evaluator/) | Evaluate the pipeline against the results available so far. |
| [Controller](../backend/controller/) | Own SQLite state, validate transitions and accept results. |
| [Worker](workers.md) | Stage inputs, execute an assignment and report its outcome. |
| [Web client](../web/README.md) | Display authorized status and evidence. The scenario preview is separate. |

## What survives a restart?

The controller commits transitions and receipts before publishing updates.
When a dynamic pipeline needs an unavailable result, evaluation pauses. After
that result is accepted, the evaluator can replay the definition using recorded
results to discover the next jobs. Replaying a definition does not mean running
its completed commands again.

A recorded build result is not proof that an external operation can safely be
repeated. If a deployment loses contact with its target, check the target before
retrying. See [persistence and limits](../backend/README.md#persistence-and-limits).
