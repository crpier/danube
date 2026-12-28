# Contributing to Danube

Start with a small, reproducible change. For a bug, describe what you ran,
what you expected, and what you saw. Use a synthetic repository and redact
private paths, credentials and run data. For a change to pipeline semantics,
worker permissions or the public API, open a discussion in an issue first.
See [SECURITY.md](SECURITY.md) for sensitive reports.

## Local checks

- **Web:** use Node.js 24.12+ and npm. From `web/`, run `npm ci`,
  `npm run build`, then `node --test checks/*.test.mjs`. For UI changes,
  also run `node checks/browser.mjs` with Chromium installed. See the
  [browser prerequisites](web/README.md#verification). For hosted dashboard
  changes, also run the [offline dashboard checks](web/README.md#slow-dashboard-exercise).
  These exercise the packaged client rather than the scenario preview.
- **Backend:** use Blood 0.0.23. From `backend/`, run `blood check`,
  `blood lint` and `blood test --engine native --dev` with the
  [backend prerequisites](backend/README.md). Run compiler commands one
  at a time in each workspace. Do not use a production state directory.
- **Pipeline:** [Danube's own CI](danube/README.md) needs a separately
  prepared Linux worker. It is not a prerequisite for sending a patch.

Include the tests you ran and anything you couldn't exercise in your pull
request. Add a regression test when practical. Keep generated binaries,
node_modules, worker identities, state and logs out of the diff. Don't assume
that opening a pull request grants it execution on a project worker.

Contributions are made under the [MIT license](LICENSE). Keep third-party
license notices with their respective materials.
