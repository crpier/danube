# Require Danube CI on main

GitHub enforces merges. Publishing a check does not itself protect a branch.
The [ruleset](main-ruleset.json) is a proposal for `crpier/danube` only, not
an installation step. Do not apply it before the live check is working.

## Enable reporting first

1. Keep the existing branch reporter. Install a controller, CLI and recovery
   kit that understand gate receipts together. Old readers cannot audit these
   receipts, even if the PR service is later disabled. Keep the gate off until
   backup, offline audit and rollback all work with a compatible reader.
2. Install the reviewed [gate-cycle](gate-cycle) separately as operator code,
   not from a PR checkout. From the dedicated mirror, with the same environment
   and separate private read and reporting keys as `pull-cycle`, run
   `/trusted/gate-cycle NAME ACTIVATION --gate`. This admits builds and writes
   checks. Replace the PR service's ExecStart with this command, **not** a
   second poller. Do not change the pinned build recipe or run `--publish`
   against the same validation. Use one validator for this App/context.
3. Test on a new same-repository PR targeting `main`. The first poll admits
   the head and reports `Danube CI`. Revision 1 is queued, a later nonterminal
   revision is in progress, and a terminal result is success, failure or
   cancelled. Polling can skip intermediate states. Only original verdicts
   count; a manual retry cannot change a failed gate. Check the App ID, SHA,
   stable provider ID, counts and Details URL. Exercise a failing head and a
   corrected head. Do not introduce a deliberate failure on `main`.
4. Review the current repository ID, existing rules, GitHub App installation,
   owner recovery access and **exact** ruleset separately. With operator
   authorization, enable the rule on `refs/heads/main` and inspect the effective
   rules. Require the exact App ID, a PR, and strict up-to-date branches.
   No bypass actors, force pushes, deletion, or extra reviewer requirement.
   On a disposable PR verify GitHub reports a blocked merge while missing,
   pending or failed, and permits a current green head. Do not test by merging
   a broken PR. Fork execution and merge queues are not supported by this gate.

## Recovery and limitations

The operator can inspect or publish one active PR with
`danube github-check NAME ACTIVATION COMMIT --gate` (this can write). The CLI
reports delivery, not approval: a confirmed queued or red check also exits 0.
GitHub keys the required context by App and commit, not PR number, validator
or base SHA. Danube refuses to adopt another original's check, including a
second PR at the same SHA. GitHub may still show an earlier green status on
that SHA. Keep strict base freshness, use fresh commits after changing a
validator or base, and do not rely on this rule for per-PR approval or to
invalidate an existing status after a policy change.

Each write records an intent before contacting GitHub. On an uncertain POST
or PATCH the next poll only reads the provider. A unique match confirms that
specific revision. A later poll can then advance it. For a closed or moved PR,
stop the poller, provision the original activation's reviewed reporting key as
for the regular reporter and use `danube github-check NAME ACTIVATION COMMIT
--gate-reconcile` with the original child registration. This only inspects an
existing unknown intent; it cannot start another write. Remove the temporary
key after verifying the result. If no exact match appears (including a crash
before sending), inspect the provider and permissions, retain the receipt,
correct the issue and submit a new head SHA. Never clear a receipt or retry
an ambiguous write. An outage blocks a new unchecked head; it does not revoke
a check GitHub has already accepted.

Offline rehearsal from `backend/` with a disposable runtime and test bundle:
`DANUBE_TEST_PULL_GATE=1 node checks/github-private.mjs`. It uses synthetic
credentials, isolated Git and a simulated provider, not GitHub enforcement.
