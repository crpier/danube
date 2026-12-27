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
