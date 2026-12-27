# Your first check

Start with a dedicated Linux x86-64 development account and a disposable
repository. The web preview needs only Node and npm, but a real worker also
needs the pinned toolchain and a private state directory.

1. **Build the tools.** Follow [Build and test](../backend/README.md#build-and-test)
   for Blood 0.0.23, the locked packages, Wasmtime and the four executables.
   Check user namespace support before evaluating a pipeline.
2. **Prepare the bundle.** Follow [Stage a development installation](../backend/README.md#stage-a-development-installation).
   Include the pipeline tools and Python worker for the wheel example. An archive
   produced by the self-build alone doesn't include those dependencies.
3. **Install offline.** Use a fresh private directory and follow
   [Install a fresh worker offline](../backend/README.md#install-a-fresh-worker-offline).
   Never bootstrap over existing controller state.
4. **Exercise a failure.** Follow [Build a wheel and retry a Git check](../backend/README.md#build-a-wheel-and-retry-a-git-check).
   Review the source preview before accepting it. The retry should fail on the
   same inputs; the corrected commit should produce a different, passing run.

For subsequent runs, keep the same installation, state and worker identity.
Use [Operations](operations.md) to check their status and inspect the results.
