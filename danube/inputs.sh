# Shared by the local check and the offline PR fixture. Each caller chooses
# whether the Makefile and backend/ci come from the worktree or a fixed commit.
inputs=(
  --input backend/checks/repository/danube/pipelines/check.blood
  --input backend/checks/repository/version --input backend/package.lock --input backend/workspace.blood
  --input examples/approvals.json --input web/index.html --input web/package.json
  --input web/tsconfig.json --input web/vite.config.mjs --binary-tree web/src
  --project-trees backend/checks/observer backend/checks/qaowner backend/checks/slow
  backend/compiler backend/controller backend/evaluator backend/example/danube backend/fanout
  backend/flow backend/githubapp backend/gittransport backend/guest backend/guestdb backend/ingress
  backend/local backend/planning backend/report backend/sdk backend/signatures backend/snapshots
  backend/statefiles backend/units backend/vmprobe examples/clients spec/contracts web/checks
  web/public web/scenario
)
