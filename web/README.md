# <img src="public/danube.svg" width="40" alt="" align="absmiddle"> Danube web client

For the hosted UI, start with [Reading the dashboard](../docs/dashboard.md).
`npm run dev` opens the fictional scenario, not the dashboard served by a
controller. To exercise the packaged dashboard without a server or account,
run the [slow dashboard exercise](#slow-dashboard-exercise).

The [scenario entry](scenario/main.tsx) loads the populated workspace or
the independent setup and recovery examples. The [workspace driver](scenario/driver.ts)
supplies a clock, viewer and recorded responses. The application in [src/](src/) owns routing, view
state, freshness, diagnosis and navigation.

The [shared palette](src/palette.css) pairs slate surfaces with sandstone accents.
In Light and Dark, run and history connections describe the destination: blue for
active work, green for success or reuse, amber for review or retry, red for
failure and dashed gray for pending or inactive paths. Job labels and icons carry
the status independently of color. All themes show the same release steps,
stacked vertically on phones. The toolbar cycles Light → Dark → Blood → Light and saves
only the theme name as `danube.theme` in browser storage. Blood takes its red ink
and dark palette from [Blood](https://blood-lang.org/).
Blood pairs a dark check on ivory with success, a pale cross on red with failure,
a brass exclamation mark with review, and a slate-blue crescent with activity.
The river and section headings carry the visual identity. Controls and review
panels use matte fills, and pipeline identifiers retain conventional type.
The river flows left to right with the pipeline. Its faster center and slower
banks are decorative; neither speed nor motion encodes job status.
The backdrop uses a displaced WebGL2 surface with flowing currents and irregular banks, with a Canvas 2D
fallback when WebGL2 is unavailable or the context is lost. Moving or tapping directly
on the water applies pressure to a persistent wave field. Wakes overlap, drift
downstream and fade after release. Job controls and focus changes do not disturb it.
Overview has a broader river than the converging currents on Approvals. Pipeline headers split and rejoin around an
island, approvals converge and releases flow downstream. Administrative pages use
a quieter ribbon. Empty history results replace the art with a still waterline.
On the run graph a slate pulse follows dependencies into executing jobs and
active groups while detail is live. Release steps advance only on approval,
dispatch and verified observations. The outlined step is the first unmet condition,
not an assertion that work is running.
The motion control (lower right in the graph, near the theme switch elsewhere)
pauses the river and ambient panel effects across navigation. Reduced motion
starts them paused; switching themes removes the animation. Display type is locally served
IM Fell DW Pica Italic (Fontsource Latin, [SIL OFL](src/fonts/IM-Fell-DW-Pica-LICENSE.txt)).
Preview it in the scenario build at `/orgs/o1/runs/r184?theme=blood` without
changing the saved preference.

## Slow dashboard exercise

From `web/`, with Node.js 24.12+, npm and [Chromium](#verification):

```sh
npm ci
npm run build
node checks/anonymous-dashboard.mjs
node checks/live-dashboard.mjs
node checks/performance-dashboard.mjs
node checks/build-dashboard.mjs
node checks/slow-dashboard.mjs
```

The commands above use synthetic responses and the built `dist/controller/`
assets. The two npm steps may need network access to prepare the build. The
browser checks don't require a GitHub account or a running Danube server.
Do not add `--live` to the anonymous check for offline testing. These are
separate checks, not part of `npm test`.

The [slow exercise](checks/slow-dashboard.mjs) intercepts requests at
`danube.invalid` in disposable phone and desktop browser contexts. It delays
assets, session establishment, branch polls, history, timings, evidence and
the simulated GitHub round trip independently. It checks loading states,
stationary graph controls, scroll restoration, pagination, cancellation,
failed reads, keyboard focus, session expiry and sign-out. Printed wall times
are observations, not pass thresholds.

On a cold history page, visible rows take priority and nearby responses
appear together. A slow row doesn't hold up the whole list. On return,
completed timings can be reused for 15 seconds within the same dashboard
and unchanged page. This is in-memory display state, not persistent storage.
Paging still fetches and validates the authorized page. Opening a run asks
for its timings separately.

## Run locally

Use Node.js 24.12+ with built-in TypeScript stripping and npm. Tested with
Node 26 and Chromium 155. From this directory:

```sh
npm ci
npm run dev
```

Open the address printed by Vite. Add `?controls=1` when following the
interactive walkthroughs below to show the Scenario and Replay controls for
that page session. A reload returns to the uncluttered preview. Try `/`, `/orgs/o1/pipelines/p1`, `/orgs/o1/runs/r184` and
`/server/workers`. Use `npm run build` followed by `npm run preview` for
the static scenario bundle in `dist/scenario/`. Serve at the origin root
with a history fallback. The preview server disallows outbound connections
from the page. Development uses Vite's update connection.

**Use fictional data only.** The scenario bundle includes recordings for
all viewers. Changing the viewer demonstrates how the client handles
different projections. The switch is a test control, and the bundle has
no identity provider, live transport, controller or mutation endpoints.

## Local Blood controller

`npm run bundle:local` type-checks and builds `dist/local/` for the
[development controller](../backend/README.md#run-locally). This separate
[entry](src/local.tsx) connects the existing workspace to read-only
loopback endpoints using the [private viewer link](../backend/README.md#with-a-live-viewer)
from `danube view`. Use a new link after each server restart or
`danube view --rotate`. A viewer reset clears the workspace and removes
the tab credential. Independent
SSE subscriptions follow the watched run and the 32 newest local run
summaries. Reconnection replays missed run revisions and replaces the
sidebar window. Direct reads confirm both every three seconds.
After a result commits, the viewer can page through job and service logs,
search all captured lines for the selected attempt and link to individual
lines. Opening a run does not fetch log pages. The [history adapter](src/local-history.ts)
groups those 32 runs by Git registration, trial project and pipeline, or
unregistered local checks. The sidebar shows up to ten runs per group.
Only the overall active count includes older runs. Branches, filters,
estimates and pending retry decisions use the same recent window.
The [wheel exercise](../backend/README.md#build-a-wheel-and-retry-a-git-check)
checks that the packaged client follows a failed Git admission, CLI retry
and corrected commit. The [end-to-end check](checks/local.mjs) uses real Wasm guests,
Casket and Chromium. Run it with the prerequisites in the backend guide.
Keep this bundle off hosted installations.

## Signed inspection

`npm run bundle:inspection` builds a separate [Solid entry](src/check.tsx)
in `dist/inspection/` for the [HTTPS development listener](../backend/README.md#inspect-a-job-in-solid).
This read-only client uses an enrolled login key via a CLI challenge.
It follows a single Git admission and its job, loads reports for saved
attempts and reads logs on demand. A separately authorized detailed
inspection also shows exit codes and failure reasons for the selected
attempt. The [optional sidebar](../backend/README.md#watch-new-commits-while-inspecting-a-failure)
shows the live directory and latest checks without changing that selection.
It requires the `WITH_INSPECTION=activity` bundle and separately authorized
registrations. The [session transport](src/check-session.ts)
uses same-origin cookies and a per-session scope. It has no local viewer
credential. Run the [Chromium exercise](../backend/checks/browser-inspection.mjs)
with a Python worker and nginx to test the packaged files.

## Controller build

`npm run build` type-checks and builds both entries. `npm run bundle:controller`
builds just `dist/controller/` and verifies its inventory. This is the only
directory intended for the hosted dashboard. The [manifest generator](checks/package.mjs)
records the shell, icon, JS, CSS and three fonts, their digests, cache policy,
allowed navigation paths and required headers. Keep the manifest private
to the host. Serve the package on the same origin as `/api/v1` using the
generated manifest. `npm run preview`
continues to show the scenario.

The [controller entry](src/controller.tsx) checks the session using the
web-1 protocol. Depending on the installation, a guest sees the published
results or a sign-in screen. GitHub login and anonymous publication require
[separate operator configuration](../backend/ingress/github-login.md).
Its [HTTP adapter](src/http.ts) supports authorized views, selected log output,
named execution and delivery commands and read-only receipt lookup. Run the
[qualification checks](#verification) for a disposable HTTP/2 host with
fictional data. No standalone controller or authentication service is included.
Repository, worker, account and administrative management previews and
commands are disabled in this entry pending operation-specific contracts.
Setup and recovery remain separate scenario examples.

### Signed workspace against Blood

With a configured HTTPS check origin, the [Blood controller](../backend/controller/workspace.blood)
can initiate and resume a signed browser session at `GET /api/v1/session`.
The [signed workspace](src/signed-workspace.tsx) uses the selected view:

1. `directory` lists permitted registrations via `POST /api/v1/views/directory`.
   Listing does not imply access to runs. Empty history fields are withheld,
   not evidence that a pipeline has never run.
2. `check` uses `POST /api/v1/views/check` with `{}`. The signed subject,
   not a URL parameter, selects the commit and its original run. A separate
   diagnostic grant can add one job. This is not a general run graph.
3. `branches` uses a signed directory plus explicit `follow` pins. After
   key enrollment, load the `welcome.json` produced by `danube login welcome`
   and review the listed registrations. Click any latest verdict to see
   the exact run and commit. New checks update the list, not the opened
   result. **Followed branches + listed jobs** opts into inspection of
   the current admission in that same session. Only explicitly listed
   jobs appear. **Test report** and **Attempt logs** require both evidence
   grants on that same job rule. A new admission clears the old job details
   on refresh without replacing the selected commit. **Save check selection**
   exports that commit for historical inspection or separately invited retry.
   Directory and branch grants alone never authorize evidence.

The client refreshes every five seconds. `POST /api/v1/session/sign-out`
ends the same session used by signed inspection. The installation bearer
is not a browser credential. Do not proxy the development API wholesale.

To exercise the built entry against a disposable controller, build the
backend executables and configure the native worker and tool paths, then:

```sh
# From the repository root, with web dependencies installed
(cd web && npm run build)
(cd backend && DANUBE_TEST_WORKSPACE=1 node checks/check-login.mjs)
```

This test needs sandboxed Chromium, OpenSSL and `certutil`. It supplies
an isolated HTTPS origin and signs the login challenge with a fixture key.
It exercises challenge download, signature upload, scoped status, denial of
extra evidence and revocation. This is separate from the
`DANUBE_TEST_BROWSER=1` pressure test.

For the [persistent installation](../backend/README.md#signed-solid-workspace-on-one-linux-server),
the operator enrolls a member and distinct login key, grants the organization
and check reader access and shares the public details. No selection file is required. Replace the
placeholders with the actual installation ID, activation and Git commit:

```json
{
  "person": "ada",
  "organization": {"name":"north"},
  "installation": {"id":"INSTALLATION"},
  "browser": "https://ci.localhost:46783",
  "check": {"registration":"wheel","activation":"ACTIVATION","commit":"COMMIT"},
  "diagnostic": {"job":"suite","access":"inspection"}
}
```

1. Enter these values on the sign-in page, paste the public welcome JSON,
   or load the selection file. Never paste an enrollment invitation or key.
   **Save selection** exports just the public fields, not a credential.
   On the next visit you can load it and change the commit or access level.
   No login details are saved to local storage. For initial enrollment,
   expand **First time here?** and follow the [operator and reader steps](../backend/README.md#give-a-person-access-to-check-results).
2. For sign-in without files, start this command in a private terminal
   **before** choosing **Show challenge**. Use independently verified values:

   ```sh
   danube checks sign-browser https://ci.localhost:46783 INSTALLATION ada - --review --key /private/login
   ```

   Paste the challenge into the waiting Danube prompt, never a shell. Review
   the full selection and paste the full digest into the second prompt.
   Paste the final response JSON back into the page. The CLI uses the login
   key only after a match and rechecks expiry. Never share the clipboard or
   terminal transcript. Use files instead if clipboard history is enabled.
3. For file-based login, check the displayed target and download the
   challenge. For listing alone replace both `check` and `diagnostic` with
   `"directory":"registrations"`. For a verdict alone omit `diagnostic`.
   Use a private directory on the signing machine. Preview, independently
   verify the origin, person, organization, installation and exact subject,
   then use the reviewed digest before the 30-second challenge expires:

   ```sh
   umask 077
   danube checks sign-browser https://ci.localhost:46783 INSTALLATION ada /private/challenge.json --plan
   danube checks sign-browser https://ci.localhost:46783 INSTALLATION ada /private/challenge.json --expect DIGEST --key /private/login > /private/response.json
   ```

   Upload only `response.json`. Choose **Test report** or **Attempt logs**
   for the failed attempt. **Earlier logs** requests the previous page.
4. For inspection and retry together, choose **Job inspection + separately
   invited retry** before signing. This adds `"invited_retry":true` to the
   exact job inspection login; the evidence and retry controls then share
   one session. Ordinary inspection stays read-only. For status without
   logs the existing `status` selection also supports invited retry. Upload
   the operator's fresh retry invitation for this failure. Preview the
   downloaded `retry-request.json` with `sign-browser-retry` instead of
   `sign-browser`. Check the run, job, attempt, decision and recipient;
   repeat with the reviewed digest and **member** key, not the login key.
   Upload the signed response and choose **Retry failed attempt**. A
   reservation is not a pass. Inspect the new attempt before acting again.
5. Commit a correction. The watcher creates a distinct run. Use the new
   commit in the selection and sign in again; the old view stays pinned.
   Never upload private keys or the controller connection file.

## Overview and history

The walkthroughs below use the **fictional scenario** with `?controls=1`.
For real checks, see the [dashboard guide](../docs/dashboard.md).

1. Compare **#184** (an active run with a failed attempt) with **#181**
   (a failed run with an open incident). #182 passed on the same branch
   as #181. A later success does not resolve that incident.
2. Select **My work** to narrow the page to runs you started or were
   assigned. Choose **Docs** to see an empty personal view. Sidebar and
   live update totals still describe all accessible work.
3. Return to **All projects**, turn off **My work**, and search Recent runs
   for `#31`. There are two results. Choose **Store** and open the one
   remaining result. Its address ends in `/runs/early`. Back restores the
   search and selection. Filters are held in memory for this viewer.
4. Open **validate-and-promote** from the directory or sidebar. Search
   for `503`, `checkout.spec.ts` or `91bd7f2`. Under **Filters**, **Awaiting retry** includes
   #184; **Failed runs** selects final failures. Compare **Branches** and
   **Configuration**. The **soak** registration explains its unmatched push.
5. Clear the filters. Select **Next**, then **Scenario → Expire history
   pages** and **Previous**. Choose **Refresh results** to start a new
   snapshot with the same filters. This recording uses five rows per page
   so paging is easy to exercise.

On **validate-and-promote → Runs**, compare the stacked graphs. Hover a
circle for its status. #184's API job passed in 32 seconds; the web job
stopped at 42 seconds awaiting retry. #182 has a single build job and a
skipped deployment. Open any row for the full run.

As **Operator**, choose **Scenario → Watch stage progress** from that
pipeline's initial page. #190's two active acceptance shards have different
estimates. Each circle fills clockwise until its own result arrives; a
small gap remains even if elapsed time exceeds the estimate. The simulated
clock advances five seconds every half second until paused or just before
the next recorded event. Choose **Next event** to advance the retry.

## Watching a run

1. Select **Inspect run** on #184. It opens with the failed web attempt,
   source location and copyable attempt-specific CLI command. Validation
   is pending. Select the same node again or press Escape inside the graph
   to dismiss details. No log stream opens.
2. Filter the sidebar to `store`, open #190 and select **acceptance**.
   Filter the 80 members by name or state, or page ten at a time. Choose
   **Scenario → Reject expansion on #190** to see a duplicate key refusal.
   The last accepted graph and current page remain. Go Back to #184.
3. Use **Replay** on #184. It starts with the inspector closed. The first
   three seconds compress discovery, assignment and failure. At five
   seconds the worker count falls from three to two. At seven seconds
   #190 appears beside #184. The clock stops until another action.
4. Choose **Scenario → Stall activity**. The activity feed expires
   independently of run detail. The driver advances across the 12-second
   deadline and delivers an old confirmation. Use **Restore activity**.
   The pulse icon in the header opens the last verified times and run totals.
5. **Next event** advances recorded external actions through reservation,
   assignment, validation, approval, dispatch and verification. Inspect
   the web node after the first two events to compare a reserved number
   with an assigned attempt. The scenario clock is separate from the
   execution commands below.
6. Switch to **Status only**. The same actor retains run status with a
   narrower scope. Server metrics, refs, job details, diagnosis, prior
   filters and CLI hints disappear. Only visible status and number remain
   searchable. **Observer** starts before #190. Try **Empty
   workspace** and **Signed out** separately.

## Attempts, tests and logs

1. Open `/orgs/o1/runs/r184`. **Scenario** shows the log read and active
   subscription counts for this viewer. Both start at zero. Select **Test
   failure** to open `jobs/jw/attempts/aw1/tests/t7` under the run. The
   test is included in this authorized attempt summary.
2. Select **Open log record**. `jobs/jw/attempts/aw1/logs/l2` highlights
   the failed assertion. Compare **Service · checkout** with **Job output**.
   Use **Earlier**, **Later**, **Latest** or **Jump to failure**. Filters
   apply to loaded records. The CLI handoff stays on **Details**.
3. From the first attempt's log link, advance **Next event** three times.
   The run reaches review and the inspector stays on attempt one. Compare
   attempt two's test and output receipt with the original failure.
4. Choose **Scenario → Start at discovery**. Advance twice. Open
   `build[web]` → **View logs** → **Pause following**. Advance once
   and then **Resume** to read the new output. The scenario clock remains
   stopped between events. Closing the inspector stops following.
5. On job output, select **Earlier**, **Scenario → Expire log cursors**
   and **Later**. Reload retained output after the gap. It stays labelled
   incomplete. **Revoke log access** clears output and CLI hints immediately.
   The independently permitted test remains readable. Switch viewers and
   return to Operator to reset the recording.

## Execution commands

Start each walkthrough by loading `/orgs/o1/runs/r184` as Operator. All
commands are simulated in this tab. Reloading resets both the recorded
controller and the client. Navigating inside the workspace preserves them.

1. Pick **Scenario → Lose next command reply**, then **Retry attempt**
   and confirm. The status shows a reservation even though confirmation
   is pending. **View queue** explains the capacity wait alongside Docs
   #31's cleanup dependency. Advance **Next event**. Go Back and **Check
   receipt**. The original `cmd7` receipt leaves attempt two running.
   Select `build[web]` to compare both attempts.
2. With the second attempt running, **Cancel run** and confirm. Inspect
   the cleanup hold on `/server/queue`. Advance once for confirmed cleanup.
   The run is cancelled and the first attempt retains its failure report.
3. On a fresh #184, **Finish as failed** and confirm. **Rerun failed work**
   compares two verified results, the job to repeat and the undecided gate.
   Switch to **Rebuild all checks** to compare. Confirm the selected plan.
   Open linked #191. In **Scenario**, remove the isolated pool. The queue
   explains why waiting for free capacity cannot help. Restore the pool
   and advance twice. Validation passes, production needs fresh review and
   #184 remains failed.
4. **Race retry deadline** delivers the next retry decision at the
   exclusive deadline. **Invalidate next rerun preview** supersedes the
   reviewed plan at submission. **Expire command receipts** after a lost
   reply demonstrates history recovery when lookup can no longer resolve
   the command. No scenario submits a second command automatically.

## Approvals and releases

Open **Approvals** at `/orgs/o1/approvals/p9`. The initial Operator can read
the Commerce request. Use **Scenario → Viewer** to choose a participant.
Changing viewers clears the workspace, including pending confirmations.
The Commerce recording survives the switch. Reloading the tab resets it.

1. Select **Cam**. Under **Scenario → Delivery recording**, choose **Before
   removal**. Select **Scenario → Remove Ben**. Ana's Orders vote survives.
   One request now needs your review. **Status only** shows the remaining
   count without names, versions, evidence or operations.
2. As Cam, choose **Scenario → Lose next command reply**. Select **Approve
   release for Billing** and confirm the coordinated rollout. **Check
   receipt** recovers `cmd9` once. You can withdraw before dispatch.
   Approval leaves publication and deployment waiting.
3. Choose **View release** to open `/orgs/o1/releases/R17`. Use **Scenario →
   Dispatch publication**. The copy and version tag are verified. The
   channel tag needs a separate observation. Switch to **Release operator**,
   select **Reconcile Channel tag**, confirm and choose **Scenario → Verified**.
4. Choose **Scenario → Dispatch rollout**. Orders is verified with `ro17`.
   Select **Reconcile Billing**, confirm and choose **Scenario → Verified**.
   Check for `rb9` and a released reservation. **View approval** preserves
   the original comparison.

Use the **Partial deployment** recording to try a timeout, rollback or
changed target. A timeout allows another observation. Rollback and conflict
require separate decisions. No observation repeats a write. **QA restart**
and **QA drift** demonstrate why 79 accepted reports or 80 passing reports
from a changed target cannot authorize promotion. **Replace artifact during
vote** tests a changed binding during submission. **Stall detail** keeps
activity current while pausing decisions.

## Repositories and starts

Use the **Operator** viewer. Reload to reset the examples. **Replay** rewinds
the Store timeline and worker maintenance; Catalog keeps its registrations.

1. Open **Repositories** (`/repositories`). Preview the checks-only
   connection to Catalog. Confirm and verify zero jobs started. **Scenario
   → Remove App access** before connecting demonstrates a missing provider
   grant. Restore it to continue.
2. Try `soak` on `feature/soak` with SQLite for 30 seconds. Compare the
   reduced coverage with the defaults. **Trials** keeps the result separate
   from registered runs. Select **Enable and run** for `check`. Follow
   Catalog #1 to the queue.
3. On **Repositories**, select **Scenario → Simulate required PR**, then
   **Try D8**. Both definitions evaluated C18. D8 passed with the importer
   omitted; D7 still blocks merge. Follow the failure from Overview.
4. Choose **Scenario → Merge soak**. Inspect **Events** for the two C21
   decisions. **Invalid update** leaves D7 active. **Miss a push** followed
   by **Repair missed push** records a single check at C23.
5. Select **Manage soak**. Preview a run or a UTC schedule. Pause, retire
   and restore the registration. P43 comes back paused with its history
   and no schedule. Resume explicitly. To finish queued example checks,
   advance Store through the worker reconnect using **Next event** twice
   from the initial position. Select **Complete queued checks** on the
   repository, pipeline or Workers page.

Existing pipelines also have **Run pipeline**. For example, open
`/orgs/o1/pipelines/p3`, choose `fix/tax` and 60 minutes and verify the
resolved application commit and D4 in **Preview run**. **Lose management
reply** tests recovery via **Check receipt** across page changes.
**Invalidate management preview** tests a conflict with inputs retained.

## Artifacts and workers

- Open `/orgs/o1/artifacts/api-v1` and compare `api-preview` on #182.
  The images have identical digests and different producers, builders
  and eligibility. Use the exact attempt links. Advance three **Next
  event** steps from the initial position; `web-v2` appears only after
  attempt two succeeds. The selected receipt and search stay in place.
- Open `/orgs/o2/artifacts/routes-30`. Download the 62-byte example file
  or preview a Store import. **Scenario → Docs file access** changes export,
  import, evidence freshness, metadata access or quarantine. `routes-28`
  preserves a historical import after payload expiry.
- Open **Server status → Workers**. Drain `worker-3` and inspect its
  two retained assignments. **Next event** queues the Store retry. Compare
  the two waits in **Queue**. **Next event** reconnects `worker-2` and
  assigns the retry there. Resume `worker-3` explicitly. **Reservations**
  explains why `docs-preview` remains held. **Health** separates browser
  freshness, API readiness, dispatch, storage and recovery observations.

## Account and administration

The two header icons open personal pages for every signed-in viewer.
Only **Operator** has installation administration in this recording.
Pat is the operator's display name.

- Open `/account/sessions`. Revoke the read-only CLI session and check
  that the browser stays active. Sign out or choose **Scenario → Expire
  browser session**. Try an unavailable OIDC provider, suspension and
  additional verification. Simulated sign-in returns to the previous
  viewer. Use **Scenario → Viewer** to switch roles explicitly.
- Open `/account/notifications`. Mark a message read, then retry the
  failed #181 email. Use **Scenario** to accept the retry, lose its
  acknowledgment, fail it or withdraw email authorization. The example
  allows one retry. Advance #184 with **Next event** to close its manual
  retry reminder. Neither action reruns validation.
- Open `/orgs/o1/access`. Compare Billing membership with granting Val
  access to one pipeline's logs. Remove the grant and inspect the surviving
  status permission. Try **Expire delegation on confirm** or **Access
  recording → Val suspended**. For **Services**, try **Owner missing**.
  For Cam, choose **Before Ben leaves**, **Membership stale**, then
  **Refresh membership**. Open Ben and choose **Ben rejoins**. His new
  membership cannot restore the excluded vote. Follow **Review p9** to
  compare the Commerce decision.
- Open `/orgs/o1/environments`. Compare the workload response on branch
  #182 with the operator's explanation. Select #184 and advance the run
  to see the review and handoff requirements change.
- Open `/orgs/o1/credentials`. Choose **Issue copy grant**, rotate the
  binding and compare the issued v4 with the new v5. **Lose copy reply**,
  revoke the binding and expire the two external grants in turn.
  **Inspect artifact import → Observe destination** checks the digest with a
  separate observer. The record ends at one write and zero deployments.
  Use **QA recording → Awaiting handoff** to try rotating before issuance.
- On `/administration/audit`, search for `t21`, `notice-181` or a command
  receipt. **Missing audit interval** shows incomplete coverage. This
  bounded history is independent of the run graph and job output.

## First setup and isolated recovery

Open `/setup` or choose **Administration → Explore first setup** in the
populated workspace. Host, identity, provider and worker events have
separate simulation buttons. Confirm the organization owner and project
maintainer independently. Try disabling local KVM, inviting a remote
worker, disconnecting it and reconciling its inventory. Run the smoke test,
fail the first backup inventory, retry and verify the isolated restore.

Authorize the selected GitHub App repository. Connecting discovers
`danube/pipelines/check.blood` and starts zero jobs. Select **Lose setup
reply** before **Enable and run**. **Check receipt** recovers the first
start. Assign the two jobs, finish both attempts and verify cleanup.
Use **Setup recording** for the missing volume, expired invitation and
other starting points. Reload resets this example.

Open `/recovery` or follow **Backups → Explore isolated recovery**.
Verify current policy, worker inventory and provider history across the
09:00–09:20 UTC gap. Dispatch and ordinary sign-in stay closed after
the evidence is complete. These examples create no ordinary workspace
subscriptions, provider writes, host state or real identities.

## Verification

`npm test` builds with strict TypeScript, runs [feed](checks/feed.test.mjs),
[history](checks/history.test.mjs), [inspection](checks/inspection.test.mjs),
[execution](checks/execution.test.mjs), [delivery](checks/delivery.test.mjs),
[resources](checks/resources.test.mjs) and [administration and setup tests](checks/admin.test.mjs)
and starts a temporary loopback preview for [Chromium checks](checks/browser.mjs).
It also runs [wire and packaging tests](checks/transport.test.mjs) and
`npm run qualify`. The latter needs `openssl` on PATH for a disposable
loopback certificate. The [test host](checks/host.mjs) uses random local
ports, an HTTP/2 reverse proxy and an in-memory origin. No test code is
needed at runtime.
Set `CHROMIUM` if the sandbox-capable executable is outside `/usr/bin/chromium`.
The [Chromium launcher](checks/chromium.mjs) probes WebGL2 before starting the
workload, reports the browser version and actual renderer on stderr, and keeps
the existing parallel workflows. Use `DANUBE_RENDERER` to select a profile:

| Profile | Behavior |
| --- | --- |
| `auto` (default) | Request hardware (ANGLE Vulkan on Linux). If the probe cannot verify acceleration, close that browser and relaunch with WebGL disabled. |
| `gpu` | Require an accelerated WebGL2 renderer. Use for hardware-specific CI and animation checks. |
| `software` | Explicitly enable and require SwiftShader for trusted, isolated compatibility fixtures. CPU intensive. |
| `fallback` | Disable WebGL and exercise Canvas 2D. |

For example, `DANUBE_RENDERER=gpu node checks/browser.mjs` after building.
Pin the profile, browser and driver for comparable measurements. `auto` is
not a guarantee of WebGL coverage. Launch errors and test failures propagate;
only a renderer mismatch during the initial `auto` probe triggers a retry.
The graph checks also verify the app actually uses the probed renderer.
Firefox and WebKit ignore this Chromium setting.

Tests check separate viewer timelines, atomic replacements, offscreen
updates, duplicate positions, invalid bases, scope changes, late responses,
stale confirmations, Back navigation, keyboard focus, all three themes, layout
and automated accessibility.
After a build, `node checks/browser.mjs --admin-only` runs the two F7
workflows and their accessibility scans. The full suite includes the
multi-width layout checks.

Additional runs after the build:

```sh
node checks/controller.mjs --flow-only --buffer
node_modules/.bin/playwright-core install firefox webkit
ENGINES=chromium,firefox,webkit BATCHES=300 npm run qualify
```

Install the extra engines only on a compatible host with their shared
libraries. `--buffer` withholds activity frames while keeping the channel
open. `--load-only` runs the [pressure test](checks/pressure.mjs) in
isolation. `BATCHES` defaults to 100 at 20 batches per second. Each run
prints JSON distributions and a separate reconnect observation.

## Boundaries

- [Source](src/feed.ts) is the adapter before decoding. It returns untrusted
  values. [Zod decoders](src/contracts.ts) narrow the first supported
  projections, remove unused fields and brand positions. Ajv separately
  checks the recorded payloads against the [wire schema](../spec/contracts/workspace.schema.json)
  during tests. Dynamic code generation is disabled in the browser.
- Each subscription commits a validated replacement and its position
  together, independently of Solid's render timing. Authorization, selected
  route and each reconnect have separate cancellation lifetimes. Late
  replies are discarded even when the source ignores cancellation.
- [The driver](scenario/driver.ts) joins the compact and expanded recordings.
  The expanded window has its own cursor and includes changes to the
  selected run's reason during approval and deployment. Replay and fresh
  reads must agree. Frame delivery is synchronous in the driver; reads
  are asynchronous. No wall-clock latency claims follow from these tests.
- [History reads](src/history.ts) have separate cancellation and page
  tokens. The [scenario adapter](scenario/history.ts) searches the entire
  authorized recording before paging.
  There is no live search service. My work covers run responsibilities;
  personal approval and observation prompts appear across projects. The
  notification recording is bounded; larger inboxes remain open.
- Run inspection demonstrates bounded
  client-side group paging and one selected log source. Only #184's web
  attempts include detailed reports and output. Larger groups, report
  continuations, server log search and sustained real workloads remain open.
- Execution commands target the
  #184 decision and validation branch. Queue data is a bounded authorized
  read. Only the scenario adapter simulates decisions, receipt retention,
  teardown and reuse verification. There is no durable command store.
- Commerce is independent
  of Store #184. The review and recovery commands use simulated identities
  and evidence. Human verification, live permission checks, provider reads
  and writes, and durable recovery require the controller.
- Resource reads
  use bounded snapshots at the current activity cursor. Run
  `node checks/resource-schema.mjs` after changing their Zod shapes.
  The adapter records schedule changes, trial results and queued starts.
  It does not evaluate Blood, schedule real jobs, read Git, operate a registry
  or control worker hosts. Only the sample JSON file has payload bytes.
- [Administration](src/admin.ts) uses the same scoped resource reads and
  management receipts. [Setup](src/setup.ts) has its own command context
  and [wire schema](../spec/contracts/setup.schema.json). The resource
  schema script regenerates both schemas. The recordings model selected
  outcomes; server-side permission checks, credential issuance, durable
  audit, delivery, passkeys, backups and recovery need real services.
- All five scenario registrations fit in one window. The pressure test
  delivers 50 of 2,000. Sidebar filtering is local to the loaded rows.
  Continued activity and directory windows, authentication challenges,
  Blood interoperability and end-to-end performance qualification remain open.
