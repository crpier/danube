# Automatic main releases (operator preview)

This is an optional adapter for the **single trusted development installation**
of `crpier/danube`. It is not generic hosting, a migrations tool, or a new
pipeline. Keep the system timer off until the activation, compatibility policy,
service layout and public disclosure have all been reviewed. Do not install
these scripts from a PR, a mutable checkout, or the candidate itself.

## What the timer does

1. An independent system timer runs [deploy.py](deploy.py) under a lock. A
   durable pending switch takes precedence over polling, even when paused or
   when GitHub is unavailable. It restores the previous service pins, verifies
   health, then records rollback. An unsuccessful restore stays pending for the
   next invocation. An interrupted switch is never blindly repeated.
2. Otherwise the supervisor asks Danube about the current `main` tip. Only a
   successful original verdict on the configured activation is eligible.
   [stage-main](stage-main) checks the fixed inputs, workflow and lock, all nine
   reports and equality of the package and verify artifacts. A newer workflow
   pin alone does **not** make an old registration compatible. Review and
   activate matching fixed inputs, including `backend/ci/run.sh`, first.
3. The supervisor requires a descendant of the deployed revision. On a shallow
   mirror it can follow up to 64 retained first-parent links. Missing commits
   require operator review; don't infer ancestry from run numbers. It validates
   the archive digest, allowed paths and exact file inventory, installs a new
   root-owned immutable directory by commit, and checks pins, policy and the
   live verdict again before journaling the switch. No on-host rebuild.
4. If `backend/` is unchanged, only the workspace is restarted. The full
   runtime remains on its previous release. Otherwise the exact `backend/`
   Git tree must already be approved for **both** forward and backward
   compatibility, and the evaluator bytes must match. A development CI
   evaluator can differ from an optimized installed one even at identical
   source. Do not substitute binaries. Wait for idle capacity, stop admissions,
   recheck reservations, stop services, take a private offline backup and audit
   before switching. An admission barrier remains in place until the first
   successful candidate health check, including across reboot. A failed trial
   can be stopped without querying a broken controller while that barrier is
   held. A second check verifies the resumed integrations. The candidate runs
   only as the relevant service account.
5. [deploy-host](deploy-host) checks service pins, database format, worker,
   integrations, HTTPS HTML, assets and the anonymous dashboard. Failed health
   triggers rollback. Rollback restores binaries and services, **never** a
   database snapshot over live state. Failed revisions are not retried. A
   post-switch admission can delay full rollback until idle. Incompatible
   migrations and a compromised host are outside this model.

The controller and trusted operator account are part of the trust boundary.
This does not make repository code safe for hostile inputs. Keep write access
restricted. The supervisor does not upload history, change GitHub settings,
manage grants, activate registrations, or grant PRs deployment rights.

The supervisor uses the `self-v3` registration in the original `github/self`
mirror. This keeps the previous `self` and `self-v2` evidence addressable. Disable all
three old polling/reporting services before enabling their `self-v3`
counterparts. The old activation is not a fallback for new deployments.
Point the new track and GitHub working directories at the same mirror.
For standalone staging pass `self-v3` as the third argument; omitting it
still selects `self`.

## Before enabling

- Use Python 3.12+, Bash, Git, jq, curl, systemd and the dedicated controller
  and worker accounts. Review the paths in `deploy-host`. It expects root-owned
  `/root/danube-bootstrap/as USER COMMAND...` and `ops COMMAND...` wrappers
  that **drop privileges before** reading per-user environment or executing
  commands, the latter selecting the controller and linked worker environment.
  The existing installation must use absolute service pins, the `danube`
  user's private `github/self` mirror, the `danube-worker` account, and the
  configured TLS host. The scripts do not bootstrap this environment.
- Install reviewed copies of `deploy-host` and `stage-main` (0755) and
  `deploy.py` (0644) in `/usr/local/lib/danube-deploy/`, root-owned and not
  writable by either service account. Install the two `danube-deploy` units in
  `/etc/systemd/system/`. Do not enable the timer during installation.
- Create `/var/lib/danube-deploy` (root, 0700) for the private journal and
  `/var/lib/danube-public` (root, 0755) for one public file. Create
  `/home/danube/.local/state/release-inbox` as `danube`, 0700. Provision the
  reviewed worker pin in `/etc/danube/deploy-worker.pin` (root, 0600).
- For full releases, install a root-owned `deploy-hold.conf` in each of
  `/etc/systemd/user/danube-track@self-v3.service.d/`,
  `/etc/systemd/user/danube-pulls@self-v3.service.d/` and
  `/etc/systemd/user/danube-github-check@self-v3.service.d/`. Use exactly these
  two lines (including final newline) and reload the user manager:

  ```ini
  [Unit]
  ConditionPathExists=!/var/lib/danube-deploy-hold
  ```

  This assumes those are the only automatic admission paths. Disable other
  producers, including manual submissions, during full upgrades. Never delete
  the hold file by hand. A missing drop-in blocks full switches.
- Compare `deploy-host snapshot` to the actual running versions. Check
  `deploy-host idle` and `deploy-host health WORKSPACE FULL`. Record the
  deployed workspace's full `REVISION` as the baseline. Verify the currently
  running backend is compatible with that baseline; paths alone don't prove it.
- Put the following in `/etc/danube/deploy.json` (root, 0600), **replacing
  every placeholder**. An empty compatibility list permits only workspace
  releases. Never populate the list automatically from incoming code.

```json
{
  "repository": "crpier/danube",
  "publish_history": true,
  "activation": "REVIEWED_64_HEX_ACTIVATION",
  "baseline": "DEPLOYED_40_HEX_COMMIT",
  "initial": {"workspace": "/opt/danube/WORKSPACE", "full": "/opt/danube/FULL"},
  "compatible_backend_trees": []
}
```

For a one-time migration of a manual installation already at the current
commit, `adopt_baseline_artifact` can optionally pin the exact reviewed
SHA-256 of that commit's verified archive. Without it an unchanged tip is a
no-op. This only works at the initial pins before any deployment event, still
requires the original passing check, and can only replace the workspace.
Remove this optional field after the migration.

This policy explicitly permits publishing the workspace commit, timestamps,
kind and outcome of the last 20 deployments, **including failed revisions**.
The private journal also retains artifact digests, run IDs and release pins.
Expose only the static public file, never the state directory. On the exact
TLS host, add a `location = /deployments.json` with an `alias` for
`/var/lib/danube-public/deployments.json`, JSON content type, GET only and
`Cache-Control: no-store`. Preserve all existing security headers. Opt in on
**only** the dashboard HTML by inserting
`<meta name="danube-deployments" content="1">` immediately before `</head>`
at the edge, before compression. The origin asset stays byte-identical.
Remove publication before changing repository visibility. The overview's
**Live** indicator identifies the last healthy workspace, not a claim that
all service binaries were restarted at that commit.

## Operation and recovery

Run `node backend/checks/stage-main.mjs`, `python3 -B danube/test-deploy.py`
and `bash danube/test-deploy-host` from the repository root with synthetic
inputs first. Rehearse switching and recovery on an isolated host. Start with
`/var/lib/danube-deploy/paused` present. Run `systemctl daemon-reload` and
`systemctl start danube-deploy.service`, verify the baseline and publication,
then enable `danube-deploy.timer` with `--now` only after review. Removing the
pause file permits the next deployment. Recreate it to block new switches;
this doesn't interrupt an in-flight switch or disable recovery.

Inspect `journalctl -u danube-deploy.service` and the private journal before
intervening. If recovery cannot verify health, keep the old release and
backup, resolve the dependency and retry the service. Do not clear the journal
to force success. Protect backup archives in
`/root/danube-bootstrap/deploy-backups/`; never extract them as root. The
session ledger and transient GitHub grants are excluded. Monitor free space:
there is no automatic deletion of backups, inbox artifacts or releases. This
local backup is not an off-site disaster recovery plan.

## Crash rehearsal with verified kits

On the trusted development machine, use two independently verified CI archives
and their previously reviewed SHA-256 values. The test starts real controllers
with **new disposable state**, never a copy of the installation. It simulates
the host adapter and admission inputs, not systemd, GitHub or production traffic.
It kills the second controller during trial health, interrupts reconciliation,
replays the journal, checks the restored controller and confirms that the bad
candidate cannot trigger another switch. An evaluator mismatch must stop the
trial before switching. Run from the repository root as a non-root user with
absolute paths in `OLD_KIT` and `NEW_KIT`:

```bash
bwrap --unshare-all --die-with-parent --new-session --clearenv --setenv PATH /usr/bin \
  --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib /lib64 --symlink usr/bin /bin \
  --proc /proc --dev /dev --tmpfs /tmp --ro-bind "$OLD_KIT" /old --ro-bind "$NEW_KIT" /new \
  --ro-bind "$PWD/danube" /tools --chdir /tmp /usr/bin/python3 -B /tools/test-rollout.py \
  /old "$OLD_SHA256" /new "$NEW_SHA256"
```

This does not qualify upgrades of a populated database, a new evaluator or a
new schema. Leave the backend allowlist empty until those are reviewed.
