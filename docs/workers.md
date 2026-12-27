# Choosing a worker

Choose **where a task runs** separately from **what it can run**. Use a local
worker for a first check. For another machine, follow the
[SSH setup](../backend/README.md#remote-casket-worker-over-ssh) to pin the host
and restrict the remote command. SSH authenticates the connection; it doesn't
isolate the job from the worker's kernel.

| Workload | Profile | KVM |
| --- | --- | --- |
| [Compile development binaries](../backend/README.md#build-danube-development-binaries) | `Blood0023Native` | No |
| [Run native tests only](../backend/README.md#run-native-tests-without-kvm) | `Blood0023Restricted` | No |
| [Build, test and package Danube](../danube/README.md) | `Workspace0023` | No |
| [Run tests in a disposable guest](../backend/README.md#run-the-full-native-suite) | `Blood0023Kvm` | Yes |

The image pin and execution budget must match the selected profile. The
workspace image adds Node, Chromium and artifact transfers. Its browser runs
without WebGL, so test GPU rendering separately on suitable hardware.

Use reviewed source and non-sensitive inputs. Keep signing keys and deployment
credentials off workers. Shared-kernel jobs are for trusted development code;
the disposable guest profile is not a production isolation certification either.

## Move a workspace worker offline

From a trusted Linux x86-64 build host with the verified workspace tree and
base worker tools, stage `make bundle WITH_WORKER=workspace OUT=/new/bundle`
in `backend/`. Follow the [offline install procedure](../backend/README.md#install-a-fresh-worker-offline)
with `danube worker-install /private/new-worker --runtime workspace`. Use an
independently authenticated bundle and a private transfer. The CLI hashes the
1,214,545,920-byte workspace archive **before** extraction, verifies the
installed tree and creates a fresh identity. Never transfer an enrolled worker
directory or a controller database as a substitute. Keep the archive private;
review redistribution rights separately before sharing tools.

This avoids rebuilding the image from the target host's package versions. The
host still needs a compatible Linux kernel, unprivileged nested user namespaces,
bubblewrap, GNU tar and core utilities, a systemd user manager and delegated
cgroup v2 limits. Verify the [full build](../danube/README.md#direct-execution)
on the target; a successful extraction alone does not qualify the server.
