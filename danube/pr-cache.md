# Automatic reuse within a discovered PR

`danube pulls NAME ACTIVATION --same-repository` can register many checks
from one reviewed GitHub App branch validator. A separate controller policy
can enable reuse **between heads of each individual PR**. The parent supplies
policy only, never jobs. Each new PR number or base SHA starts cold. A fork,
missing head repository, or moved base cannot supply a matching head. Normal
GitHub observation, worker placement and execution checks still apply.

1. Upgrade all readers and test backup, restore and audit before opting in.
   Older readers cannot interpret a journal with a derived grant. Review the
   exact parent activation, including repository, App installation, definition,
   fixed inputs and worker. Use only a standalone, never-paused branch without
   schedules, imports or latest-only queueing. Only enable deterministic,
   explicitly reusable jobs. Same-repository code can still be untrusted.
2. Review the signed linked worker approval independently. This file **does
   not authorize a worker to run a PR**. Placement must already cover the
   child. Choose `after` as the last run number before a new, fully executed
   baseline. Never let a candidate checkout write the policy.
3. As the controller owner, atomically install `pull-reuse.json` in private
   controller state, mode 0600. Use the parent registration name and exact
   activation digest, the worker pin and current fleet generation (all three
   pins are 64 lowercase hex characters), and the current fleet revision.
   Use one object or an array of up to 16, one per activation, 8 KiB total:

```json
{"registration":"checks","activation":"<parent activation>","worker":"<worker pin>","generation":"<fleet generation>","revision":5,"after":29}
```

A parent entry in `branch-reuse.json` alone never enables this option.
An exact, separately configured child entry there takes precedence. Do not
configure both paths for the same child. `pull_parent` is controller-only
journal evidence, not a policy field.

The controller reconstructs the complete derived registration and checks its
digest. It uses the same direct-success, input comparison, signed preparation,
artifact verification and freshness rules as [branch reuse](README.md).
`danube status RUN` names the earlier original in `borrowed_from`. No borrowing
from another incremental check, another PR, or in either direction between a
PR and its target branch.

To withdraw, remove the entry and check for independent child grants. A
changed grant or worker approval blocks outstanding transfers and lease
extensions that need the old authorization. Pausing either registration ends
its eligible period; unpausing does not reset it. Cancel and drain affected
runs. Use a fresh activation after a pause and a new baseline after a worker
approval change. Historical verification uses retained objects and journal
evidence, not a live policy file. Restore does not install cache grants.

For an offline exercise with a disposable linked Alpine worker, run
`node checks/linked.mjs --branch-reuse-github` from `backend/`.

<!-- Disposable same-PR cache qualification: cold baseline. -->
