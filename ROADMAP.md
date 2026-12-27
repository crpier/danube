# Roadmap

## Working locally

- Run [Danube's nine-job pipeline](danube/README.md) on reviewed source inputs.
- Build the backend and web clients, test the packaged controller and verify a restart.
- Track a Git branch, inspect failures and retry the original inputs. Use direct
  or SSH workers for [supported profiles](backend/README.md).

## Next: run this repository on dedicated infrastructure

1. Reproduce the worker toolchain on a fresh Linux VPS without KVM.
2. Connect same-repository pull requests to reviewed CI and report results
   back to GitHub. Do not execute arbitrary fork code on project workers.
3. Build the actual merged revision. Deploy only a verified candidate under
   an explicit policy that pull-request code cannot modify.
4. Exercise recovery independently of the controller being upgraded, including
   incompatible database changes and interruptions during rollout.

## Later

- Optional local Git hooks using the same pipeline recipes.
- Explicitly public, sanitized build evidence separate from private diagnostics.
- Additional worker platforms and on-demand capacity.

These are goals, not release commitments.
