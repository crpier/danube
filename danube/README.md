# Run Danube's own CI

[danube.blood](pipelines/danube.blood) is a nine-job, Linux x86-64 development
pipeline. `danube/ci` only spells out the input grants and checks the dependency
lock. Danube evaluates the graph, executes each job, stores reports and logs,
and passes immutable artifacts to consumers. No GitHub service or KVM is needed.

## Worker

Use a dedicated **trusted development** worker. This profile executes repository
code and its products on the host kernel. It is not for untrusted PRs or
protected deployment. The controller, CLI, reporter and evaluator must be built
from a revision supporting `.Workspace0023`; don't replace a running installation
or point a changed evaluator at old state for this exercise.

Follow the [native compiler installation](../backend/README.md#build-danube-development-binaries)
through `bash native/blood.sh --native` on a stopped worker. Also provide
bubblewrap, systemd user services and cgroup v2 as for [restricted native tests](../backend/README.md#run-native-tests-without-kvm).
From `backend/` run `bash native/workspace.sh`. This is an offline, pinned
**development-host** installer, not yet a portable VPS bootstrap. It needs the
reviewed system packages (including Node, GNU make/coreutils, Chromium and
Liberation fonts) and the npm cache for `web/package-lock.json`. It installs
only the locked dependency tree with lifecycle scripts disabled. A changed
image digest requires a new review, not a bypass. No dependency fetches during jobs.

Unlike the test-only profile, this worker supports explicit artifact edges and
nested user namespaces for Chromium's sandbox. There is no host GPU device;
the browser uses the explicit non-WebGL fallback, not software WebGL. Each job
has private scratch and loopback, a 6 GiB memory ceiling, four CPU equivalents,
768 tasks and a 120-second command timeout. No external imports or services.
The 32 MiB artifact and aggregate mount limits still apply.

## Direct execution

From the repository root, configure the [usual driver toolchain](../backend/README.md),
`DANUBE_BACKEND`, `DANUBE_EVALUATOR`, `DANUBE_NATIVE_DIR` and a private
`DANUBE_STATE`. Use absolute paths and a fresh state directory. Then:

```bash
export DANUBE_LOCAL_BUDGET=bulk-build
export DANUBE_IMAGE=82fd393519955f029895df9abc89a28877aed9ec3d444436b5e375eef92ea61e
./danube/ci --plan
# Inspect the actual source tree, jobs, evaluator and image before entering the source digest.
./danube/ci --expect REVIEWED_SOURCE
node backend/checks/self-workspace.mjs RUN_ID
```

This selects the worktree, including untracked files in declared directories.
`web/src` uses a binary grant for its local font. The package lock is an image
input checked by the launcher, not a runtime `npm install`. To change the lock,
rebuild and review the image pin and update the worker and test expectations.
The snapshot has no `.git`: `make snapshot-bundle` checks the compiler inventory
against a reviewed hash of `git ls-files -z -- sdk flow compiler` from `backend/`.
Normal `make bundle` still requires Git. Review additions and deletions before
changing this inventory pin.

## Evidence and output

- `native` checks and lints Blood and runs the uncached native suite. `frontend`
  typechecks, builds four UI targets, verifies the controller manifest and runs
  the web unit tests. Four independent jobs produce development executables.
- `browser` exercises the **built** scenario on desktop and mobile. `package`
  needs the two successful suite logs, web archive and all four compressed binaries.
- `verify` extracts the candidate in a fresh job, checks SHA256SUMS, bootstraps
  empty fixture state, tests CLI/HTTP behavior and exact viewer bytes, then kills
  and restarts the controller on that state and audits it. Only success produces
  the final byte-identical archive. `package` alone is not the final result.

Use `danube status RUN_ID`, `danube tests RUN_ID JOB`, `danube logs ATTEMPT` and
`danube timings RUN_ID` to inspect evidence. Reports have one required case per
job; granular suite output is in the logs. To save the verified candidate from
an empty private directory, use the reviewed `verify` digest:

```bash
"$DANUBE_BACKEND/danube" artifact RUN_ID verify --out danube-linux-x64.tar.gz --sha256 VERIFIED_DIGEST
```

This archive includes the local, signed and inspection clients and service
templates, not the scenario, worker image, external pipeline tools or state.
It is not a deployment approval. GitHub PR admission, live upgrades, platform
qualification and rollback remain separate exercises.

## Rehearse GitHub PR intake offline

From a trusted checkout, use the same developer toolchain and workspace image
as above. Choose an absolute, **nonexistent** directory under a private parent
and a reviewed 40-character commit from this repository. No GitHub token,
network fetch, worker execution or public callback is involved.

```bash
./danube/test-pull /private/fresh-fixture BASE_SHA --plan
# Inspect the proposed registration before using its after.activation digest.
./danube/test-pull /private/fresh-fixture BASE_SHA --expect REVIEWED_ACTIVATION
```

The first command creates disposable controller state and an empty Git mirror.
The preview binds synthetic PR 42 to `crpier/danube`, `main` and the selected
base. Verify the nine jobs, evaluator and image pins, fixed Makefile and
`backend/ci` files, and the remaining branch grants. The second command
activates only that fixture. It generates an independent webhook key, checks
opening, synchronization, redelivery, conflicting IDs, invalid signatures,
forks, changed bases and closure, then verifies the queue after controller
termination. Start with a new directory for each rehearsal.

This tests intake, not permission to run incoming code. The PR can still
change tests, application code and build configuration. The workspace profile
is for trusted inputs only. Never expose the development API publicly, point
this fixture at a real installation, or treat an intake receipt as a verdict.
