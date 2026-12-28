# Optional GitHub login (single mapped operator)

For the user-facing workflow see [Reading the dashboard](../../docs/dashboard.md).
Without `github-login.json`, signing in requires a signing key. Anonymous
publication is [independent of sign-in](#optional-anonymous-dashboard-access). This ingress uses
GitHub App **user authorization**, not installation tokens. Review the app’s
permissions before enabling it. Set its callback to exactly
`https://HOST/auth/github/callback`. Do not enable extra scopes or webhooks.

1. Install Python Authlib, requests and gunicorn on the controller host. Install
   `github_login.py` root-owned under `/usr/local/lib/danube/` and the system
   unit `danube-github-login.service`. Set `DANUBE_CHECK_ORIGIN`,
   `GITHUB_CLIENT_ID` and `GITHUB_USER_ID` in `/etc/danube/github-login.env`.
   Store the client secret alone in root-only `/etc/danube/github-client`.
   Keep one worker: browser-bound state and PKCE last five minutes in memory.
2. Use the existing `danube` controller user and `http` edge group. In private
   controller state link `github-grants` to `/run/danube-grants`. Enable the
   unit. Include `github-login.nginx.conf` inside the exact TLS virtual host
   with the `danube_login` rate zone. Disable request logging including query
   strings at every hop. Keep the existing API allowlist and CSP intact.
3. Independently verify the GitHub numeric user ID and the existing member.
   Place a private mode-0600 `github-login.json` in controller state with
   `{"user":123,"roster":"REVIEWED_REVISION","login":WELCOME_OBJECT}`.
   Use an installation-bound `login welcome --inspect-latest` selection for
   ordinary branches only. The ID must match both configurations. Review
   each roster revision before updating the pin. A stale roster stops
   access by default, including new sign-ins.
4. Exercise login, reload, evidence and sign-out. Verify denial for unlinked
   accounts with `python backend/checks/github-login.py` (mock GitHub).

The provider discards its user token after `/user`. The controller consumes
one assertion within a minute. Without persistence, the controller retains
up to 16 sessions in memory for at most 12 hours or until restart, subject
to the earlier roster deadline. GitHub sessions are read-only by default and separate
from signed SSH history and signed-session listings.

## Remember this browser

1. As the controller user with umask 0077, create `github-sessions` (0700)
   inside the private controller state. Keep this directory on local storage
   across restarts. Never export, back up or restore it or `github-grants`.
   The controller owns a separate disposable SQLite file there; deleting it
   while stopped signs out every remembered browser. Do not copy it when
   migrating an installation.
2. Add `"remember":"<64 lowercase hex characters>"` to the binding. Use a
   fresh random value (`openssl rand -hex 32`) for each authorization. The
   complete binding, including this epoch, is pinned to each device. Never
   reuse an epoch after disabling, replacing or restoring the binding.
3. By default the roster deadline is still enforced. **Personal installations
   only:** an operator may explicitly add `"local_owner":true` to authorize
   the one named local owner until revoked, rather than relying on daily
   observations for this GitHub workspace. This is a standing read grant, not
   a refresh of membership. It requires the exact pinned installation and
   roster, one person and organization, no delegated teams or recovery guard.
   Roster changes, suspension, a changed watch period or a different mapping
   invalidate access. It cannot extend signed login, retry, administrative or
   delivery authority. Do not enable this on a shared installation.

After the first successful `/session`, a new Secure, HttpOnly, SameSite=Strict
host cookie replaces the callback cookie. Its lifetime is 30 days, subject to
any earlier membership deadline. The first use after 12 hours rotates the
secret and restarts the lifetime, without a provider request. Only the digest,
scope, binding and revocation metadata are stored, never the cookie, GitHub
user token or refresh token. At most 16 devices are retained. The next login
clears expired devices. The controller checks the device row and current
permissions on every read and revalidates enrollment after restart.

Use Account & sessions to sign out one browser or all GitHub devices, or
`danube sessions revoke-person PERSON` for operator revocation. Removing the
binding denies access immediately; rotate its epoch before re-enabling it.
Revoking on GitHub alone does not end a local session. Run
`node checks/check-login.mjs --github-sessions` with the login fixture
environment to test the real controller without a GitHub account.

### Overview links for a public repository

Only the GitHub workspace's existing latest-jobs read accepts the expanded
projection (`overview: true`); no new route or grant is required. Partial job
access stays flat. For a fully visible graph, the start and duration come from
controller transitions. A branch update means that a recorded tracking decision
coincided with admission, not that a particular actor pushed or merged code.
The current branch verdict is still the original check, not a later retry.

To show GitHub links and commit subjects for **one public repository**, an
operator may place `dashboard-public.json` in controller state (owner-only,
0600, regular file, up to 512 bytes), for example
`{"id":123,"name":"example/project"}`. Confirm both the numeric GitHub ID and
canonical name before opting in. Omit or remove this file for private sources.
This shares the public repository name, the first subject line if available
from the local mirror, and matching public pull request links for registrations
in the reader's directory. It does not grant PR run access. No GitHub query,
commit body, email, installation credential or local path goes to the client.

### Owner-only pipeline history

For a personal installation, `dashboard-history.json` is a separate, optional
status-only grant (regular controller state file, owner-only mode 0600, max
4096 bytes). The operator must explicitly approve the account, installation,
roster revision, pipeline and every registration plus activation. Example
(placeholders stand for complete approved digests):

```json
{"user":123,"installation":"INSTALLATION","roster":"ROSTER","pipeline":"build","validators":[{"registration":"ci","activation":"ACTIVATION"}]}
```

This requires `local_owner`, a matching public repository opt-in, a followed
branch with full graph access and live directory membership for every entry.
All jobs must independently match listed recipe rules. Only the exact pinned
registrations in the current recovery generation are included. No discovery
of unrelated local runs, inherited runs or automatically created PRs. Review
additional PR registrations individually. Remove the file to stop new reads.
`overview` jobs responses can include 16 run summaries with status-only graphs;
`before` pages backward by admission number. These are stored run projections,
not reissued verdicts. The original followed check remains the only source of
latest-job reports and logs. No new mutation rights or public endpoint.

With `"durations":true` in that same owner history grant, the history list
and run detail page may request elapsed times for one run on the authorized history page. The
controller replays its timing journal and verifies attempt proofs. It returns
only run and stage elapsed milliseconds, not attempt records or native metrics.
Run time starts at admission. A stage spans its first assignment to the end of
its last assigned or bound attempt, counting overlapping work once. Stages
may overlap each other. Stages with no attempts have no duration. A regressed
clock suppresses the timing projection.

With `job_times: true` on the same duration request, each visible job that
ran also gets its own worker-assigned time. This sums assigned and bound
intervals across attempts, excluding queue time and retry waits. A job that
was blocked or reused has no execution time on that run.

### Optional anonymous dashboard access

Overview, All runs and check links use the same routes and components with
or without a session. `/#signin` goes directly to login. Use the exact nginx
configuration in `workspace.nginx.conf`. The browser requests the anonymous
projection with `GET /api/v1/views/check` without credentials once a minute.
It accepts no body, credentials or session scope. With `durations: true` in
this same grant, `Danube-Timing: RUN_ID` requests verified stage and job
elapsed times for one of the currently published checks only. Omit the flag
to keep timing details private. The existing
POST on that same resource still requires authentication and scope. Responses
are no-store. The open dashboard can retain completed timings in memory
for up to 15 seconds for return navigation. This is not a new server read.
Paging still requires a successful scoped page read; a changed page cannot
reuse the previous timing display.

Default off. An operator must decide to publish a **public** repository's
results separately from all private access grants. Put `public-status.json`
in controller state (owner-only regular file, 0600, max 4096 bytes):

```json
{"publish_graph":true,"origin":"https://ci.example.org","repository":{"id":123,"name":"example/widget"},"pipeline":"build","validators":[{"registration":"ci","activation":"FULL_ACTIVATION_DIGEST"}]}
```

List up to eight exact branch or PR activations. Newly discovered PRs do
not opt in automatically. Both repository name and ID must match. A missing,
paused, or changed activation suppresses anonymous access. It shows up to 12 of the
last 32 reporting intents, only confirmed GitHub results in the current
recovery generation. `publish_graph` explicitly publishes run numbers and IDs, check links
(registration, activation and commit), branch, PR number, revision, conclusion,
start and finish times, stage labels, job names, dependencies and outcomes.
No local runs, later retries, attempt IDs, source digests, diagnostics or
controls. Existing aggregate-only configurations must opt in explicitly.
Remove the file **before** making a repository private; the controller does
not query GitHub for visibility changes. Removing the file stops new reads,
not copies of previously published information.


### Owner-only manual builds

Neither GitHub sign-in, `local_owner`, nor dashboard history allows a build by
itself. To opt in on a personal installation, review the account and validator
and install a **separate** `dashboard-builds.json` in private controller state
(mode 0600, max 4096 bytes). This grants full reruns plus the listed selective
job starts. Example with placeholders, not an activation command:

```json
{"user":123,"installation":"INSTALLATION","generation":"initial","roster":"ROSTER","validator":{"registration":"ci","activation":"ACTIVATION"},"worker":"WORKER_PIN","jobs":["frontend","browser","verify"]}
```

Use the installation recovery generation (`initial` before a restore), exact
worker pin (empty for local execution) and an empty jobs array for full builds
only. The owner must follow the exact branch and have listed access to every
job recipe. Configure owner history separately for links to new runs. Before
adding write access, revoke outstanding devices and rotate the remember epoch
if any prior session should not receive the new access. Remove the build grant
to disable new starts. This does not cancel already accepted work.

Expose only the exact workspace POST `/api/v1/check/build` through the HTTPS
proxy. The browser sends the displayed subject, original UUID, offer key and
job (empty for a full build). A new request must still match the latest
**admitted** branch check. It does not fetch another SHA or start arbitrary
commands. The controller checks placement and retained evidence through the
ordinary supervised rerun path. A placement restricted to original validation
cannot run a rerun; don't relax its grant to make the button appear. While a
build is active the offer disappears. Repeating an accepted request returns
its original receipt rather than starting another run. Reruns never publish a
replacement GitHub verdict or authorize deployment.

Test with `node checks/check-login.mjs --manual-builds` in the same disposable
fixture environment as `--github-sessions`.
