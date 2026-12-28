# Roadmap

## Working locally

- Run [Danube's nine-job pipeline](danube/README.md) on reviewed source inputs.
- Build the backend and web clients, test the packaged controller and verify a restart.
- Track a Git branch, inspect failures and retry the original inputs. Use direct
  or SSH workers for [supported profiles](backend/README.md).

## Running on this repository

- [Danube checks itself](danube/README.md#automatic-same-repository-checks)
  on a self-hosted Linux worker without KVM. A GitHub App polls same-repository
  PRs and reports their results. Merged commits get fresh builds on `main`.
- The [shared dashboard](docs/dashboard.md) shows published checks without
  sign-in and additional history or diagnostics to authorized readers.
- [Candidate staging](danube/README.md#stage-but-do-not-deploy-a-main-candidate)
  verifies a passing `main` build. Deployment is still an operator action.

## Next

1. Improve check reliability under load and qualify required checks for branch protection.
2. Rehearse restores from off-site backups, keeping browser sessions out of backups.
3. Automate upgrades under a deployment policy that pull-request code cannot modify.
   Verify the candidate again at rollout and test independent recovery after
   interruptions and incompatible database changes.
4. Extend scoped access to historical diagnostics without exposing private logs.

## Later

- Optional local Git hooks using the same pipeline recipes.
- Additional worker platforms and on-demand capacity.

These are goals, not release commitments.
