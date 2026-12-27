# Inspect a run

Use the CLI configured for the installation that owns the run. Replace `RUN_ID`,
`JOB` and `ATTEMPT_ID` with the identifiers from the check and its status.

```sh
danube doctor --worker
danube status RUN_ID
danube tests RUN_ID JOB
danube logs ATTEMPT_ID
danube timings RUN_ID
```

A job can have several attempts. Use the attempt ID for the log you want, not
just the job name. For a teammate who only needs to diagnose one check, grant
[scoped inspection](../backend/README.md#inspect-a-job-in-solid) instead of
sharing the installation's credentials.

## Retry or start over?

[Retry a failed check](../backend/README.md#retry-a-failed-check) if you want to
repeat the same inputs. If you've edited the code or changed a dependency,
create a new check. A retry isn't a way to pick up a moving branch.

## Before maintenance

Check for active work. Follow the [offline backup procedure](../backend/README.md#offline-backup-and-restore)
and [rehearse a restore](../backend/README.md#rehearse-a-restore-offline) in a
separate directory. Preserve the matching evaluator and worker identities.
Don't run two controllers against the same state or initialize a new database
in place of one you're trying to recover.
