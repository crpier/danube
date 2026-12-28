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

For slower hosts use a [worker-initiated SSH link](../backend/README.md#worker-initiated-ssh)
with `--budget long-build` and `"budget":"long_build"` on the signed route.
This increases the command timeout to 600 seconds without changing compute,
transfer or sandbox limits. It requires a newly approved pin; it is not a
`DANUBE_LOCAL_BUDGET` option. Submit a new check, not a retry on a different worker.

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

## Binary build inputs

`native` still checks the entire Blood workspace. Each executable receives
only the package trees it needs, plus the same complete `workspace.blood`,
`package.lock` and fixed `backend/ci` recipe. A change to a shared lock or
workspace declaration therefore invalidates **all four** binaries. A source
change under `backend/controller` invalidates the controller and native suite,
not the CLI, evaluator or report tool. Packaging and verification run again.

Blood requires every declared member to exist and checks grants against the
lock. Inside each disposable binary job, `backend/ci/project.mjs` follows the
mounted package declarations and locked dependencies, retaining the selected
members, their existing grants and whole lock records in order. It expects
this repository's manifest format; it is not a general Blood parser. Missing
or unnecessary local dependencies fail the job rather than granting more files.
No compiler cache directory is shared. The full native check and packaging
still use the original files.

When dependencies change, review the tree lists in `pipelines/danube.blood`
and run `node backend/checks/project-inputs.mjs` plus a fresh full build.
Changing these grants or the projection helper requires an independently
reviewed validator activation and corresponding staging pins. Old validators
keep their original recipes; their successful checks are not cache donors for
the new activation.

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

## Automatic same-repository checks

Use only with **trusted push access**. This mode checks the latest observed
head, not every intermediate commit. It polls GitHub through a dedicated App;
it does not require public ingress, GitHub Actions, or an exposed controller.
The [offline App exercise](../backend/checks/github-private.mjs) uses a local
provider, synthetic keys, real Git, controller, worker and check receipts:

```bash
# In backend/ with the development executables and Alpine worker installed:
DANUBE_TEST_PULL_SYNC=1 node checks/github-private.mjs
```

### Bind the validator once

1. Prepare a dedicated controller, supervisor and workspace worker. Keep the
   trusted definition checkout separate from an empty private Git mirror.
   For a remote worker, use a [worker-initiated SSH link](../backend/README.md#worker-initiated-ssh)
   enrolled for the workspace image with `--budget bulk-build`. Select the
   approved link and image when registering; do not combine link and local
   worker settings. Test the actual server before enabling polling.
2. Use an authorized single-repository App installation for `crpier/danube`
   with Contents read and Pull requests read. Checks write is optional. Set
   the usual trusted `DANUBE_BACKEND`, state and worker settings. In the
   **mirror**, run the launcher from a reviewed, immutable checkout:

   ```bash
   /trusted/danube/github DEFINITION_SHA APP_ID INSTALLATION_ID --plan
   # Review the registration, grants, worker, evaluator and all nine jobs.
   /trusted/danube/github DEFINITION_SHA APP_ID INSTALLATION_ID --expect ACTIVATION
   ```

3. Install the [App read key](../backend/README.md#check-a-branch-through-a-github-app)
   for the `self` activation. Only if publishing is authorized, install a
   separate [reporting key](../backend/README.md#report-a-github-app-check).
   Use regular, single-link mode 0600 files. The controller and operator
   must share the same private state. Never copy these keys to workers.
4. From the mirror, run `"$DANUBE_BACKEND/pull-cycle" self ACTIVATION --check`.
   This **can start builds**. The first cycle discovers and admits new heads;
   subsequent cycles reuse pending and terminal verdicts. Use `--publish`
   instead to also send terminal results to GitHub. Requires Bash, jq and
   flock. The script briefly stages the corresponding parent key at the
   child activation's expected path. It refuses to overwrite a file left by
   an interruption. Stop the service and inspect stale keys before recovery.

For opt-in queued, running and terminal PR checks under a stable name, see
the [GitHub merge gate](merge-gate.md). The default publisher stays terminal-only.

`danube pulls self ACTIVATION --same-repository` is the registration-only
step. It verifies the App installation, scopes and revokes a read token,
then derives validators from the retained branch snapshot. No PR can change
the validator, worker, grants, fixed recipes or GitHub account. It can change
**executable inputs**, including build configuration and tests. The dependency
lock is pinned in the image; a lock-only change is not tested as a new image.
The first 100 open PRs fit the development listing; a larger or inconsistent
listing fails closed. Forks, removed sources and other base branches are
ignored. Moving `main` creates a new context, never a new definition. Pausing
a child applies only to its current base. Old registrations and evidence are
retained. Stop the service to stop future discovery and separately drain
already admitted work. There is no automatic garbage collection.

### Run continuously

Use [the user services](../backend/README.md#optional-systemd-user-services).
Point `~/.local/share/danube/github/self` at the private mirror. In the
private `~/.config/danube/github-self.env` file set
`DANUBE_GITHUB_ACTIVATION=ACTIVATION` and `DANUBE_PULL_MODE=--check` (or
`--publish`). Link and start the bundled `danube-pulls@self.service` template.
It runs one cycle at startup and again 60 seconds after each exit. Inspect
failures with `journalctl --user -u danube-pulls@self.service`.

For **merged revisions**, independently run `danube poll self --track ACTIVATION
--interval 60` in the same mirror, or use `danube-track@self.service` with
its `git/self` mirror link and `track-self.env` activation. Optionally start
`danube-github-check@self.service` for authorized branch reporting. Never
promote a PR check as evidence for `main`. GitHub displays names such as
`Danube CI - PR #42` and `Danube CI - main`. The correlation digest still
binds the result to the activation. Older checks keep their original names.
Reporting a check does not configure branch protection.

For optional Details links, put just the dedicated viewer origin, e.g.
`https://ci.example.test`, in the controller's private
`$DANUBE_STATE/github-details-origin` file. Enabling this discloses the
origin, registration name, activation and commit to GitHub. A link suggests
a selection; it contains no credential and changes no grant. A viewer still
needs access to that registration, either through explicit publication or
through a reader grant. Discovering a PR does not publish it on the
[dashboard](../docs/dashboard.md). The workspace will not silently substitute
a newer head for the linked result.

### Stage, but do not deploy, a main candidate

From the registered mirror, run the **trusted** `danube/stage-main ACTIVATION
/private/inbox` against an existing mode 0700 inbox. It reads the live branch,
requires the original passing verdict and all nine reports, checks the fixed
inputs, pipeline and dependency lock against the mirror, verifies identical
package and verify artifacts and checks the live tip again before publishing
an archive and receipt together. A changed recipe or lock needs a review and
new pins. Staging does not unpack the archive, change a running installation,
grant deployment authority or prove that a later deployment is still current.
Keep the inbox private and outside Git. A deployment supervisor must separately
check authorization, freshness, compatibility, backups and rollback readiness.

The optional [operator release supervisor](deployment.md) consumes this
handoff independently of the controller. It is not enabled by staging.

## Repeat only affected jobs on an identical snapshot

Use `danube rerun RUN_ID --job browser --plan` to inspect the split before
`danube rerun RUN_ID --job browser --enqueue`. This requires a controller
and driver that preserve log-only stdout on linked reruns. The original
recipe must opt in: this does not retrofit older runs.

1. A successful direct parent supplies the six build and test products;
   `browser`, `package` and `verify` run again. A frontend selection also
   rebuilds the frontend. Selecting `verify` alone repeats installation and
   recovery on the exact candidate, not on rebuilt bytes.
2. Failed, blocked or previously reused jobs are not cache hits. Consumers
   rebuild when any prerequisite rebuilds. Missing evidence or changed
   artifact bytes must stop reuse; do not substitute a workspace cache.
3. Omit `--job` for a full rebuild. Original branch and PR verdicts
   still require fresh checks. A linked result never replaces a
   GitHub check or grants deployment authority.

For a successful selective run, inspect the split with
`node backend/checks/self-workspace.mjs CHILD_ID PARENT_ID SELECTED_JOB`.
The inspector checks borrowed products and test reports against the exact
parent attempts, reads their original logs, and requires fresh measured
execution for every invalidated job. Omit both extra arguments for the
ordinary all-executed gate.

### Measure SSH preparation

From `backend/`, run `node checks/linked.mjs --prepare-profile` with the
same disposable Alpine runtime and bundle as `--bulk-artifacts`. The fixture
creates a private controller, loopback SSH link and synthetic Git registration.
It runs nine jobs, then selects `verify` on the same commit, checking eight
reused attempts, the transferred artifact digest, lease renewal and offline
audit. The six-second sleep deliberately exercises the renewal path.

Compare the **second** JSON record between builds. Values are milliseconds
except `bytes`. `assigned` measures assignment through binding (including
preparation and transfer); `bound` includes execution and result collection.
`queued` is the verifier's time in the ready queue, not upstream execution.
Do not treat these local timings as hosted estimates or use timing thresholds
as correctness assertions. Every transfer block still checks live authority.

## Measure input reuse without skipping jobs

With a CLI that supports `compare-inputs`, use a successful retained original
from the same private development installation. Store previews outside the
checkout. The comparison never submits jobs, approves a digest, changes the
source identity or authorizes reuse. All original checks still execute.

```bash
./danube/ci --plan --compare-inputs OLD_RUN > /private/preview.json
# Review the grants, jobs, evaluator, image and source independently.
./danube/ci --expect REVIEWED_SOURCE
node backend/checks/compare-inputs.mjs /private/preview.json NEW_RUN
danube compare-inputs OLD_RUN NEW_RUN
```

The preview compares each opted-in task's ordered source marks, recipe and
upstream product observations within its captured execution context. A changed
producer yields `await_producer` until its actual output is known. The
historical comparison reads both evidence chains, checks retained objects,
and flags `output_changed` for divergent products, tests or consumable stdout
at equal input fingerprints. Log-only stdout is not an input. The inspector
reports measured work in matching attempts, **not** guaranteed wall-time
savings. `verify` always executes.

Only static originals without imports, trials, guests or shards are supported;
PR, queue, tag and scheduled captures are excluded. Ordinary branch keys keep
the validator, activation and branch, not the changing commit SHA. A match is
not a live worker authorization, a policy decision, or permission to substitute
an older report. Ordinary reruns remain bound to the same source.

## Incremental checks on a trusted local worker

Use a separate development installation with the matching controller and CLI.
Do not point an older controller at state containing incremental admissions.
On an ordinary `check --commit SHA` or local capture, use `--reuse-from RUN`
with `--expect SOURCE` and either `--retain` or `--enqueue`. For self-CI:

```bash
./danube/ci --plan --compare-inputs OLD_RUN
# Review the new source, the grants and the previous run independently.
./danube/ci --expect REVIEWED_SOURCE --reuse-from OLD_RUN
```

This produces a linked local check, **not** a new original GitHub verdict.
The parent must be an independently executed, successful, retained original
on this installation. The controller checks the evaluator, module, full plan,
image, grants and material observations of both captures, reconstructs the
parent attempts and checks live custody and artifact bytes. The journal binds
both source digests and the ordered list of jobs with changed workspaces.
An opted-in job can borrow a direct result only if its own inputs match and
all upstream jobs are borrowed at admission. A waiting artifact consumer
may also hit later under the exact output rules below. Upgrade readers and
rehearse recovery **before** using local refresh: the first late hit writes
an output report envelope that old readers cannot replay. `verify` always runs for Danube. An identical
source uses ordinary selective rerun instead. If there are no eligible jobs,
no fresh work, a different plan or an incompatible context, request a full
check without `--reuse-from`. No automatic fallback or recursive cache hits.

This experiment excludes registered checks, remote workers, trials, imports,
services, dynamic discovery, guests and shards. Keep the original retained:
its evidence remains necessary for replay. `node backend/checks/incremental.mjs`
exercises disposable commits, queued recovery, refusal and audit using the
workspace kit. Check the expected split and original evidence with
`node backend/checks/self-workspace.mjs CHILD PARENT --controller-change`
for an edit confined to `backend/controller`. Use `--frontend-change` for a
frontend edit, or `--backend-change` for a shared input such as `backend/flow`
that invalidates every binary. To compare a linked run with a separate
all-executed control on the exact same changed source, save the comparison
preview above and run:

```bash
node backend/checks/compare-inputs.mjs /private/preview.json COLD_RUN CHILD_ID
```

This also compares all artifact digests and sizes, test reports and outcomes.
The control must execute every job, including those predicted to match.

## Automatic reuse on an approved SSH branch worker

Off by default. This is separate from local `--reuse-from` and from reruns.
A new Git or GitHub head gets its **own original** check, source, delivery
and verdict. There is no client-supplied cache key. The controller searches
the last 64 runs for up to 16 completed candidates matching the activation,
newest first. It takes the first compatible, independently successful original
with both useful reusable work and fresh work. It never stitches together
multiple runs or takes a result from another incremental check. No candidate
means a normal full check; corrupt durable history can instead stop admission.

1. Install matching controller, CLI and worker builds and test recovery on a
   disposable copy first. An older reader cannot interpret the new journal
   records. Do not opt in while relying on rollback to an older reader.
2. Review the registration, immutable validator, worker approval and current
   fleet generation and revision independently. Use a fresh activation that
   has never been paused. Choose an exclusive lower run-number bound `after`:
   set it to the last run before a new, fully executed baseline. Don't let a
   candidate or repository generate the policy. Only use deterministic,
   explicitly reusable jobs on trusted workers. Never trust a PR just because
   it originates in the same repository.
3. As the controller owner, atomically install `branch-reuse.json` in the
   private state directory, mode 0600. The shape below is illustrative; the
   four pins must be full lowercase SHA-256 values. One object or an array of
   up to 16 objects is accepted (8 KiB total, one per activation).

```json
{"registration":"self-v2","activation":"<activation>","worker":"<worker pin>","generation":"<fleet generation>","revision":5,"after":29}
```

A PR needs its **own** reviewed entry here or the separate, explicitly
reviewed [App parent policy](pr-cache.md). A main grant cannot supply PR jobs,
a PR cannot supply main jobs, and a different PR number, base, activation,
worker or approval period cannot match. A new approval requires a new
baseline. Only static supervised branches and pinned PRs with a signed
linked worker qualify. No tags, schedules, merge queues, latest-only queues,
imports, trial, guest, service, scratch or dynamic discovery workloads.

The controller compares the full execution context and ordered task grants,
including tree membership. By default a changed producer invalidates its
downstream consumers transitively. To allow output-based hits as well, add
`"outputs":true` to the exact branch or pull grant after upgrading readers.
The run still needs at least one direct hit and one fresh job at admission.
When a producer finishes successfully, a waiting consumer with unchanged
inputs may borrow its direct execution if all dependencies have identical
artifacts and test evidence. Both producers and consumer must use log-only
stdout and declared artifacts. The original signed reports stay with the
donor. Missing evidence, a failed producer or cancellation cannot grant a
hit. `verify` always runs, as do explicitly selected retry closures. A late
hit records waiting then reuse, not a fictional execution time. Keep a
compatible recovery kit; do not roll back to a reader predating these journal
envelopes. See also [compiler cache measurements](compiler-cache.md).

It checks signed preparations and results, live custody and artifact bytes.
Removing the grant stops new borrowing and blocks outstanding transfers and
lease extensions that need it. Cancel and drain an affected run rather than
silently changing its plan. Completed evidence remains auditable after policy
removal. Preserve both source captures, journals and required objects.

`danube status RUN` distinguishes `borrowed_from` from `parent`; a borrowed
job names `reused_attempt`, not a new attempt. Inspect a known split with
`node backend/checks/self-workspace.mjs RUN ORIGINAL --frontend-change --hosted`
(or `--backend-change` or `--outside-inputs`). The final `verify` installation
and recovery always run fresh. The handoff independently requires a fresh
verify attempt, all nine test reports and exact package/verify artifact equality.
