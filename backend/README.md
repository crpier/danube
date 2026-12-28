# Danube local development build

**Already have a private bundle?** See [Install a fresh worker offline](#install-a-fresh-worker-offline)
or run `danube help start`. `danube --help` and `danube help check`,
`git`, `logs`, `retry`, `roster` and `checks` work without a running controller.
The [Python walkthrough](#build-a-wheel-and-retry-a-git-check) goes from
a local build to a tracked Git check with logs, reports and a retry.
For a separate reader account see [Inspect a job in Solid](#inspect-a-job-in-solid).

The [example pipeline](example/danube/pipelines/check.blood) checks two
version files independently. `verify` consumes both successful stdout
values and checks that they match. A failed check blocks `verify` while
its sibling continues. A job can have up to two attempts, including one
verified pre-start replacement or one opt-in manual retry.

**Use only for trusted development.** Run reviewed code with non-sensitive
inputs. Workers can see commands and inputs; the controller retains captured
output. There is no automated SSH key provisioning, qualified VM isolation,
job secret delivery or protected operation.

Keep the controller, private state and per-server bearer credentials private.
Expose only the allowlisted HTTPS workspace routes, never the development API.
The local viewer and the optional [GitHub dashboard](ingress/github-login.md)
are read-only. Publishing selected results to guests is a separate opt-in.
A signed-key session needs explicit authorization for any retry.

## Build and test

Use the official [Blood 0.0.23 Linux x86-64 archive](https://github.com/anomalyco/blood/releases/tag/v0.0.23)
(SHA-256 `22bc7b4896607dfc0d69dab91db54416b94367b81646e77d12054f682866ec9a`)
and Clang 23. Keep the matching `std-store` beside `blood` and put its
directory on `PATH`. The backend workspace and both sandbox compiler
templates pin `0.0.23`. Point `DANUBE_BLOOD_DIR` at the directory containing
that executable and its store. The isolated compiler sets
`BLOOD_TOOLCHAIN_AUTO=0` and has no network access. It mounts the release's
`std-store/k2-std` read-only at the standard-library cache path inside
its disposable home. Keep the release tree intact. No writable compiler
cache or developer home is shared between builds. A mismatched compiler
must fail before producing a plan. The [package lock](package.lock) pins all ten Blood dependencies
to `f3fc22cb0beab5bef698feaf274a7d472deb61af`.
Install the system **libsodium** library and development linker files for
the CLI, controller and native tests. This build used 1.0.22 (`libsodium.so.26`).
Every host running `danube` or `danube-controller`, including remote workers,
needs the linked runtime. Check `ldd ./danube ./danube-controller`
before upgrading. The development bundle relies on the host library.
Run from `backend/`:

```sh
blood pkg fetch
blood check
blood test --engine native --release
blood lint
blood build controller.main -o ./danube-controller
blood build local.main -o ./danube
blood build report.main -o ./danube-report
```

Use the native **release** test command above for the full suite. For a fast
domain-only check use `blood test flow`.

The evaluator uses the Linux x86-64 ABI of the
[Wasmtime 51.0.2 C API](https://github.com/bytecodealliance/wasmtime/releases/tag/v51.0.2).
Use the exact `wasmtime-v51.0.2-x86_64-linux-c-api.tar.xz` archive
(SHA-256 `f3ba9833ebf8de262d21e1fa0c3ad584911d4525719d17c4ad912edf3efdfd72`). Set
`DANUBE_WASMTIME_LIB` to its absolute, trusted `lib` directory. The CLI
requires the regular `libwasmtime.so` file from that archive (SHA-256
`96045a782800c9ac6e3cfcd1fc7892961e16adde90919922d99c7a6a2c0f6520`).
Every evaluation, including a precompiled `--plan`, needs Bubblewrap,
`prlimit`, unprivileged user namespaces and a trusted executable temporary
filesystem with space for the staged evaluator, runtime and module
(allow 42 MiB per concurrent pass). A killed process may leave a private
`danube-pass-*` directory there.
Set `BLOOD_WASM_LD` to the absolute `wasm-ld` path if it is outside `PATH`.
Build the two example guests and the deliberately slow test variant:

```sh
export DANUBE_WASMTIME_LIB=/absolute/path/to/wasmtime-v51.0.2-x86_64-linux-c-api/lib
LIBRARY_PATH="$DANUBE_WASMTIME_LIB" blood build evaluator.main -o ./danube-evaluate
blood build guest --target wasm32-unknown-unknown --emit cdylib -o ./check.wasm
blood build bridge --target wasm32-unknown-unknown --emit cdylib -o ./fanout.wasm
blood build slow --target wasm32-unknown-unknown --emit cdylib -o ./slow.wasm
```

The browser build and process checks need Node with TypeScript stripping
and `node:sqlite` (tested on 26.13.1). Install web dependencies once.

```sh
npm ci --prefix ../web
npm run bundle:local --prefix ../web
node checks/guest.mjs
node checks/selection.mjs
node checks/restart.mjs
node checks/viewer.mjs
node checks/stream-pressure.mjs
node checks/storage.mjs
node checks/notifications.mjs
node checks/https-notifications.mjs
node checks/https-notifications.mjs --mail
```

The [guest check](checks/guest.mjs) builds a Blood observer to check the
native evaluator's filesystem, environment and stdin. It also verifies
zero imports, deterministic replay, module digests and refusal cases.
The [selection check](checks/selection.mjs)
uses a disposable Git repository with different staged and working files.
It requires `/usr/bin/git` (tested with Git 2.56.1). The
[restart check](checks/restart.mjs) uses a temporary private directory and kills
only its own child controllers. It checks exclusive ownership, duplicate
commands, two concurrent attempts, recovery after an unacknowledged result,
out-of-order completion, dependent work, terminal state, replay from an
earlier cursor and the frontend's actual `runView`, `frame`, `apply` and
`validate` functions. It recovers 36 active runs across two pages.
After the controller stops, independent SQLite checks
integrity and foreign keys. The check also exercises dev-1 upgrade,
rollback on invalid history and refusal of active or future formats.
Native tests cover invalid graphs, both result orders, cancellation
races, failed writes and missing transition history.

The [storage check](checks/storage.mjs) uses Bubblewrap and a private
4 MiB tmpfs to exercise actual `ENOSPC` errors without filling a host
volume. It checks assignment and completion failures with zero, one and
two filesystem blocks free, retries on the same connection and after
restart, upgrade rollback, failed backup and restore isolation. It needs
Linux user namespaces and the `/usr/lib` layout used by the development
host. These process and filesystem tests cannot establish power-loss safety.

The [interrupted upgrade check](checks/upgrade.mjs) also needs the native
worker, compiler and `/usr/bin/prlimit`. It simulates `danube-dev-2` by
removing later tables from a private installation with an open retry.
It limits the migration process's file size so Linux interrupts a WAL
write after 9, 14 or 20 complete frames and part of the next. Danube
must recover each copy before the independent SQLite integrity check.
The transition history, inbox item, original failure, decision revision
and deadline must survive. Repeated retry requests must yield the same
receipt and a single replacement attempt.

### Native worker prerequisites

Use Linux x86-64, unprivileged user namespaces, a running systemd user
manager with delegated cgroup v2 controllers, GNU tar and coreutils. Tested
on systemd 262.2. Build as the dedicated worker user. Install Git, Node,
Python 3, Blood 0.0.23 and [Crane](https://github.com/google/go-containerregistry/tree/main/cmd/crane)
on the build machine. Set `BLOOD` and `CRANE` to absolute paths if needed.
Choose a **new** absolute directory outside the checkout and controller
state. Its parent must exist. Use simple path components without spaces.

```sh
export DANUBE_NATIVE_DIR="$HOME/danube-native"
make native OUT="$DANUBE_NATIVE_DIR" PYTHON_UV=1
node checks/standalone.mjs
```

Omit `PYTHON_UV=1` for Alpine 3.22 only. The [installer](native/build.sh)
fetches pinned Casket and bpack Git trees, builds Blood executables, runs
the upstream scratch writer tests, and checks exported linux/amd64 archives
before extracting the toolchains. Archive bytes can vary by exporter:
investigate a checksum failure before changing any pins. Keep the directory
private (0700), stable and exclusive to this installation. Never copy a
provisioned identity to a second worker. No registry access at job time.
There is no Docker execution path. Drain all old attempts before switching
versions, provision fresh enrollments, and reapprove their new pins.

[Casket](local/casket.blood) is a cooperative execution prototype. Danube
generates the action itself, checks the executable digest and toolchain
contents, and launches a transient `danube-ID.service` with private
networking, 64 MiB memory, no swap, 32 tasks and a 50% CPU quota. Only
service jobs share that private loopback. The Linux adaptation maps the
job to UID/GID 65534, drops capabilities and keeps the 2 MiB writable
workspace non-executable. The wrapper checks effective restrictions before
materializing files. The transient unit limits the full supervisor to 40
seconds; the client command has 15 seconds. Do not run hostile workloads,
grant secrets or rely on protection from the worker operator.

For larger cooperative jobs on a **direct local worker**, the operator
can select `DANUBE_LOCAL_BUDGET=build` on the process that prepares work:

```sh
DANUBE_LOCAL_BUDGET=build danube doctor --worker
DANUBE_LOCAL_BUDGET=build danube check --input version
DANUBE_LOCAL_BUDGET=build danube supervise --once
```

The build profile allows **120 seconds** per command, 512 MiB of
memory, 64 MiB of non-executable scratch, one CPU and 64 tasks per
attempt. The full unit has 145 seconds. Allow for two simultaneous
attempts. `doctor --worker` reports `local_limits`. The choice applies
to every direct preparation by that process. For queued work set it
on the supervisor. Enqueueing alone does not select a budget. A fresh
attempt can use a different budget; a prepared sandbox records its
original choice, including for collection after a restart. The worker
verifies the effective cgroup before starting Casket. See the [restart
exercise](checks/native-budget.mjs), which needs the Python toolchain.

`DANUBE_LOCAL_BUDGET=live-build` uses those same limits and enables
[provisional command output](#following-a-local-attempt) for eligible
log-only tasks. This option is restricted to direct local preparation.

`DANUBE_LOCAL_BUDGET=large-build` keeps the build compute limits and
raises the individual artifact limit to 8 MiB on a direct worker. It
does not enable provisional logs. The operator must select it separately
for fresh jobs that consume artifacts larger than 1 MiB.
For up to 32 MiB, use `DANUBE_LOCAL_BUDGET=bulk-build`. This profile
allocates 128 MiB of scratch space and keeps the build CPU, memory,
process, command time and log limits. See [storage requirements](#artifact-limits-and-transfer).

For **enrolled local and inbound SSH workers**, the worker operator
can select the same compute limits at enrollment:

```sh
danube worker-admin WORKER_DIR init NATIVE_DIR --slots 1 --budget build
```

Changing the profile requires a new enrollment. The worker checks the
prepared profile again before launch. The driver cannot select it via
an assignment or `DANUBE_LOCAL_BUDGET`. `doctor --worker` reports
`capacity.budget` for build enrollments and `local_limits` for all
profiles. Inbound SSH collection allows 155 seconds for the worker and
transfer. [Worker-initiated SSH](#worker-initiated-ssh) requires the build
profile on both the enrollment and the signed route.

Build-profile shell jobs get 128 KiB for stderr. Stdout carries the
job's value and stays bounded to 2 KiB unless the task selects
`stdout:ci.log_only()`. In that mode the two streams share 130 KiB,
with at most 128 KiB per stream. For verbose shell jobs, `bulk-build`
allows up to 1 MiB per stream [within a shared budget](#larger-build-logs).
A direct build can return one
[artifact](checks/build-artifacts.mjs) of up to 1 MiB. To allow this
on an enrolled local or SSH worker, use `--budget build-artifacts`
at enrollment. The [inbound SSH exercise](checks/worker.mjs) imports the
result on the local route. The [worker-initiated exercise](checks/linked-artifacts.mjs)
uses signed preparations and results in both runs. Ordinary `--budget build`
and guest inputs keep the 32 KiB limit. Native scratch checks use the
selected worker's artifact input limit.

[Inventory](local/native.blood) under `attempts/` contains private inputs,
launch evidence and captured results. `container` in receipts identifies
the prepared sandbox, `image` the pinned toolchain configuration, `engine`
the worker path and identity, and `daemon` the shared capacity fingerprint.
The service records `memory.events` before exit. Collection checks the
launch and result checksums and waits for unit retirement. Missing evidence
retains capacity; never delete a live inventory to recover a slot. Inspect
`journalctl --user -u danube-ID.service` and the worker journal. A memory
kill fails the job even when the parent reports success. No product is
accepted in that case.

Drivers stage private requests and inputs outside the inventory lock.
Immediately before publication the worker checks capacity and duplicate
attempts again under the lock. A durable launch marker bars another
start and removal of an unstarted preparation, even if systemd has yet to
create the unit. Retirement checks that the unit is inactive and then
rechecks the exact expected state under the inventory lock before moving
the directory out of `attempts/`. A short job's collector looks for a
result every 5 ms for the first half second and every 40 ms thereafter.

`danube status RUN` shows `memory: "out_of_memory"` or `"no_kill"` alongside
the actual exit code, including on the previous failed attempt. Exit 137
alone does not establish a memory failure. Older reports without the field
remain readable and replayable. Upgrade the controller, driver and worker
together: new reports require this observation.

For cooperative shell commands the inner watchdog writes `Command timed
out after 15 seconds` (120 for builds) to stderr when its deadline fires.
The command still exits 137. A script that directly exits 137 gets no
such message. Treat the message as a diagnostic: job code controls its
own stderr, and output limits or an interrupted supervisor can prevent
delivery. The kernel memory observation and signed lease expiry are
checked separately.

### Probe disposable KVM guests

Run `bash checks/kvm.sh` here with `DANUBE_NATIVE_DIR` set. This optional
experiment needs a systemd user manager with cgroup v2 CPU, memory
and task limits, unprivileged `/dev/kvm` access, Bubblewrap, a readable
`/usr/lib/modules/$(uname -r)/vmlinuz` (or `DANUBE_VM_KERNEL`), GNU cpio,
`/usr/bin/node`, QEMU x86-64, SeaBIOS and libvirt with `virtqemud` and
`virtlogd`. For a private installation, `DANUBE_VM_PREFIX` can name a
trusted extracted `usr/` tree overlaid read-only inside Bubblewrap.

Build `./danube` and `./danube-controller` first. The test compares two offline initramfs assemblies,
exercises signed updates in temporary worker state and kills the host
process during boot, after controller assignment but before the host
journal write, after dispatch and after result acceptance. No checkout or worker
credentials enter the guest.
Normal CLI execution uses cooperative workers. The disposable guest lab
supports [SQLite](#check-an-artifact-through-a-disposable-sqlite-service)
and [scratch](#place-one-scratch-check-in-a-disposable-guest) checks.
Each requires route approval and a separate grant naming the run.

With the host helper built, `DANUBE_BACKEND=$PWD ./danube guest limits`
checks a disposable user scope without booting a guest. Expected limits
are 1 GiB RAM, zero swap, 128 tasks and 150 ms of CPU per 100 ms period.
`bash checks/guest-limits.sh` also checks refusal of a changed quota.
Qualification includes the session daemons and QEMU in the same scope.
The host verifies the live emulator's group and Unix socket peer identity
before accepting readiness. The [per-domain test](checks/guest-scope.mjs)
keeps the controller and observer outside each fresh scope. A separate
[fault injection test](checks/kvm.mjs) shares a single scope across its
sequential probes and temporary controller. The guest itself has one
virtual CPU and 384 MiB of RAM.

`node checks/probes.mjs` exercises the same controller protocol without KVM.
The [development API](flow/offers.blood) uses private pipes or worker-only
`POST /dev/workers/probes`. The fixture creates a restricted fleet and pins
`guest-publisher.pub`, `guest-observer.pub`, `guest-profile.json` and `guest-profile.json.sig`
in temporary controller state. Keep those trust inputs separate from the
worker. The controller verifies the signature before reservation and again
at handoff. A changed fleet revision, cancellation, expired profile, reused
boot ID or missed eight-second deadline prevents a fresh assignment.

One controller-wide slot holds a synthetic check from reservation until
retirement. Replaying a receipt never permits another dispatch. A separate
[observer process](vmprobe/witness.blood) checks the private session,
processes, cgroup, journal and channel cleanup. It signs the controller's
exact outstanding offer with a dedicated Ed25519 key. The controller
pins this key at reservation and verifies it again at readiness. Keep the
original observer available through cleanup even when rotating keys.
The host and observer share a trusted OS account in this lab. A missing
or invalid signature keeps the slot occupied even after timeout. Audit and
backup verify historical signatures. Restore preserves evidence, excludes live
profile configuration and refuses mutations from the old generation.
The lab database accepts at most 4,096 guest records, including failed
preparations. Only a guest offer with a job grant can advance a pipeline.
Audit and history verification read 32 records per page and keep one
continuous history across pages. The 64 MiB database backup limit still
applies and can be reached sooner. Older binaries with the 1,024-record
limit cannot audit or restore a longer history. Keep a verified backup
before crossing that boundary. `node checks/probes.mjs --history` tests
1,025 reservations and signed retirements with a simulated observer,
including signature changes, history comparison, backup and restore.

For end-to-end binary transfer, SQLite and scratch execution, set the source compiler variables
`DANUBE_BLOOD_DIR`, `DANUBE_RUST_LIB` and `DANUBE_WASMTIME_LIB`, build
`./danube-evaluate` and run `DANUBE_VM_TRANSFER=1 bash checks/kvm.sh`.
With the optional Python tools, add `DANUBE_VM_WHEEL=1` to exercise the
[offline wheel builder](checks/guest-wheel.mjs) and recover a signed
product before and after the controller commits it.
This also needs a verified bpack installation and GNU x86-64 binutils
that reproduce the pinned fixture (tested with 2.47).
`DANUBE_VM_TRANSFER=1 node checks/probes.mjs` exercises the HTTP handoff,
restart and restore with the same build and no hypervisor. It also checks
the live inventory boundary at 32 and 33 guest records, then verifies
the same artifact through the offline pruning preview.
The [fixture](checks/guest-input.mjs) builds a 32 KiB test file in a
fresh local project. In a private copy of that controller, the test pins
one generation, domain UUID, signed profile digest and complete producer
receipt in `guest-input.json`. Only the fresh assignment reply carries
bytes. Inside Casket, a [Blood service](guestdb/main.blood) commits the
attempt nonce and opaque file to a fresh `bsqlite` database in private
`/tmp`, closes and reopens it, then listens on `127.0.0.1:8080`. The
client checks readiness, a missing key and an exact lookup. It requires
successful service exit and compares every byte. The host independently
verifies the reply. The service accepts fixed-length keys only. No SQL,
database files, scripts or executable authority travel with the data.
The host journal and historical receipts keep the reference and digest.
Reusing the domain cannot retrieve the payload. This development path
requires an original, successful, retained direct local build without
registered sources, imports or candidate inputs. At admission, reservation
and handoff the controller replays the producer history and checks the
original submission against its retained snapshot, module digest and any
signed helper pins. Missing evidence prevents fresh work. A matching
receipt remains readable without another transfer. Use only disposable
test data: the worker credential and the lab host remain trusted.

### Qualify a signed guest bundle offline

Use an independently trusted publisher and an isolated development host.
Bundle management runs locally, outside the controller. On the build
machine, use a verified native installation and a new output directory.
The assembly uses GNU tar, GNU cpio and gzip. `make guest-bundle` also
builds the host helper `./danube-vm-probe` and the guest-only database
service `./danube-guest-db`. The host requires `danube-probe-sqlite-v1`
readiness. Drain existing work and qualify a newly signed bundle with
a higher serial when upgrading from the old echo service. Review redistribution terms
before sharing the kernel, toolchain or Casket.

```sh
export DANUBE_NATIVE_DIR=/absolute/path/to/native
bundle=/absolute/path/to/new-bundle
make guest-bundle OUT="$bundle"
./danube guest manifest "$bundle" 1 "$(date -u +%FT%TZ)" \
  "$(date -u -d '+7 days' +%FT%TZ)" > "$bundle/manifest.json"
# After reviewing the exact pair, on the external publisher:
ssh-keygen -Y sign -n danube-guest-bundle-v1 -f /private/publisher "$bundle/manifest.json"
```

Transfer `kernel`, `initrd`, `manifest.json` and `manifest.json.sig`.
Keep the publisher private key off the worker. Obtain its Ed25519
public key independently. Build `blood build vmprobe.main
-o ./danube-vm-probe` from trusted sources alongside the CLI. To include
the host helper in the development package, use `make bundle WITH_GUEST=1
OUT=/absolute/new/installation`. The guest image stays separate. The host
needs the virtualization tools under `/usr` or a trusted `DANUBE_VM_PREFIX`.
Use a new private directory
outside the checkout and controller state.

```sh
export DANUBE_BACKEND=$PWD
policy=/absolute/path/to/new-guest-policy
./danube guest limits
./danube guest init "$policy" /trusted/publisher.pub
./danube guest install "$policy" 0 /absolute/path/to/received-bundle
./danube guest status "$policy"
./danube guest drain "$policy" 1 1
./danube guest enable "$policy" 1 2
./danube guest revoke "$policy" 1
```

`install` and `revoke` require the current serial. `install` checks the
signature, platform, protocol and canonical UTC validity interval (up to
30 days) before boot. Kernel and initramfs are each bounded to 32 MiB.
The candidate must complete a fresh loopback service check and retire
before the policy switches. A failed check preserves the previous choice.
`status` verifies the current active pair again without booting it.
Revocation works even when the installed bytes are damaged. The response
keeps the previous receipt with `revoked: true`. Only a strictly newer
signed serial can replace it. Serial revocation does not ban republication
of the same bytes under a higher serial. Retain the policy directory:
deleting or restoring older state loses rollback protection. Older bundle
directories and an interrupted installation may require manual cleanup.

`drain` and `enable` take the installed serial and the current
`gate.revision` shown by `status`. Availability starts enabled at
revision 1. Each change advances the revision. Drain closes the local
worker to fresh reservations and handoffs, including a guest already
booting. An assigned guest can finish and retire. A later enable cannot
rescue a previous preparation or input grant. Installing a newer serial
preserves the drain. A revoked serial cannot be enabled. A busy policy
lock means a decision or update is in progress; read status again before
retrying. Keep one trusted supervisor installation per policy directory.

### Run a controller-reserved guest probe

Use the development controller on the same host, with a restricted fleet
(`danube workers restrict`) and an installed, unrevoked guest serial. Keep
the controller's independently configured `guest-publisher.pub` and the
exact signed `guest-profile.json` and `guest-profile.json.sig` in its
private state directory. Provision a separate OpenSSH Ed25519 key pair
`observer` (mode 0600, no passphrase) and `observer.pub` in the worker
policy directory. Pin its public key as `guest-observer.pub` on the
controller. The [observer](local/guest_probe.blood) uses the normal
standalone or `DANUBE_PORT` controller connection. It needs the systemd
user manager and cgroup v2 with `memory.peak` and `pids.peak`.

```sh
./danube guest probe "$policy" 1
./danube guest inspect                 # outstanding offer, or null
./danube guest inspect "$domain"       # exact historical offer
./danube guest cancel "$domain"        # before assignment
./danube guest recover "$policy" "$domain"
```

`probe` prints the domain on stderr after reservation. One fresh
`danube-probe-DOMAIN.scope` runs the host agent, private session daemons
and emulator. The controller, policy directory and observer key stay
outside. A scoped handoff requires the pinned observer's OpenSSH
signature over `flow.guest_readiness` in `danube-guest-ready-v1`.
It binds the worker revision, host boot, controller reservation, profile,
input grant and guest boot. A scoped result requires a separate signature
over `flow.guest_result` in `danube-guest-result-v1`, binding the exact
assignment, output digest and usage sample. The controller rechecks each
verified packet inside its write transaction and retains both signatures
for offline audit. The observer signs the result after the scope exits
successfully and saves the signature and observation together before
delivery. If the key is lost before signing, the attempt has no result.
Recovery can still retire it when the original key becomes available.
Finish any earlier scoped probes with the old binaries before upgrading.
Records without a scope revision remain readable.

A successful response includes aggregate CPU microseconds,
peak memory bytes and peak tasks measured after QEMU exits, before the
scope finishes teardown. These measurements include guest preparation.
Missing or invalid counters, memory exhaustion and task-limit events
prevent success. An interrupted probe can have no usage sample.

To produce an exact qualification grant for review, choose **one** of
these modes on the development host:

```sh
./danube guest propose "$policy" "$serial" --input "$run" "$job" "$digest"
./danube guest propose "$policy" "$serial" --sqlite "$run" "$job" "$digest"
./danube guest propose "$policy" "$serial" --scratch "$run" "$job" "$digest" layout
```

Before printing a grant, the controller checks the publisher and observer
against its own pins, verifies the signed profile, reconstructs the
producer history and checks the current approval, custody and bytes.
An old linked build cannot use a later approval of the same worker.
The worker-only `POST /dev/workers/guest-preview` and standalone command
return the proposed identity without any payload or launch authority.
They do not require a free slot or install a grant. Reservation and
handoff repeat the live checks.
Inspect the packet and save its exact bytes including the final newline
in the controller state and a private grant file outside the repository.

For the optional test artifact, add `--input /absolute/path/to/grant`.
The grant is the exact canonical `flow.probe_packet` also installed as
`guest-input.json`, including `scope.host_boot` from the host kernel
boot ID, `scope.observer` from the public key's base64 field and
`scope.revision` from the current availability gate. Use a
fresh domain every time. The scope receives the artifact only after
the controller commits the assignment.

`--input` always echoes bytes as data, including executable files. It
cannot qualify a worker route. `--sqlite` uses a separate `guest-sqlite.json`
grant and verifies the database client output as well as the bytes. See
[SQLite service checks](#check-an-artifact-through-a-disposable-sqlite-service).
The [wheel builder](#build-a-wheel-in-a-disposable-guest) has separate
profiles and grants for a blob (`guest-wheel.json`) and a declared
module set (`guest-wheel-files.json`).

`--scratch /absolute/path/to/grant` requires a separate controller
`guest-scratch.json` grant with `scratch.manifest` and `scratch.index`.
By default only the [fixed fixture](checks/scratch.mjs) and its exact
bpack image are eligible. A publisher can replace that fixture with
[one reviewed program](#pin-a-different-guest-smoke-program).
The guest checks the executable digest before staging `/app` and runs it
with Casket, UID/GID 65534, an empty `/tmp` and networking disabled.
Success requires exit zero, empty stderr and exactly the pinned line
(`scratch` by default) plus a newline on stdout. The result digest binds
that output to the attempt.
This tests the guest execution path. It grants no pipeline placement,
review evidence or registry authority. Upgrade the host helper before
installing a new bundle with the extended readiness frame.

`cancel` fences assignment for that exact preparing domain. Cancellation
does not release capacity. The policy's `held` field records the domain
before scope creation. It blocks both new guests and bundle installation
through supervisor loss, even when the controller is unreachable. If the
controller already shows retirement and `status` still shows `held`,
recover that same domain to finish the local release.

Preserve `probe-DOMAIN.json`, `guest.json` and the original observer key.
`recover` checks the journal against the controller and waits for the
unit and cgroup to disappear. If the controller still lacks the result,
the observer may deliver the exact previously signed packet within the
original 20 seconds from reservation. It verifies the signature against
the recorded observer first. An accepted result survives a lost reply.
An expired, unaccepted result or an older unsigned journal cannot turn
an interrupted attempt into a success. Recovery never starts a VM,
repeats a handoff or signs a new result. A changed host boot, missing
journal, uncertain inventory or wrong key leaves the reservation held. No
automatic recovery across machine restart is available. The lab still
trusts the host account and cannot qualify hostile or protected work.

### Pin a different guest smoke program

Use this only for cooperative, independently reviewed test programs.
The publisher selects one standalone Linux AMD64 executable (64–32768
bytes) from an `app` artifact, its bpack manifest and index, and the
expected public stdout token (1–32 lowercase letters, digits or hyphens,
no leading hyphen). The token becomes part of the approval and job logs.
Use a private path outside the repository for the pin.

```sh
pin=/absolute/private/program.json
./danube verify-image "$run" "$job" "$digest" layout --guest-line checked > "$pin"
```

Inspect the bytes and expected behavior independently before signing.
Pass the **same file** to both commands on the bundle build machine:

```sh
make guest-bundle OUT="$bundle" GUEST_PROGRAM="$pin"
./danube guest manifest "$bundle" 2 "$(date -u +%FT%TZ)" \
  "$(date -u -d '+7 days' +%FT%TZ)" --program "$pin" > "$bundle/manifest.json"
```

Follow the [signing and installation steps](#qualify-a-signed-guest-bundle-offline)
with the next serial for that worker. Only the canonical pin enters the
initramfs. Installation boots the guest and compares its advertised pin
digest with the signed manifest before switching. This initial check
still runs the built-in loopback service without the application.

For the subsequent `--scratch` qualification, `guest propose` includes
`"line":"checked"` immediately after `scratch` in the grant. The controller and
worker compare it, the artifact and both image digests with the signed
profile. The guest checks the transferred bytes against its own pin.
Changing the program, image or expected output requires a new bundle,
qualification and route. An `--input` grant continues to echo bytes only.
The [integration fixture](checks/guest-program.mjs) includes a complete
32 KiB example and a refusal of a correctly signed mismatched profile.

#### Use an executable from a signed outbound worker

Start with an unscoped, approved outbound worker and an original
supervised build that has completed cleanup in the current generation.
The build must export `app` and have no registered source, imports,
candidate, shard or parent. Pack the resulting artifact as usual.
Select the producer's worker pin explicitly when making the program pin:

```sh
./danube verify-image "$run" "$job" "$digest" layout \
  --guest-line checked --from-link "$producer_pin" > "$pin"
```

The controller checks the signed build and retirement before printing
the pin. The worker-only `POST /dev/workers/guest-build` returns only
the checked receipt and builder identity. Inspect `builder.generation`,
`builder.pin` and `builder.approval` alongside the exact bytes, image
digests and expected line. Use this file for assembly, signing and
installation as above. Then qualify the same builder:

```sh
./danube guest propose "$policy" "$serial" --scratch "$run" "$job" "$digest" layout \
  --from-link "$producer_pin"
```

Install the reviewed `guest-scratch.json`, run `guest probe --scratch`
with that grant and approve the retired qualification as usual. The
route can test matching bytes built under that same approval. Each job
still needs its own producer receipt and exact grant. Withdrawal closes
the route to new work. Reapproval or restore requires a fresh build,
publisher pin, bundle and qualification. Existing direct-local pins and
the built-in fixture cannot authorize a linked executable.

### Build a wheel in a disposable guest

This development route packages one Python module or a declared file
set. Both profiles require the
verified `PYTHON_UV=1` native installation, KVM and the same independent
publisher and observer setup as [other guest probes](#run-a-controller-reserved-guest-probe).
Capture a nonempty module as a blob on a direct local worker before
restricting the fleet, or on an approved worker-initiated SSH connection
in the current generation. Only that blob crosses into the VM
after assignment. The module and resulting wheel each have a 32 KiB limit.

1. Review the [example package metadata](checks/guest-wheel.toml).
   Supply the publisher's approved `pyproject.toml` from outside the
   checkout. It must support `src/app/__init__.py` as the sole module.

   ```sh
   make guest-bundle OUT="$bundle" GUEST_WHEEL=/absolute/approved/pyproject.toml
   ./danube guest manifest "$bundle" "$serial" "$issued" "$expires" --wheel > "$bundle/manifest.json"
   ```

2. [Sign and install the bundle](#qualify-a-signed-guest-bundle-offline).
   The manifest pins the static `uv` binary. The initrd digest covers
   the metadata, tool and Casket action. Select a module receipt and
   review the exact output of:

   ```sh
   ./danube guest propose "$policy" "$serial" --wheel "$producer" "$job" "$digest"
   ```

   For a linked producer append `--from-link "$producer_pin"`. The
   [linked exercise](checks/guest-wheel-linked.mjs) uses a fresh capture
   after restore. Its exact worker approval must remain valid through
   handoff. Reapproving the same worker cannot revive an earlier grant.

   To package input from an enrolled Git branch, activate a reviewed
   capture job and approve a signed linked worker for **one**
   `--validation NAME ACTIVATION`. Give the job only the required data files. For example,
   `cat module.py > "$DANUBE_ARTIFACT"` copies one module without importing
   it. Keep the command in the reviewed definition. After a successful
   original branch check and signed worker cleanup, propose the route:

   ```sh
   ./danube guest propose "$policy" "$serial" --wheel "$producer" "$job" "$digest" \
     --from-link "$producer_pin" --validation "$name" "$activation"
   ```

   This also works with `--wheel-files`. Verify `linked_source.validation`
   against the reviewed job and recipe digest. The guest route pins them,
   the connected project, registration, activation, resume count and
   signed worker approval.
   Each grant still names an exact producer run, attempt and artifact.
   A later commit can supply new bytes through that same capture job.
   Pausing or replacing the registration blocks queued imports and new
   handoffs. After a resume, qualify a new route. A fresh qualification
   can use an earlier capture if its activation and worker approval still
   match. Completed wheel exports use historical evidence. Trials, reruns,
   scheduled runs, PRs, merge groups, tags and producers with imports
   are ineligible.

   The guest build is a separate operator-submitted run. Its result has
   no effect on the original Git verdict. Capture runs on a cooperative
   worker; use only reviewed commands and non-sensitive data. Neither
   this route nor a successful wheel build authorizes protected use.

3. Store that line in `guest-wheel.json` in controller state and a private
   worker copy. Run `guest probe "$policy" "$serial" --wheel /absolute/grant`.
   Compare `product` with an independently built wheel before approving
   the qualification with `guest allow "$domain" "$generation" "$revision"`.
   Qualification returns a digest and length only. The approved route
   can accept different modules with individual grants.
4. Use this sole task in a static pipeline:

   ```blood
   let task = ci.wheel_build("build", "Build wheel", ci.imported("probe"))
   ```

   Use the same `check --import probe ... --guest`, `guest grant` and
   `guest probe ... --job` procedure as [the SQLite check](#check-an-artifact-through-a-disposable-sqlite-service).
   After success, `danube artifact RUN build` writes the exact wheel to
   stdout. Treat it as untrusted data.

For a route qualified with `--validation`, select a successful capture by
its full Git commit ID. Run these commands in the reviewed packaging
checkout. The route chooses the source repository and capture job.

```sh
./danube check --guest "$pin" --from-check "$commit" --plan
# Review guest.linked_source.validation, producer, and imports[0].
# Copy the top-level source digest from that preview.
./danube check --guest "$pin" --from-check "$commit" --enqueue --expect "$source"
```

`producer` identifies the original check, including the subject commit,
definition and run. `imports[0]` identifies its successful attempt,
artifact and declared files. The top-level `source` covers the packaging
snapshot, exact import and guest route. A different commit or a changed
packaging definition requires another preview. Repeating the confirmed
command with the same available inputs returns the same queue receipt.
For a deliberately separate run, supply a fresh `--key TOKEN`. The guest
still requires an individual or batch grant before dispatch.

For a package with several modules, use a separate signed image and
qualification. The producer declares `artifact_files` in ascending order,
for example `["__init__.py","helper.py"]`. Each of up to eight names must
match `[a-z_][a-z_0-9]*\.py` and fit in 24 bytes. Include `__init__.py`.
Empty files are permitted. The entire `danube-files-v1` object, including
headers, must fit in 32 KiB. No subdirectories or executable flags.

1. Build with `GUEST_WHEEL_FILES=/absolute/approved/pyproject.toml`.
   Use `--wheel-files` for `guest manifest`, `guest propose` and
   `guest probe`. Store the reviewed qualification grant in
   `guest-wheel-files.json` and a private worker copy. The guest announces
   a distinct protocol at boot. An existing `--wheel` image or approval
   cannot accept a module set.
2. Use the same `--import probe` procedure with the complete object
   digest and exact ordered declaration:

   ```blood
   let modules = ci.imported_files("probe", ["__init__.py", "helper.py"])
   let task = ci.wheel_package("build", "Build wheel", modules)
   ```

3. The controller checks the file set at reservation and handoff. The
   host and guest verify every header and member digest before staging
   files under `src/app`. The result binds the ordered declaration
   alongside the input digest. Older controllers cannot replay this
   profile's history. Update all components before using it.

The [action](vmprobe/wheel.json) runs the pinned `uv build-backend build-wheel`
directly with networking off. No Python interpreter, module import or
repository build script is involved. The observer signs the source,
attempt, output digest and length. The controller checks staged bytes
before recording the job result and custody together. Operator export
replays the original assignment and verifies the qualification, source
and observer signatures, including linked producer retirement. Expiring
the input does not require deleting the wheel.
The development profile excludes downstream imports, delegated artifact
reads and candidates. Cancellation can leave a signed measurement but
creates no downloadable receipt. An interrupted
transfer can leave unreferenced bytes. A signed pending result can be
recovered within the original deadline. This profile grants no deployment
authority or SLSA level. Separate observer custody and hostile workload
qualification remain open.

### Check an artifact through a disposable SQLite service

Use the signed bundle above and a 1–32768 byte artifact. For a direct
local producer, make a retained build before enabling restricted placement
and propose a `--sqlite` qualification as above.

On a restricted controller, including after restore, you can instead
approve a worker-initiated SSH connection, make a fresh `--enqueue`
build on it and supervise it through cleanup. Use the producer's worker
pin in the proposal:

```sh
./danube guest propose "$policy" "$serial" --sqlite "$producer" "$job" "$digest" --from-link "$producer_pin"
```

The proposal names the exact signed worker approval revision. Use an
original, successful build from that approval with no registered source,
imports, candidate or shard. The controller checks the signed enrollment,
preparation, launch, result and retirement of the producing attempt.
An archived build cannot qualify, even if a fresh build has the same
worker pin and identical bytes. The SQLite service receives the artifact
as data. `--input` continues to require a direct local build.

After review, install the exact proposal line in
`guest-sqlite.json` in controller state and keep a separate private copy
for the worker. Complete the qualification and approve its domain within
five minutes while it is still the latest guest observation:

```sh
./danube guest probe "$policy" "$serial" --sqlite /absolute/path/to/qualification
./danube guest allow "$domain" "$generation" "$revision"
```

The returned pin fixes both the check and its source policy. A linked
route accepts only builds under the same uninterrupted producer approval.
Withdrawing it blocks new admissions, reservations and handoffs. Approving
the same worker again requires a fresh build and a new qualification.
Withdraw the old guest route before approving its replacement. Already
assigned attempts can report and retire.

Each run still needs an independent grant for its exact input. Use a
single static task in
`danube/pipelines/check.blood`:

```blood
namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.sqlite_check("lookup", "Database", ci.imported("probe"))
    plan.stages.push(ci.Stage { label:"Check", tasks:[task] })
}
```

```sh
./danube check --import probe "$producer" "$job" "$digest" --guest "$pin" --plan
./danube check --import probe "$producer" "$job" "$digest" --guest "$pin" --enqueue --expect "$source"
./danube guest grant "$run"
```

Review the line, install it as `guest-job.json` and pass an identical
copy with `guest probe "$policy" "$serial" --job /absolute/path/to/grant`.
The [batch procedure](#supervise-a-finite-batch-of-guest-jobs) also works.
Each VM receives a fresh database. The signed result binds the attempt,
artifact digest, service and exact `sqlite verified` output line.
`status` reports the service as `ready` and the client exit code as zero
only on verified success. The payload stays out of logs.

`guest batch --ready` skips queued jobs whose producer evidence or bytes
are unavailable. Inspect `queue` or `status` for `imports_blocked`.
Restoring missing evidence can make a job eligible again. A new approval
cannot revive a withdrawn source.

To exercise the [restore and linked worker check](checks/guest-linked.mjs),
run `DANUBE_GUEST_BUNDLE=/absolute/path/to/bundle node checks/linked.mjs`
with the outbound SSH and KVM test prerequisites. Use an unsigned bundle
from `make guest-bundle`. The fixture signs a private copy.

This [development check](checks/guest-sqlite.mjs) exercises an opaque
blob round trip. It accepts neither a prebuilt database nor user-supplied
SQL as database instructions. Files of any format, including executables,
remain data. A normal `ci.Service` named `sqlite` cannot replace the
fixed service. Scratch execution requires a different qualification,
approval and grant.

### Place one scratch check in a disposable guest

This development route exercises one retained `ci.scratch_check` against
the qualified executable and bpack image. At reservation and handoff the
controller reconstructs the OCI digests from the retained tar header
and verified artifact bytes before releasing the executable. The complete
[integration test](checks/guest-jobs.mjs) runs with `DANUBE_VM_TRANSFER=1`.
Use an isolated controller and either a direct local build made before
enabling restricted placement or a publisher-pinned outbound build as
described above. The artifact slot must be `app`, the import alias
`probe`, and the selected pipeline must contain exactly one static check.
No other executable, service, script, repository input, candidate,
registered source, linked rerun or retry policy is eligible.

1. Complete the separate `--scratch` qualification above. Within five
   minutes, while it is still the latest guest record, explicitly approve
   its domain using the generation and revision from `workers show`:

   ```sh
   ./danube guest allow "$domain" "$generation" "$revision"
   ```

   The returned `pin` identifies that qualification, signed profile,
   host boot, observer, worker gate revision and optional preparation
   limit. Approval uses the one
   controller-wide guest slot, shared with qualification. A changed
   gate requires withdrawal and a new qualification and approval.
   A different publisher signing the same bundle also requires fresh
   qualification. Startup rechecks the approved observation even after
   newer guests have retired.
2. Select the route explicitly. The same arguments with `--plan`
   instead of `--enqueue` preview the retained source digest.

   ```sh
   ./danube check --scratch probe "$producer" build "$digest" layout \
     --guest "$pin" --enqueue
   ./danube guest grant "$run"
   ```

   `grant` prints a proposed single-use grant. Inspect its run, source,
   job, recipe, original receipt, guest profile, domain and scope.
   The operator installs that exact line, including its newline, as
   `guest-job.json` in private controller state. Pass an identical copy
   to the supervisor. Keep both outside the repository.
3. Execute once and inspect the usual run, attempt logs and worker budget:

   ```sh
   ./danube guest probe "$policy" "$serial" --job /absolute/path/to/grant
   ./danube status "$run"
   ./danube logs "$attempt"
   ./danube workers budget "$pin"
   ```

`queue` shows `preparing` while the guest boots. `workers budget` includes
the run, domain, reservation time, handoff deadline and `fenced` flag in
`preparing`. Cancellation, withdrawal, another fleet change or deadline
expiry leaves the run in `cleanup` until disposal, including a cancelled
run that never received an attempt. A failed boot leaves
the job queued without consuming an attempt. `danube cancel RUN` closes the
run; `guest cancel DOMAIN` cancels only that preparation. Signed readiness
commits the assignment, guest binding and attempt reservation together
before the controller releases the executable. Losing the assigned
guest without a signed result fails the attempt at verified retirement;
no exit code or log is invented. A signed success can be visible while
`cleanup` still holds the slot. Use `guest recover` for that domain.
Ordinary workers cannot take over, report or free this slot. Guest jobs
remain ineligible for release evidence.

Before a new admission, the controller checks the current publisher,
signed profile, observer, bundle validity and remaining guest history.
An identical committed command can still recover its receipt during an
outage. For a queued job, `guest_blocked` in `queue` or `status` includes
a `guest_issue`:

| `guest_issue` | What to check |
| --- | --- |
| `observer` | Restore the public key for the observer that qualified this route. |
| `profile` | Check `guest-publisher.pub`, `guest-profile.json` and its signature against the original qualification. A new publisher needs a new qualification. |
| `validity` | Check the controller clock and signed validity interval. Replace an expired bundle. |
| `snapshot` | Check the retained job snapshot, module, library signatures and OCI image metadata. Other jobs on the route may still run. |
| `history_full` | This development controller has reached its limit of 4,096 guest reservations. Preserve the journal for audit. There is no online compaction. |

`workers budget PIN` reports `guest.remaining` across all qualifications,
jobs and generations, and a route-wide `guest.issue` when applicable.
Each new reservation uses one record, including administrative probes.
Retirement frees the slot but keeps the record. Automatic batches stop
at the remaining count; a longer manual list is refused. Queue inspection
does not contact the host or consume records. The controller checks again
at reservation and handoff. The final reservation can finish normally.

For a queue deadline, add `--queue-timeout SECONDS` to both `--plan`
and `--enqueue` (1–86400 seconds). The timeout is
part of the retained snapshot. It starts at the original controller
admission, includes backoff and boot time, and survives an enqueue
replay or controller restart. Omit it for an unlimited wait.

`queue` and `status` show `queue_deadline` in UTC. Signed guest
observations include the same deadline. A reservation or assignment at
the deadline is too late. The controller cancels a still-queued run and
any pending preparation together, and `status` records `queue_expired`
at the time of cancellation. Standalone operation catches up on the next
controller request. The slot stays charged through verified disposal.
If the deadline crosses during cleanup, the controller refuses a stale
retirement signature. The observer can sign once more after confirming
that only the cancellation timestamp changed. A timed-out preparation
does not count toward the route's failed boots.
Once assigned, a job keeps its normal execution deadline.

For this single-slot experiment, consecutive failed preparations apply
to **every queued job on the same approved route**. After verified disposal,
the first loss delays new grants and reservations for three seconds and
the second for six. `queue` and `status` show `boot_backoff`. Inspect
`workers budget PIN` for `boot_failures` (count, last domain, retirement,
`retry_at` and suspension). Once the delay ends, request a fresh domain.
The third loss sets `boot_suspended` with no automatic retry. Investigate,
withdraw the route, qualify a fresh guest and approve the new pin. Existing
runs keep their original pin; cancel and resubmit them explicitly.

The controller counts a retired preparation without an assignment or
explicit cancellation as a loss, including an expired handoff. A signed
assignment resets the count on disposal even if execution later fails.
Cancelling a run during preparation cancels the offer in the same transaction.
Cancelled offers and independent probes leave the count unchanged. New
job observations bind the qualification and prior count in `boot_policy`.
Finish in-flight guest jobs before upgrading the controller and observer
together. Older observations remain readable and start no delay.

To cap preparation frequency, append `--preparations COUNT SECONDS` to
`guest allow`, for example `--preparations 4 60`. The controller accepts
1–32 starts per rolling interval of 1–3600 seconds. This limit covers
the approved route across all runs and batches. A freshly qualified
replacement starts its own history.

Use `--fleet-preparations COUNT SECONDS` instead to carry the allowance
across guest route replacements. For example:

```sh
./danube guest allow "$domain" "$generation" "$revision" --fleet-preparations 4 60
```

The first such approval starts the window accounting. Earlier route-only
starts are excluded. **Every subsequent guest approval in this fleet
generation must specify the same fleet limit.** Withdrawal, a new bundle
or a different observer cannot reset usage. The new route still starts
with zero consecutive boot failures. `workers budget PIN` includes
`preparations.limit.scope: "fleet"` when this policy applies.
Restore starts an empty fleet and requires a new approval. Without either
option, an unmetered fleet leaves preparation frequency uncapped.

To charge a guest route to a project as well, specify a second rolling
window after the fleet limit:

```sh
./danube guest allow "$domain" "$generation" "$revision" \
  --fleet-preparations 4 60 --project-preparations tools 6 300
```

In this example the whole fleet can start four jobs per minute and
`tools` can start six in five minutes. Both limits must have room.
`workers budget PIN` reports the second count and retry time under
`project_preparations`. `guest batch --ready` selects at most the smaller
remaining allowance. The controller checks both again at reservation.

For connected Git wheels, `--project-preparations` must use the exact
project from `connect --repository` (up to 32 characters for this option).
For other inputs the operator assigns the project at approval. Its name
and limits are part of the route pin. After the first project approval,
every replacement in this fleet generation must name a project. A new
project gets its own limit. Returning to an earlier one requires its
original count and interval, and restores its outstanding charges.
Unlabelled starts before opt-in count only toward the applicable fleet
limit. A project name here is a scheduling label. It grants no rights
to a project or its artifacts.

To keep multiple projects approved, qualify a fresh domain per project.
Repeat `guest allow` with the current fleet revision, the same fleet
limit and a different project name. The observer, host boot, gate revision,
profile, program and service must match. Connected Git wheels may use
separate signed producers, each dedicated to its own activation. For all
other combinations the linked producer must also match. Withdraw all
routes sharing the slot before changing the common policy. Each project can
have one active pin. A batch still selects work on a single pin.

All pins share one physical slot. During preparation, cancellation and
cleanup the other projects have zero free slots until signed retirement.
Boot failures affect only the qualification that failed. Every reservation
counts toward the fleet window and its own project window. A fleet edit
during boot fences readiness, including an edit to another project.
Controllers predating shared guest approvals cannot replay such a history.

Each committed job reservation counts once, including a boot that never
starts, a cancellation, a timeout and a successful assignment. Replaying a
reservation, proposing a grant or running a separate qualification costs
nothing. At exactly `reserved + SECONDS` that reservation ages out.
`workers budget PIN` reports `preparations.limit`, `used` and, when full,
`retry_at`. A queued job shows `preparation_limit` unless blocked by a
higher priority condition such as boot backoff. An existing grant cannot
bypass the limit; an already reserved job can still reach assignment.
The signed observations bind the prior usage. Offline audit reconstructs
it from reservation times, including cancelled offers.

### Supervise a finite batch of guest jobs

Select up to eight ready runs on one approved scratch, wheel or SQLite route.
The operator chooses their order and an authorization
period of 1–300 seconds:

```sh
./danube guest batch 120 "$first_run" "$second_run"
```

For queue order, give the approved route pin and a maximum of 1–8 jobs:

```sh
./danube guest batch 120 --ready "$pin" 4
```

This proposes the oldest ready jobs on that exact route, up to the
requested maximum and the route's remaining preparation allowance.
The scan stops at the last run number observed on the first page. It
rechecks each selected job before printing anything and fails if none
are ready. A proposal reserves no slot and spends no allowance. Jobs
that arrive later require a new proposal.

Inspect the printed pin, expiry and individual grants. Install the exact
line including its newline as `guest-batch.json` in **both** the private
controller state and the guest policy directory. Replace each file
atomically. The command above only proposes the list. Keep the two files
outside the repository and separate from any single-job `guest-job.json`.

```sh
./danube guest supervise "$policy" "$serial"
```

One invocation walks the list once, in order, and prints a JSON array
of retirements. Each domain can boot once. The supervisor skips retired
domains and finished runs, stops on a blocked job or error, and never
appends newly queued runs. A restart with an outstanding batch reservation
only reconciles that domain; run the command again for the remaining list.
`guest inspect DOMAIN` also works if a response was lost. Keep the original
batch until cleanup, or use `guest recover` for an interrupted reservation.
A failed preparation needs a new grant after the route's backoff.

The host and controller check their copies at reservation and again at
handoff. The controller checks that every earlier domain retired for
this batch or its run finished without using that domain. Observer
signatures bind the exact batch digest and interval.
For new batch reservations the controller also stores the ordered list
and includes `batch_through` in the signed observations. This identifies
the last committed run transition at reservation. Offline audit verifies
list membership and order against earlier retired domains or the exact
terminal run revisions already committed at that point. Historical
reservations without this field retain their original digest evidence.
The archived list cannot grant a new boot.

Expiry or removal before handoff fences dispatch. An assigned job may
still report and retire. A live file is never restored from backup.
Batch expiry alone leaves the underlying run and independently installed
grants intact. A run's own queue deadline applies across all grants.
This development mechanism relies on trusted host time and private
operator-controlled files. Upgrade the controller and guest supervisor
together after draining any outstanding batch.

### Build a Python wheel offline

The optional second image has Python 3.13.18 and uv 0.14.0 on Alpine 3.23.
Build the native runtime with `PYTHON_UV=1`. `DANUBE_IMAGE` selects
the configuration digest without a prefix.

```sh
node checks/wheel.mjs
node checks/memory.mjs
```

With the [source compiler](#run-a-pipeline-from-a-repository) configured,
run just one suite from the [sample project](checks/wheel):

```sh
cd checks/wheel
export DANUBE_IMAGE=62ac3f2f48ceaee3c4216d5d73b805ec647abdc5de07afbf0f7bca0f7369a71d
../../danube run greeting --input name.txt --input pyproject.toml \
  --input src/river/__init__.py --input src/river/py.typed \
  --input tests/fixture.txt --input tests/greeting.py
```

The [Blood pipeline](checks/wheel/danube/pipelines/check.blood) generates a
module and runs `uv build --offline` to produce the source distribution
and wheel together. Each suite checks the source archive's inventory and
imports the wheel in a fresh sandbox without the source tree. Use
`danube artifact RUN build --list` to see both digests. To export the wheel:

```sh
wheel=river-0.1.0-py3-none-any.whl
danube artifact RUN build --member "$wheel" --out "$wheel" --sha256 MEMBER_DIGEST
```

The operator selects one supported configuration for the whole run.
Unset `DANUBE_IMAGE` to return to Alpine 3.22. A task may require
`runtime: .Some(.Python313Uv)`, `.Some(.Alpine322)` or one of the
[offline Blood profiles](#run-danubes-core-checks). Danube refuses
incompatible selections before admission and checks later dynamic batches
before expansion. Queue supervisors skip incompatible pending runs. Resume,
drain and linked reruns require the original image, including after a crash.
Plans, activations, reports and retained snapshots bind the image digest.

Run `node checks/linked-wheel.mjs` with the Python runtime and the
[loopback SSH prerequisites](#worker-initiated-ssh) to exercise a
[reviewed check](checks/wheel/danube/pipelines/verify.blood). It connects a
Git repository and activates the check separately. Only `name.txt` comes
from the branch. The activation fixes the pipeline, packaging metadata,
library and tests. Two enrolled readers with separate SSH and login keys
can follow the latest admission. Only one can list registrations, inspect
the failed test and read its logs. The test signs a separate retry, kills
the controller and advances the branch.
The retry must test the original wheel again. Only the next poll can build
and check the corrected commit. The packaged runner includes this test
when both A01 and A05 are selected.

### Limit a local worker to one or two slots

For a dedicated runtime, create a private enrollment directory outside
the checkout and controller state. With `DANUBE_NATIVE_DIR` configured:

```sh
export DANUBE_ENROLLMENT=/private/danube-worker
mkdir -m 700 "$DANUBE_ENROLLMENT"
danube worker-admin "$DANUBE_ENROLLMENT" init "$DANUBE_NATIVE_DIR" --slots 1
danube worker-admin "$DANUBE_ENROLLMENT" status
```

Keep both environment settings for submission, supervision, recovery and
cleanup. The enrollment pins the runtime path, identity and toolchain. The run records
a worker identity; switching to direct local execution or another enrollment cannot
resume it. Local enrollment uses the same locking, capacity, drain and
revocation checks as the SSH worker below. See [the single-slot service
test](checks/slots.mjs) for interrupted supervision and recovery.

The limit applies to work under that enrollment. A trusted operator with
direct access to the worker runtime can also run unrelated jobs.
Use one enrollment per dedicated runtime. Without `DANUBE_ENROLLMENT`,
direct local execution retains its two-attempt limit per driver.

### Require controller approval for workers

On an initialized installation, `danube workers restrict` permanently
switches new work to explicitly approved enrollments. Finish or cancel
active runs first. **Every restore starts restricted with no approvals**,
even if the original controller allowed direct local execution. Leave the old
controller and its clients offline and reconcile the worker's actual
inventory before approving a target. Configure either the enrolled local
engine above or the SSH endpoint below.

```sh
danube workers show
danube doctor --worker
danube workers allow GENERATION REVISION PIN IMAGE
danube workers budget PIN
danube workers reservations PIN
danube workers withdraw GENERATION REVISION PIN
danube workers reconcile RUN
```

Use the current `generation` and `revision` from `workers show` for
each change. On restore these start at the recovery generation and zero.
Independently verify the enrollment and SSH host key, then use the exact
`worker.pin` and `worker.image` reported by `doctor --worker`. Direct
local execution has no pin. [Worker-initiated SSH](#worker-initiated-ssh) requires
`workers invite` before `workers allow`. The CLI probes the selected worker and requires ready
state with every slot free before approval. It records the public
`enrollment` ID, `capacity.daemon` fingerprint and one- or two-slot limit
with the pin and image. `authorized` reports the
controller decision; `available` also requires a ready worker with space.
The operator can withdraw a pin without contacting its host.

Each native runtime can have one approved enrollment and route at a time.
Using SSH to reach a locally enrolled worker gives a different pin but
the same enrollment ID. Independent enrollments on the same runtime have
different IDs but report the same fingerprint even over different paths.
The worker separately pins its configured path and identity.

To switch routes or enrollments, finish and reconcile work on the old
route, withdraw that pin, then approve the new pin. Pending reservations
block the change even after withdrawal. Runs keep their original pin.
Older approvals without a runtime fingerprint permit collection and cleanup
only. Withdraw them and release their reservations before adding new
approvals. Changing the runtime requires a new enrollment. Use matching
driver and worker builds and one enrollment per dedicated runtime. The
fingerprint relies on a cooperative worker and a stable runtime identity.
It cannot establish that two runtime directories use different hosts, or coordinate
independent controllers or direct local drivers.

To dedicate a worker to branch validation, activate each validator with
that enrollment configured, then give the approval a narrower scope:

```sh
danube workers allow GENERATION REVISION PIN IMAGE --validation NAME ACTIVATION
# Alternatively, share the same slots between two exact validators:
danube workers allow GENERATION REVISION PIN IMAGE \
  --validation library LIBRARY_ACTIVATION --validation app APP_ACTIVATION
```

Repeat `--validation` for up to eight distinct registrations. Every
activation must be current, unpaused and pinned to the same worker and
image when the approval is installed. The CLI sorts the set by name.
Only original branch checks from `poll` or `deliver` for those exact
pairs can use the pin. This includes dynamic jobs in those runs. A trial,
schedule, merge group, linked rerun or unlisted registration with
identical code cannot use it. Omitting `--validation`
allows every otherwise admissible cooperative run on that pin and image.
The controller independently evaluates the retained module and reads
the registered local Git repository at admission. The operator maintains
that repository and installs the approved evaluator on the controller.
This scope grants no protected access.

`workers budget PIN` shows `validation` and `active` for a single scope.
With multiple scopes, `validators` lists the activation and live status
of each. Overall `active` means at least one can still use the worker.
Pausing a registration blocks its assignments and new bindings without
blocking the other registrations. Unpause restores eligibility for that
activation. Replacement leaves the old entry inactive. To change the
set, withdraw the pin, reconcile outstanding attempts and approve the new
set explicitly. A queued run admitted under a scoped approval needs its
own exact pair in the new approval. A general approval cannot resume it.
All registrations share one slot budget and the normal supervisor turns.

On a shared two-slot enrollment, optionally cap each approved validator
at one outstanding attempt across **all** its runs:

```sh
danube workers allow GENERATION REVISION PIN IMAGE \
  --validation library LIBRARY_ACTIVATION --validation app APP_ACTIVATION \
  --per-validation 1
```

The cap applies to assignments, including dynamic jobs and retries. The
controller charges the slot until verified cleanup, even after cancellation.
`workers budget PIN` reports `per_validation` and each validator's `reserved`
count alongside overall `free`. `doctor --worker` reports availability
when at least one active validator has room and both worker and controller
have capacity. A single supervisor runs one batch at a time; a separate
driver can use the second slot for another registration. The cap can
leave a slot idle. Omit it to share all slots freely. This setting applies
to the current approval on this worker only.

To share a concurrency limit across independent enrollments, append
`--pool NAME LIMIT` to each activation-scoped approval. For example, on
two different workers with one validation each, use the same pool:

```sh
danube workers allow GENERATION REVISION PIN IMAGE \
  --validation library LIBRARY_ACTIVATION --pool checks 1
# Select the second enrollment and use the new fleet revision.
danube workers allow GENERATION NEXT_REVISION OTHER_PIN IMAGE \
  --validation app APP_ACTIVATION --pool checks 1
```

Use the same option on `invite` and `allow` for an outbound link.
If combining both limits, put `--pool` after `--per-validation 1`.
Use a token of up to 32 characters and an integer limit from 1 to 128.
The first approval fixes the limit for that pool name for the fleet
generation. The controller checks both worker capacity and shared quota
when assigning an attempt. A cancelled or withdrawn worker continues
to count until verified cleanup. `workers budget PIN` shows the worker's
own `free` and `held` alongside `pool.name`, `pool.limit` and aggregate
`pool.reserved`. `doctor --worker` can show an authorized worker as
unavailable when the remaining units cannot cover a whole attempt.

Each attempt costs one unit by default. To charge more on a particular
worker, append `--weight UNITS` after `--pool NAME LIMIT` on its approval
and any matching invitation. Use an integer from 2 through the pool limit.
For example, `--pool compute 5 --weight 3` and `--pool compute 5 --weight 2`
can run one attempt each. Two attempts on the second worker leave one unit,
so the first worker waits until cleanup returns at least two more.
`pool.weight` appears in the budget for multi-unit approvals. This is
an operator-set scheduling cost. It does not change CPU or memory limits.

To keep one Git registration from using the entire pool, append
`--per-registration UNITS` after the pool and optional weight:

```sh
danube workers allow GENERATION REVISION PIN IMAGE \
  --validation library LIBRARY_ACTIVATION --validation app APP_ACTIVATION \
  --pool checks 7 --weight 2 --per-registration 3
```

In this example each registration can use one two-unit attempt at a
time on this worker. While `library` holds two units, `app` can still
start if the worker has a free slot. A replacement activation of `library`
on another worker in `checks` shares the same three-unit allowance.
An outstanding cleanup on the original worker still costs two units.
The cap must fit the worker's weight and be less than the pool limit.
The first approval fixes the cap or its absence across the pool for this
fleet generation. Use identical limits on every invitation and approval.
`--per-validation 1` can independently restrict each validator on a
shared two-slot worker. Both limits must fit the same validator.

`workers budget PIN` and `workers pool NAME` report `per_registration`
and nonzero `registrations` totals alongside aggregate usage in the pool
record. `queue` shows `pool_limit` when a pool constraint prevents
assignment. Two registrations of the same repository have separate
registration allowances.

To share an allowance across registrations and workers, append
`--project NAME UNITS` to each approval and matching invitation:

```sh
danube workers allow GENERATION REVISION PIN IMAGE \
  --validation web WEB_ACTIVATION \
  --pool compute 8 --weight 2 --per-registration 2 --project store 3
```

Give the API worker the same `--pool` and `--project` options. While a
web attempt holds two units, the API worker cannot reserve another two.
A worker assigned to `--project tools 3` can use its own allowance within
the remaining pool capacity. The project limit must cover each worker's
weight and any registration limit, and must be less than the pool limit.

The operator assigns all validators on one approval to one project.
The first approval in a named pool fixes the project limit or its absence
for this fleet generation. The registration keeps its project in the
pool even after withdrawal and replacement. `workers pool NAME` shows
the project of each holder and nonzero `projects` totals. `workers budget
PIN` also names the worker's own project.

#### Worker project turns

On project pools `danube queue` and `danube workers budget PIN` return
`turn`, for example `{"pool":"compute","project":"tools","previous":"store","sequence":42}`.
The sequence is the last assignment in this pool, including retired
attempts. An unused pool starts at zero with an empty `previous`.
Supervisors start with the project containing the oldest ready job, then
rotate through ready project names in lexical order, wrapping after the last name.
Each assignment advances the turn, including a second job from one run.
This rotation is local to each pool.

Within the selected project, supervisors prefer the job waiting longest
in `queued`, breaking ties by job ID. `queue` shows `oldest`, for example
`{"job":"build","sequence":41}`. This sequence identifies the transition
that put that job in the queue. An expansion, dependency completion or
retry can put a job behind work from a newer run. Restart and temporary
capacity limits preserve the original sequence. A replay with no queued
job can advance the graph without using a project turn.

An idle supervisor gives the preferred job one second to claim a
turn. If its worker is absent, another job can then proceed. With an
attempt already in hand the supervisor skips a competing refill and
continues execution or collection. New assignments must echo the observed
turn. A concurrent assignment changes it and forces a rescan even when
both jobs would fit. Recovery of an existing assignment needs no new turn.
This rotation is cooperative. A slow supervisor can miss the grace period.

#### Protect waiting jobs

For a new project pool, append `--protect-after SECONDS` to every
approval or invitation. Use the same value (1–86400) from the first
approval, including after withdrawal. The default leaves rotation alone.

```sh
danube workers allow GENERATION REVISION PIN IMAGE \
  --validation tests TEST_ACTIVATION \
  --pool compute 7 --weight 2 --project store 6 --protect-after 30
danube workers allow GENERATION NEXT_REVISION OTHER_PIN OTHER_IMAGE \
  --validation package PACKAGE_ACTIVATION \
  --pool compute 7 --weight 4 --project store 6 --protect-after 30
```

In this example two tests leave three free pool units and two free
project units. If a smaller assignment passed the packaging job and
it has waited 30 seconds in `queued`, its idle `danube supervise`
can request protection. After one test retires, another test would
consume capacity needed by the package. The controller refuses that
assignment even with a current project turn. Work using only surplus
capacity can proceed. Existing assignments always keep their reservations.

`danube queue` shows `waiting` for eligible jobs blocked on shared
capacity. It includes the original transition, UTC time, pinned worker
and units. `protected_for` identifies the selected job on its own row
and on competitors that would consume its capacity. Such competitors
show `pool_limit` even if their own `pool_issue` is absent. Worker and
pool budgets count actual reservations only.

Run continuous supervisors for workers that need protection. An idle
supervisor probes the worker before each request. The controller checks
the supervisor lock and expires an observation after four seconds on
either clock. A disconnected or draining worker stops renewing. The
controller rechecks the queued job, fleet revision, active registration
period, source, imports and quota eligibility. Controller restart
preserves job age. A new supervisor must probe again. `--once` can
execute a ready job but never asks other workers to wait.

The oldest eligible request wins per pool and per shared fleet project.
Only lighter assignments in the same pool or shared fleet project count
as bypasses. This policy covers pinned, weighted branch workers.
It cannot guarantee a start time when other attempts never retire,
supervisors remain busy, or successive probes take too long.

#### Fleet-wide project limits

To share a project limit **across pools**, use `--fleet-project UNITS`
on every approval and invitation for that project from its first use:

```sh
danube workers allow GENERATION REVISION PIN IMAGE \
  --validation library LIB_ACTIVATION \
  --pool linux 8 --weight 2 --project delivery 3 --fleet-project 4
danube workers allow GENERATION NEXT_REVISION OTHER_PIN OTHER_IMAGE \
  --validation application APP_ACTIVATION \
  --pool build 8 --weight 3 --project delivery 4 --fleet-project 4
```

In this example, a library attempt leaves two units across the fleet.
The application waits even when `build` is empty. Cancellation and
withdrawal keep the original charge until the worker confirms cleanup.
`workers budget PIN` shows `pool.fleet_project.limit` and `reserved`
for the worker's project. `workers pool NAME` shows that pool alone.

The fleet limit must cover each pool's project cap and cannot exceed
128 units. Use scoped approvals from the start of the fleet generation.
An unrestricted worker could take the same registration without charging
it, so even a withdrawn unrestricted approval precludes this option.
Once a project uses a fleet limit its registrations cannot move to
another project or an unmetered worker in this generation. Other scoped
projects can still use pool-only accounting. Project names grant no
resource access. Compilation, local trials and guest preparation are
outside these scheduling limits.

Run `danube workers pool NAME` to see which attempts hold those units,
even when the workers are unreachable or every approval was withdrawn.
The controller returns the fleet generation and revision, limit, reserved
and remaining units, and holders in assignment order. Each holder shows
the pin, run, attempt, validation, units, withdrawal flag and phase
(`assigned`, `bound` or `cleanup`). A bound attempt may still be waiting
for launch. Use the original worker to reconcile a cleanup hold. This
operator view is also available at `GET /dev/pools/NAME`.

The activation still pins a specific worker. Pool members cannot run
one another's jobs. A queued run admitted to a pool requires the same pool and weight
on any replacement approval. To change the limit use a new pool name
after draining work and withdrawing the old approvals. Test the race
using `DANUBE_TEST_CONSUMER=/absolute/second-runtime node checks/pools.mjs`
with two independently provisioned installations.

The controller checks the pin and image together when admitting a run,
assigning each attempt and authorizing the exact prepared container to
start. Withdrawal blocks all three. Preparation already in flight may
have transmitted inputs. An accepted binding can still start within its
[launch interval](#launch-cancellation-and-recovery) and report;
the supervisor collects its result and cleans up. Queued work can resume
after fresh approval. For a withdrawn, assigned attempt without a binding,
use `cancel` followed by `drain` before approving the worker again. Replaying
a receipt never authorizes another start. Worker-local drain and permanent
revocation remain separate controls.

On restricted workers, `workers budget PIN` lists controller reservations
without contacting a worker. `doctor --worker` shows this `budget` alongside
the engine's `capacity`. The same attempt can occupy one slot in each:
both checks must pass. Assignment and reservation commit together. The
worker independently rechecks its container inventory before creation.
An exit, cancellation, report or disconnected worker does not free the
controller reservation. Cleanup must match the generation, pin, run,
attempt and exact binding. A never-bound cancellation uses an empty ID.

**Find a held slot.** Run `danube workers reservations PIN` or use the
operator credential for `GET /dev/workers/{pin}/reservations`. This works
with the worker disconnected. An invitation alone is insufficient: the
pin must have been approved in the current fleet generation. The result
includes the generation, fleet revision, current `approved` flag and
controller observation time. `held` lists up to two assignments, oldest
first. Each item identifies the run, run revision, job and attempt. Its
phase indicates what the controller still needs:

1. `assigned`: the controller has no committed binding. Check for an
   interrupted preparation before resuming.
2. `bound`: a binding was committed. Recover collection through the
   original worker. For a renewable SSH launch, `lease_limit_seconds`
   gives the longest possible execution window from binding (32 or 144
   seconds). `past_lease_limit` compares the observation to that outer
   limit. A lease can expire sooner. A timely result can arrive later.
3. `cleanup`: the attempt ended and retirement remains unconfirmed.
   The job may already have a successful result.

`assigned`, optional `bound` and optional `cleanup` are the UTC times
of those transitions. `phase_ms` measures the current phase through the
observation. A backward clock step in the run sets `clock_regressed`,
returns `phase_ms: null` and omits the lease comparison. The read replays
each listed run and verifies its worker evidence. It cannot confirm
physical health, infer that a command launched or release capacity.
Use `workers budget PIN` for pre-assignment guest preparation.

The driver reports cleanup after removal. If interrupted after a report,
`workers reconcile RUN` checks the original worker and releases retired
attempts without loading a pipeline, starting jobs or changing the verdict.
For enqueued runs the supervisor can also find these reservations after a
restart, including when a separate `resume` process lost the report reply.
`resume` and `drain` also reconcile when recovering work. Repeating an
accepted cleanup is safe. Uncertain inventory keeps the reservation and
blocks reapproval and offline backup. Local and inbound SSH routes rely
on the trusted driver's confirmation. Outbound links also require a
signed receipt from the enrolled host. A permanently inaccessible worker requires
operator investigation; there is no timeout that silently frees its slots.

`workers show` returns current pins and ordered decisions. After a lost
reply check the history before taking another action. This development
version permits 128 decisions per generation. Each invitation, approval
and withdrawal costs one decision. The controller reserves room to withdraw
every active approval. `after_transition` records the last committed run transition
before each decision. Offline audit checks every admission, assignment
and binding against the policy in force at that point, including previous
generations. The [fleet](checks/fleet.mjs) and [validation placement](checks/placement.mjs)
checks exercise both transports. The local operator controls the private API and the worker
configuration; this setup assumes cooperative hosts and jobs.

### Signed Solid workspace on one Linux server

This opt-in path uses the same controller, database, enrollment, roster and
check sessions as the CLI. Build `npm run build` in `web/` as well as the
local viewer. Add `WITH_WORKSPACE=1` to the ordinary bundle command and
verify `SHA256SUMS` before installation. It includes the controller entry,
not the scenario demo. Use the existing user controller and supervisor
setup; do not bootstrap again. Keep the upstream loopback-only.

For a private evaluation with a trusted nginx supporting `http2 on`,
prepare a dedicated `ci.localhost` certificate trusted by the test browser.
Do not disable verification. With the bundle in `~/.local/opt/danube`:

```sh
umask 077
base=$HOME/.local/opt/danube
units=$HOME/.config/systemd/user
tls=$HOME/.local/state/danube-https
mkdir -p "$tls/ports" "$tls/logs" "$units/danube-controller.service.d" "$HOME/.config/danube"
chmod 700 "$tls" "$tls/ports"
# Supply tls.crt and private tls.key in $tls before starting.
cat > "$HOME/.config/danube/workspace.env" <<'ENV'
DANUBE_CHECK_ORIGIN=https://ci.localhost:46783
DANUBE_HTTPS_PORT=46783
DANUBE_NGINX=/usr/bin/nginx
ENV
install -m 600 "$base/units/workspace.conf" "$units/danube-controller.service.d/workspace.conf"
install -m 600 "$base/units/danube-workspace.service" "$units/"
systemctl --user daemon-reload
# Restart during an idle window; existing browser sessions end.
systemctl --user restart danube-controller
systemctl --user start danube-workspace
```

Open `https://ci.localhost:46783/` on that host. `PartOf` restarts nginx
with the controller; the launcher requires a locked port announcement.
Only named workspace routes and built assets are served, not `/dev/` or
an operator bearer. This is a loopback setup, not a public ingress.
See the [selection and signing instructions](../web/README.md#signed-workspace-against-blood).
For delegated validation retry, restrict the fleet and approve the enrolled
worker for that exact registration and activation **before admission**.
Use `access explain` for the intended person, current roster, failed attempt
and decision before issuing a short-lived `access invite ... --retry ...`.
Inspect `danube access history RUN` after submission. A reader grant alone
cannot retry, and approving a worker later does not retrofit an old run.

### Remote Casket worker over SSH

The [development worker](local/worker.blood) can run reviewed checks on a
dedicated Linux host. The [OpenSSH transport](local/ssh.blood) sends typed
requests on stdin. The remote host receives individual assignments, including
their scripts, granted files and resolved dependencies. The CLI keeps the
controller credentials, checkout and object store. The worker can see and
alter job results. Use one trusted operator and one dedicated runtime.

1. On the worker, meet the native worker prerequisites above, install the same
   `danube` executable and create a private worker directory (0700).
   Run `danube worker-admin /var/lib/danube-worker init /var/lib/danube-native`
   with the actual enrollment and runtime paths. Optionally append `--slots 1`
   and then `--budget build` for larger jobs.
   It checks the engine and pins its
   identity, path and toolchain. For Python, set `DANUBE_IMAGE` at enrollment
   and on the driver. Changing it requires a fresh enrollment.
   Transfer the returned public `id` independently to
   the operator configuring the driver. Restrict a dedicated public key to the following forced command in the
   worker account's `authorized_keys`, using the actual absolute paths:

   ```text
   restrict,command="/opt/danube/danube worker /var/lib/danube-native /var/lib/danube-worker" ssh-ed25519 PUBLIC_KEY
   ```

2. On the CLI machine create a private directory outside the checkout.
   Put the dedicated OpenSSH private key in `identity` (0600). Provide
   `endpoint.json`, for example `{"host":"ci.example.org","port":22,"user":"runner","worker":"WORKER_ID"}`.
   Replace `WORKER_ID` with the full 64-character ID from initialization.
   Put a single independently verified Ed25519 host public key in
   `known_hosts`, with the exact alias `danube-worker ssh-ed25519 BASE64_KEY`.
   The client requires noninteractive public-key authentication. It ignores
   SSH config and agents, disables forwarding and rejects unknown hosts.
3. Use `unset DANUBE_NATIVE_DIR DANUBE_ENROLLMENT` and set `DANUBE_WORKER_DIR` to that
   directory's absolute path. Run ordinary checks, `resume` and `drain`
   with those settings. `--plan` reports the combined endpoint, enrollment and public key digest
   as `worker`. The controller records it with the graph. The client freezes
   the host key in `host-DIGEST` at preflight. A changed endpoint or host
   key blocks recovery. There is no local fallback.

Use matching binaries for controller, driver and worker (`danube-worker-v6`).
Drain and verify cleanup of old enrolled attempts **before upgrading**.
Version 6 requires native preparations and timed starts. Keep the enrollment directory
private and dedicated to this engine. The worker serializes preparation,
start, removal and administrative changes. The worker reports available
capacity and enforces the enrollment limit (one or two, default two) at
creation, counting prepared and exited sandboxes until cleanup. The
driver checks before assigning new work. If a concurrent driver claims
the last slot after this check, preparation can still fail. Resume after
the other driver finishes cleanup. A service and its client use one slot.

On the worker host, read the current `id` and `revision` before each change:

```sh
danube worker-admin DIR status
danube worker-admin DIR attempt ATTEMPT
danube worker-admin DIR drain ID REVISION
danube worker-admin DIR enable ID REVISION
danube worker-admin DIR revoke ID REVISION
```

Drain stops new preparation. Previously prepared attempts may start;
collection and cleanup continue. A driver that reaches queued work while
draining exits 2. Enable the worker and resume the run or restart its
supervisor. Revocation is permanent for the enrollment and rejects all
further operations, including recovery. It also checks for revocation
before returning a collected result. Remove the SSH key separately.
Revocation does not kill containers or retract already delivered data;
drain and verify cleanup first for planned retirement. A compromised
host needs independent containment.

Every enrolled worker keeps a [local attempt journal](local/attempts.blood)
under its private enrollment directory, independently of controller backups
and driver cleanup records. `attempt ATTEMPT` reads one local receipt even
while disconnected. It includes the request digest, worker, engine, image,
run, source, container, collection settings and phase. It omits scripts,
files, command arguments, keys and output.

The worker records `preparing` before creation and `prepared` with the exact
sandbox ID. Before sandbox preparation it reserves a slot in the enrollment.
`worker-admin DIR status` includes `held` attempt IDs while reservations
exist. This list survives drain, enable and restart independently of the
administrative revision. Capacity counts those reservations plus native
sandboxes whose IDs they do not already cover. A sandbox missing without
removal intent keeps its reservation. An interrupted create with unknown ID
can temporarily count twice until the driver recovers that attempt.

The worker records `start_issued` and the controller's `launch` fields
**before** invoking systemd. This phase
means a start may have happened. A second start is refused even when inventory
still reports `created`. The worker checks the original artifact, report
and service settings before and after collection. It records `removing`
before deletion and `retired` after verifying absence. A discarded unbound
preparation uses `discarding` and `discarded`: only that never-started case
can prepare again for the same assignment after cleanup.
Once the controller has cancelled the unbound attempt, `drain` or
`workers reconcile` requests `CloseUnbound` on the enrolled host. Under
one worker lock the host verifies absence or removes the exact unstarted
preparation and persists `closed`, even if the original preparation never
arrived. A late delivery then fails. Only after that reply can the driver
release the controller reservation. An older worker lacking this operation
will refuse the request; upgrade both ends together.

Preserve `attempt-*.json` for the lifetime of the enrollment. Missing,
inconsistent or damaged records can block recovery. The checksum detects
accidental corruption. The operator still controls the files and runtime.
Journal retention is unbounded in this build. Direct unenrolled execution
uses only the driver's existing cleanup journal.

This mode uses one SSH connection per operation and one target per run.
It requires inbound SSH to the worker. For a worker behind a firewall,
use the [worker-initiated connection](#worker-initiated-ssh) below.
No SSH key or runtime management directory enters a job.

`node checks/worker.mjs` uses `/usr/bin/ssh`, `sshd` and `ssh-keygen`,
the source compilation settings below and a dedicated native runtime.
It starts its own unprivileged loopback server and generates temporary
keys under the test user's home so OpenSSH can enforce `StrictModes`.
It does not change system SSH settings.

### Worker-initiated SSH

The [development link](local/link.blood) uses one persistent outbound
OpenSSH connection from a **one-slot** worker to the machine running the
driver. The worker needs no listening port. The driver needs neither
worker access nor an SSH client key. Use a dedicated development account
on each machine, matching Linux binaries and a trusted, cooperative worker.
The operator must control the SSH server configuration and both endpoints.

In the controller state directory provision a dedicated Ed25519
`launch-key` (0600) and `launch-key.pub`. For a new development installation
with neither file present, run `ssh-keygen -t ed25519 -N '' -f launch-key`
there as the controller account. Keep the private key on that host. Give
the worker a separately authenticated copy of **only the public key**.
The development CLI and controller can run under the same OS identity;
their local operator remains trusted. Use a separate key from the SSH
transport, review and provenance keys. Backups exclude both key files.

1. On the worker, create a private enrollment with
   `danube worker-admin WORKER_DIR init NATIVE_DIR --controller-key /path/to/launch-key.pub`.
   For larger builds append `--budget build` at initialization. Use
   `--budget build-artifacts` for the same compute limits plus
   [1 MiB transfers](#artifact-limits-and-transfer), `--budget large-build`
   for up to 8 MiB or `--budget bulk-build` for up to 32 MiB. For slower hosts,
   `--budget long-build` retains the 32 MiB limits and allows 600 seconds. Every link has one
   slot. Enrollment pins the controller key and
   disables the other transports for the enrollment. In a separate
   private `CONTROLLER_DIR`, provision a dedicated noninteractive Ed25519
   `identity` (0600) and `identity.pub`. Set `endpoint.json` to
   `{"host":"ci.example.org","port":22,"user":"runner","worker":"WORKER_ID"}`.
   The host runs the driver. Set `known_hosts` to a single independently
   verified host key with alias `danube-controller ssh-ed25519 HOST_KEY`.
2. On the driver, use an initialized, [restricted installation](#require-controller-approval-for-workers).
   Create a private `LINK_DIR` outside the checkout and controller state,
   with an absolute path of at most 94 bytes. In `route.json` put
   `{"worker":"WORKER_ID","daemon":"DAEMON","key":"PUBLIC_KEY","launch_key":"CONTROLLER_KEY"}`.
   Use `id`, `daemon` and `launch_key` from initialization and the base64 field of
   `identity.pub`, confirmed independently. Copy the exact `budget` field
   from enrollment into `route.json`: `"budget":"build"`,
   `"budget":"build_artifacts"`, `"budget":"large_build"`, `"budget":"bulk_build"`
   or `"budget":"long_build"`.
   Each profile changes the pin and
   adds `link_budget` to the signed placement. A mismatch prevents the
   connection. Omit the field for the original profile. `danube link-pin LINK_DIR`
   prints the route digest. In the driver's dedicated account, restrict
   this key to the exact directory and digest (substitute absolute paths
   without shell metacharacters):

   ```text
   restrict,command="/opt/danube/danube link-serve /private/link PIN" ssh-ed25519 PUBLIC_KEY
   ```

   Disable forwarding, user RC files, interactive logins and alternate
   authentication methods for this account. Never authorize the key for
   a shell. The forced command invokes no shell commands from the wire.
3. On the worker run `danube connect NATIVE_DIR WORKER_DIR CONTROLLER_DIR`
   in the foreground. It verifies the enrollment and engine before
   connecting. Compare the printed pin with the driver's. For jobs with
   test reports, set `DANUBE_BACKEND` on the worker to the absolute path
   of its trusted installation containing `danube-report`. Provide the same
   parser version, Bubblewrap and `prlimit` on the driver and worker.
4. On the driver unset `DANUBE_NATIVE_DIR`, `DANUBE_ENROLLMENT` and
   `DANUBE_WORKER_DIR`. Set `DANUBE_LINK_DIR` to the absolute `LINK_DIR`.
   Check `danube doctor --worker` for `transport: "linked"`, the pin,
   enrollment, runtime fingerprint and image. Invite the worker and confirm its approval
   using the **new** revision printed by `invite`. For scoped approval,
   append the same set of `--validation NAME ACTIVATION` arguments to
   both commands. The worker signs the whole set.

   ```sh
   danube workers invite GENERATION REVISION PIN IMAGE
   danube workers allow GENERATION NEXT_REVISION PIN IMAGE
   ```

`invite` records a public challenge and grants no capacity. It works while
the worker is offline. `allow` requires a connected, ready and idle worker.
The worker signs the exact invitation and controller issue time with its
dedicated key using `ssh-keygen -Y sign -n danube-worker-enrollment-v1`.
It checks the enrollment, runtime fingerprint, link pin, image and slot count. The
controller verifies the signature and checks the scope and reservation
history before committing approval. Keep the same selection for `supervise`.

The invitation is usable once, for five minutes on both machines' UTC
clocks. Keep the clocks synchronized. Any subsequent fleet decision,
including an invitation for another worker, supersedes it. After an
interruption use `workers show`: if the invitation is still current, retry
`allow` with the same revision. If already approved, the signed receipt is
in the history. The controller rechecks live signatures on startup and all
signatures during offline audit. A restore requires a fresh invitation
under its own generation. Invitation expiry does not end an accepted
approval; use `workers withdraw` for that.

Use matching binaries on both sides (`danube-link-v5`). Drain linked
attempts before upgrading. The driver and forced command reject earlier
links. A fresh runtime, enrollment or controller signing key requires
a new route pin. Withdraw the old approval after confirmed retirement,
then repeat enrollment, invitation and approval. Reprovision the key
after a restore before inviting workers.

For repository inputs use `--retain` or `--enqueue` with this transport.
The controller needs the original private snapshot for comparison. A
preview writes nothing. Registered checks and acceptance shards already
retain their sources. Checks without repository inputs can run without
retention.

Before `bind`, the linked worker compares the assignment with the typed
task: script, service, runtime, artifact setting, test policy, argument
count, shard coordinates and workspace layout. It signs a
[preparation receipt](flow/preparation.blood) under
`danube-worker-preparation-v1` only while the matching container is
`created`. The signature binds the route, run, attempt, source, image,
container, job and recipe, concrete test and shard settings, and digest
of the entire materialized assignment. The worker hashes the supplied
dependency arguments and mounted artifact bytes. The controller checks
those observations against accepted stdout, product slots and exact
import receipts before authorizing a start. The worker also signs the
source argument, explicit files and each complete directory inventory.
Only hashes of relative names and contents enter the binding record.
The controller [compares them](controller/materials.blood) with the
digest-checked snapshot. For Git checks it uses the historical activation
to verify the fixed inputs and allowed branch substitutions. It never
reopens the checkout. A lost proof reply
can be recovered while the container remains prepared. Replaying a
committed binding never grants another start.

After committing a fresh binding, the controller signs the exact launch
and digest of the preparation packet using `danube-controller-launch-v1`.
It returns `launch_signature` only on that fresh response. Under its
enrollment lock the worker reconstructs the packet from local evidence,
verifies the signature with its pinned key, rechecks time and records
the signature with start intent. A changed key, packet, time or revision
cannot authorize execution. Signature or transport loss after commit
requires the usual recovery checks; the controller never reissues a start.

The same signature starts an [execution lease](flow/leases.blood) lasting
**eight seconds from binding**. The first launch must fit inside it. While
the job runs, the driver relays the worker's current grant to the controller
over stdio or worker-only `POST /dev/workers/renew`. Every four seconds
the controller can authorize the next four seconds under
`danube-controller-renewal-v1`. It verifies the previous signature, exact
binding, preparation, live approval and outstanding reservation. For
local imports it replays the producer history and verifies the bytes
before signing, then compares the evidence again before returning the
grant. Missing evidence, cancellation and withdrawal prevent further
renewals. A draining worker can finish its
current job. A retry during the overlap returns the same deadline. The
default six-renewal limit caps the lease at 32 seconds from binding.
The signed build profile allows 34 renewals (144 seconds from binding)
for a 120-second command with startup and shutdown time. Only `long-build`
allows 154 renewals (624 seconds from binding) for a 600-second command.
Upgrade controller, driver, relay and worker together before opting in.
Drain active work, create a fresh enrollment and route, and approve the new
pin independently. Changing a recipe cannot extend an existing lease. The initial
lease and renewal interval stay the same. The controller checks the
original placement at renewal and again when verifying the final report.
The worker and its native supervisor enforce the same ceiling.

For a linked workspace, the worker verifies the full installed runtime
before signing preparation. The transient supervisor verifies it again
before spawning the job. The second scan runs under the execution lease,
so the link can service renewals even while hashing a large toolchain.
The scan has an 18-second limit, not extra lease or job time. A mismatch,
interruption, stop or expired lease prevents the job from starting.
The controller records `lease_renew` and `lease_refused` request timings;
the driver logs refusals, controller round trips at least one second beyond any planned wait
and worker polls or confirmations taking at least half a second.

On a busy controller, set `DANUBE_RENEWALS=dedicated` on both the
controller and its **local supervisor** (not the SSH worker). Restart them
while idle. The supervisor sends only renewal requests to a second
loopback listener in the same controller process. Its separate HTTP loop
has eight connection slots and a 4 KiB body limit. The controller still owns
one database and one application writer. The renewal loop uses its own
single-connection WAL reader behind `sql.ReadOnly`, since even a deferred
transaction in the main pool would queue for its writer. Each authority
check still opens a fresh snapshot; no transaction spans signing or a wait.
This does not eliminate contention on the database, CPU or worker. Lease times,
signatures, final reservation checks and denial on timeout are unchanged.
The live supervisor forwards each signed extension directly over a fresh
private relay socket, without starting a CLI subprocess. The relay and
worker still validate the route and request. On the linked worker, the
runtime probe and grant verification run concurrently under the worker
lock. Both must finish before the worker can write a successor; it checks
for exit, stop and expiry again before writing. Transient database contention
during a deadline run read or a renewal snapshot allows two more reads,
never a repeated write. A renewal retries only the affected SQL read while
the previous permit is live, not signing or worker dispatch.
A fatal deadline sweep now exits nonzero for `Restart=on-failure`.

Dedicated mode gives ordinary SELECTs two WAL readers in the same pool;
transactions still use the one writer. The supervisor can send the previous
permit 1.8 seconds ahead of the boundary. The listener accepts at most two
seconds of lead for signature and snapshot preflight. It may hash the source
and template during this request, then reopen each after the boundary and
require exact byte equality. No snapshot bytes survive the request, and the
listener waits without holding a SQL transaction. It checks the signed boundary and current reservation again
before checking live inputs and signing. The worker never receives a grant
early. The ordinary endpoint still rejects early requests. Upgrade the
controller before enabling preflight on the supervisor.

Keep the announcement private in controller state. Never proxy the listener
or send its credential to the worker. The port is scoped to the current
controller lifetime, and the renewal bearer cannot access the regular API.
An opted-in supervisor fails closed if discovery or the listener fails. The
ordinary endpoint remains available for older clients. To revert, remove
both settings while idle and restart. Exercise the dedicated path with
`node checks/linked.mjs --renewal-lane` using the linked fixture setup below.

For an unchanged linked workspace, the controller can reuse one comparison
of the exact graph and preparation. It rereads and hashes the snapshot,
module, activation and template on every renewal. The worker similarly
rehashes the entire prepared request on each lease exchange. Neither side
caches live authorization, lifecycle state, the reservation or a lease.

The driver reads the worker's grant on entry and recovery, then schedules
renewals from the binding timestamp and last acknowledged step. Each
extension checks the worker's live state and can report an exit directly.
This avoids waiting on another SSH poll inside the four-second overlap.
A completed job can wait until the next boundary for collection.
The worker checks the signature and sequence before persisting a renewal.
The [native supervisor](local/leases.blood) checks UTC and elapsed time
independently of either SSH process and starts stopping Casket 250 ms before
expiry. If it loses authority it discards outputs and records exit 124
with `Execution lease expired`. This also applies if a driver or connection
stays down too long. Reconnect and collect the original result. Expiry
alone never releases a reservation or permits a replacement start.
`danube status RUN` reports `lease.renewals`, `lease.finished` and
`lease.expired` on collected linked attempts. The viewer distinguishes
`lease_expired` from a command that independently returned 124.

After execution the host collects the exited sandbox and signs
the [result](flow/results.blood) under `danube-worker-result-v1`. The
signature covers the link pin, source, job, exact launch receipt and SHA-256
of the unsigned report. The report includes the image, exit code, cgroup
memory observation, command and service output, normalized tests and any
accepted artifact digest and size. For each stream over 2 KiB the host
signs the object digest bound to the run, job, attempt and stream. The
signature also covers a short stderr preview. The driver derives the
digests and preview independently from the full streams before storing them.
Signed collection replies allow 1 MiB for `build`, 2304 KiB for
`build_artifacts` and segmented `large_build` collection, and 8 MiB for
`bulk_build`, including base64 and escaped JSON.
Each product block reply allows 1,399,128 bytes. Legacy `large_build`
collection allows 12,233,388 bytes. All other replies remain
limited to 128 KiB. The report includes the final controller permit,
step, finish time and expiry status. The controller checks that permit and
the finish time even on delayed collection and offline audit. The host checks a journaled digest of
the job ID and test policy. The driver independently parses tests. A
missing parser or disagreement leaves the attempt and slot outstanding.
Fix the installation and resume the original attempt.

The controller reconstructs the packet from the binding and submitted
report, verifies the key approved at assignment, then repeats the packet
comparison inside the writer. It preserves the signature in the command
history, including where cancellation withholds an artifact. Startup
rechecks active runs; offline audit checks all runs. Older reports retain
their original evidence. Direct local execution, local enrollment and inbound SSH
still rely on the driver for reports. A host signature identifies the
observation made by a cooperative host. Earlier bindings without signed
workspace observations retain their original scope. The controller still
trusts the operator's Git observation and control of the signing host.
Job-supplied tests can lie.

The connected host signs [retirement receipts](flow/reservations.blood)
under `danube-worker-retirement-v1`. Each covers the installation generation,
link pin, run, attempt, container ID, source, image and reason (`reported`,
`interrupted` or `cancelled`). The worker checks its journal, native inventory
and slot holds under the enrollment lock. It refuses to certify an interrupted
preparation if it ever issued start. For a cancelled, never-bound attempt,
the worker writes a permanent `closed` record before signing, even if the
assignment never arrived. A delayed preparation for that attempt is refused.

The controller reconstructs the receipt and verifies the key approved at
assignment, including after withdrawal. It stores the signature with the slot
release in one transaction. If signing or delivery fails after removal,
reconnect and run `danube workers reconcile RUN`. Offline audit, backup and
restore verify historical signatures without contacting the host. This
assumes a cooperative worker host with exclusive control of its private key.

The forced command owns `link.sock` under an exclusive lock. Local
access to this Unix socket grants worker control; keep its directory
private. The link accepts one typed request at a time, checking the
route, enrollment, per-request ID and request digest. It never writes
payloads to a spool. Idle sessions exchange a heartbeat every five seconds.
A disconnect leaves existing attempts and reservations in place. Restart
`connect` on the worker, verify the pin, then restart `supervise` or
`resume` the original run. A busy link can time out a concurrent probe.
Do not delete the lock files or switch routes to recover an attempt.

For planned retirement, stop admissions, drain, reconcile and withdraw
approval. Revoke the worker enrollment and remove its key from the SSH
server. Editing `authorized_keys` affects future SSH logins; close any
existing connection separately. The driver rechecks `route.json` before
forwarding requests and during idle heartbeats. Removing it breaks the
link. No automated key enrollment, credential rotation or protected placement
is provided. `node checks/linked.mjs` exercises the protocol over a
temporary loopback SSH server, including interruption during execution.
`node checks/linked-build.mjs` runs a 36-second build with 128 KiB of
stderr, JUnit and a 32 KiB artifact, then checks audit and restore.
`node checks/linked.mjs --bulk-logs` exercises 16,384 lines, including a
1 MiB stream of escaped controls alongside a 1 MiB binary in one reply.
After `npm run bundle:local` in `web/`, set `DANUBE_TEST_VIEWER=1` on
that command or on `node checks/bulk-logs.mjs` to check the last page,
search and links to individual records in Chromium.
`node checks/linked-artifacts.mjs` combines 1, 8 and 32 MiB binaries with 130 KiB
of escaped diagnostics. It drops a result reply and a later import's
preparation reply, reconnects and checks that both attempts keep their
original IDs. It kills the supervisor with one result block remaining and after
the final input block, checks the remaining transfers and cancels a partial
upload. It verifies a signed multi-file transfer, a
[QA retry](#retry-one-observed-acceptance-shard), withdrawal and restore.

## Stage a development installation

After building the four executables and `web/dist/local` above, run these
commands in `backend/` from a trusted Git checkout. Choose a **new** bundle
directory. The example user units expect the paths shown here.

```sh
export DANUBE_BACKEND="$HOME/.local/opt/danube"
export DANUBE_EVALUATOR="$DANUBE_BACKEND/danube-evaluate"
export DANUBE_STATE="$HOME/.local/state/danube"
export PATH="$DANUBE_BACKEND:$PATH"
mkdir -p "$HOME/.local/opt"
make bundle OUT="$DANUBE_BACKEND"
(cd "$DANUBE_BACKEND" && sha256sum --strict -c SHA256SUMS)
```

The [bundle](Makefile) includes the executables, local viewer, font licenses,
compiler templates, SDK, `flow`, dependency lock, README and user units.
Review and stage new Blood files in `sdk/`, `flow/` and `compiler/` and
new compiler templates before packaging. The bundle refuses untracked
compiler inputs, including ignored ones, before creating the destination.
Keep the external toolchains, Wasmtime and Casket described above. Rebuild
after source changes. The checksums detect accidental changes to listed
files; they do not authenticate a distributor. Discard incomplete bundles.
The [installation test](checks/bundle.mjs) verifies the units with
`systemd-analyze --user verify`, runs the staged binaries, checks viewer
assets, starts both pinned [Git and schedule watchers](#run-the-branch-and-schedule-watchers-as-services)
and confirms that restarting the tracker recovers the first receipt.
It then deletes the checkout and exercises the worker, report parser and
binary export.
Set `DANUBE_SYSTEMD=1` for transient user services during that test.

### Include pipeline tools in the installation

For a local Linux x86-64 build, `WITH_TOOLS=1` adds the pinned Blood
0.0.23 compiler and standard store, Rust 1.100.1's Wasm linker and LLVM
library, Wasmtime 51.0.2 and license files. The [packaging script](native/pipeline-tools.sh)
checks each binary and the entire standard store against reviewed digests.
It reads only local installations and adds about 491 MiB. Keep the Rust
documentation component installed for its notices. This is a private
development bundle; distribution and license review remain open.

```sh
# In backend/ with the four binaries, local web build and tool paths above.
export DANUBE_RUST_LIB="$(rustc --print sysroot)/lib"
export DANUBE_BACKEND="$HOME/.local/opt/danube"
mkdir -p "$HOME/.local/opt"
make bundle WITH_TOOLS=1 OUT="$DANUBE_BACKEND"
(cd "$DANUBE_BACKEND" && sha256sum --strict --quiet -c SHA256SUMS)

# In a new shell, set only the trusted installation and worker paths.
export DANUBE_BACKEND="$HOME/.local/opt/danube"
export DANUBE_NATIVE_DIR="$HOME/danube-native"
export PATH="$DANUBE_BACKEND:$PATH"
mkdir -p "$HOME/.local/state"
cd "$DANUBE_BACKEND/example"
danube check --input version --retain
```

The CLI and controller use the absolute `DANUBE_BACKEND` for defaults.
Each explicit tool variable (`DANUBE_BLOOD_DIR`, `DANUBE_RUST_LIB`,
`DANUBE_EVALUATOR`, `DANUBE_WASMTIME_LIB`) overrides its corresponding
default, even if set to an invalid path. Unset those variables to use
the packaged tools. Pipeline evaluation still checks the Wasmtime digest
on every pass. The worker, Linux prerequisites, Clang, Bubblewrap, Git
and system libraries remain separate. The pipeline tools contain no
developer cache or project dependencies. Use `WITH_TOOLS=1 node checks/bundle.mjs`
to check relocation, standalone execution, hosted admission and supervision.

### Install a fresh worker offline

For private use on a compatible Linux x86-64 machine, `WITH_WORKER=1`
adds a [pinned Alpine 3.22 worker](native/worker-kit.sh) to a new bundle.
This option works independently of `WITH_TOOLS`. It requires an existing
reviewed [native build](#native-worker-prerequisites) at packaging time.
The four packaged files are the Alpine archive, Casket, bpack and the
bpack license. Never distribute a provisioned worker directory or share
its identity. Public redistribution of this development kit needs a
separate licensing and distribution review.

```sh
# In backend/ on the build machine with all tool paths configured:
make bundle WITH_TOOLS=1 WITH_WORKER=1 OUT=/absolute/new/bundle

# After placing the trusted bundle on the target machine:
export DANUBE_BACKEND="$HOME/.local/opt/danube"
export PATH="$DANUBE_BACKEND:$PATH"
(cd "$DANUBE_BACKEND" && sha256sum --strict --quiet -c SHA256SUMS)
mkdir -p "$HOME/.local/state"
mkdir -m 0700 "$HOME/.local/state/danube-workers"
export DANUBE_NATIVE_DIR="$HOME/.local/state/danube-workers/local"
danube worker-install "$DANUBE_NATIVE_DIR"

# The example is included in the bundle. No source checkout is needed.
cd "$DANUBE_BACKEND/example"
danube tasks
danube check --input version --retain
danube doctor --worker
```

The [two-stage example](checks/repository) reads `1.2.3` and then
prints `Building 1.2.3` using the result of the first job. Choose
the inputs appropriate to your own pipeline. The installer needs GNU tar,
a systemd user manager, a new absolute destination and an existing private
parent (0700). Use canonical absolute paths for the worker and controller
state, including their existing parents. The installer checks the archive against the CLI's pinned digest
before extraction, verifies the extracted tree, creates a random identity
and empty inventory, then publishes the directory without replacing
anything. On interruption, inspect the destination and any private
`.danube-worker-*` staging directory before retrying. Enrollment,
SSH trust and additional runtimes are separate operator actions.
Use `WITH_WORKER=1 WITH_TOOLS=1 DANUBE_SYSTEMD=1 node checks/bundle.mjs`
to exercise both packaging options, a direct check and a one-slot service.

#### Include an offline project runtime

Choose one `WITH_WORKER` value at packaging time. All kits support
the Alpine example. A plain `worker-install` always installs only Alpine.
To include the additional runtime, append the matching option when
installing into a **new** directory:

| `WITH_WORKER` | `worker-install` option | Additional worker archive |
|---|---|---|
| `1` | none | none |
| `python` | `--runtime python` | Python 3.13 and uv, 91,699,200 bytes |
| `blood-locked` | `--runtime blood-locked` | Blood 0.0.23, standard store and ten locked packages, 286,115,840 bytes |
| `blood-static` | `--runtime blood-static` | Native Blood toolchain with static glibc and GCC support, 628,224,000 bytes |
| `workspace` | `--runtime workspace` | Trusted Blood, Node and Chromium workspace, 1,214,545,920 bytes; requires bubblewrap and nested user namespaces, no KVM |

The packaging host must already have the reviewed runtime in
`DANUBE_NATIVE_DIR`: build with `PYTHON_UV=1` for Python, or follow
[Run Danube's core checks](#run-danubes-core-checks) for the locked
Blood runtime. The installer holds one bounded archive in memory while
verifying and extracting it. The CLI independently checks its contents
again before launching work. There is no package download during a job.
Keep `DANUBE_IMAGE` and the worker budget explicit; installing a runtime
does not select it for execution.

For `blood-locked`, use `DANUBE_LOCAL_BUDGET=build` and
`DANUBE_IMAGE=28d18ca63c2fb13679b5db1c5ef7dfa361282d3a767d0e3dbd2bf7d305e058b1`.
This supports the workspace check and VM-engine tests. Native binary
builds, restricted native tests and disposable KVM tests need separate profiles.
`node checks/self-ci.mjs --bundle` packages the tools and provisions
a fresh worker for the full check, Git watch, retry and restore exercise.
Add `--ssh` to run the hosted checks over loopback SSH.

#### Build a standalone Blood application

The `blood-static` kit includes a [small inventory application](checks/stock)
and a Blood pipeline. It builds without network access or vendored system
libraries. On the packaging machine, follow the [native build prerequisites](#build-danube-development-binaries)
and use the following commands on a stopped worker:

```sh
bash native/blood.sh --static
make bundle WITH_TOOLS=1 WITH_WORKER=blood-static OUT=/absolute/new/bundle
```

On the target, follow the [offline installation](#install-a-fresh-worker-offline)
through setting `DANUBE_NATIVE_DIR` to a new directory. Use a private
working directory outside the installation:

```sh
danube worker-install "$DANUBE_NATIVE_DIR" --runtime blood-static
export DANUBE_IMAGE=b6d9ef4f73f5e068a9c8de7eae506df1a258a3b2788754e314b0408d7add4ccc
export DANUBE_LOCAL_BUDGET=bulk-build
cp -R "$DANUBE_BACKEND/stock" ./stock
cd stock
danube check --input app/package.blood --input app/main.blood --retain
danube status RUN
```

Use the printed run ID for `RUN` and the `stock` job's `artifact.digest`
for `SHA256`. Compare the receipt from `pack` with the smoke preview and
confirm the preview's `source` digest:

```sh
danube pack RUN stock SHA256 stock-image
danube smoke stock RUN stock SHA256 stock-image --plan
danube smoke stock RUN stock SHA256 stock-image --expect SOURCE
```

Expect `Available: 19`. To check the exact response, take `CANDIDATE`
from the first command and `SMOKE_RUN` from the retained smoke run:

```sh
danube candidate create --import stock RUN stock SHA256
expected=$(printf 'Available: 19\n' | sha256sum | cut -d' ' -f1)
danube candidate smoke CANDIDATE SMOKE_RUN probe --expect-stdout "$expected"
```

The [pipeline](checks/stock/danube/pipelines/check.blood)
uses Blood's LLVM IR output and `clang -static` in a trusted Casket job.
The build never executes its output. The [smoke check](#smoke-test-a-scratch-image-without-a-registry)
runs the exact executable as `/app` without the build toolchain. The
`.Blood0023Static` runtime adds glibc 2.44 static archives, `crtbeginT.o`
and `libgcc_eh.a` to the native profile with its own digest. It does
not change the pinned native or KVM images. Applications requiring shared
libraries, network access or system data files need a different environment.
Review redistribution obligations for statically linked binaries separately.

Run `WITH_TOOLS=1 WITH_WORKER=blood-static DANUBE_SYSTEMD=1 node checks/bundle.mjs`
to verify a packaged Git build, provenance, image check and recovery.
`node checks/linked.mjs --static-app` uses an installed static runtime
and a signed worker-initiated SSH link. Both keep `app/package.blood`
fixed at activation and take `app/main.blood` from the tracked branch.

#### Build a wheel and retry a Git check

On the packaging host, use `make bundle WITH_TOOLS=1 WITH_WORKER=python
OUT=/absolute/new/bundle`. On the target, follow the [installation
steps](#install-a-fresh-worker-offline) through setting `DANUBE_NATIVE_DIR`,
then use the commands below in Bash. Use a fresh private home or dedicated
development account with a Git author configured. This walkthrough uses
the standalone controller and one trusted local worker.

```bash
danube worker-install "$DANUBE_NATIVE_DIR" --runtime python
export DANUBE_IMAGE=62ac3f2f48ceaee3c4216d5d73b805ec647abdc5de07afbf0f7bca0f7369a71d
export DANUBE_LOCAL_BUDGET=build
mkdir -m 0700 "$HOME/river"
cp -R "$DANUBE_BACKEND/wheel/." "$HOME/river/"
cd "$HOME/river"
git init -b main
git add .
git commit -m 'Review the package check'
danube tasks --pipeline verify
files=(pyproject.toml src/river/__init__.py src/river/py.typed tests/greeting.py tests/fixture.txt)
local_check=(check --pipeline verify --input name.txt)
for file in "${files[@]}"; do local_check+=(--input "$file"); done
danube "${local_check[@]}" --plan
```

Review the selection. Enter its `source` digest, then review the
repository path, commit, image and worker in the connection preview.
Enter that preview's `id` at the second prompt.

```bash
read -r source_digest
danube "${local_check[@]}" --expect "$source_digest" --retain
danube connect --repository river main --plan
read -r connection_id
danube connect --repository river main --expect "$connection_id"
enable=(activate wheel --connection river --pipeline verify --input name.txt)
for file in "${files[@]}"; do enable+=(--fixed "$file"); done
danube "${enable[@]}" --plan
```

The check builds a wheel and source distribution, then tests the wheel in
a fresh workspace. Only `name.txt` follows the branch. Verify the pinned
test code, packaging metadata, grants and definition, then enter
`after.activation`. Commit a change that breaks the greeting test:

```bash
read -r activation
danube "${enable[@]}" --expect "$activation"
printf 'Delta\n' > name.txt
git commit -am 'Change package data'
danube poll wheel --track "$activation"
danube supervise --once
```

Enter the poll receipt's `run`. The supervisor can exit successfully
while the run waits for a decision. Inspect the failed test and enter
`window.attempt` and `window.decision` from `diagnose`, one per line.

```bash
read -r run
danube artifact "$run" build --list
danube tests "$run" suite
danube diagnose "$run" suite
read -r attempt
read -r decision
danube logs "$attempt"
printf 'Danube\n' > name.txt
git commit -am 'Restore expected package data'
danube retry "$run" suite "$attempt" "$decision"
danube supervise --once
danube status "$run"
danube poll wheel --track "$activation"
danube supervise --once
```

The retry window lasts five minutes. The original run fails again because
its wheel is immutable. Use `danube status NEW_RUN` and `danube tests
NEW_RUN suite` with the second poll's `run` to see the corrected build.
To export the corrected wheel, read `danube artifact NEW_RUN build --list`,
check the member name and digest and use a new file in the current directory:

```bash
danube artifact NEW_RUN build --member river-0.1.0-py3-none-any.whl \
  --out river-0.1.0-py3-none-any.whl --sha256 MEMBER_DIGEST
```

For [offline signing](#verify-the-origin-of-a-git-build), select the
successful build using the **whole** `build` artifact digest from
`danube status NEW_RUN`. The offline preview lists the wheel and source
distribution with individual digests under `context.members`.

```bash
danube candidate create --import river NEW_RUN build BUILD_ARTIFACT_DIGEST --plan
# Review the candidate and its producer before saving it.
danube candidate create --import river NEW_RUN build BUILD_ARTIFACT_DIGEST
```

In a private directory outside the checkout, run `danube provenance export
CANDIDATE_ID river --out-dir river-evidence`. The original failed run
cannot supply a release candidate even though its packaging job succeeded.

With the live viewer, open `danube view` privately. The **wheel** pipeline
shows the two Git runs on `main`. While the retry decision is open, use
**Needs attention** on the overview to inspect the failed test. **View logs**
opens the selected attempt's output. Use the CLI for the retry and export.
Run `WITH_TOOLS=1 WITH_WORKER=python DANUBE_TEST_VIEWER=1 node checks/bundle.mjs`
from `backend/` with the build prerequisites and Chromium to exercise this
workflow against a fresh installation.

For continuous operation, use `danube poll wheel --track "$activation"
--interval 60` in the repository and `danube supervise` in another
terminal with the same environment. Start a [live controller](#with-a-live-viewer)
first and set `DANUBE_PORT=auto` in both terminals for concurrent access.
Keep the same worker selection as the activation; changing placement
requires a separate reviewed connection.

#### Install a vendored wheel without network access

Continue in the same repository with the verified export above. Enter
the **reviewed** `MEMBER_DIGEST` at the first prompt. The bundled
[`offline` pipeline](checks/wheel/danube/pipelines/offline.blood) uses
`uv pip install --offline --no-index --require-hashes` in a fresh attempt.
It imports the installed package and checks its greeting.

```bash
mkdir vendor
mv river-0.1.0-py3-none-any.whl vendor/
read -r member_digest
printf 'river==0.1.0 --hash=sha256:%s\n' "$member_digest" > requirements.txt
git add requirements.txt vendor
danube check --pipeline offline --input requirements.txt --binary-tree vendor --staged --retain
git commit -m 'Pin offline dependency'
install_check=(activate offline --connection river --pipeline offline \
  --fixed requirements.txt --binary-tree vendor)
danube "${install_check[@]}" --plan
```

Check `after.files` against the approved lockfile and `after.trees` for the
open `vendor` root with `project: true` and `binary: true`. Enter the reviewed
`after.activation` below. The wheel follows `main`; the lockfile stays pinned
to the definition. Replacing both in a later commit still requires the
wheel to match the original hash.

```bash
read -r offline_activation
danube "${install_check[@]}" --expect "$offline_activation"
danube poll offline --track "$offline_activation"
danube supervise --once
danube runs
```

To keep both the lockfile and all wheels fixed, use `--fixed-binary-tree
vendor` in the activation instead. Review each fixed member digest. Only
use packages trusted to run on the chosen worker: hash checking establishes
byte identity, and installing or importing a dependency can execute code.

### Optional systemd user services

The shipped units use fixed paths under your home directory. Start with
[the offline installation](#install-a-fresh-worker-offline) through worker
installation, not the example check. Use a bundle with `WITH_TOOLS=1`.
For a **new** installation only, run:

```sh
export DANUBE_STATE="$HOME/.local/state/danube"
mkdir -m 0700 -p "$DANUBE_STATE"
(cd "$DANUBE_STATE" && danube-controller bootstrap)
```

For existing state, stop other owners and follow the upgrade instructions
below if needed. The service never initializes a missing database.

Keep the state directory on a trusted local filesystem. Do not hard-link
the database, its `-wal`, `-shm` or `-journal` files, ownership locks,
collector journals, `.connection.json` or `check.port`. Danube requires
one link per file when checking ownership. Before opening SQLite it
also checks every existing database file, including sidecars. Bootstrap
refuses any of those directory entries, even a dangling symlink. If a
check fails, stop the owners and investigate the directory. Keep all
journals and lock files intact for recovery.

Configure a [dedicated native worker](#limit-a-local-worker-to-one-or-two-slots)
first. The example below enrolls an Alpine worker. Start with a clean
environment, set the installation, state and native paths as above and
leave `DANUBE_WASMTIME_LIB` unset with packaged tools. For an external
Wasmtime installation set it to the absolute library directory.

```sh
# Alpine by default. For the Python walkthrough, use WITH_WORKER=python,
# install with --runtime python, and uncomment the image selection below.
# export DANUBE_IMAGE=62ac3f2f48ceaee3c4216d5d73b805ec647abdc5de07afbf0f7bca0f7369a71d
export DANUBE_ENROLLMENT="$HOME/.local/state/danube-worker"
mkdir -m 0700 "$DANUBE_ENROLLMENT"
if test -n "${DANUBE_IMAGE:-}"; then
  danube worker-admin "$DANUBE_ENROLLMENT" init "$DANUBE_NATIVE_DIR" --slots 1 --budget build
else
  danube worker-admin "$DANUBE_ENROLLMENT" init "$DANUBE_NATIVE_DIR" --slots 1
fi
mkdir -p "$HOME/.config/systemd/user" "$HOME/.config/danube"
if test -n "${DANUBE_WASMTIME_LIB:-}"; then
  (umask 077; set -C; printf '%s\n' "DANUBE_WASMTIME_LIB=$DANUBE_WASMTIME_LIB" \
    > "$HOME/.config/danube/evaluator.env")
fi
(umask 077; set -C; {
  if test -n "${DANUBE_WASMTIME_LIB:-}"; then printf '%s\n' "DANUBE_WASMTIME_LIB=$DANUBE_WASMTIME_LIB"; fi
  if test -n "${DANUBE_IMAGE:-}"; then printf '%s\n' "DANUBE_IMAGE=$DANUBE_IMAGE"; fi
  printf '%s\n' "DANUBE_NATIVE_DIR=$DANUBE_NATIVE_DIR" "DANUBE_ENROLLMENT=$DANUBE_ENROLLMENT"
} > "$HOME/.config/danube/worker.env")
systemctl --user link "$DANUBE_BACKEND"/units/danube-{controller,supervisor}.service
systemctl --user start danube-supervisor.service
export DANUBE_PORT=auto
danube doctor --worker
danube view
```

For Python, keep this shell and continue [the wheel walkthrough](#build-a-wheel-and-retry-a-git-check)
at `mkdir -m 0700 "$HOME/river"`. Do not set `DANUBE_LOCAL_BUDGET`:
the enrollment owns the budget. Use `--enqueue` instead of `--retain`
for the local check if you want the supervisor to handle retries. Read
`danube status RUN` for the result. Skip `supervise --once` while the
service is running. After separately reviewing and confirming connection
and activation, use the [branch watcher](#run-the-branch-and-schedule-watchers-as-services)
instead of manual polls for continuous operation.

To exercise the units without changing your installed services, run
`bash checks/services.sh /absolute/path/to/python-bundle` from `backend/`
with Bash, jq and a systemd user manager. It copies a trusted tools + Python
bundle into a temporary home, substitutes the home and unique runtime unit
names, and checks restart during a retry window, original-input retry,
a corrected check and refusal to recreate missing state. This uses the
same Linux account, not a separate security boundary.

The controller reads `evaluator.env` independently for fresh retained
admissions and dynamic passes. Keep worker configuration in `worker.env`. Use the same worker
selection for admissions and supervision. For SSH,
replace the runtime and enrollment settings with `DANUBE_WORKER_DIR` or
`DANUBE_LINK_DIR` according to the connection direction.
The supervisor starts the controller and waits for its authenticated
health check. Both run as the same trusted OS user. Starting them here
does not enable login startup. Inspect failures with `journalctl --user
-u danube-controller -u danube-supervisor`. The services deliberately
leave failures for inspection. Stop both with `systemctl --user stop
danube-controller.service` before offline maintenance.

`danube doctor` prints JSON with transport, database format and counts of
runs, active runs, transitions, deliveries and calendar decisions. A restored
database also includes `controller.recovery` with its [recovery receipt](#offline-backup-and-restore). It uses
private pipes when `DANUBE_PORT` is unset, or the worker-only
`GET /dev/health` when serving. `--wait` waits up to ten seconds for
connection discovery with `DANUBE_PORT=auto`. `--worker` also checks the
selected engine and image, returning its transport, pin and capacity.
A reachable full or draining enrollment returns success with `available:
false`, allowing recovery to proceed. Direct local execution capacity describes
one driver's limit. No probe reserves a slot or checks every stored object.

### Monitor the controller with Prometheus

`GET /dev/metrics` is disabled by default. To enable it, set
`DANUBE_METRICS_FILE` for `danube-controller serve` to a canonical
absolute path in a trusted private directory outside the state directory
and checkouts. Use a regular file with one link, mode `0400` or `0600`, containing
32 fresh random bytes encoded as 64 lowercase hex characters with an
optional final newline. Give the local collector its own protected copy
of this secret. Keep this route off the browser and webhook proxies.

Configure the collector with the announced loopback address, path
`/dev/metrics` and `authorization` type `Bearer` with `credentials_file`.
Use an interval of at least 15 seconds: a scrape runs on the controller
thread and includes a filesystem space probe and a database read.
An invalid file prevents startup. Each scrape reopens the file; replace
it atomically to rotate or remove it to deny further reads. This credential
is independent of the worker, viewer, job and browser credentials.

The Prometheus text response includes installation totals only:

1. `danube_active_runs`, `danube_queued_jobs` and
   `danube_oldest_queued_job_seconds`. The queue includes supervised jobs
   awaiting placement. A retry starts a new wait. If more than 64 runs are
   active or queued runs exceed 256 revisions in total,
   `danube_queue_sample_available` is zero and both queue values are absent.
2. `danube_approved_slots` counts the shared guest slot once alongside
   the configured slots on other approved workers. Shared pools and
   host availability can reduce actual capacity. `danube_reservations`
   is the sum of `danube_assigned_reservations`, `danube_bound_reservations`
   and `danube_cleanup_reservations`. `danube_withdrawn_reservations`
   counts the subset held on pins without current approval.
   `danube_oldest_reservation_seconds` measures from assignment through
   cleanup, clamping negative ages to zero.
3. `danube_state_available_bytes`, `danube_streams`, `danube_inbox_unread`,
   `danube_notifications_failed` and `danube_notifications_unknown`.
4. `danube_controller_phase_seconds` is a histogram per phase since startup.
   `submit`, `assign`, `bind`, `report` and `other` time newly accepted
   HTTP commands through commit. `command_sweep` measures the preceding
   deadline sweep, including for commands subsequently refused or replayed.
   On `/polls` the sweep runs when verification returns. `submit` starts
   after registration preflight and includes queueing, verification, the
   sweep and final checks. `poll_wait` measures time from that start until
   a task takes the request. `evaluate` measures that task's elapsed time,
   including reopening the captured inputs. Both include completed tasks
   that end in refusal or replay. An immediate receipt lookup starts no task.
   `writer_body` starts just before the SQL write transaction and ends
   when an accepted decision is ready to commit. `writer` uses the same
   start and ends after commit returns. A failed commit can leave a body
   sample alone. Compare sums only when counts agree; the difference
   includes transaction completion and synchronization.
   `publish` times subsequent event preparation
   and enqueueing. `evaluate` and `git` also count verification calls inside
   admissions, so these durations overlap. `activity`, `browser_output`,
   `log_page` and `work` measure browser activity, direct browser output
   (including earlier pages), local log pages and driver work reads.
   Socket delivery and browser rendering are outside these measurements.
5. `danube_delivery_decisions_remaining` and
   `danube_schedule_decisions_remaining` count unused journal entries
   across the installation. Alert before either reaches zero. The
    filesystem and database backup size limits apply independently.
6. `danube_execution_lease_expirations_total` counts newly committed
   HTTP reports of execution lease expiry since controller startup.
   Replaying a receipt adds nothing. An unreachable worker may still
   hold a reservation without having delivered any report.
7. `danube_browser_output_supplemented_lines_total` counts lines queued
   in catch-up events. `danube_browser_output_omitted_lines_total` counts
   lines still missing between consecutive previews of one attempt, including
   when catch-up was disabled. Counts are per subscription since startup.
   They exclude initial tails, reconnects, final replacements and failed
   enqueues. They measure gaps in queued windows; network delivery and
   worker capture loss are unknown. `danube_browser_output_history_pages_total`
   counts successful [earlier page](#recover-earlier-browser-output) reads.
   Reading a page leaves both line counters unchanged.
   `danube_activity_overflows_total` and `danube_activity_write_timeouts_total`
   count [combined activity](#combine-discovery-and-branch-activity)
   streams the controller closed for a full send queue or a stalled
   write. Neither counter includes ordinary disconnects or scope resets.
8. `danube_queued_jobs_by_capacity{capacity="…"}` partitions queued jobs
   using one database snapshot. `placement` means an approval is absent
   or no longer preserves the run's placement. On an approved native
   worker, `worker` means no free slot. With free slots, `pool`, `project`,
   `fleet_project` and `registration` identify the tightest insufficient
   allowance for one more weighted assignment. `validator` means the
   worker's per-validator limit is full. `fits` means the job would fit
   these limits considered alone. Two jobs can both fit the same last
   slot. `unrestricted` and `guest` are separate categories.

   This breakdown excludes live source policy, worker health, turn order,
   starvation protection and guest preparation checks. Use `danube queue`
   and `danube doctor --worker` to investigate. The series are omitted
   together when the queue sample is unavailable, when more than 16
   distinct native worker budgets are needed, or when that number times
   all outstanding reservations exceeds 256. In these cases
   `danube_capacity_sample_available` is zero.
9. `danube_guest_slot_held` covers the single disposable slot from
   reservation through verified retirement. `danube_guest_slot_age_seconds`
   starts at reservation. `danube_guest_qualification` identifies probes
   outside a run. Exactly one phase is 1 while the slot is held:

   - `danube_guest_preparing`: waiting for readiness.
   - `danube_guest_awaiting_result`: assigned, with time left for a result.
   - `danube_guest_cleanup`: a result was accepted, its deadline elapsed,
     or preparation was cancelled, expired or fenced by a fleet revision.

   These gauges describe controller records. They cannot establish VM
   health, approval validity or physical destruction. Only an assigned
   run also counts in `danube_reservations`. A stuck preparation can
   therefore block all guest work with zero worker reservations. Use
   `danube guest inspect` to identify the domain. Monitor
   `danube_guest_history_remaining` for unused records out of 4,096;
   retiring a domain releases the slot but still consumes history.
10. `danube_notification_intents{purpose="…",state="…"}` counts `pending`,
    `scheduled`, `unknown` and `failed` intents separately for `failure`
    and `retry`. Unknown includes requests in flight. Failed and unknown
    counts include previous destinations. `danube_notification_pause_seconds{purpose="…"}`
    gives the remaining rate limit on each current destination. Both
    values coincide on a shared route. Zero can also mean disabled.
    `danube_notification_credential_bound{purpose="…"}` is one when a
    sealed credential is configured. Alert before its corresponding
    `danube_notification_credential_remaining_seconds{purpose="…"}` reaches
    zero. Zero also covers clock regression before issuance or a changed
    recovery generation. The controller cannot check sender files or
    receiver access. No key, recipient or event IDs appear in the scrape.

### Inspect run timings

`danube timings RUN` prints JSON reconstructed from the committed run
journal. With a running controller this uses the operator credential for
`GET /dev/runs/{id}/timings`. Viewer, monitoring and browser credentials
cannot read it. The controller checks the graph and attempt evidence
before returning timestamps. No scripts, output or log text are included.

1. `recorded` lists UTC decision times in revision order. Each job has
   independent `steps`; `from` is a one-based revision. Newly discovered
   jobs start at expansion. Parallel intervals overlap.
2. `waiting` covers dependencies, `queued` covers dispatch, `assigned`
   starts at the attempt reservation and `bound` at permission to launch.
   The latter can include startup, execution, collection and reporting.
   A pre-start interruption can end a bound interval without any execution.
   `awaiting_retry` tracks the decision window separately.
3. `elapsed_ms` uses whole milliseconds through the next step or the most
   recent committed revision. For an open run, quiet time since that revision
   is excluded. Terminal markers, including `reused`, have null durations.
   A backward clock step sets `clock_regressed` and suppresses controller durations;
   ordering still follows revisions. Forward clock jumps can inflate times.

`totals` summarizes the same committed intervals. For example, two
attempts that overlap for their entire five seconds contribute 10,000
`attempt_ms`, 5,000 `active_ms` and 5,000 `parallel_ms`.

1. `waiting_ms`, `queued_ms`, `assigned_ms`, `bound_ms` and
   `awaiting_retry_ms` sum each phase across jobs and attempts.
   `attempt_ms` combines assigned and bound time. Each total rounds down
   once after summing, so adding displayed steps can undercount it.
2. `active_ms` counts wall time with at least one assigned or bound
   attempt. `parallel_ms` counts wall time with at least two. `peak_attempts`
   is the largest simultaneous count at any revision, including the latest
   one even when it has zero measured duration.
3. These totals include interrupted preparations and exclude later
   reservation cleanup. They cannot establish process CPU usage, actual
   execution time or physical slot occupancy. The whole `totals` value is
   null on clock regression. Selected-job browser reads omit it.

On a successful run with an ordered clock, `critical_path` explains the
elapsed time from admission to the final decision. Each segment has `job`,
`kind`, `from`, `through` and `elapsed_ms`. Revision boundaries are shared:
one segment ends at the revision where the next begins. Use the run's
`elapsed_ms` for the total, since each segment rounds down independently.

1. A `job` segment starts when the job first becomes ready. It includes
   queue time, attempts and retry waits. At a join, follow the prerequisite
   that finished last in commit order. Reused jobs take no time.
2. An `expansion` segment names the job whose result the evaluator read.
   It starts once the result and the preceding pass are both committed.
   It includes interruptions before the next pass commits, even if the
   pass adds no jobs.
3. This describes the observed dependency chain. Other jobs can affect
   queue time by occupying shared workers. Shortening one job may move
   the critical path to another branch. Active, failed, cancelled and
   clock-regressed runs and selected-job browser responses omit this field.

After a native worker reports, its `bound` step can include `native`.
These observations stay with that attempt through retries. A reused
result adds no execution time to the new run. The controller checks
the worker signature for linked reports. Ordinary cooperative workers
provide unsigned measurements. Selected-job browser reads omit them.

1. `setup_us` measures from entering the worker unit's `native-execute`
   handler through isolation checks, launch consumption and action setup.
   It excludes the earlier preparation, systemd dispatch and process startup.
2. `casket_us` spans Casket supervision, including process launch, service
   lifetime and output capture. For [native tests in KVM](#run-the-full-native-suite),
   `casket_us` is zero and `qemu_us` spans VM startup, execution, shutdown
   and result validation. For [restricted native tests](#run-native-tests-without-kvm),
   `restricted_us` spans the namespace runner instead. These durations use the worker monotonic
   clock and remain available if the controller clock moved backward.
   Keep them separate from `totals`: they overlap the bound interval.
3. `cpu_us`, `peak_bytes` and `peak_tasks` are cgroup counters sampled
   before result persistence. They include the supervisor and any service
   processes. Missing counters are omitted. An older result, a pre-start
   stop, or an unavailable measurement can omit `native` altogether.
   Use the command result and OOM evidence to determine the outcome.

For an assigned disposable VM, `guest` also identifies the domain and
attempt. The controller checks the publisher, the original qualification
and the observer's readiness, result and retirement proofs as available.
`reserved`, `assigned`, `accepted` and `retired` are controller timestamps.
An absent event has no timestamp; intervals missing either endpoint are
null. A clock regression suppresses these durations too.

1. `preparation_ms` runs from the VM reservation to assignment. It
   overlaps the job's queue time. Failed boots that never reached
   assignment have no attempt here.
2. `result_ms` covers assignment through result acceptance, including
   reporting and any recovery delay. `usage` comes from the signed result:
   CPU microseconds (`cpu_us`), peak memory (`peak_bytes`) and peak task
   count (`peak_tasks`) for the whole host scope, including the VM.
3. `cleanup_ms` covers acceptance through retirement. `reserved_ms` spans
   the complete reservation. Retirement can update this view without a
   change in run revision. A lost VM can have a final reservation duration
   without a result, usage or separate cleanup interval. A cancelled job
   can still have a measured result; use the run conclusion for success.

Use `danube timings RUN --estimates` (`GET /dev/runs/{id}/timings/estimates`)
to add an `estimates` object. Each matching job has `milliseconds` (median,
rounded up at half a millisecond), `p95_ms` (nearest rank), `samples` and
`match`. The interval is assignment through accepted report for the final
successful attempt. It includes preparation and collection. Unexecuted
reuse, failures, zero-length samples and regressed clocks add no samples.

The controller examines the preceding 64 admissions in reverse order,
within the current recovery generation. Only runs that finished before
this run's first revision qualify, even on a later read. Local pipelines
require an identical source digest. Branch checks require the same
registration and activation. Scheduled, PR, tag, group, guest and candidate
work is excluded. Historical replay stops at 256 matching revisions or
24 additional proofs. `truncated` flags a limited search. Archived runs
have no baseline. A missing job estimate means insufficient evidence.

Each job uses up to 20 recent positive samples under the same job ID.
Three matching profiles suffice to use that subset exclusively. `same`
means every selected sample shares the recipe, worker, image, service,
scratch identity and dependencies. `similar` includes different profiles.
Changes in load, input data or host resources can still affect execution.
Use these estimates for progress displays only. This extra replay is
opt-in; avoid polling it for every live revision.

## Run locally

### Standalone CLI

Start in `backend/` with the native runtime and Wasmtime settings above. The CLI
uses the [controller over private pipes](local/channel.blood) when
`DANUBE_PORT` is unset. No server, listener or repository setup is required.

```sh
unset DANUBE_PORT
export DANUBE_BACKEND=$PWD
export DANUBE_EVALUATOR=$PWD/danube-evaluate
export DANUBE_PIPELINE=$PWD/check.wasm
export PATH="$PWD:$PATH"
cd example
danube check --input api --input web
```

The first submission creates private state in `$XDG_STATE_HOME/danube`
(default `$HOME/.local/state/danube`). Set `DANUBE_STATE` to use a different
absolute path. Its parent must exist and be trusted. Plans and empty
selections create no state. Use `danube runs` to find a run, then
`danube status RUN_ID` for JSON containing
the revision, source digest, job states, dependencies, attempt IDs and log
availability. Use `danube logs ATTEMPT` to fetch output separately.

Each operation launches a short-lived controller with exclusive ownership
of the same database. Concurrent reports wait briefly for the lock. To
view existing history, finish the CLI operation and run `serve` from that
directory, skipping `bootstrap`. Set `DANUBE_PORT` while serving it.

### Find a run

```sh
danube runs                   # newest 32 admissions
danube runs --active          # includes pending retries and stopping runs
danube runs --before 65       # older admissions, excluding #65
danube runs --number 42       # exact number from the viewer
```

These commands work with either controller connection. Each JSON page
has `revision`, an installation-wide `active` count and `runs` in descending
number order. Use the `id` from a row for `status`, `diagnose` or `view`.
For Git runs, `pipelineId`, `ref` and `sourceRevision` identify the recorded
registration, ref and commit. `reason: "awaiting_retry"` indicates a pending
decision. An unknown number returns an empty `runs` array.

When `next` is present, pass its value to `--before` and keep `--active`
if used. New admissions won't shift pages. Each request reads the current
state, so a run that finishes between requests can leave the active list.

### Retain a run for recovery

`danube check --retain --input api --input web`
stores the selected plan, **including scripts and granted file contents**,
and the exact compiled Wasm under `objects/` in the private state directory.
Use non-sensitive data only. This is opt-in; `--plan` never stores objects.
`danube resume RUN_ID` uses those objects without a checkout, compiler or
input flags. Keep the evaluator, Wasmtime and Casket settings. Run from
the original trusted machine with the original runtime, after stopping the
old CLI. The longer `resume RUN_ID all ...` form still verifies fresh inputs.

The [local object store](local/objects.blood) verifies SHA-256 before
admission and on recovery, refuses symlinks and allows up to 8 MiB for
an encoded source snapshot and 1 MiB for a compiled pipeline.
Identical snapshots share objects, so retaining one makes all runs
with that snapshot recoverable. Files remain until manually removed,
including any staged before a failed submission. Back up the entire state
directory. The [standalone test](checks/standalone.mjs) kills the CLI after
discovery, deletes the original module and inputs, checks corruption
refusals and resumes dynamic expansion using the original attempt.

### Queue a run for supervision

`--enqueue` retains the exact inputs and submits a run for a separate
[Blood supervisor](local/supervisor.blood). It prints a JSON receipt and
returns after admission, without contacting a worker. The receipt confirms
submission only. Do not combine this option with `--plan` or `--retain`.

```sh
danube check --enqueue --key example-1 --input api --input web
danube supervise --once
danube status RUN_ID
```

The optional `--key` identifies an event across lost replies. Repeat the
same request with the same key to obtain the original receipt. Changing
the snapshot under that key returns a conflict. Use a unique key for each
new invocation (1–90 lowercase letters, digits or hyphens, beginning with
a letter or digit). Omitting the key generates a new one each time.

Use `--queue-timeout SECONDS` to bound the wait for the **first
assignment** of a supervised check or named task. The range is 1–86400
seconds. This works with direct, enrolled, SSH and disposable guest
workers. Supply the same value to `--plan` and `--enqueue`; it changes
the snapshot digest. For registered Git checks, set the duration at
[activation](#validate-a-branch-with-an-activated-definition). Suite
shards do not take this option.

```sh
danube check --plan --input api --input web --queue-timeout 300
danube check --enqueue --input api --input web --queue-timeout 300 --key check-42
```

`queue` and `status` show `queue_deadline` in UTC. The controller starts
the clock at admission. A replay, restart, unavailable input or busy
worker cannot extend it. At or after that instant the controller refuses
a first assignment, cancels the queued run and records `queue_expired`.
The HTTP server sweeps deadlines automatically; standalone mode catches
up on the next request. Once the first assignment commits, the deadline
is historical. Later jobs, retries, dynamic stages and recovery use their
own execution limits.

Run `danube supervise` continuously in another terminal or as a foreground
service. It uses the same private state and evaluator settings as `resume`.
Select one local runtime or the same pinned SSH worker as the submitter.
Local submissions can omit `DANUBE_NATIVE_DIR`; the supervisor needs it.
Each supervisor processes one run at a time with up to two parallel jobs.
After collecting a result and cleaning up, it can use that slot for another
ready job, including jobs appended by replay. A slow sibling can continue
while a consumer uses an earlier result. Waiting for a retry decision releases the slot. The next
scan picks up an accepted retry. Ordinary foreground runs stay outside
the queue. A per-target lock excludes duplicate supervisors and a separate
per-run lock excludes concurrent resume or drain.

Outside [project pools](#worker-project-turns), the first turn for each
target and image goes to the oldest eligible run.
Subsequent turns rotate through Git registration names in lexical order.
Unregistered runs share one turn at the wraparound. Schedules, merge groups
and linked reruns stay with their registration. Within a turn the supervisor
takes the oldest eligible run, even across queue pages. It starts a batch
of up to two jobs (one on a one-slot worker). Before refilling a slot it
checks for another eligible registration or an attempt requiring recovery.
If another turn is due, it collects and cleans up current attempts and
leaves further jobs queued. This includes jobs discovered by replay.
Otherwise the current run can keep refilling slots immediately. A two-slot
worker may leave one slot idle while it finishes a slower sibling.

The cursor in `locks/turn-TARGET-IMAGE` survives supervisor restarts and
resets on restore. An interrupted turn gets cleanup priority. A recovered
run that has already progressed can yield before any fresh assignments.
These turns share starts between registrations. They impose no CPU or
memory quota across projects.

Use `danube queue [AFTER]` for an operator view in admission order. Each
page scans up to 32 active runs or runs with outstanding reservations.
Pass `through` as `AFTER` while `more`
is true. For a multi-page scan the first page supplies `last`, the highest
admission number to consider on this pass. `ready` lists supervised runs
with outstanding work and the controller's current scheduling assessment:

| `state` | Meaning |
| --- | --- |
| `bound` | Collect an authorized container first, even after withdrawal. |
| `cleanup` | Reconcile a retired attempt on its original worker before assigning more work. |
| `assigned` | Recover an existing assignment before starting fresh work. |
| `ready` | Eligible for a turn, subject to the worker's own checks. |
| `preparing` | The controller reserved a disposable guest for this run. No job attempt has started. |
| `boot_backoff` | Wait for the retry time after a guest preparation failed. |
| `boot_suspended` | Three preparations failed. Withdraw this route and qualify a replacement. |
| `preparation_limit` | The route or fleet has spent its rolling allowance. Check `workers budget PIN` for `retry_at`. |
| `capacity` | No free controller slot. Check `workers budget PIN`. |
| `pool_limit` | The worker has room. Inspect `pool_issue` for the limiting allowance. |
| `validator_limit` | The worker has room but this validator already holds its maximum. |
| `worker_blocked` | Worker approval is absent, inactive or incompatible with this run. |
| `guest_blocked` | Inspect `guest_issue` for the controller's guest profile, observation history or retained job snapshot. |
| `imports_blocked` | Check the original producer or reuse parent, its evidence and retained bytes. For registered imports also check both registrations and the roster share. For a linked guest source check the exact worker approval. |
| `source_blocked` | Inspect `source_issue` on `queue` or `status` and restore the exact retained objects. |

Blocked runs keep their place. An unbound assignment can still occupy a
slot until cancellation and verified cleanup. Queue reads never reserve
slots or contact a worker. Assignment and binding repeat authorization.
One queue page shares budget observations for the same worker pin,
retained source checks for identical graphs and source digests, and
input checks for identical ready guest submissions. The next request
reads them afresh.

For `pool_limit`, `pool_issue` includes the pool name, required `units`,
`limit`, `reserved` and `scope`. The scope with the fewest units left
wins. Ties use `pool`, `project`, `fleet_project`, `registration` in
that order. Both project scopes include the project name. For example,
`{"pool":"build","scope":"fleet_project","units":3,"limit":4,"reserved":2,"project":"delivery"}`
means the attempt needs three units and only two remain across pools.

For ordinary supervised work, `source_issue` distinguishes `snapshot`,
`module`, `library` (publisher signature), `candidate`, `plan` (initial
graph or grants) and `activation` (historical Git validator). The supervisor
skips the affected run until the original evidence is available. The
controller repeats these checks for fresh assignments, workspace transfer,
binding and linked lease renewal. An earlier command still recovers its
original receipt. A queue read never executes the retained Wasm.

If the module disappears while discovery and another job are running,
the supervisor collects both results and defers expansion. `bound` takes
priority until collection finishes. After the exact module is restored,
the next turn reads the accepted discovery result and continues without
restarting either job.

Before selecting a fresh local or guest turn, the controller replays
each distinct direct producer, verifies its retained inputs and signatures
as applicable, and checks artifact custody and content. Unavailable inputs
leave unrelated jobs eligible. Inconsistent SQL history aborts the scan.
Bound work, guest preparations and cleanup keep their recovery priority.
An unbound attempt with unavailable inputs shows `imports_blocked` until
the evidence returns. It keeps its original assignment and reservation.

The controller derives ready work from committed graphs. The supervisor
also journals its current run in `locks/` so a restart can reconcile a
container after a terminal report. It checks every 500 ms when idle.
If the marker is absent, restricted workers still discover held slots from
the controller. They prioritize bound containers, then cleanup, then
existing assignments and finally fresh work. `Reconciled: RUN` means one
cleanup pass completed. This pass never evaluates the pipeline or starts
a job. It leaves the turn cursor alone unless finishing an interrupted
supervisor turn. The active count stays zero for a completed run awaiting
cleanup. Foreground submissions still require explicit recovery.
`--once` handles at most one turn, returning 0 even for an empty queue,
a failing job or a turn ending with `Yielded: RUN`. A yielded run is still
queued. Inspect `status` and `logs` for the actual result. A local
or transport error exits 2 and preserves outstanding work for recovery.
`--once` also reports inactive worker approval, unavailable imports or missing source
when they prevent all matching work, or a policy change that interrupts
the selected run.
If a snapshot or module disappears after launch, a supervisor can still
collect an existing attempt when the controller can verify its committed
history and both journals match. This path issues no new start, replacement
or lease renewal. An unstarted binding still needs its original source for
replacement, or cancellation and `drain`. A missing input that prevents
verification of a signed preparation must be restored before recovery.

Investigate uncertain attempts before restarting; unresolved cleanup can
block the queue. Automatic worker replacement and fair turns across
workers are pending.

With the optional loopback server, set `DANUBE_PORT=auto` on both clients
to discover its port from private state at process startup. Restart the
supervisor after restarting the server. Keep `DANUBE_PORT` unset for
standalone operation. Both modes use the same local object directory;
the browser has no object access.

### With a live viewer

Use an empty private directory on a local Linux filesystem. `bootstrap`
creates state explicitly and refuses to replace it. To resume, run `serve`
again from the same directory. The port can change on each restart.

```sh
controller=$PWD/danube-controller
web=$(realpath ../web/dist/local)
state=$(mktemp -d)
echo "$state"
cd "$state"
umask 077
"$controller" bootstrap
"$controller" serve "$web"
```

The controller prints `http://127.0.0.1:<port>/dev`. In a second terminal,
start in `backend/` with `DANUBE_WASMTIME_LIB` and `DANUBE_NATIVE_DIR`
set as above. Enter the absolute state directory and then the printed
port number at the two `read` prompts. Open the **private** link from
`danube view` in your browser.

```sh
read -r DANUBE_STATE
read -r DANUBE_PORT
export DANUBE_STATE DANUBE_PORT
export DANUBE_EVALUATOR=$PWD/danube-evaluate
export DANUBE_PIPELINE=$PWD/check.wasm
export PATH="$PWD:$PATH"
danube view
cd example
danube check --input api --input web
danube run api --input api
danube run verify --input api --input web
```

Every server start creates independent 256-bit worker and viewer credentials
in `.connection.json` in the private directory. The CLI checks the directory,
HTTP server lock and port. Restarting invalidates old links and tokens.
After a crash the old file can remain until the next start. Exclude it
from backups. Keep this directory outside checkouts and compiler inputs.

`danube view [RUN_ID]` prints a read-only bearer link. Keep it out of logs,
chat, screenshots and shared terminals. The browser removes the fragment
from the address and keeps the viewer credential in tab session storage
for reloads. It grants access to local history, run snapshots, live events
and logs. It cannot issue commands, enumerate active work or access worker
snapshots. The CLI's ordinary run links omit credentials; open those in
the authorized tab. This loopback protocol trusts the OS user, browser and
local host, uses unencrypted HTTP and has no hosted session guarantees.

`danube view --rotate` revokes **all** existing viewer links for this
controller and replaces the viewer credential in the private connection
file. It prints no link. Use `danube view` again for a new one. Rotation
leaves worker credentials, worker streams and individual job grants
unchanged. The controller removes viewer subscriptions and queued hub
events before allowing another command. The browser clears its tab
credential and workspace on `view.reset` or HTTP 401. Bytes already
sent or buffered by the transport cannot be recalled.

Rotation is conditional on the current viewer fingerprint. A stale
request returns 409. If creating or saving the replacement fails, old
viewer access stays disabled. Repair the state directory and repeat
`danube view --rotate`, or restart the controller if the private record
is missing or inconsistent. A lost reply can mean rotation succeeded;
repeating the CLI command then revokes that replacement too.

The local viewer subscribes to two independent streams. The sidebar
receives the 32 newest run summaries and the count of **all** active
runs, including older work. Pipeline counts, branches, estimates and
history use that 32-run window. The sidebar shows up to ten runs per
pipeline. Reconnecting replaces the window at the
latest committed revision. The watched run still receives every missed
revision. The viewer confirms both against direct reads every three
seconds while streaming. During disconnection it polls each affected
feed about once per second and retries the subscription separately.
Job-scoped credentials cannot read installation activity.
Git runs and linked reruns use the recorded registration name. Trials
are separate by project and pipeline. Unregistered checks share **Local
checks**. A registration drops out of the directory when its last run
leaves the window. An older run is still accessible by `danube view RUN_ID`.

The local controller allows 48 concurrent event streams across viewer
and worker credentials, leaving 16 of its 64 connections available for
other traffic. A new subscription over that limit gets HTTP 503 with
`Retry-After: 1`. An invalid credential still gets HTTP 401. Each stream
has a 64-frame pending limit, a 256 KiB transport queue and a five-second
write stall timeout. After rotation, a reader that ignores `view.reset`
stays disconnected from both feeds but occupies a stream slot until its
socket closes. This limit alone cannot prevent ordinary requests from
filling the connection pool.

The [loopback pressure check](checks/stream-pressure.mjs) opens 20
activity and watched-run pairs plus eight additional subscriptions.
It measures command submission to decoded SSE and a confirming API read
while four log pages are requested per command. It also checks a paused
reader, recovery, overload and two viewer rotations. Browser rendering,
network delays and hosted access checks are outside that measurement.

The [Chromium check](../web/checks/local.mjs) fills all 48 subscriptions,
then recovers a dynamically expanding run through ordinary HTTP reads.
`GET /dev/runs/{id}/changes` takes the same `Last-Event-ID` as the event
stream. Each page carries up to four contiguous `run.changed` events,
a `next` cursor and `hasMore`. Pass `next` back in the header to continue.
Only the last page includes a `current` confirmation with controller time.
An up-to-date cursor gets an empty page and a confirmation. When changes
are pending, the controller verifies the entire command history and worker
proofs before returning even the first page. It shortens pages to fit
the 1 MiB browser limit. A single oversized change or failed reconstruction
returns 503. Polls use no subscription slots. The viewer drops responses
overtaken by a stream update and reconnects at the latest applied cursor.

The CLI prints a run ID and browser address. Edit either version file to
test uncommitted changes. A malformed version fails that producer;
different valid versions fail `verify`. `danube run api` ignores `web`.
The inspector links to completed output and offers
`danube logs ATTEMPT --tail 40`. The controller verifies the complete
diagnostic and sends only the requested final lines over either transport.
Output is grouped by stdout then stderr;
the original interleaving is unavailable. CLI exit codes are 0 for
success, 1 for a failed or cancelled run, 2 for a local or protocol error
and 3 for a run awaiting a retry decision.

Search committed output without downloading each log:

```sh
danube logs --search RUN_ID 'assertion failed' --job verify --stream stderr
danube logs --search RUN_ID 'assertion failed' --job verify --stream stderr --after CURSOR
```

`--job` and `--stream stdout|stderr|service` are optional. Search uses
case-sensitive literal text (1–256 UTF-8 bytes, no ASCII controls). JSON
pages return up to 16 matching lines in graph, attempt and stream order.
Each hit identifies the job, attempt, stream, one-based line and full line
text. Treat log content as untrusted. A non-null `after` continues the
same query. Restart the search if selected output changes. Both attempts
are searchable after a retry. Reused output stays with its original run.
Search excludes test reports, artifact records and still-running commands.
The operator endpoint is `POST /dev/search` with JSON fields `run`, `text`
and optional `job`, `stream`, `after`. Keep sensitive terms out of CLI
arguments and shell history.

With the build profile, a direct, enrolled local or SSH shell job can write
up to 128 KiB of UTF-8 stderr. For a verbose command that produces no
stdout value, [opt in](checks/stdout.mjs) on its recipe:

```blood
let task = ci.Task { id:"check", label:"Check", stdout:ci.log_only(), script:"sh checks.sh", files:["checks.sh"] }
```

In this mode either stream can reach 128 KiB, subject to a combined
130 KiB limit. For example, 64 KiB of stdout leaves 66 KiB for stderr.
Each stream allows 2,048 lines of up to 2,048 bytes each. Exceeding a
limit fails the job. Both streams require UTF-8 without NUL. The worker
records a failed attempt and discards any product on malformed output.
Ordinary workers keep the 2 KiB per-stream limit.
Declaring log-only stdout rules out `ci.value`, `ci.read_json` and
downstream argument dependencies even when the command prints one line.
An artifact consumer can still use `ci.materialize` on the same job.

#### Larger build logs

For a trusted direct shell build, run `DANUBE_LOCAL_BUDGET=bulk-build
danube check` with the pipeline's usual input grants. For queued work set
the budget on the supervisor. For a worker-initiated SSH link, enroll and
approve the worker with `bulk-build`. This profile also allows 32 MiB
artifacts and more scratch space. Upgrade the worker, driver and controller
together before using this profile with larger logs.

1. Stderr and log-only stdout can each reach 1 MiB. Together they can use
   1 MiB plus 2 KiB. Typed stdout still has a 2 KiB limit.
2. Each stream allows 16,384 lines of up to 2,048 bytes. Use `danube logs
   ATTEMPT --tail 100` for the end of a build, or `danube logs --page RUN
   JOB ATTEMPT --around stderr-12000` for context. A full read and
   `--follow --cursors` work on committed output.
3. Live previews, KVM test jobs, inbound SSH and smaller profiles keep
   their existing limits. `bulk-build` supplies committed logs only.

Each stream over 2 KiB is stored as an immutable object bound to the
run, job, attempt and stream. Its report stores the digest. For stderr
the report also keeps a short preview of complete lines. Extended stdout
leaves the inline value empty. Foreground checks print the complete
accepted stdout and stderr once each. Background supervisors keep job
output out of their own logs. The controller checks the binding, digest
and any preview before accepting the report, when reading the selected
stream and during offline audit. Full reads, pages, search and tail replay
the run and check its worker proofs before returning data. An inconsistent
report or invalid signature blocks all those reads. A missing log object
only blocks reads that need that stream; the CLI never substitutes the
preview. Normal status and replay need only the report.
Backups include the objects. There is no separate log expiration policy.

#### Following a local attempt

For a cooperative shell job with `stdout:ci.log_only()` and no artifact
output, report or service, run the supervisor with the live profile:

```sh
DANUBE_LOCAL_BUDGET=live-build danube supervise --once
```

In another terminal on the same host, use the same private state and
native directory. Choose the active attempt ID from `danube status RUN`,
then run `danube logs ATTEMPT --follow`. When using a running controller
set `DANUBE_PORT=auto` in both terminals. The CLI writes newline-delimited
JSON with `run`, `job`, `attempt` and `state`:

1. `provisional` carries a `record` with `id`, `stream` and `text`.
   Append in line order within each stream. Arrival order across streams
   has no timing guarantee. A partial final line waits for collection.
2. `reset` discards both provisional streams. A command exceeding the
   capture limit or emitting invalid bytes can replace early lines with
   a worker diagnostic.
3. `accepted` adds records from the verified report. `committed` confirms
   the complete displayed output for this attempt. Check the run status
   separately for the outcome. A disconnect or error before `committed`
   leaves the view unconfirmed. Reopen with an empty view or resume
   from the last saved cursor.

For a reader that persists its progress, use:

```sh
danube logs "$ATTEMPT" --follow --cursors
danube logs "$ATTEMPT" --follow --after "$CURSOR"
```

Both forms add an opaque `cursor` to each `provisional` and `accepted`
record. Save it atomically with the applied line. On `reset`, clear both
streams and the cursor. On `committed`, mark the entire view confirmed.
The default `--follow` output stays unchanged.

A cursor covers the displayed lines in both streams, including blank
lines. Resuming verifies those prefixes before emitting anything and
continues after each stream's own position. Either stream can advance
first. A provisional cursor also binds the active launch. If the final
report replaces a provisional prefix, the first event is `reset` followed
by the full replacement. A changed live prefix, a changed confirmed
prefix or an invalid cursor stops the read. Keep cursors private with
the output. They contain checksums and confer no access. Each reconnect
still requires the same operator permissions and reads the available
output again. There is no separate retained copy of provisional text.

The [CLI](local/live_logs.blood) checks the selected attempt against
replayed controller history every 150 ms while following, for up to
150 seconds. The private operator lookup `GET /dev/logs/{attempt}/follow`
returns binding metadata only. The CLI reads a bounded, checksummed preview
from the worker directory, checking the preparation and consumed launch.
The worker replaces that file at most ten times per second while output
grows. Preview failure leaves normal collection available. Retirement
removes the preview. Only accepted reports enter history and backup.
The [exercise](checks/live-logs.mjs) covers both controller transports.

Treat all text as untrusted. There is no secret filtering. Keep this
profile off for sensitive work. [Browser previews](#follow-live-output-in-a-browser)
require separate installation and reader approval. Other readers continue
to use committed output. This option changes the
eligible command's stdout and stderr from files to pipes; applications
can buffer output until they flush or exit.

The local viewer reads at most 50 lines at a time from one committed
attempt. Choose **Job output** or a named service, then **Search** for
literal text anywhere in that output. Service logs combine setup and
service output; the originating stream is unavailable. Job logs retain
separate stdout and stderr. Select a line to open its unfiltered context.
Addresses such as `stderr-3` and `service-2` use the same one-based lines
as CLI search. A displayed process diagnostic links to its stderr line.
The search text and continuation stay out of URLs. This is pagination of
bounded reports; it does not increase worker capture limits.

The CLI returns the same JSON pages over private pipes or loopback HTTP:

```sh
danube logs --page RUN JOB ATTEMPT
danube logs --page RUN JOB ATTEMPT --head --stream stderr
danube logs --page RUN JOB ATTEMPT --after CURSOR --stream stderr
danube logs --page RUN JOB ATTEMPT --around stderr-2000
danube logs --page RUN JOB ATTEMPT --before stdout-51
danube logs --page RUN JOB ATTEMPT --service api --text 'listening'
```

Omit the position for the last 50 matching lines. To read forward, start
with `--head` and pass `next` to `--after` with the same filters while
`more` is true. For earlier context, pass the first record's `id` to
`--before` when `earlier` is true. `--around` accepts a line address from
a filtered page even when you drop the filter. All requests read one
committed attempt. A reused job needs access to its original producer.

`POST /dev/log-pages` accepts `run`, `job`, `attempt` and a `position`
object: `{"kind":"head"}`, `{"kind":"tail"}`, `{"kind":"before","record":"stdout-51"}`,
`{"kind":"around","record":"stderr-3"}` or `{"kind":"after","cursor":"…"}`.
Optional `text` uses the CLI's literal search rules. Specify `service`
for a service or `stream` (`stdout` or `stderr`) for job output. Pass
`next` only when `more` is true. Invalidated positions return 410.
An attempt must belong to that job in that run, including after a retry.
Job grants continue to use their separate audited endpoints.

For both log pages and literal searches, continuations bind the reader,
query and selected streams. The controller checks each selected object in
full on every request, including streams beyond the last returned hit.
It indexes byte ranges for up to 16,384 lines per stream during the read.
Blank lines keep their numbers, a final LF adds no extra line, and a
single CR immediately before LF or the end of the stream is stripped.
New cursors for extended output use the verified object digests alongside
any inline text. Older full-text cursors still work after an upgrade. If
you return to an older controller, start a fresh read there.

After an interruption, restart `serve` from the same state directory if
necessary, update `DANUBE_PORT` and use `danube resume RUN_ID all --input api
--input web` with the original module and inputs. Replace `all` with the
original target for selective execution. Resume checks the snapshot digest
and graph. Use a single live CLI worker per run.

### Give a local automation client access to one job

With the loopback server running and `DANUBE_PORT=auto`, the operator
can invite one active [roster member](#maintain-the-local-reviewer-roster)
to read one job. **Existing rosters without `observers` deny all new
invitations.** Put the rules in the operator-maintained roster alongside
`members`. For example, to allow a service to read normalized tests:

```json
{
  "observers": [
    {
      "id": "test-results",
      "subject": {"kind": "member", "id": "ci-service"},
      "resource": {"kind": "run", "run": "replace-with-run-id"},
      "job": "suite",
      "client": "reporter",
      "seconds": 300,
      "tests": true
    }
  ]
}
```

`subject` can also be `{"kind":"team","id":"clients"}` for direct team
members. One rule must cover the whole request. Read grants include status;
`logs` and `tests` default to false. Add `"diagnosis":true` to permit
bounded failure summaries. An exact run rule may include
`"artifact":{"attempt":"ATTEMPT","digest":"SHA256"}`. Use up to 64 rules
with unique IDs. `seconds` is the maximum grant lifetime (1–3600).
The client label is a scope restriction supplied by the operator.

To share one file from a file set or tree, take the outer digest and
original attempt from `status RUN`, and the path and file digest from
`artifact RUN JOB --list`. Use this exact `artifact` value in the rule:

```json
{
  "attempt": "ATTEMPT",
  "digest": "ARCHIVE_SHA256",
  "member": { "name": "dist/app.bin", "digest": "FILE_SHA256" }
}
```

```sh
danube access invite CLIENT_ID ROSTER reader RUN JOB 60 \
  --artifact ATTEMPT ARCHIVE_SHA256 --member dist/app.bin FILE_SHA256
```

`access explain` and unmanaged `access issue` accept the same selection.
The recipient uses the usual `access read ... artifact` command, including
`--resume` if needed. The selection is fixed in the signed invitation.
Whole-set and single-file rules match only their respective requests.
This grants no list, import or publication rights. Directories cannot be
selected. A marked executable is delivered as raw bytes.

For regular branch validations use a resource of the form
`{"kind":"validation","registration":"checks","activation":"DIGEST","recipe":"DIGEST"}`.
Take the job's recipe from `registration checks --diff ACTIVATION`.
This rule covers the current original branch check's initial jobs only.
Archived checks, merge groups, trials, linked reruns, schedules, dynamically added jobs and
artifact downloads need exact run rules. The controller checks the
current Git verdict identity at invitation, claim and each read. A
pause ends all invitations and grants under that validation rule, even
when the client is idle. After unpausing, issue a new invitation.
Replacement requires a new rule. Exact run rules remain
independent of activation changes.

For [organization-owned registrations](#limit-check-readers-to-an-organization),
put `"organization":{"name":"north"}` on each observer rule, alongside
`subject` and `resource`. Pass the same name to `access explain` and
`access invite`:

```sh
danube access explain ada ROSTER_REVISION reporter RUN_ID suite 300 --organization north --tests
danube access invite ada ROSTER_REVISION reporter RUN_ID suite 300 --organization north --tests > invite.json
```

Active people and [dedicated job services](#give-an-integration-access-within-one-organization)
in that organization can claim these invitations.
The recipient uses the roster **signing** key. No check login is required.
The signed scope includes the organization; the pinned roster identifies
the membership period. The controller checks the registration stored with
the run, including for a linked rerun, paused registration or replaced
activation. A global rule naming the same run cannot grant access. A
local trial cannot use a registration's organization. Ordinary service
accounts remain limited to unscoped resources. Only a person can receive
an [organization-scoped retry](#delegate-one-retry).

Keep the invitation, signature and claim receipt private. For example:

```sh
danube access explain ci-service ROSTER_REVISION reporter RUN_ID suite 300 --tests
danube access invite ci-service ROSTER_REVISION reporter RUN_ID suite 300 --tests > invite.json
danube access list
danube access revoke GRANT_ID
```

`explain` returns `{"state":"allowed","rule":"test-results"}` and exits
zero when a rule covers the request. Denials exit 1 with `inactive`,
`stale_roster`, `unavailable`, `no_binding`, `insufficient_scope` or
`lifetime`. Errors exit 2. A preview creates no grant and reserves no
capacity. The invitation includes the matching rule ID in the signed data.

Give the recipient the original `invite.json` and confirm the controller
port separately. After inspecting the scope, recipient, expiry, port
and purpose, the recipient runs these commands on the loopback host:

```sh
umask 077
ssh-keygen -Y sign -n danube-observation-v1 -f /private/ci-key invite.json
danube access claim PORT invite.json invite.json.sig > claim.json
danube access read PORT invite.json status < claim.json
danube access read PORT invite.json tests ATTEMPT < claim.json
```

`claim` uses no state directory or operator credential. The controller
reconstructs the exact signed message, verifies it with OpenSSH and
returns the bearer `secret` once. The clock starts at invitation. The
grant ID and deadline stay fixed; `pending` changes to false. Only one
signature attempt is allowed per challenge. If a response is lost,
revoke the grant by ID before issuing a replacement. A roster update or
suspension invalidates **all** existing invitations and job credentials.
The [verification code](signatures/verify.blood) uses separate OpenSSH
namespaces for invitations and reviews. Verification is synchronous on
the local HTTP server; use only with trusted clients. There is no TLS
or remote identity provider on this development endpoint.

`access read` takes the original invitation and reads the claim from
standard input. It uses the run and job in the invitation. `status` shows
the current attempt and, after a retry, the previous attempt. For `tests`,
use either completed attempt ID. The CLI writes the normalized test report
as JSON. A successful read exits 0 even if the job failed. A denied or
malformed request exits 2 and returns no job data.

For an automation client that needs failure codes, add `--diagnosis` to
`access explain` and `access invite` and obtain a new signed claim. Read it
with `danube access read PORT invite.json diagnose < claim.json`.
The result contains `status` and up to two completed attempts. It includes
the command exit code when available, memory and service states, and a
failure code such as `required_tests` or `lease_expired`. Only attempts
named by this job's status are eligible. There is no run revision, retry
window, operator action, job script or worker text.

The same invitation needs `--tests` to include report coverage, policy
role and failed case references. Without it `failed_cases` is always
empty. `--logs` adds verified line counts and an optional stderr reference.
Without that flag the controller skips log object reads. Reused jobs
return an empty attempt list. A diagnosis grant cannot authorize a retry.

For a grant with `--logs`, search across both attempts or page through
one attempt. Search returns at most 16 hits. `logs` returns the last
50 matching records by default. It takes the same position, stream,
service and text options as `danube logs --page`. Pass the page's `next`
to `--after` when `more` is true. Keep the same grant and filters.

```sh
danube access read PORT invite.json search "failed" --stream stderr < claim.json
danube access read PORT invite.json logs ATTEMPT --around stderr-42 < claim.json
danube access read PORT invite.json logs ATTEMPT --head < claim.json
danube access read PORT invite.json logs ATTEMPT --after CURSOR < claim.json
danube access read PORT invite.json logs ATTEMPT --all < claim.json
```

For an invitation with `--artifact`, `danube access read PORT invite.json
artifact < claim.json` writes the exact binary object to standard output.
The CLI checks its SHA-256 against the invitation before writing any bytes.
Pipe the result to a trusted consumer. A file set arrives as one complete
object. Remove the private claim file when finished.

For an unreliable connection, create a dedicated private directory outside
the repository. Reuse that directory on the next invocation:

```sh
mkdir -m 700 /private/download
danube access read PORT invite.json artifact --resume /private/download < claim.json
```

The client saves each complete nonfinal range in its own file. It requests
256 KiB ranges for the first MiB and 1 MiB ranges thereafter. It checks
the exact range, grant, entity tag and cumulative digest before saving.
For an 8 MiB download, the ten files total 7 MiB. For 32 MiB, 34 files
total 31 MiB. The client also accepts
an older cumulative `.part` file followed by any new contiguous ranges.
It refuses extra entries, links, gaps and malformed lengths. Keep the
directory and its parents under trusted control. The client buffers and
prints only the complete object after verifying the invitation's
SHA-256. The final range always requires live authorization. An expired
claim needs a new invitation and claim for the same run, job, attempt and
digest. Empty objects use the ordinary read. Treat interrupted downloads
as sensitive: revocation blocks future reads but cannot recall bytes.
Delete abandoned partials and use an empty directory after a mismatch.
The client removes its saved ranges newest first when the download completes.

On installations **without** a roster, the operator can issue a bearer
credential directly. Installing a roster disables this path.

```sh
danube access issue reporter RUN_ID suite 300 --tests
danube access issue downloader RUN_ID pack 300 --artifact ATTEMPT SHA256
danube access list
danube access revoke GRANT_ID
```

Pipe the issue response directly to a trusted client. Its `secret` field
is a bearer credential shown once. List and revoke return active `grants`
with public IDs, scopes and deadlines. If issuance loses its reply, list
and revoke the unwanted grant. The client label is operator-supplied.
The server holds at most 64 grants in memory. Restart, revocation and
expiry (1–3600 seconds) end access for subsequent requests.

`danube access history RUN_ID [BEFORE]` is an operator-only read of
the durable observer history. Pages contain up to 16 `events`, newest
first; pass the returned `before` value to continue. Each event records
the public grant ID, scope, recipient and rule when applicable, observed
run revision, time and action. The controller records issuance, invitation,
claim, explicit revocation and successful job, log, search, test and
artifact authorizations. Attempt-specific reads include the attempt ID.
No challenges, signatures, bearer credentials, search strings or result
bodies are recorded in this history.

On a new independently signed retry, `retry_method` is `signed` for
the signed-order endpoint or `browser` for a signed single-job browser session.
The controller verifies the corresponding decision evidence before
returning the page. Unmarked historical retries and bearer decisions
have no independently verifiable decision signature.

The controller commits an authorization before releasing a credential
or successful response. A lost reply can therefore leave an audit event.
If the write fails, the server withholds the response. A failed
revocation write still removes the live grant and returns an error.
The controller holds shared roster and source-policy locks from the
authorization check through the audit commit, including before the first
roster installation. An exclusive policy update returns HTTP 409 to a
competing request before consuming its invitation or reading a job.
Explicit revocation and history remain available during that update.

Offline audit checks every authorization against the observed run
revision and the installation interval of the grant's roster. Unmanaged
access must predate the first roster, and events within a grant cannot
move backwards in time. Equal timestamps at a roster change are resolved
by the recorded order. These checks rely on the local clock and recorded
roster chain. The history cannot prove receipt by a client or reconstruct
the exact instant of a roster suspension.
Reads leave the run revision unchanged. History never restores authority after restart.
Denials, implicit expiry and operator or viewer reads are outside this
development audit. The database retains events indefinitely. Include
them when budgeting space for the [offline backup](#offline-backup-and-restore).

Send `Authorization: Bearer SECRET` to these loopback endpoints. Clients
can also require a specific permission using `Danube-Grant`. Its value is
the lowercase SHA-256 of `danube-job-grant-v1:` followed by the canonical
JSON of the single claimed permission (`grants[0]`, including `pending:
false`, without a newline). The controller compares this value before
reading output or applying a retry. A mismatch returns HTTP 412. The
recipient CLI sends this header and checks the response header on success.
The digest covers the run, job, scope, expiry and recipient, and cannot
authenticate a request on its own. Use a matching CLI and controller.

- `GET /dev/job` returns only the named job's state, outcome and current
  and previous attempt IDs. It follows retries within this run.
- `GET /dev/job/diagnosis` requires `--diagnosis`. Every successful
  response commits a `diagnosis` read for the job at the observed revision.
- `GET /dev/job/tests/ATTEMPT` requires `--tests` and returns normalized
  test results, including any failure details.
- `GET /dev/job/logs/ATTEMPT` requires `--logs` and returns the completed
  command and service logs.
- `POST /dev/job/log-pages/ATTEMPT` requires `--logs` and the same JSON
  body as `/dev/log-pages`. Match the URL attempt and the grant's run and
  job. Every returned page records a log read for that attempt. Cursors
  are bound to this grant and stop working on expiry or revocation.
- `POST /dev/job/search` requires `--logs`, the same search body and an
  explicit `job` matching the grant. Continuations are specific to this
  grant. Every page rechecks permission.
- `GET /dev/job/artifact/ATTEMPT` requires `--artifact ATTEMPT SHA256`.
  The operator takes both values from `danube status RUN_ID`. The producer
  must have executed successfully in a successful run. Issuance and each
  download check the original receipt, file length and SHA-256. The response
  is raw binary. The client should verify it against the granted digest.
  A missing or corrupt object returns 503 without sending any file bytes.
  Single HTTP byte ranges return 206 with `Content-Range`, a quoted SHA-256
  `ETag` and `Danube-Prefix-SHA256` over byte zero through the last returned
  byte, inclusive. Use `If-Range` with the exact entity tag. A different
  tag or unsupported range syntax selects the full response; unsatisfiable
  ranges return 416. Send each of `Range`, `If-Range`, `Authorization` and
  `Danube-Grant` at most once. Each 206 response requires live authorization,
  full object verification and an `artifact` history event. The controller
  verifies raw object ranges in blocks of at most 256 KiB, keeping just
  the requested bytes for the response. A changed suffix, an extra hard
  link or a failed identity check prevents delivery even of the first byte.
  With `--member PATH FILE_SHA256`, the same URL returns only that file.
  Ranges, full responses, `ETag`, prefix hashes and lengths all refer to
  the file. At invitation, claim and each download the controller
  verifies the archive and every entry in blocks of at most 256 KiB.
  It then rereads the selected member on the same descriptor for a
  download, verifying its digest while saving only the requested bytes.
  Damage to a sibling blocks the read. A member shares the outer
  receipt's expiry.

The four read permissions can be combined. Logs, reports and files may contain
sensitive output. These grants allow no
discovery, mutations, sibling reads or access to a reused parent attempt.
They are for local processes outside browser contexts. Keep state files
and the operator's credentials inaccessible to the client. A process
running as the operator can already read that state. See the [access
checks](checks/access.mjs) for retry, revocation and restart examples.

### Retry a failed check

Set `retry: ci.manual_retry(300)` on a task to give the operator five
minutes after a failed first attempt. The allowed range is 1–3600 seconds.
The [controller](controller/deadlines.blood) uses its own clock. Failure
keeps consumers waiting while independent work continues. When only
decisions remain the CLI prints the retry command and exits 3.

```sh
danube status RUN_ID
danube logs ATTEMPT_ID
danube retry RUN_ID JOB_ID ATTEMPT_ID DECISION_REVISION
danube resume RUN_ID
```

Use the failed attempt and `decision` from the job's `failure` in the
status document. `retry` reserves attempt two. Use the short resume form
above for retained inputs or the original task and grants otherwise.
For enqueued runs leave execution to the supervisor.
The new container gets a fresh workspace. First-attempt logs remain
available by ID. Successful output references resolve only after the
controller accepts a successful report. The second failure is final.

`danube finish RUN_ID JOB_ID ATTEMPT_ID DECISION_REVISION` commits failure
instead. The same happens at the deadline. The server checks every 500 ms
and before mutations; standalone mode catches up on the next invocation.
For a new decision the writer reads the clock again after loading the
job. A request received before the deadline can arrive at that check too
late. At equality only expiry can close the window.
Sibling progress leaves the decision valid. Duplicate requests return the
original receipt. Cancellation closes an open decision or unused reservation.
There is no automatic command retry or in-place retry of finalized jobs.

### Give an integration access within one organization

For unattended job reads, create a **new** service in `members`. Verify
its public key independently. The following example uses the `qa` team in
`north` and the `reporter` client. Replace the sample expiry with a future
UTC instant at most 30 days away.

```json
{
  "id": "test-collector", "kind": "service", "active": true,
  "key": "ED25519_PUBLIC_KEY_BASE64",
  "job_service": {
    "organization": { "name": "north" },
    "owner": { "name": "qa" },
    "client": "reporter",
    "expires": "2027-01-05T00:00:00Z"
  }
}
```

In the same observation add an `observers` rule with
`"subject":{"kind":"member","id":"test-collector"}`,
`"organization":{"name":"north"}`, `"client":"reporter"` and the exact
resource, job, lifetime and streams. Preview and apply the roster. A
matching invitation might look like this:

```sh
danube access invite test-collector ROSTER_REVISION reporter RUN_ID suite 300 --organization north --tests > invite.json
```

The service signs and claims each invitation as above. The grant must
end by both key expiry and roster expiry. The owning team must have at
least one active person. Ownership confers no job access. The service
cannot inherit team rules, sign in, request or vote on reviews, sign
provenance or receive a retry grant.

To rotate, append the previous `key` to `job_service.retired`, replace
`key` and set `expires`. If `retired` already contains seven keys, start
the new list with **only the outgoing key**. In the roster preview,
check that `impact.retired_services` contains all seven earlier public
keys in order. Danube moves them to `record.retired_services` and
permanently reserves them across people and services. The same procedure
works during recovery. Multiple simultaneous rotations follow the
previous roster's member order. The directory can retain up to 585
such batches across services, subject to the 1,024-revision limit.

The same key cannot receive a later expiry. Organization, owner and
client are fixed. To disable the service, remove its rules and set
`active` to `false` in the same observation. Do this when removing the
last owner. Reenabling or restoring the service requires a fresh key.
Each applied roster ends outstanding invitations and grants.

Use `danube access service test-collector` or the operator-only
`GET /dev/job-services/test-collector` to inspect the service. The report
includes its organization, owner team, fixed client, roster revision and
current state (`active`, `disabled`, `expired` or `directory_closed`).
An active key still needs a matching invitation and a successful claim.

`credentials` lists each key in installation order, including retired
keys. Each entry has a non-secret `id`, installation and expiry times,
optional retirement time, and counts of invitations, successful claims
and authorized reads. `last_claim` records the latest successful use of
that signing key. `last_read` covers reads under its grants. Either
timestamp is omitted when there is no corresponding event. The report
includes retained history across restore. It contains no public keys,
bearers, job names, run IDs or grant IDs.

This development query verifies the roster and replays the access journal
against the recorded run revisions. It refuses to summarize more than
4,096 access events or 128 observed runs across the installation. A read
records authorization before sending the response. A lost response can
therefore count as a read. Failed claims and refused reads are excluded.

#### Require the service owner's approval

Set `"management": "team"` in `job_service` to require a signature from
the owning team. This is permanent for that service ID, including across
rotation, suspension and restore. The operator still installs the roster.
The owner cannot grant access alone.

1. Install the prospective signer as an active person in the owner team.
   Prepare a newer complete roster with the service's key, expiry, client
   and direct rules. Leave `job_service.approval` absent. For the example
   above, if `ada` represents `qa`, the operator runs:

   ```sh
   danube services request /private/roster.json test-collector ada > /private/request.json
   ```

2. Send the request privately. On a separate machine, the owner verifies
   the installation ID and the intended public key independently. Review
   the organization, client, expiry, previous roster, recovery generation,
   owner membership period and every job, resource, lifetime and stream
   in `rules`. The owner uses their roster signing key:

   ```sh
   danube services sign INSTALLATION ada /private/request.json --plan
   danube services sign INSTALLATION ada /private/request.json --expect DIGEST --key /private/ada > /private/approval.json
   ```

3. Return the approval to the operator. Insert its complete JSON under
   `job_service.approval`, then preview and apply the roster as usual.
   The signed packet is limited to 16 KiB. It uses `danube-job-service-v1`.
   The service still has to claim each invitation with its own key.

Every new membership observation needs a fresh approval for each active
team-managed service. Unrelated login enrollments preserve approvals.
To disable a service, keep `management`, remove its rules and approval,
and set `active` to `false`. No owner signature is needed to disable.
Resume a suspended directory with these services disabled, then rotate
their keys and obtain fresh approvals before reactivation.

The [owner exercise](checks/service-owners.mjs) uses local files and
OpenSSH. For separate control of admissions to an owner team, see
[managed teams](#require-a-team-to-approve-its-own-additions).
Approval covers one service; it cannot restrict the operator from adding
other services. Fresh job invitations and access explanations check the
directory history, which can add latency in a long-lived installation.

### Delegate one retry

For an original `--enqueue` run on the direct local worker, an operator
can authorize one service or person to request a specific retry. An
organization can also authorize a person for a registered check as
described below. The job must already be awaiting a decision. Linked
reruns, imports, candidate work and guest jobs are excluded. The recipient
gets no status, log, report, artifact, finish or cancellation authority
from this grant. Existing read credentials cannot request retries.

Take `attempt` and `decision` from the job's `failure` in `danube status`.
Add a separate rule like this to the roster's `observers` array, replacing
the example run, attempt and revision:

```json
{
  "id": "retry-suite",
  "subject": {"kind": "member", "id": "ci-service"},
  "resource": {"kind": "run", "run": "replace-with-run-id"},
  "job": "suite",
  "client": "repair",
  "seconds": 120,
  "retry": {"attempt": "replace-with-attempt-id", "decision": 4}
}
```

```sh
# Operator, after installing the roster
danube access explain ci-service ROSTER_REVISION repair RUN_ID suite 120 --retry ATTEMPT 4
danube access invite ci-service ROSTER_REVISION repair RUN_ID suite 120 --retry ATTEMPT 4 > retry.json

# Recipient, after inspecting the invitation and confirming the port
umask 077
ssh-keygen -Y sign -n danube-job-retry-v1 -f /private/ci-key retry.json
danube access claim PORT retry.json retry.json.sig > claim.json
danube access retry PORT retry.json < claim.json
```

Keep both files private. The last command needs no operator state. It
matches the claim to the invitation and sends the `retry` object to
`POST /dev/job/retry`. The controller rechecks the roster under lock,
the grant's wall and elapsed deadlines and the job's open window.
The decision, grant ID and `retry` access event commit together. One
caller wins across all grants and the normal operator controls. The
supervisor still handles execution. After a lost reply repeat the last
command with the same live grant to recover the original receipt, even
after the job has finished. Revoking the grant ends receipt access;
it leaves a committed decision in effect. Delete the private claim file
when finished.

For an organization-owned check, use a `validation_retry` resource on
the rule. Pin the original run ID, registration name and current activation.
Select a person or a team in the owning organization. For example, replace
the `subject` and `resource` above and add `organization`:

```json
{
  "subject": {"kind": "team", "id": "qa"},
  "resource": {
    "kind": "validation_retry", "registration": "checks",
    "activation": "replace-with-activation-digest", "run": "replace-with-run-id"
  },
  "organization": {"name": "north"}
}
```

```sh
danube access explain ada ROSTER_REVISION repair RUN_ID suite 120 --organization north --retry ATTEMPT 4
danube access invite ada ROSTER_REVISION repair RUN_ID suite 120 --organization north --retry ATTEMPT 4 > retry.json
```

The recipient signs and claims the invitation as above. Only an original
branch or pull request check qualifies. The job must
be in the first proposal. A pause ends both unused invitations and claimed
permissions, even if the registration resumes before the next request.
Replacement and roster changes also end receipt access. A standing
validation read rule cannot delegate retries.

An enrolled worker must have had `--validation` approval for this exact
activation when Danube admitted the run. The controller waits for the
failed attempt's reservation to be released before allowing an invitation.
It checks retirement again at claim and retry, including the worker's
signature on a worker-initiated SSH link. A withdrawal ends delegation for
that run, even after an identical reapproval. Operators can still close
the decision with `finish`. A committed retry keeps its receipt and goes
through normal scheduling, placement and launch checks.

#### Submit an invited validation retry over SSH

The recipient can submit an organization retry from another machine.
Use the [SSH directory setup](#read-a-check-over-ssh) with port discovery
and a **separate** transport identity, client directory and forced command:

```text
restrict,command="/opt/danube/danube retry-serve /run/danube-checks ada north INSTALLATION" ssh-ed25519 RETRY_TRANSPORT_PUBLIC_KEY
```

In the retry client directory use `danube-retry` as the `known_hosts`
alias. Confirm the host key and the installation ID independently. The
operator sends the exact `retry.json` invitation above to the person
through a private channel. Treat it as sensitive until expiry. On the
recipient machine, preview the request locally:

```sh
danube access retry retry.json --ssh /private/retry --plan
```

Check the installation, person, organization, roster, rule, run, job,
attempt, decision, expiry and SSH destination. To approve, supply the
preview digest and the person's roster **signing** key. Keep this key
separate from the interactive login key and the transport identity.

```sh
danube access retry retry.json --ssh /private/retry --expect DIGEST --key /private/member
```

The [gateway](local/retry_ssh.blood) accepts only `danube-retry-v2`.
It forwards one signed decision to loopback `POST /dev/job/retry-signed`.
The `danube-validation-retry-v2` signature covers the installation, port
and complete pending permission. The permission ID commits to the invitation
challenge. The [controller](controller/signed_retry.blood)
consumes the pending invitation before verification. It checks the
signing key, installation and live authority, then commits the claim,
retry and history together. It issues no bearer. A rejected signature
can consume the invitation. A reader session, ordinary claim signature
or existing local claim cannot submit this command.

After an interruption, check the job or repeat the exact command while
the grant is current. The controller can recover the original receipt
for an identical signed request. Restart, expiry, revocation and changes
to the roster or registration period end receipt access. A successful
decision survives those changes. Upgrade the signer, gateway and
controller together; regenerate previews and invitations. Earlier
signatures cannot authorize a fresh retry.

The [decision record](controller/retry_history.blood) retains the signature
and port. For browser submissions it also retains the public session ID.
The controller reconstructs the signed bytes from the original permission,
the historical roster and, where applicable, the signed login. It checks
the roster signing key after releasing the SQL reader during verdict
verification, active recovery and offline audit. The proof establishes
which permission the person signed. It cannot establish the network path
or receipt delivery. Keep independent history pins to detect coordinated
rewrites of both the command and its authorization.

### Check the local operator inbox

```sh
danube inbox
danube inbox --all --before CURSOR
danube inbox ack RUN_ID retry REVISION
danube inbox ack RUN_ID failure REVISION
```

The default page lists up to 16 unread summaries, newest change first.
Use the returned `before` value until it is null. `--all` includes read
summaries. Refresh from the top for changes while paging. Each run has at
most one open retry reminder and one final failure summary. Causes identify
jobs and attempts. Retry causes include the deadline and the individual
`decision` revision for `retry` or `finish`. Use the **summary revision**
for `ack`. Reading or acknowledging a reminder never decides a retry.

The controller updates the inbox in the run transaction. Acknowledgment
survives unrelated progress and retries of the same request. A changed
set of causes becomes unread again and refuses stale acknowledgments.
Retry reminders disappear when the decisions close. Blocked descendants
are omitted. There is one shared local operator inbox; only the private
CLI channel or the worker credential can use `POST /dev/inbox` and
`POST /dev/inbox/ack`. Per-user routing remains open.
See [inbox recovery](checks/inbox.mjs) and [retry expiry](checks/retry.mjs).

`GET /dev/inbox/events` uses the same local operator credential. This
private SSE feed starts with `inbox.snapshot`, a complete replacement
of the first unread page in the same JSON format as `danube inbox`.
Refresh older pages separately. A failure, an acknowledgment or a retry
decision can change this window. Reconnect for a fresh snapshot; there are
no SSE IDs and `Last-Event-ID` is refused.

Each snapshot is followed by `view.current` with `confirmedAt` in UTC
and cursor `inbox.HASH`. Compute `HASH` as lowercase SHA-256 of
`danube-inbox-v1:` followed by the exact snapshot data bytes. The
controller rechecks the page about every four seconds, even when idle.
Treat the view as stale on a cursor mismatch, a disconnect or 12 seconds
without a matching confirmation. The feed shares the 48-stream limit with
run, activity and check streams. It grants no acknowledgment authority.

### Send local operator notifications

The optional [sender](local/notifications.blood) supports **one trusted
development destination per purpose** or a shared destination: a pinned HTTPS
webhook, a pinned SMTPS relay or a webhook on `127.0.0.1:PORT`. It starts
disabled. Use a dedicated disposable key outside checkouts and
controller state: a private regular file with one link containing 32 random bytes as
64 lowercase hexadecimal characters with an optional final LF. Use an
absolute path. Share this key only with a webhook receiver. For email it
stays local. Keep all sender settings out of pipeline inputs. All routes
use Blood's development HMAC implementation. Use non-sensitive
data on a trusted host. Anyone controlling the unencrypted loopback port
can read event IDs, run IDs and purposes.

```sh
export DANUBE_NOTIFY_PORT=9091
export DANUBE_NOTIFY_KEY=/absolute/private/notification.key
danube notify status
danube notify enable new
danube notify send
danube notify send --watch ROUTE_REVISION
```

`status [BEFORE]` returns the current route and up to 16 records, newest
intent first. Use `route.revision` in place of `new` after any configuration
change. `enable REVISION` pins the port and key fingerprint. Replacing
the route or running `danube notify disable REVISION` suppresses queued
work. Old inbox items are never backfilled. The private controller channel
and worker-only `POST /dev/notifications` share this operator authority.

The first final failure in a run queues one notification. Further causes
update the inbox. Each newly opened manual retry decision replaces any
unsent reminder for that run. Acknowledgment, closing the last decision
and expiry suppress pending reminders. One transaction records the run
change, summary and intent. `send` claims at most one due event, checks
the current route and unread summary, then contacts the receiver outside
the database transaction. An already claimed request can race a decision.
Read the current inbox before acting. Delivery never decides retries,
acknowledges the inbox or changes a run.

The foreground watcher handles at most one event per second and stops
on a route change or controller error. Use `DANUBE_PORT=auto` with a
running controller for regular use. The optional `danube-notify.service`
reads the selected sender settings and `DANUBE_NOTIFY_REVISION` from
`~/.config/danube/notify.env`. Stop the watcher before reconfiguring.
One-shot exit codes: 0 for accepted or nothing due, 1 for a recorded
non-accepted outcome, 2 for a configuration or controller error.

#### Separate retry reminders from failure alerts

Use the sender settings for the intended recipient. For example, to keep
the current failure destination and move retry reminders to another
receiver, set that receiver's key and transport, then run:

```sh
danube notify route retry REVISION --plan
danube notify route retry REVISION --expect DIGEST
danube notify status
```

1. Use `failure` or `retry` and the top-level `route.revision` from
   `status` (`new` initially). Check the purpose, destination and
   transport in the preview. Protect its contents, including any mail
   addresses. A change to either route invalidates the preview.
2. `route.split.failure` and `route.split.retry` each contain a revision
   and destination fingerprint. An empty fingerprint disables that purpose.
   The top-level `destination` is empty while split. A change suppresses
   pending and scheduled deliveries for the edited purpose. The other
   purpose keeps its intents, destination revision and pause. In split
   mode `paused_until` covers failures and `retry_paused_until` covers
   reminders. Without `--branch`, each recipient must be trusted for all
   projects.
3. Use distinct destination fingerprints. Run one watcher per enabled
   destination with its own sender settings and the **same current
   top-level revision**. Both watchers stop on any routing change. With
   systemd, use `danube-notify@failure.service` and `danube-notify@retry.service`
   with `~/.config/danube/notify-failure.env` and `notify-retry.env`.
   The fingerprint selects deliveries; the unit instance names select
   settings files. Stop the original shared watcher before switching.
4. `danube notify route retry REVISION --off` mutes future reminders.
   To return to a shared destination, disable both with `danube notify
   disable REVISION`, then enable against the resulting revision. Restore
   disables both purposes. Earlier controllers reject split configurations.
   Disable a plain split before downgrading. Once branch-scoped events
   exist, older binaries cannot verify their history. Keep the controller
   and senders in sync.

`danube notify suppress ID` cancels one pending or scheduled delivery
using `items[].event.id` from `status`. The command is safe to repeat and
leaves the inbox unread. It cannot retract a claim, resolve uncertainty
or cancel an authenticated pause. A later event has a different ID.

#### Limit a recipient to one branch validator

```sh
danube notify route failure REVISION --branch NAME ACTIVATION --plan
danube notify route failure REVISION --branch NAME ACTIVATION --expect DIGEST
```

`NAME` is the registration name. Verify the immutable activation digest
and `scope.resumes` in the preview. The same option works for `retry`.
The recipient receives only original checks of that ordinary branch.
Another registration on the same commit, a rerun, a schedule, a merge
group, a trial or a local check cannot qualify. Registrations with
imported products, pull requests and tags are ineligible. A scoped route
uses the one destination for its purpose; other runs still appear in
the operator inbox. To reuse an existing destination with a different
scope, turn its route off first and use the new top-level revision.

The [controller](controller/notice_approval.blood) verifies the original
admission, commands, retained source and worker proofs before claiming
an event or allowing receipt lookup. It checks the current activation and
reading period through commit. A pause, even if followed by a resume,
or a replacement invalidates the subscription. The watcher stops on a
refused claim. Disable the old route to suppress outstanding sends and
configure a fresh route explicitly. A request claimed before a pause
can still reach the recipient. Unknown outcomes can remain unresolved.
The database retains the validator, period and destination fingerprint
for auditing. The recipient sees the same three fields as below.

#### Encrypt one notification credential

The [development sender](local/notification_store.blood) can store a
webhook key or local mail routing key in an authenticated, encrypted
file. Use a separate wrapping key, shared only with the trusted sender
and its recovery custodian. Use synthetic credentials on a trusted host.
The host account can read both keys during import and use the credential
afterward. No independent key service, protected memory or host isolation
is provided.

1. Select the destination settings above or the HTTPS or mail settings
   below. Work in a trusted, private directory (0700) outside the
   checkout, controller state and native installation. Use canonical
   absolute paths and single-link private files (0600). Both keys must
   be independently generated 32-byte random values encoded as 64
   lowercase hex digits, optionally followed by LF.
2. Set `DANUBE_NOTIFY_KEY` to the input file and `DANUBE_NOTIFY_WRAP_KEY`
   to the wrapping key file. The command creates a new file in the
   current directory and prints the version, issuance time, deadline,
   recovery generation, purpose, prior recipient revision and optional
   branch scope. It leaves the input in place. Remove the plaintext input from
   the sender after verifying the new file and securing recovery copies.

```sh
export DANUBE_NOTIFY_KEY=/private/import/receiver.key
export DANUBE_NOTIFY_WRAP_KEY=/private/keys/current
danube notify seal failure alerts.json --branch NAME ACTIVATION
unset DANUBE_NOTIFY_KEY
export DANUBE_NOTIFY_SEALED="$PWD/alerts.json"
danube notify route failure REVISION --branch NAME ACTIVATION --plan
danube notify route failure REVISION --branch NAME ACTIVATION --expect DIGEST
danube notify send
```

Use `retry` for reminders. Omit `--branch NAME ACTIVATION` on all three
commands only for an installation-wide recipient. A sealed credential
requires `route`; `enable` cannot use it. Keep only the sealed file
path, wrapping key path, transport settings and current revision in the
sender configuration. Never put key contents in the environment. The
sender rereads both files on each turn. Missing files, mixed modes,
changed recipients, pins, purposes or branch periods block delivery.
Even the original plaintext key has a different destination fingerprint.
The receiver protocol is unchanged.

Seal against the current recipient for that purpose. The credential's
`previous` field identifies the revision that can be replaced once.
An edit to the other recipient may require a new route preview but keeps
this predecessor valid. After replacement or withdrawal, the earlier
sealed files cannot reactivate the route. Seal a fresh version even if
the receiver stays the same. The sender needs controller access for
import and rewrapping.

The default lifetime is 30 days. Append `--until UTC` to `seal` to set a
canonical UTC deadline up to 365 days from issuance. The version and
validity window appear in the route preview, active configuration and
delivery history. The controller checks the clock in the writer when
installing the route, claiming an event or authorizing a lookup. The
sender checks again before starting delivery. Keep both clocks accurate.
Times before issuance and at or after the deadline are outside the window.

An expired route records new events as suppressed. Older pending events
stay visible but cannot be claimed. A retry due outside the window is
suppressed. A claim committed just before expiry can remain `unknown`;
an already started request can finish. Reconcile uncertain outcomes with
the receiver before expiry where possible. After expiry, investigate at
the receiver by event ID. Switch the route off or replace it to suppress
remaining pending events. Import a new version and approve a new preview
for renewal. No previously queued event is forwarded to the new route.

To rotate **only the wrapping key**, stop the watcher and supply the
current sealed settings and a new independent wrapping key:

```sh
export DANUBE_NOTIFY_NEXT_WRAP_KEY=/private/keys/replacement
danube notify rewrap alerts-next.json
export DANUBE_NOTIFY_WRAP_KEY="$DANUBE_NOTIFY_NEXT_WRAP_KEY"
unset DANUBE_NOTIFY_NEXT_WRAP_KEY
export DANUBE_NOTIFY_SEALED="$PWD/alerts-next.json"
```

Update the watcher settings together. Rewrapping preserves the encrypted
value, version, deadline, destination and pending events. Anyone holding the old
pair can still recover the original value. To revoke a compromised key,
disable the route, rotate the shared secret at the receiver, seal the new
value and approve a new route. Each import creates a fresh version.

Back up sealed files separately from wrapping keys and controller state.
The sealed file exposes the printed metadata. Restore disables routes and
changes the recovery generation. The original generation is empty on
every fresh installation; never share keys or sealed files between them.
Reconcile the current receiver, permissions, revocations and any uncertain
deliveries before reactivation. Restoration or a changed branch period
requires a fresh import. Earlier development files without a validity
window also require reimport. Drain old routes before upgrading. Earlier
controllers reject history containing these new credential records.

#### Receiver protocol

`POST /danube-lab/notifications/ID` carries compact
JSON `{id,run,purpose}` with `purpose` equal to `retry` or `failure`.
Deduplicate by ID. Verify `Danube-Signature` as the lowercase hex
HMAC-SHA256 of `danube-request-v1:METHOD:ID:NONCE:BODY`, using the 64
ASCII characters as the key. `METHOD` is uppercase, `NONCE` is the
`Danube-Nonce` header and `BODY` is the exact body. Return one
`Danube-Receipt` with HMAC-SHA256 in the same encoding over
`danube-receipt-v1:SIGNATURE:STATUS:DELAY`:

- `204` confirms durable acceptance. `422` permanently declines a POST.
  Both use `DELAY` of `0`.
- `429` confirms **no acceptance** and requires a single `Retry-After`
  in decimal seconds (1–3600), also used as `DELAY`. This pauses sends
  for the route. At most three POSTs per event. If the delay reaches the
  last open decision's deadline, Danube suppresses that reminder immediately
  and still honors the pause for other events. A [restart exercise](checks/retry.mjs)
  checks the same reminder ID across two delayed sends, closure before the
  next send and a separate final failure notification.

A claim starts as `unknown`. A lost reply, sender crash, redirect, timeout
(three seconds) or invalid proof leaves it there. No automatic resend.
`danube notify reconcile ID` uses a signed GET on the same path with an
empty body. Only a verified 204 can resolve uncertainty. A missing receipt
can leave an event unknown indefinitely. See the [receiver and crash
tests](checks/notifications.mjs).

#### Pin an HTTPS notification receiver

The [HTTPS sender](local/https_hook.blood) accepts one canonical HTTPS
origin with a lowercase DNS name and an optional non-default port.
For `enable` the host must be authorized for **every** run on
the installation. For narrower access use the
[branch option](#limit-a-recipient-to-one-branch-validator). Obtain the receiver's
leaf certificate through an independent trusted channel. Confirm its
SHA-256 public key pin with the operator of that service.

```sh
unset DANUBE_NOTIFY_PORT
export DANUBE_NOTIFY_ORIGIN=https://alerts.example.test
export DANUBE_NOTIFY_SPKI=$(openssl x509 -in /private/receiver.pem -pubkey -noout |
  openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl base64 -A)
export DANUBE_NOTIFY_KEY=/absolute/private/notification.key
danube notify enable new --plan
danube notify enable new --expect DIGEST
danube notify send --watch ROUTE_REVISION
```

For an existing route, use its current revision in place of `new`. The
preview shows the origin, standard base64 SHA-256 digest of the DER
SubjectPublicKeyInfo, destination fingerprint and previous revision.
Check them before using `digest` with `--expect`. Neither command contacts
the receiver. Every send or reconciliation requires the same origin,
public key pin and HMAC key. Reconcile unresolved IDs before rotation.
A changed pin requires a fresh route; replacing the route suppresses
pending sends. The database stores the fingerprint only.

The sender uses `/usr/bin/curl` with HTTP/1.1, TLS 1.2 or newer, system
CA and hostname verification, and the explicit public key pin. It clears
ambient settings, disables redirects, proxies and automatic retries, and
supplies the request through stdin. Use a curl build with `--pinnedpubkey`
and `%{header_json}` support. The three-second deadline and authenticated
receipt rules above apply, including on an uncertain POST.

The receiver path is `/danube/v1/notifications/ID`. Verify the request
HMAC over `danube-request-https-v1:ORIGIN:METHOD:ID:NONCE:BODY`, with
the exact reviewed origin including `https://` and no trailing slash.
The event JSON and `Danube-Receipt` format match the loopback protocol.
Return a small response (at most 4 KiB body and 8 KiB for the status
and curl's header JSON). Repeated receipt or retry-delay values cannot
authorize a resend. A TLS failure leaves a claimed event `unknown`.
The [isolated HTTPS exercise](checks/https-notifications.mjs) uses a
temporary trust root and loopback-only network. Separate hosts, production
key custody and real operator delivery remain unqualified.

#### Send email through a pinned relay

The [email sender](local/mail.blood) submits to one private SMTP relay
over implicit TLS. The administrator must restrict submission at the relay
and on the network. The sender supports a relay that already authorizes
this host; SMTP AUTH and STARTTLS are unsupported. Never enable an open
relay. Both the relay and recipient must be approved for all runs
covered by this route.

```sh
unset DANUBE_NOTIFY_PORT DANUBE_NOTIFY_ORIGIN
export DANUBE_NOTIFY_RELAY=smtps://relay.example.test
export DANUBE_NOTIFY_FROM=danube@example.test
export DANUBE_NOTIFY_TO=on-call+ci@example.test
export DANUBE_NOTIFY_SPKI=$(openssl x509 -in /private/relay.pem -pubkey -noout |
  openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl base64 -A)
export DANUBE_NOTIFY_KEY=/absolute/private/mail-route.key
danube notify enable new --plan
danube notify enable new --expect DIGEST
danube notify send --watch ROUTE_REVISION
```

Use the current revision for a replacement. Review `origin`, `spki`,
`from` and `to` before applying. The preview contains both addresses.
The database stores a keyed destination fingerprint. Use distinct,
lowercase ASCII mailboxes with DNS domains. No display names or lists.
Omit the default port 465. `/usr/bin/curl` needs SMTPS, `--variable`,
option expansion and public key pin support. It verifies the certificate
chain, hostname and SPKI. The three-second submission uses the two
addresses in a private child environment and the message on stdin.

The subject reports a failure or a retry request. The body gives the
run ID and directs the reader to the current inbox. `accepted` means
the relay returned a successful final `250`. Downstream delivery and
bounces are outside Danube. An interrupted or unsuccessful handoff stays
`unknown`; there is no automatic resend or SMTP lookup. Check the relay
using `Message-ID: <EVENT_ID@SENDER_DOMAIN>` from the notice ID and
reviewed sender. The [isolated relay test](checks/mail-notifications.mjs)
uses a disposable certificate and never sends external mail.

### Choose what happens to parallel jobs

The default is `Collect`: a failed job blocks its consumers while
independent jobs keep running. Set `on_failure` on a `ci.Stage` to change
the behavior of that stage's siblings:

```blood
plan.stages.push(ci.Stage {
    label: "Checks", tasks: [unit, integration, smoke],
    on_failure: .Some(.CancelRemaining),
})
```

`StopStarting` closes outstanding retry windows, queued work and unbound
preparations after the first final failure. Already bound jobs finish
normally. `CancelRemaining` also marks those jobs as stopping. When the
driver observes the change, it records a stop request for the native
supervisor and collects exit evidence. Even a late zero exit is cancelled
and cannot unblock consumers. Driver downtime can delay the stop request.
An open retry window alone never triggers either policy. Other stages
still follow their own dependency edges. See the [recovery check](checks/groups.mjs).

### Run a service with a task

One optional `ci.Service` runs alongside the client in the attempt's
container. Both use the same selected image, granted files, private
loopback and resource limits. No host port or external network is needed.
The [fixture example](checks/repository/danube/pipelines/services.blood)
uses a tiny TCP server:

```blood
let fixture = ci.Service {
    name: "fixture",
    setup: "cp src/message.txt seed",
    command: "while true; do nc -l -s 127.0.0.1 -p 8080 < seed; done",
    ready: "nc -w 1 127.0.0.1 8080 </dev/null | cmp - seed",
}
let task = ci.Task {
    id: "client", label: "Read fixture", files: ["src/message.txt"],
    service: .Some(fixture),
    script: "sleep 0.2; nc -w 1 127.0.0.1 8080 </dev/null | cmp - seed",
}
```

Setup has three seconds. Run the server in the foreground. The worker
tries `ready` up to `probes` times (1–5, default 4), with a one-second
timeout per probe. Probe output is discarded. The task runs only after
readiness. An early service exit, even with code zero, fails the attempt.
`danube status RUN` distinguishes the container verdict from
`service.command_exit`, which is null when the client never started.
`danube logs ATTEMPT --service` prints the first 1024 bytes of combined
setup and service diagnostics separately from the command output.
The worker checks process liveness during execution. Continuous application
health checks and separate service images remain future work.

### Diagnose a run or job

Start with `danube diagnose RUN` or operator `GET /dev/runs/{id}/diagnosis`.
One verified revision covers all 16 possible jobs without opening log
objects. `failures` and `decisions` use the same cause identifiers as the
inbox. A `rejection` points to the successful attempt whose result the
pipeline could not use. `blocked` lists affected jobs separately. Look at
`recovered` for earlier failures followed by successful retries and
`interrupted` for retired preparations. A queue expiry or superseding run
can explain cancellation without a failed attempt. For a signed
[browser stop](#stop-a-branch-run-from-a-browser), `browser_stop` gives
the verified person, organization, receipt revision, controller timestamp
and statement digest. Compare the receipt revision with the current
revision to see whether more transitions followed. This attribution stays
in the operator's run diagnosis, outside job grants and browser verdicts.

`danube diagnose RUN JOB` and operator `GET /dev/runs/{id}/diagnose/{job}`
return a bounded JSON summary for automation. No scripts, log text, case
names or assertion messages enter the response. `status` identifies the
job and its current state. `attempts` lists completed attempts in order.
The optional `reason` uses the browser failure codes. `exit_code` is absent
when a failed service prevented the command from running. `failed_cases`
lists zero-based `case-ATTEMPT-INDEX` references in report order, including
advisory failures. Use `danube tests RUN JOB` for the untrusted case text.

`lines` counts the committed stdout and stderr records and, when present,
service records. A null count means that stream could not be verified.
These counts describe the retained report; a worker may have rejected
oversized output. No report means no counts. An optional `log_record`
identifies an excerpt in verified stderr. Use
`danube logs --page RUN JOB ATTEMPT --around RECORD` to inspect it.

`window` retains the first failure's attempt, decision revision, deadline
and choice. `actions` lists available operator decisions at observation
time. Submit `danube retry RUN JOB ATTEMPT DECISION` or the corresponding
`finish` command with the **window** revision. A sibling may have advanced
the run revision. The writer checks again; the window may already have
closed. Diagnosis grants no permission, reserves no capacity and cannot
guarantee placement. Archived runs have no actions.

### Collect test results

Declare `testing: ci.junit(.Required)` or `testing: ci.json_tests(.Diagnostic)`
on a task and write a regular file at `$DANUBE_REPORT` in the container.
Either format accepts either role. See the [complete example](checks/repository/danube/pipelines/reports.blood).
The JSON contract is an array of [typed cases](flow/evidence.blood):

```json
[{"name":"version","result":"failed","file":"src/version.blood","line":42,"message":"Expected 2"}]
```

`result` is `passed`, `failed` or `skipped`. Only `name` and `result`
are mandatory. Locations are relative display hints. Danube never reads
files named in a report. A required suite needs a zero command exit,
at least one passing test and no failures. Missing, invalid and all-skipped
required suites fail the job. Failed jobs supply no downstream outputs or
artifacts. Diagnostic suites preserve the command verdict. `danube status`
shows the original exit and normalized cases, including those from a
failed first attempt. The browser's Tests tab uses the same evidence.

Use `danube tests RUN JOB` to compare a test job across runs. The operator
endpoint is `GET /dev/runs/{id}/tests/{job}`. `current` includes the job
phase, source, optional Git commit and parent run. Each entry in `attempts`
contains the exit code, policy result (`passed`), coverage and cases in
report order. A successful diagnostic job can include failed cases. Check
the phase for cancellation and the first attempt's `choice` for the retry
decision. An interrupted preparation or a reused result adds no attempt.
Duplicate names stay separate. No log streams are included.

For an incomplete `ci.inventory` report, `attempts[].inventory_diff`
lists `unreported` names in declaration order. `unexpected` and `duplicates`
are zero-based indexes into `cases`. The latter includes each occurrence
after the first, even if the name was unexpected. A skipped case was
reported and still fails required inventory policy. Missing and malformed
reports leave all declared names unreported. This comparison also appears
in signed browser test histories and `suite tests`. It is omitted for
complete coverage or when no inventory was declared.

`previous` contains up to four earlier runs, newest admission first. Each
finished before the current admission. A comparison requires the same job,
recipe, test policy, dependencies, worker, image, service and scratch image.
Ordinary branch checks share one registration and activation; local runs
require the exact source digest. Linked local reruns keep their own rows.
Tags, PRs, merge groups, schedules, linked Git reruns, guest jobs, release
candidates and acceptance shards have no automatic comparison. After
restore, old runs have `archived:true` and no comparisons. The controller
examines at most 64 earlier admissions and includes at most 256 revisions
and 24 additional signature checks. `truncated:true` means it stopped early.
Replay or signature failure prevents returning the affected comparison.

The [JUnit subset](report/junit.blood) accepts one `testsuite` or
`testsuites` tree, including nested suites, `testcase`, `failure`, `error`
and `skipped`. It checks declared counts, ignores properties and output,
and uses the first nonempty message attribute line. DTDs, ambiguous
verdicts and unsupported elements invalidate the report. Raw reports are
limited to 16 KiB, normalized cases to 32 entries and 6 KiB in total.
Raw bytes use a separate record in worker result files and are visible to the
worker operator.

To require an exact set of case names, declare
`testing: ci.inventory(.Json, ["encode", "decode"])` or
`ci.inventory(.Junit, ["Codec.encode", "Codec.decode"])`. The [example](checks/repository/danube/pipelines/inventory.blood)
shows both formats. Names match the normalized report, including the
JUnit class prefix when present. Declare 1–32 unique names of at most
192 bytes each (4 KiB total encoded). Every case must occur exactly
once and pass, in any order. Missing, extra or duplicate names produce
`partial` coverage with the original cases preserved. A skipped case
counts as reported but fails this policy. Without an inventory, `complete`
only describes the supplied document. Pin the validator independently
when the selection must survive branch edits. Matching names alone cannot
prove that a command performed its claimed checks.

The driver runs `$DANUBE_BACKEND/danube-report` under Bubblewrap and
resource limits for both local and SSH jobs. [Worker-initiated SSH](#worker-initiated-ssh)
also runs it on the worker before signing a result. The parser needs no
checkout, network or controller state. If it cannot run, restore it and
resume the same attempt. Upgrade the CLI and SSH worker together.

### Linked reruns

For a finished, retained run, `rerun` starts a new graph with the original
snapshot and worker pin. It leaves the old run, attempts and logs intact.
`--plan` shows which jobs would execute, reuse a previous result or wait
for discovery. It never submits work.

```sh
danube rerun RUN_ID --job verify --plan
danube rerun RUN_ID --job verify
danube rerun RUN_ID --enqueue --key full-rebuild-1
```

For a parent with a queue timeout, use `rerun RUN_ID --enqueue`. The
child inherits the duration and gets its own deadline at admission.
`--plan` shows `queue_seconds`. Guest jobs still require a new check
and fresh grant.

By default all jobs execute again. For a static graph, `--job JOB`
forces that job and its consumers to execute. The controller may reuse
other tasks only when the original recipe opts in with `reuse: ci.reusable()`,
the parent has an actual successful attempt and every prerequisite is
itself reused. The CLI verifies the retained module, plan, worker, image
and any required artifact bytes. Missing or corrupt data stops submission.
Only mark deterministic, side-effect-free tasks reusable.

On a fresh rerun the controller reconstructs the direct parent's history,
verifies its worker signatures, checks the bytes of imported and reused
artifacts, and evaluates the original first pass with the pinned evaluator.
This also applies to a rerun of a rerun. The controller checks the exact
parent graph, proofs and derived child again in the assignment database
before admitting the child. Existing command receipts can be recovered
through the controller even if an input or the evaluator later disappears.
The CLI still checks the inputs locally before submitting a request.
Foreground runs submitted without retention and older snapshots without
evaluator pins cannot start fresh linked reruns.

When a child reuses any job, the controller replays the direct parent
again before dispatch. It checks worker proofs even for a reused job
that produced only a value. For a file it also checks custody, length and
digest. These checks cover assignment, workspace transfer, binding and
linked worker lease renewal. An unavailable proof or file leaves the
child `imports_blocked`; restoring the original evidence lets an unbound
assignment proceed with its original attempt ID. Collection of already
launched attempts retains priority. A full rebuild depends on its own
inputs and consumes no parent outputs.

The [package example](checks/repository/danube/pipelines/package.blood)
can reuse `pack` and `inspect` when rerunning `verify`. The CLI reports
`parent` and `reused_attempt` on the child. Use the original attempt ID
for logs. The browser receives the same lineage without a synthetic attempt.
Results reused by the parent are recomputed. Dynamic reruns require a full
rebuild, including fresh discovery. This local policy assumes one trusted
operator; it grants no cross-project, publication or deployment authority.

### Launch, cancellation and recovery

An assignment reserves an attempt. Before starting a process, the worker
prepares a sandbox and binds its full ID to the attempt. Only the first
accepted binding authorizes one native launch. A replayed receipt confers no
new start. An interrupted assignment without a binding can resume preparation
or recover a never-started sandbox with the exact assignment digest.
Once bound, recovery checks the recorded ID, assignment, runtime and image.
Running or exited sandboxes keep their original attempts.

The fresh `Bind` response includes `launch` with the run, revision, attempt,
full container ID and the controller's recorded UTC time. It expires
**30 seconds** after that timestamp. A replay returns the receipt without
`launch`. The driver and worker host check the time and binding independently,
including after lock waits and journal writes. Keep clocks synchronized:
future timestamps are refused. Each process also checks elapsed time locally.
This limits when Danube may issue the start request. It cannot retract a
request already sent to the worker. Execution timeouts apply separately.

Expiry never releases a reservation. If the driver rejects the reply before
sending start, resume can retire the unused preparation as below. After
dispatch, an uncertain start requires reconciliation. These checks assume
a trusted worker. Only [worker-initiated SSH](#worker-initiated-ssh)
requires a controller signature and a live execution lease, which shortens
the initial start window to eight seconds. Other routes trust the local
driver. No route provides protected deployment authority.

Before approving or assigning work over either SSH transport, the driver
asks the worker for a UTC sample with its capacity report. Upgrade the
driver, relay and worker together while drained. Older peers can refuse
`TimedProbe`; there is no fallback to an untimed probe for fresh work.
`danube doctor --worker` reports `worker.clock` on both SSH routes:

1. `relation: "overlap"` means the sample fell between the driver's send
   and receive times. Network delay can hide smaller offsets. The actual
   launch and lease checks remain mandatory.
2. `behind` and `ahead` report a lower bound in `minimum_gap_ms`, rounded
   down. `roundtrip_ms` includes the SSH exchange and inventory check.
3. `unstable` denotes a local clock regression, more than 100 ms difference
   between elapsed UTC and monotonic time, or a probe lasting at least one
   four-second renewal step. No offset estimate is available in this case.

Only overlap permits fresh remote work. On a refusal, check time sync on
both hosts and transport latency, then resume the queued run. A clock
refusal leaves the approval unchanged and makes `worker.available` false.
Recovery can still inspect, collect and retire existing containers.

If the driver died after binding and **before sending start**, `resume`
and the supervisor can replace one unused preparation. The journal must
affirm that start was never sent and the worker must confirm `created`. The
driver records retirement intent and removes that container. For enrolled
workers it also requires independent confirmation from the worker journal
that the exact assignment was retired without issuing start. The driver
reports the interruption before a fresh assignment. `status` preserves
`interrupted_attempt`; the browser shows a lost attempt without logs or
an exit code. This spends the same second attempt as a manual retry and
requires room in the revision budget. A lost start reply, older journal,
missing container without retirement intent or substituted identity cannot
authorize replacement. If an unused binding cannot be replaced, cancel
and drain the run.

`danube cancel RUN_ID` closes admission to new assignments, container
bindings and expansions. Queued and unbound work is cancelled immediately.
Already authorized attempts drain under their existing lease and timeout;
the run remains `stopping` until they report or verified retirement closes
the binding. Their late outputs cannot
satisfy a wait. A failure committed before cancellation stays failed.
Repeating the command returns the original cancellation receipt.

If the worker disconnected, stop that worker before using
`danube drain RUN_ID` on the same runtime after cancellation. It needs no
pipeline or input files. It waits for authorized containers to exit,
collects their reports and removes them. If a binding committed but its
reply was lost, it removes the exact still-created container without
starting it and records retirement without inventing an exit code.

The [driver journal](local/cleanup.blood) in `locks/cleanup-ATTEMPT`
records the engine, assignment digest and, once known, the full container
ID. Drain can remove an interrupted, unbound preparation after cancellation.
For bound work it records retirement intent before removing a still-created
container. If interrupted, repeat `drain`: it checks the same runtime for
both the container name and ID before completing retirement. Missing bound
containers without that record, mismatched labels and substitutions stop
recovery. Never delete the journal to bypass a mismatch. The development
protocol trusts the worker's inventory and reports.

On `resume` or supervisor restart, the driver checks the original
snapshot and graph, then asks the worker to match the journal's request
digest against the exact running or exited container. It can collect
those attempts even if an imported artifact has since disappeared from
controller storage. It collects both siblings before preparing another
workspace. Missing journals, changed requests and uncertain starts stop
collection. New assignments and bindings still require verified inputs.

### Retire a cancelled job after a worker reboot

This procedure applies to an enrolled local or inbound SSH worker with a
controller reservation. It requires the original dedicated host and its
exclusive, persistent disk, including the enrollment and native runtime.
Use it only after confirming the old kernel has stopped and no copy of
the worker can run elsewhere. A different boot ID alone cannot establish
this. A cloned or restored disk, shared storage, a compromised worker or
a lost host requires independent containment. Leave the slot held.

1. Stop the supervisor. On the controller side, run `danube cancel RUN`
   and `danube status RUN`. Preserve the original driver journal. Note
   the attempt that is still stopping.
2. On the original worker, inspect `danube worker-admin DIR status`.
   If ready, run `danube worker-admin DIR drain ID REVISION`. Read the
   resulting revision and `danube worker-admin DIR attempt ATTEMPT`.
   Check the run, `bound.container`, `launch_boot` and `start_issued`
   against the interrupted job. Keep the enrollment draining.
3. If a normal `danube drain RUN` can collect a result, keep that
   result. When the kernel restarted during execution and no result
   survived, confirm the original binding **on the worker**:

   ```sh
   danube worker-admin DIR confirm-reboot ID REVISION ATTEMPT CONTAINER LAUNCH_BOOT NATIVE_DIR
   ```

   The command requires a different current boot, the same engine, an
   inactive systemd unit, matching request, launch and consumption markers,
   and no result. It records both boot IDs. Both reservations remain held.
   The SSH forced command cannot issue this confirmation.
4. With the original driver configuration, run `danube drain RUN` again.
   The worker removes the exact sandbox and records retirement. The
   controller records cancellation with `jobs[].reboot` and releases
   the slot after verifying cleanup. If interrupted, repeat the drain.
   Check `danube workers budget PIN`, the worker's `status` and the
   attempt receipt before enabling the worker and restarting supervision.

No command exit code, logs, test result or artifact is inferred. Reconcile
any possible external effects separately before requesting a fresh run.
This procedure never retries work. Older launches without `launch_boot`,
direct execution, signed worker-initiated links and disposable guests are
ineligible. Upgrade controller, driver and worker together while drained.

### Plan and select affected checks

`--plan` writes one JSON record to stdout. It evaluates the configured
module, checks grants and captures inputs. It needs no worker runtime or
hosted account. Plans with `--import` or `--candidate` need prior controller state.
The record includes the module and snapshot
digests, comparison base, selection reasons and any pending discovery. It
omits file contents and shell commands.
Repeat with `--expect SOURCE` in place of `--plan` to require the exact
`source` digest before retaining, submitting or executing the selection.
The digest covers the selected recipes, module, image, captured files
and imports. Keep the same worker configuration for both calls.

```sh
danube run api --plan --input api
danube run api web --plan --input api --input web
danube check api web --input api --input web
danube check --plan --input api --input web
```

Name up to 16 distinct tasks before the options. `run` and `check`
select the same jobs for the same names. Danube takes their prerequisites
once, in pipeline order. Selecting `api web` skips the downstream
`verify` job. Selecting `verify api` includes `web` as a prerequisite.
`--plan` reports each reason. Reordering the names preserves the source
digest. Use `all` alone for full scope. Named selection accepts `--commit`
but cannot be combined with `--changed`, `--since` or `--staged`.

Names must be available in the first evaluation. A named run ends after
the selected tasks and prerequisites, even if the full pipeline would
wait for a value and add more work. Unknown names stop the entire request.
Use `resume RUN TASK ...` with the original inputs to reconstruct a
foreground selection or `resume RUN` for a retained snapshot.

For Git comparisons run from the root of a **trusted** repository with
the declared inputs at its root. To try the example, use a separate test
repository with tracked `api` and `web` version files and keep
`DANUBE_PIPELINE` pointing at the built `check.wasm` outside that repository.

```sh
danube check --changed --plan --input api --input web
danube check --staged --input api --input web
danube check --since main --input api --input web
```

- `--changed` compares HEAD to the working tree, including non-ignored
  untracked paths. `--since REF` uses the unique merge base with HEAD.
  Both capture all declared first-pass inputs and compare their raw bytes
  to the baseline when Git reports no change. Execution uses those same
  in-memory bytes. Worktree capture is per file. Avoid simultaneous edits.
- `--staged` compares HEAD to the index. A single raw diff pins changed
  object IDs; unchanged inputs come from the pinned HEAD tree. Only
  regular blobs are accepted. Source mode compiles the staged definition
  and runs against the staged inputs. With an explicit precompiled module,
  Git selection applies only to job inputs.
- [Selection](sdk/selection.blood) follows changed inputs to consumers,
  then adds all their prerequisites. Unknown paths widen to the whole
  entry. Dynamic plans retain discovery. An empty change set prints
  `No affected checks` and submits no run. Use the same change flags
  on `resume RUN_ID all`. Git comparisons and named targets are exclusive.
- [Git commands](local/git.blood) use a clean environment with optional
  writes and lazy fetching disabled. Comparison lists are limited to
  1 MiB per command and require UTF-8. Local Git configuration and filters
  remain part of the trusted host. No Git service is exposed to Wasm.

### Run a pipeline from a repository

From the repository root, `danube discover` lists files in the committed
`danube/pipelines/` directory without compiling them. `danube tasks` compiles
the current `check.blood` in isolation and returns JSON for the initial
stages. Use `--pipeline NAME` to select another definition, `--staged`
to inspect the index or `--commit FULL_SHA` for an exact revision. Add the
same `--library` flags you intend to use for execution.

Each task lists its ID, label, stage, prerequisites (including artifact
edges), import aliases, files, directory roots and optional runtime.
`waiting` names the task whose result the pipeline needs before it can
declare more work. For example, the bundled example initially lists only
`version`. A full check also runs `build` once `version` succeeds.

`tasks` and `inputs` evaluate the definition without contacting a worker
or controller, expanding directory grants or capturing job inputs.
Review the paths, then grant just what the chosen tasks need. For example:

```sh
danube tasks
danube run version --input version --plan
danube run version --input version --retain
```

The [source example](checks/repository/danube/pipelines/check.blood) is
one Blood file. No repository package, workspace, initialization command
or generated directory is needed. It declares `namespace pipeline` and
exports `run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError }`.
The [trusted bridge](compiler/bridge/adapter.blood) supplies the results
service and Wasm exports. A pipeline can append stages, read a future
with `ci.value` and propagate a pending result with `?`. Add `ci.Logging`
to `needs` to [record structured messages](#pipeline-messages).

This Linux x86-64 development setup uses `/usr/bin/bwrap` (tested with
0.13.1), `/usr/bin/prlimit`, `/usr/bin/clang`, `/usr/lib`, unprivileged user
namespaces and the Rust toolchain's bundled `wasm-ld`. Starting in `backend/`,
with the evaluator, Wasmtime and Casket settings above:

```sh
export DANUBE_BACKEND=$PWD
export DANUBE_BLOOD_DIR=$(dirname "$(realpath "$(command -v blood)")")
export DANUBE_RUST_LIB="$(rustc --print sysroot)/lib"
export DANUBE_EVALUATOR=$PWD/danube-evaluate
unset DANUBE_PIPELINE
node checks/source.mjs
node checks/artifacts.mjs
node checks/build-artifacts.mjs
node checks/scratch.mjs
node checks/imports.mjs
node checks/candidates.mjs
node checks/suites.mjs
node checks/retry.mjs
node checks/reports.mjs
node checks/libraries.mjs
node checks/shared.mjs
node checks/queue.mjs
node checks/turns.mjs
node checks/scheduling.mjs
node checks/matrix.mjs
node checks/expansion.mjs
node checks/trees.mjs
node checks/groups.mjs
node checks/services.mjs
node checks/diagnostics.mjs
node checks/slots.mjs
node checks/fleet.mjs
node checks/placement.mjs
node checks/registration.mjs
node checks/managed.mjs
node checks/github.mjs
node checks/registered-trees.mjs
node checks/registered-imports.mjs
node checks/registered-imports.mjs --managed
node checks/deliveries.mjs
node checks/poll-lane.mjs
node checks/branch-queue.mjs
node checks/calendar.mjs
node checks/access.mjs
node checks/check-login.mjs
node checks/native-budget.mjs # requires the Python/uv runtime
node checks/backup.mjs
node checks/cleanup.mjs
node checks/attempts.mjs
node checks/worker.mjs
node checks/linked.mjs
cd checks/repository
../../danube check --plan --input version
../../danube check --input version
```

`DANUBE_PORT` is optional. The source check switches from standalone to
a temporary HTTP controller. It compiles different staged and working
definitions, runs each against its corresponding file, resumes a completed
run from rebuilt Wasm, checks the index byte-for-byte, and tests refusals.

### Exercise a packaged installation

With the local viewer and backend built, the Python/uv native runtime
selected and the compiler and Wasmtime variables above set, run
`node checks/local-release.mjs`. It stages `make bundle` in a temporary
directory, copies the Git-tracked `checks/` working files and required
test dependencies into a separate directory, and runs with a new home
and no hosted login. Add new fixtures to the index before running. The
runner verifies both inventories before and after each case. Its JSON
evidence includes the bundle and fixture digests. It also emits pass
messages. Keep the output with the build under test. The native runtime
and compiler remain separate operator installations.
Supply case names to select a subset, for example
`node checks/local-release.mjs A02 A06`. With no arguments ten cases run,
plus A05 if `DANUBE_TEST_CONSUMER` names an independent second runtime
and A09 if `DANUBE_CRANE` names a Crane executable. Shared exercises run
once per invocation. A01 and A03 cover the full development scenarios.
A04 also does so with the VM, browser and nginx options below.

- A01 adds a check to a Python project, builds from distinct staged and
  working snapshots, runs [several named tasks](checks/goals.mjs) with
  a shared prerequisite and verifies two independent signed helper consumers.
- A02 uses separate validator and application repositories, tests local
  merge-group replacement and receipt recovery, and checks signed GitHub
  branch, PR and merge queue intake, plus offline GitHub App preflight,
  private branch, PR and merge-group reads and reporting with simulated GitHub responses.
  Set `DANUBE_TEST_NGINX=/absolute/path/to/nginx` to exercise the
  [App webhook listener](#receive-one-github-app-webhook-for-several-validators)
  over loopback HTTPS with an ephemeral certificate.
  Public reads require explicit `DANUBE_PUBLIC_GITHUB=1`,
  `DANUBE_PUBLIC_TAG=1` or `DANUBE_PUBLIC_PULL=NUMBER` as described below.
- A03 checks invalid and oversized discovery results. A proxy withholds
  a successful expansion response and terminates both processes before the
  supervisor sees it. The restarted controller must replay the original
  receipt. The fast consumer must finish before the slow producer reports.
- A04 runs [two services](checks/pair.blood) on direct and loopback SSH
  workers. It requires a non-root account, `/usr/bin/sshd` and a writable
  account home for temporary keys. It tests retry contention, restart,
  viewer catch-up, linked reuse, cancellation and deadline expiry.
  [Cleanup recovery](checks/cleanup.mjs) uses `check.wasm` built above
  and tests competing preparations, interrupted bindings and retirement.
  Add `DANUBE_TEST_BROWSER=1` to A04 to stage the private TLS harness
  and Playwright from the web checkout and race signed browser retries
  and stops on enrolled local and worker-initiated SSH workers. This
  requires `slow.wasm`, `/usr/bin/chromium`, OpenSSL and `certutil`.
  Add `DANUBE_TEST_WORKER_VM=1` to repeat the two-service flow over
  SSH to a [separately booted Linux worker](checks/worker-vm.mjs).
  Setting both flags also runs the Chromium exercise with a fresh VM.
  The [image builder](checks/worker-vm.sh) expects x86-64 Arch paths,
  the running kernel and modules under `/usr/lib/modules`, built-in
  virtio PCI, `cpio`, `zstd`, OpenSSH, systemd, access to `/dev/kvm`
  and QEMU with user networking under `${DANUBE_VM_PREFIX:-/usr}`.
  Allow 1 GiB guest RAM. The VM sets UTC over the serial console,
  creates its own host key, user manager and one-slot enrollment, and
  accepts only the forced worker command through a loopback forward.
  The test verifies that shifting guest UTC three seconds ahead or behind
  leaves the queue unchanged. After resynchronizing, it compares retired
  worker records to controller attempts before
  discarding guest memory. This exercises independent OS accounts on
  one physical host. Jobs use cooperative Casket. To replace the default
  private Node proxy with the [packaged nginx listener](#test-the-nginx-listener),
  also set `DANUBE_TEST_NGINX=/absolute/path/to/nginx`.
- A05 requires `DANUBE_TEST_CONSUMER=/absolute/second-runtime`. It races
  weighted assignments on two enrolled workers, checks registration and
  project limits, tests job age after dynamic expansion, recovers one-slot service jobs and exercises the worker
  journal. The worker-initiated SSH exercise uses the same prerequisites
  as A04 and the `slow.wasm` test input built above. It checks signed
  project limits after restore. A05 also runs the 1,025-record guest
  history test with a 32 KiB input and a simulated observer.
  Add `DANUBE_TEST_WORKER_VM=1` for the [worker power loss exercise](checks/worker-reboot.mjs).
  In addition to A04's VM prerequisites it requires `mkfs.ext4`, built-in
  virtio block and ext4, and 64 MiB of private scratch supporting direct I/O.
  Only this worker exercise attaches a disk. It preserves the SSH host key,
  enrollment and sandbox journal across an abrupt stop, disconnects twice
  during retirement, and checks that a second service starts on the same
  port in a fresh workspace only after cleanup and re-enablement.
  The [retry exercise](checks/worker-retry.mjs)
  also connects an independent [SSH reader](checks/check-ssh.mjs) to the
  same check and submits a signed retry over a separate connection.
  The [linked build](checks/linked-build.mjs) exercises extended leases
  and signed diagnostics. [Artifact transfers](checks/linked-artifacts.mjs)
  also exercise larger signed inputs and outputs. To include disposable
  builds from direct and signed SSH producers, first run
  `make guest-bundle GUEST_WHEEL="$PWD/checks/guest-wheel.toml"
  OUT=/absolute/new/test-bundle` from the trusted checkout. Set
  `DANUBE_TEST_GUEST_WHEEL=/absolute/new/test-bundle` for the package run.
  This adds the host helper to the installation and stages only the test
  kernel and initrd in the fixture inventory. It requires the Python/uv
  runtime and KVM prerequisites.
  Build the multi-module variant separately with
  `make guest-bundle GUEST_WHEEL_FILES="$PWD/checks/guest-wheel.toml"
  OUT=/absolute/new/module-bundle`. Set
   `DANUBE_TEST_GUEST_WHEEL_FILES=/absolute/new/module-bundle` to add
   direct, linked and connected Git file-set builds. The connected case
   uses two independent native installations, two local Git repositories
   and one guest slot. It refuses to exchange receipts for identical bytes
   and checks project accounting through a pause between reserve and ready.
  To exercise multiple approved projects, boot failures and cleanup on
  the packaged controller, build a separate default image with
  `make guest-bundle OUT=/absolute/new/scratch-bundle` and set
  `DANUBE_TEST_GUEST_SCRATCH=/absolute/new/scratch-bundle`. The
  [scope exercise](checks/guest-scope.mjs) needs the user systemd
  manager, KVM and the scratch build prerequisites. All three images can
  be tested in one invocation. Run the broader KVM suite separately.
- A06 transfers 1, 8 and 32 MiB artifacts, a flat file set and a declared tree. It exercises
  direct, enrolled local and loopback SSH workers (same prerequisites as A04), directional
  sharing, revocation, holds, expiry, live and offline pruning and restore.
  [Linked inventory](checks/linked-inventory.mjs) checks an active import,
  expiry and deletion across nine renewal windows and a supervisor stalled
  past a renewal deadline. With `DANUBE_TEST_WORKER_VM=1` it also runs
  an inbound SSH consumer on a separate Linux VM during those nine
  operations. The two workers import different artifacts. The test
  checks both reservations and the VM's running container, then compares
  its identity with the retired worker record. Use the VM prerequisites
  listed for A04.
  [Early backup](checks/early-backup.mjs) repeats with two 32 MiB artifacts
  held open across expiry, deletion and replacement of a live filename.
  The `--live` run captures a new retention hold through the running
  controller and releases it after capture. A fresh job runs during
  archive writing. Restore must recover the hold and exclude the new job.
  [File sets](checks/file-set.mjs) cover concurrent directory export,
  comparison against local edits and explicit executable permissions.
  [Managed imports](checks/managed-imports.mjs) require separate approvals
  for project team membership and the exact transfer. Set
  `DANUBE_TEST_OWNER_VM=1` to exercise the connected handover on two
  [offline project hosts](checks/owner-vm.mjs). Each boots a fresh
  networkless 512 MiB Linux VM with two unprivileged user accounts and
  generates its own keys. Only public keys, review packets and signed
  decisions cross the serial consoles. This requires KVM, the matching
  kernel, QEMU, `cpio`, OpenSSH and the Arch-compatible paths in the
  [image builder](checks/owner-vm.sh). No controller state or project
  files enter the guests. The harness controls both VMs and simulates
  the human review decisions.
- A07 runs all 80 acceptance shards with a restart after shard 79.
  A simulated target owner signs the initial claim and final cleanup.
  The exercise also covers an intervening replacement, invalidation
  and missing evidence. To add an independent [catalog target](checks/catalog.mjs),
  build `blood build qaowner.main -o /absolute/path/to/qaowner` and set
  `DANUBE_TEST_QA_OWNER=/absolute/path/to/qaowner`. This requires the A06
  KVM prerequisites. The runner stages the owner separately from Danube
  and includes its digest in the fixture inventory.
- A08 exercises job grants, signed check login, eligibility changes,
  candidate evidence, OpenSSH reviews, revocation, offline recovery and
  simulated private Git check reporting. It revokes a team grant between
  queueing and assignment, then runs the jobs with a live reader token
  in the supervisor environment to check that neither job inherits it.
  Set `DANUBE_TEST_REVIEW_VM=1` to sign a two-component candidate on
  separate offline Linux guests using the same prerequisites as the A06
  owner hosts. The web replacement uses a different account and key.
  One harness directs both guests, sets their clocks and simulates the
  review decisions.
- A09 requires `DANUBE_CRANE=/absolute/path/to/crane`. It runs a disposable
  registry on loopback and checks publication by digest and reconciliation
  after a lost response. The ordinary signer exercises a 32 MiB application;
  the signer VM uses a small executable within its serial transfer allowance.
  No external registry or deployment is involved.
- A10 checks two Git builds producing identical bytes, including one
  with 1,024 inputs. It exports each component, previews the statement
  offline, checks the detached signature and refuses both hosted levels.
  Include A09 to carry the large statement through OCI publication and restore.
  Set `DANUBE_TEST_SIGNER_VM=1` to generate and use the service key inside
  a separate networkless Linux guest with the A06 owner prerequisites.
  The fixture transfers each evidence file over the serial link (512 KiB
  maximum per file for this exercise), compares both preview hashes and
  tests a wrong confirmation digest before signing. One driver controls
  both sides of this test. It cannot establish independent key custody.
- A11 compares CLI and browser log pages, checks delegated reads and
  service output, drives 48 subscriptions alongside alternating reads of
  128 KiB stdout and stderr logs, and exercises the live inbox, delayed reminders, loopback,
  pinned HTTPS and isolated SMTPS delivery. [Twenty signed readers](checks/browser-sidebar.mjs)
  also follow 50 branches each. Add `DANUBE_TEST_BROWSER=1` for the
  Chromium exercise with separate cookie stores and a private TLS listener.
  It needs Playwright from the web checkout, `/usr/bin/chromium`, OpenSSL
  and `certutil`. Set `DANUBE_TEST_NGINX=/absolute/path/to/nginx` as well
  to test the packaged HTTP/2 configuration.
- A12 exercises restart, interrupted upgrades, storage exhaustion, backup
  age, early resume and restoration into new private directories on the same host. It
  also restores a backup taken before revoking a signed check reader and
  verifies that access stays closed until a new roster observation.
  Add `DANUBE_TEST_RESTORE_VM=1` for the [clean-host exercise](checks/restore-vm.mjs).
  It requires x86-64 Linux, `/dev/kvm`, QEMU under
  `${DANUBE_VM_PREFIX:-/usr}`, a kernel with built-in virtio PCI, block
  and ext4 support, `cpio`, `mkfs.ext4`, OpenSSH and a temporary directory
  supporting direct I/O. Allow 512 MiB of guest RAM and two private
  64 MiB disk images. No guest network, host mounts or private keys
  are used. Only the disk persists after each abrupt VM stop. The
  second boot verifies either the successful restore receipt or the
  refusal to reopen after a newer history observation ruled out recovery.
  The exercise repeats for an archive with two uncertain notifications
  and 26 pending deliveries. Reopening must preserve both uncertain
  outcomes and suppress every pending send.
  Optionally set `DANUBE_PREVIOUS_BUNDLE=/absolute/trusted/dev-17` to
  run [the predecessor archive exercise](checks/previous.mjs) and
  [upgrade with pending work](checks/previous-wait.mjs). These run the
  earlier executables, including their SDK and isolated compiler inputs.
  Use a verified build with the original single-key check login and
  compatible Wasmtime library. When its templates pin an earlier Blood,
  set `DANUBE_PREVIOUS_BLOOD_DIR` to the absolute directory containing
  that compiler and matching `std-store`. Only the predecessor uses it.
  If evaluator bytes differ, the test uses
  both versions for separate admissions and checks their replay pins.
  Set `DANUBE_LOGIN_BUNDLE=/absolute/trusted/dev-18` for the
  [signed history upgrade and restore](checks/previous-logins.mjs) and
  [job authorization migration](checks/previous-access.mjs).
  This separate fixture needs a dev-18 build with closed login enrollment.
  Use `DANUBE_LOGIN_BLOOD_DIR` if it requires a different compiler
  (for example Blood 0.0.21).
  `DANUBE_HISTORY_BUNDLE=/absolute/trusted/dev-19` exercises explicit
  sign-outs, job reads and a named artifact hold through migration,
  restore and damage to the new checksums. Set `DANUBE_HISTORY_BLOOD_DIR`
  if needed. The three historical installations are independent.
  The [runtime rehearsal](checks/runtime-upgrade.mjs) also accepts
  `DANUBE_RUNTIME_BUNDLE` and `DANUBE_RUNTIME_BLOOD_DIR` for a trusted
  dev-20 installation supporting connected validators with a different
  evaluator and the same Wasmtime. Set `DANUBE_INTERMEDIATE_BUNDLE` too
  for a second, distinct dev-20 installation using the current compiler.
  For each missing installation the exercise gives a private copy of
  the current evaluator a distinct digest. It queues a dynamic run on
  each version and finishes all three after removing the Git checkout.

Without `DANUBE_PIPELINE`, `check` is the default definition name.
`--pipeline NAME` explicitly selects `danube/pipelines/NAME.blood`, even
when `DANUBE_PIPELINE` is set. Use the same selection when resuming.
The [compiler launcher](local/compile.blood) passes one bounded UTF-8 file
(64 KiB maximum) on stdin. The checkout, repository manifests, worker
state, user home and inherited environment stay outside the build.
Bubblewrap supplies private namespaces, read-only tools, Danube packages
and manifests, fresh temporary filesystems and a private output directory.
The child has a 45-second deadline and a 30 CPU-second limit per process.
The compiler mounts the package manifests, [recipe types](flow/recipe.blood),
[branch grammar](flow/branch.blood) and SDK files for [tasks](sdk/plan.blood),
[mounts](sdk/mounts.blood), [results](sdk/results.blood),
[forms and triggers](sdk/forms.blood) and [logging](sdk/logging.blood). The native
evaluator and controller keep [graph validation](sdk/validation.blood)
and [job selection](sdk/selection.blood) outside the pipeline workspace.
Calls to native helpers such as `ci.graph` and `ci.select` belong in
trusted native tests. They no longer compile in a repository pipeline
or its shared libraries.
Compilation fails if the sandbox cannot start. A hard kill may leave a
private `danube-compile-*` directory under the caller's temporary directory.

Set `TMPDIR` to an absolute, private, writable directory on a filesystem
that permits execution. The CLI and standalone controller use it for
compiler output and verified evaluator copies. The HTTP controller uses
its own `TMPDIR`. Allow space for simultaneous copies of the evaluator,
Wasmtime and module. Check per-user quotas as well as `df` if staging
fails or a linker reports a bus error. The isolated compiler still gets
its own empty `/tmp`.

Use reviewed local sources and trusted tool directories. This sandbox
shares the host kernel, exposes system libraries and lacks aggregate VM
resource isolation. Directory checks assume no concurrent replacement of
checkout parents. Remote imports are unsupported.

### Shared Blood helpers

The [shared pipeline](checks/repository/danube/pipelines/shared.blood)
calls a [typed helper](checks/repository/danube/lib/version.blood).
From `checks/repository/`:

```sh
../../danube check --pipeline shared --library version --input version --plan
pin=$(sha256sum danube/lib/version.blood | cut -d ' ' -f 1)
../../danube check --pipeline shared --library "version@$pin" --input version
```

`--library NAME` selects `danube/lib/NAME.blood` from the same Git view
as the pipeline. `--library NAME@SHA256` also requires a matching digest.
Use a previously reviewed digest for verification. Up to eight explicitly
selected files (64 KiB each) compile together in the separate `helpers`
Blood package with `caps: []` and only the `ci` dependency. Other files
and repository manifests are ignored. Keep flags in the original order
for resume. The JSON plan includes the name, actual digest and pin status;
these values also enter the snapshot digest. Pinned files must be present
locally. There is no registry lookup or fallback to another version.

`checks/libraries.mjs` runs native Blood tests on the bundled fixture in
a temporary workspace. The CLI compiles repository helpers to Wasm only.

### Pin a helper from another Git repository

Git distributes the shared file. Choose a reviewed commit from an existing
local copy of the provider. From the consumer repository, create a visible
pin in `danube/lib/` and keep it under version control:

```sh
provider=/absolute/path/to/helpers
mkdir -p danube/lib
(cd "$provider" && danube library-pin version COMMIT_ID) > danube/lib/version.pin
danube check --pipeline shared --shared version "$provider" --input version --plan
```

`library-pin` reads the regular `danube/lib/version.blood` blob at the
complete commit ID. Its JSON records the name, commit and SHA-256.
`--shared` reads the consumer's pin from the same Git view as the pipeline
and verifies the provider's committed bytes before compilation. Changing
the pin widens change-based selection. The provider path comes only from
the operator; it never enters the guest, snapshot or plan. No fetch,
checkout, tag lookup, provider manifest or worktree fallback occurs.

Grant `--shared` only for local repositories where the named helper's
history may be read. To independently restrict the content, use
`--shared NAME@SHA256 /absolute/repository`. For an activated pipeline
the reviewed commit supplies the pin. Polling uses the retained compiled
module, so a branch edit cannot change the approved helper. See the
[two-consumer check](checks/shared.mjs). Transitive dependencies and
authenticated remote fetching remain outside this local helper workflow.

### Verify a shared helper publisher

A publisher can sign the exact output of `library-pin`, including its final
newline. In the provider checkout, using a dedicated Ed25519 key:

```sh
danube library-pin version COMMIT_ID > version.pin
ssh-keygen -Y sign -n danube-library-pin-v1 -f /private/publisher version.pin
```

Commit `version.pin` and `version.pin.sig` together under `danube/lib/` in
the consumer. Obtain the publisher's public key independently and keep it
outside the repositories. Select it explicitly on `check`, `activate` or
`replace`:

```sh
danube check --pipeline shared --input version \
  --signed-shared version /absolute/path/to/helpers /trusted/publisher.pub --plan
```

The CLI reads the signature from the same Git view as the pin and verifies
the canonical name, full commit and SHA-256 before looking up that commit.
`NAME@SHA256` also works here to restrict which signed versions are eligible.
The ordinary `--shared` option checks the digest only. The plan and retained
snapshot include the selected public key and signature. Fresh retained
admissions and offline audit verify the signature again without needing the
publisher checkout or key file. Replacing a key file has no effect on existing
activations; pause or replace those explicitly.

The signature covers the helper pin. It grants no permissions and provides
no proof of the compiler output, source review or publisher freshness.
The development operator chooses the trusted key and controls activation.

### Publish helpers for offline use

Publish a helper from a full, reviewed commit into a private directory.
The publisher can repeat this for each version, keeping the same directory.

```sh
danube library-pin version COMMIT_ID --publish /work/helper-store > version.pin
ssh-keygen -Y sign -n danube-library-pin-v1 -f /private/publisher version.pin
```

`--publish` creates the directory with mode 0700 if needed. Each object is
the original Blood source (up to 64 KiB), named by its lowercase SHA-256.
Existing objects must match. Distribute the needed objects in a read-only
directory or copy them to each consumer, preserving filenames. Commit
each consumer's selected pin and signature under `danube/lib/`. Give
consumers the trusted public key separately. They need no publisher checkout:

```sh
danube check --pipeline shared --input version \
  --published version /work/helper-store /trusted/publisher.pub --plan
```

`--published NAME[@SHA256] DIRECTORY PUBLIC_KEY` also works with `activate`
and `replace`. Both paths must be absolute. The CLI verifies the signature
before opening the selected file, rejects symlinks and checks the content
digest before isolated compilation. A signed Git grant for the same bytes
produces the same plan. No package registry or network access is required.
See the [two-version native test and offline consumer exercise](checks/shared.mjs).

### Discover committed pipelines

Run `danube discover` from the repository root for `HEAD`, or use
`danube discover --commit FULL_COMMIT`. This reads Git tree metadata for
direct `danube/pipelines/*.blood` entries, with a 256 KiB inventory limit
and up to 128 matching names. JSON `entries` includes each name, path,
Git blob ID and byte count. `excluded` identifies unsupported names,
non-regular entries and files over 64 KiB. Empty inventories are valid.
This operation ignores uncommitted changes, compiles nothing, and creates
no state. A listed file can still fail compilation or require explicit
libraries, file grants or a different runtime. Try it with `check --commit`
or preview activation before enabling it.

### Connect a local repository once

From a trusted Git root, preview one local integration branch and confirm
its `id`. The preview shows the resolved Git directory, initial commit,
worker pin (empty for direct local work), image and the same inventory as
`discover`. An empty inventory is fine. Connecting writes a private record
on the server. It never writes to the checkout, compiles a definition,
starts a job or installs a trigger.

```sh
danube connect --repository catalog main --plan
danube connect --repository catalog main --expect CONNECTION_ID
danube connect --repository catalog --scan
```

`--scan` reads the enrolled branch even when another branch is checked
out. Each pipeline gets a separate registration name and approval. For
`danube/pipelines/check.blood` in `checks/repository/`:

```sh
danube activate required --connection catalog --input version --plan
danube activate required --connection catalog --input version --expect ACTIVATION
danube poll required
danube supervise --once
```

Inspect `after.connection`, `after.definition`, grants, worker, image and
the proposed graph, then confirm `after.activation`. Use `--pipeline NAME`
for a different entry. To update the same check, use `replace required
CURRENT_ACTIVATION --connection catalog ...` with another preview and
confirmation. A changed definition commit invalidates the preview.
An ordinary poll keeps using the approved program and reads the current
branch inputs. Pauses, activation history and restore work per registration.

This experiment supports direct local Git branches and explicit file,
tree and in-repository helper grants. It excludes tags, merge groups,
remote sources, separate definitions and external libraries. A branch check
can also request a [pinned upstream artifact](#pin-an-upstream-artifact-in-a-branch-validator)
or a [typed UTC schedule](#request-a-connected-branch-and-daily-check).
A branch must retain its connected commit and
the definition being used. The Git repository, including its local history
and configuration, must be trusted. A project name is a local label. It
confers no team rights, worker capacity, release privileges or authority
to enable future changes. Connections are immutable. Use separate names
for a different repository, branch or placement. The operator owns all
decisions; hosted delegation and automatic activation remain open.
The installation accepts up to 1,024 connections. Backup includes
connections without registrations. Independent history records bind their
sorted digests in `sources.connections` when present. Restore pauses every
registration. Scanning a restored connection cannot resume any check.
Fresh activation previews on a restored server include
`after.connection_generation`. Recompute the preview after a restore,
even for identical source. The controller checks that the generation
belongs to this installation's recovery history. Replacing a paused
registration leaves it paused.

Connected previews and approvals compile before taking the registration
lock. Existing polls and pause requests can proceed during compilation.
Danube checks the original registration pointer, including its resume
count, and the connected branch again before publishing. If another
approval wins, the branch moves, or the registration changes during
compilation, start with a fresh preview. Objects left by an interrupted
update do not enter history until the pointer is published. Git ref
updates and Danube publication are separate operations. The next poll
independently checks the observed branch.

#### Inspect a connected entry

`danube registration required --entry` compares the approved entry with
the current integration branch, including while paused. `definition` and
`subject` are commit IDs. `entry.approved_blob` and `entry.current_blob`
refer only to the entry file. Neither captures changes to helpers, grants
or fixed inputs. Use the replacement preview for that comparison.

| `entry.state` | Effect on new branch submissions |
| --- | --- |
| `unchanged` | The same blob is present. Ordinary admission checks still apply. |
| `modified` | The approved program still runs. This says nothing about whether the proposed file compiles. |
| `missing` or `excluded` | The entry disappeared, became nonregular or exceeded 64 KiB. Admission stops. |
| `recreated` | The file returned after an interruption. Review and confirm a replacement, even for an identical blob. |

The CLI and controller independently check the entry at every first-parent
commit from the activated definition through the observed tip. Merge
results count. A side branch that removes the file without merging the
removal does not interrupt the check. `entry.commits` includes the
definition; `entry.interrupted` identifies the earliest observed break.
The check uses Git `cat-file --batch-command` with `%(objectmode)`.
Unverifiable history, a definition outside that chain or more than 1,024
subsequent commits blocks fresh submissions. Preview a replacement at a
reviewed current commit to start a new interval. Old receipts remain
readable. Inspection and ordinary polling leave the registration unchanged.

[Tracking](#track-observed-branch-changes) also **suspends the registration**
when the first-parent walk finds an interruption and an independent Git
tree listing confirms it. The command exits 2 and reports the interruption.
Use `danube registration NAME` to see `suspension.tip`, `interrupted`,
`observed`, `resumes` and `checksum`, even without the checkout. The
pointer is paused. There is no new tip receipt or run. A failed tree
read, an incomplete walk or lock contention stops tracking without
inferring a deletion. Inspect the pointer before restarting the tracker.

Rewinding the branch, restoring an archive or recreating the file cannot
clear a recorded suspension. Review a new `replace NAME ACTIVATION
--connection PROJECT ... --plan` with the intended grants. The preview
binds `after.restoration` to the prior suspension, invalidating previews
made before the stop. Confirm with `--expect`, then explicitly unpause
the new activation. `--retained` cannot clear a suspension. Previously
admitted work keeps its original identity and existing access checks.
This mechanism depends on a trusted local operator. Rewriting the branch
can still hide an interruption before any tracker records it.

#### Try a proposed pipeline

From the connected repository root, name a direct local branch and an
entry under `danube/pipelines/`. The branch must descend from the
connection's initial commit. The entry can exist only on that branch.
No registration is needed.

```sh
danube trial catalog check --ref feature/new --input version --plan
# Review trial.commit, choices, waiting, placement and the source digest.
danube trial catalog check --ref feature/new --input version --expect SOURCE
danube supervise --once
danube status RUN
danube trial catalog check --history
danube trial catalog check --history BEFORE
danube trial catalog check --history --run RUN
danube trial catalog check --history --key SOURCE
```

`--plan` compiles the committed proposal without submitting work.
`--expect` recompiles it and queues a retained, supervised run only on a
match. Use the same `--input`, `--tree`, local `--library` and optional
`--queue-timeout` arguments both times. The source binds the connection,
branch, commit, entry, evaluator, plan, helper and input digests, worker,
image and restore generation. The working tree and index are untouched.
The controller checks the branch tip, ancestry, entry and helper digests,
selected Git bytes and complete first plan independently. It trusts the
operator's isolated compiler to produce the module from those sources.
Keep this experiment on cooperative workers with trusted operators.

Repeating the same confirmation returns the original receipt while that
proposal is current. To repeat the work, add `--key TOKEN` to `--expect`;
use a new token per intentional run. Once admitted, the run can finish
from retained inputs after branch deletion. To recover a lost receipt
after a branch moves, use `--history --key TOKEN` with the original
`--key` value. If you omitted `--key`, use the `--expect` source digest
as the token. Tokens are installation-wide. Check the returned `source`
against your preview before using the run. A missing match does not prove
the token is free. This operator read also works outside a checkout, including
after restore. It checks the admission, transition history, signatures
and retained objects. It returns up to four trials in reverse admission
order, scanning at most 32 installation runs per page. Follow each non-null
`before` even after an empty page. The equivalent operator request is
`POST /dev/trials` with `{"project":"catalog","pipeline":"check"}` and
an optional integer `before`. Restored history has `archived:true`.

To compare proposals with a published connected validator, use
`danube registration NAME --trials ACTIVATION [BEFORE]`. The HTTP request
adds `"compare":{"registration":"NAME","activation":"ACTIVATION"}`
to the same project and pipeline query. The activation must be reachable
in the named registration's history and use that connection and entry.
This includes replaced validators and excludes unpublished objects.
For a single trial, replace `BEFORE` with `--run RUN` or `--key TOKEN`
on either history command. Send `"run":"RUN"` or `"key":"TOKEN"` in
place of `before` on `POST /dev/trials`.
An exact lookup returns zero or one matching record, with no continuation.
It works even when newer unrelated runs fill the first page. Recorded
previews have no run ID and do not support this filter.

The page's `baseline` identifies the validator and its definition commit.
Every item compares the commit, entry source, ordered helper records,
module, evaluator and initial plan separately. `inputs` compares the ordered
sample files, bytes and tree inventories at activation. An open directory
grant produces `deferred` because that inventory is chosen at poll time.
Results include trials from before and after registration. No comparison
checks subsequent dynamic stages, establishes merge ancestry or transfers
permissions. Use `--diff` to examine the approved grants.

A trial never creates or replaces a registration, satisfies a required
verdict, publishes a provider check or authorizes release. Trials exclude
external libraries, imports, candidates, suites, guests, delegated retries
and linked reruns. Jobs may consume earlier outputs within the same
trial. Trial products allow local operator export only. Independent
approval and a fresh validation are required for an activated check.

#### Review a merged trial

After merging a successful side-branch trial into the connected branch,
use its run ID to recover the entry, ordered local helpers and input
paths for review. Run these commands at the connected repository root:

```sh
danube activate verify --connection catalog --from-trial RUN --plan
# Review after.definition, after.from_trial, files, helpers and jobs.
danube activate verify --connection catalog --from-trial RUN --expect ACTIVATION
danube poll verify --track ACTIVATION
```

For an existing registration, substitute `replace verify PRIOR_ACTIVATION`
for `activate verify` in both approval commands. The activation digest
binds the tested run, final revision, trial source and identity alongside
the current integration commit and full validator. Check `registration
verify --history` after a lost response. Use `registration verify --diff
ACTIVATION` for the reviewed details and `registration verify --trials
ACTIVATION --run RUN` for the independently verified trial.

The CLI checks Git ancestry on both preview and confirmation. A fast-forward
or merge retaining the trial commit works after deleting the side branch.
A squash or rebase that drops it needs a new trial or explicit activation.
The CLI compiles the integration commit again. With only the Git origin
changed back, the entire resulting snapshot must reproduce the trial
digest. This includes input bytes, helper order, Wasm, evaluator and
first plan. Unrelated changes still change the integration commit and
require a new preview. For a fresh validation the controller independently
replays the trial, verifies its worker evidence, checks Git ancestry and
compares the approved integration files with the retained template.
Later commits can still change branch input bytes. Offline audit replays
the run and verifies the link without needing a checkout; it cannot
reconstruct Git ancestry after the repository is gone.

This shortcut accepts default parameters, individual branch files and
local helpers in the current recovery generation. Use explicit activation
for directory or fixed grants, queue policies, typed UTC schedules,
registered imports and external event keys. Replacement requires
an active, uninterrupted entry in the same generation with the same
input paths. Protected authority and required-check policy remain
separate decisions. A successful trial contributes no validation result.

#### Require a signature for merged-trial replacements

The operator can pin one dedicated OpenSSH Ed25519 public key on an
explicit connected activation. Once installed, the `--from-trial`
replacement path requires that key's signature and the operator's final
confirmation. The reviewer needs no access to controller state.

```sh
danube activate verify --connection catalog --input version \
  --trial-review-key /keys/owner.pub --plan
danube activate verify --connection catalog --input version \
  --trial-review-key /keys/owner.pub --expect PRIOR_ACTIVATION
danube replace verify PRIOR_ACTIVATION --connection catalog --from-trial RUN \
  --request-review > review.json
```

Send `review.json` privately. Check the expected connection digest,
registration, predecessor, period and reviewer against trusted records.
Compare the trial run and source, tested commit, integration commit,
entry, local helpers, input paths and hashes, placement and evaluator.
Review the actual pipeline and scripts at the named Git commits. The
packet contains the initial plan digest; dynamic jobs may appear later.
`entry_digest` covers `danube/pipelines/NAME.blood`, one zero byte and
the exact entry bytes. Helper and input digests cover the bytes alone.
All digests use SHA-256. The packet excludes absolute paths and file
contents. Its limit is 16 KiB.

```sh
# Reviewer: sign the original bytes, including the final newline.
ssh-keygen -Y sign -f /private/owner -n danube-trial-review-v1 review.json
# Operator: receive review.json.sig, then inspect the signed preview.
danube replace verify PRIOR_ACTIVATION --connection catalog --from-trial RUN \
  --review /inbox/review.json.sig --plan
danube replace verify PRIOR_ACTIVATION --connection catalog --from-trial RUN \
  --review /inbox/review.json.sig --expect ACTIVATION
```

Use the signed preview's `after.activation` for confirmation. The
request's `proposal` digest covers the unsigned registration. Both CLI
invocations reconstruct the packet. A changed integration commit, pause
and resume, replacement or restore requires fresh review. For a lost
reply, inspect `registration verify --history` and `--diff ACTIVATION`.
The diff includes the signature and original packet. The controller
checks the signature independently on admission and offline audit.

The key governs this shortcut only. An explicit operator replacement
can rotate the key or remove it by omission; inspect `trial_review_key`
in the diff. Retained renewal preserves the key and keeps the original
signature on the historical activation. Use a separate key per installation
and keep it away from workers. Signatures have no time limit. This local
experiment cannot establish that the operator and key holder are different
people or that a team membership is still current.

#### Delegate trial review to a managed team

For a connected registration owned by an organization in a guarded
directory, the operator can choose a [managed team](#require-a-team-to-approve-its-own-additions)
in place of a fixed key. For example, `north` must own `verify` and
manage `maintainers`. The activation pins the installation, organization
and team. A single active person on that organization-local team can sign
each replacement. An installation-wide team with the same name grants
no authority.

```sh
danube activate verify --connection catalog --input version \
  --trial-review-team north maintainers --plan
danube activate verify --connection catalog --input version \
  --trial-review-team north maintainers --expect PRIOR_ACTIVATION
danube replace verify PRIOR_ACTIVATION --connection catalog --from-trial RUN \
  --reviewer maya --request-review > review.json

# Maya reviews the packet and signs with her registered signing key.
ssh-keygen -Y sign -f /private/maya-signing -n danube-trial-review-v1 review.json

danube replace verify PRIOR_ACTIVATION --connection catalog --from-trial RUN \
  --reviewer maya --review /inbox/review.json.sig --plan
danube replace verify PRIOR_ACTIVATION --connection catalog --from-trial RUN \
  --reviewer maya --review /inbox/review.json.sig --expect ACTIVATION
```

In addition to the [source checks above](#require-a-signature-for-merged-trial-replacements),
verify `trial_review_team` and `trial_reviewer` against trusted directory
records. The latter identifies the exact roster revision, person, membership
period, team, signing key and exclusive UTC deadline. The deadline is 24
hours after the roster observation. Every new roster revision requires
a fresh signature, even if the person remains eligible. Publication
holds the roster reader through the registration change and checks
expiry immediately before writing. Suspension blocks fresh reviews.

Removing a reviewer leaves completed activations intact. The controller
checks the original membership and signature against retained history.
An explicit operator replacement can change or remove the team. This
local workflow trusts the operator's clock and publication process. The
record proves who signed the proposal; it cannot independently establish
the time of publication or separate the reviewer from the trial author.

#### Review a fast-forward before integration

For a connected registration with a pinned reviewer, `--fast-forward`
lets you prepare a replacement while the tested commit is still on its
side branch. The current integration tip must lie on the uninterrupted
first-parent path from the previous definition to that commit. The
proposal branch must still point directly at the tested commit.

```sh
danube replace verify PRIOR_ACTIVATION --connection catalog --from-trial RUN \
  --fast-forward --request-review > review.json
# Review and sign the packet as above. The target definition is the trial commit.
danube replace verify PRIOR_ACTIVATION --connection catalog --from-trial RUN \
  --fast-forward --review /inbox/review.json.sig --plan
danube replace verify PRIOR_ACTIVATION --connection catalog --from-trial RUN \
  --fast-forward --review /inbox/review.json.sig --expect ACTIVATION
```

In the signed preview, `fast_forward_from` identifies the observed
integration tip while the change is pending. The signature and
`after.activation` bind the exact destination. Neither attests that a
merge occurred. Danube never changes Git refs. The confirmation exits
3 while the integration tip is an ancestor of the tested commit. It
exits 2 for an error, including a divergent or later tip. A waiting
response does not verify the supplied signature or activation digest.
At the exact tip it recompiles, verifies the trial, signature and
activation, and rechecks the integration ref before publication.
The side branch can be deleted after integration. A merge commit needs
the ordinary post-merge review above.

The optional [adoption service](units/danube-adopt@.service) retries
the confirmation every minute while waiting, up to 30 starts per hour.
Use the [user controller](#optional-systemd-user-services) and point
`~/.local/share/danube/git/verify` at a trusted checkout. For a direct
local validator, put the following in a new private file
`~/.config/danube/adopt-verify.env`, replacing every placeholder:

```ini
DANUBE_PROJECT=catalog
DANUBE_PRIOR=PRIOR_ACTIVATION
DANUBE_TRIAL=RUN
DANUBE_SIGNATURE=/inbox/review.json.sig
DANUBE_EXPECT=ACTIVATION
DANUBE_BLOOD_DIR=/absolute/compiler
DANUBE_RUST_LIB=/absolute/rust/lib
DANUBE_WASMTIME_LIB=/absolute/wasmtime/lib
```

Use the same placement and image settings as the original enrollment.
Keep configuration and signatures outside the repository. Link the unit
with `systemctl --user link "$DANUBE_BACKEND/units/danube-adopt@.service"`
and start `danube-adopt@verify.service`. Inspect the journal on failure:
exit 2 stops retries. If a reply was lost, repeating the command verifies
the signed replacement while it remains current and prints the current
pointer, preserving any later pause. A restore requires fresh approval.
No validation is submitted by adoption. Start a fresh poll or use the
[two approved digests](#run-the-branch-and-schedule-watchers-as-services)
on one tracker. Git ref updates and Danube publication
are separate operations; polling still verifies the actual tip.

For team approval put `--reviewer PERSON` immediately after `--fast-forward`
on all three commands. The [team adoption service](units/danube-team-adopt@.service)
uses `~/.config/danube/team-adopt-verify.env` with the same settings plus
`DANUBE_REVIEWER=maya`. Link `danube-team-adopt@.service` and start
`danube-team-adopt@verify.service`. A waiting check verifies current
eligibility. The exact signature and roster are checked at the target tip.
After a roster change, prepare a fresh review and update the service
configuration before restarting it.

#### Let a managed team select one replacement

Use this when the operator approves the team and its limits before the
team chooses a trial. The current connected registration must already
have a [managed review team](#delegate-trial-review-to-a-managed-team).
Run from the connected checkout. Use the current active registration
digest as `PRIOR` and the current guarded directory revision as `ROSTER`.

```sh
danube replace verify PRIOR --delegate-trial ROSTER --plan
danube replace verify PRIOR --delegate-trial ROSTER \
  --expect POLICY --approval /inbox/verify.json
```

Inspect the team, project, branch, entry, input paths, path filter,
worker, image, evaluator and expiry. `POLICY` is the plan's `policy`
digest. It commits to the registration name, predecessor, pause/resume
period and roster. The delegated member can change pipeline logic and
local helpers within these limits. Use this only for cooperative checks.
The operator may stop the process and pause the registration to invalidate
an outstanding selection. Any roster change, the roster deadline or a
restore also ends the opportunity.

To propose a successful side-branch trial using default parameters,
request the exact packet for an eligible member:

```sh
danube replace verify PRIOR --delegate-trial ROSTER \
  --request-review RUN maya > review.json
```

Check `trial_delegation` against `POLICY`, then verify the
[review inputs](#require-a-signature-for-merged-trial-replacements).
The member signs the file including its final newline, using their own
key. A relay can assemble the approval from the packet and signature:

```sh
ssh-keygen -Y sign -n danube-trial-review-v1 -f /private/maya review.json
jq -c --rawfile sig review.json.sig \
  '{run:.from_trial.run,reviewer:.trial_reviewer.signer.person.name,signature:$sig}' \
  review.json > approval.json
```

Deliver `approval.json` by atomic rename to the configured path under a
trusted parent outside the repository. The CLI accepts one regular file,
at most 2,048 bytes, in the compact field order above with a final newline.
Only the selected run, person and signature come from the relay. The
controller credential, compiler configuration and service settings stay
with the operator. Ordinary review signatures cannot authorize this path.

Exit 3 means the approval file is absent or the verified selection awaits
the exact tested commit on the integration branch. While waiting for Git,
the side branch must still point at that commit, and the integration tip
must be on its uninterrupted first-parent path. At the exact tip, the CLI
recompiles and checks the full activation digest derived from the signed
trial. A later tip, changed authority, malformed approval or error exits 2.
Exit 0 prints the installed pointer. An exact retry returns that pointer
while the replacement is current, including after a pause or withdrawal.
Keep the approval file for retries. Each subsequent change needs a new
operator decision.

The optional [delegation service](units/danube-delegate@.service) reads
`~/.config/danube/delegate-verify.env`. Use the compiler and placement
settings from the fast-forward example plus `DANUBE_PRIOR`, `DANUBE_ROSTER`,
`DANUBE_POLICY` and `DANUBE_APPROVAL` (absolute file path). Link and start
`danube-delegate@verify.service` as a user service. It retries waiting
every three minutes and stops on exit 2. A separate tracker may use
`danube poll verify --track PRIOR:team:POLICY --interval 60`. This names
the predecessor and permits just its direct signed successor under that
policy. The new activation needs its own validation. Neither the old
verdict nor a successful trial supplies it.

#### Keep a proposal review history

Ordinary trial previews leave no record. To keep feedback on a proposed
definition, opt in on each planning attempt:

```sh
danube trial catalog check --ref feature/new --input version --plan --record
danube trial catalog check --previews
danube trial catalog check --previews BEFORE
danube trial catalog check --close-preview PREVIEW_ID
danube registration verify --previews ACTIVATION
```

`--record` requires `--plan`. After resolving a connected entry, Danube
records `compile_failed`, `evaluation_failed`, `capture_failed` or
`planned`. Failures still exit 2 and print diagnostics on stderr. A
successful preview adds `preview_id` to the usual plan. If the reply is
lost, check `--previews` before repeating: each invocation can produce a
new observation. Invalid arguments, missing entries, changes to the branch
during review, and interruptions before publication can leave no record.

The private operator journal keeps the trial identity, observation time
and a digest of the ordered command arguments. Successful plans also
record digests of the source snapshot, entry, ordered helpers, module,
evaluator pin, initial plan and sample input inventory. It omits file
contents, arguments, diagnostics and the compiled module. Keep parameters
and inputs non-secret: a digest can reveal a guessable value. No SQL
initialization, job, trigger or registration is required to record a
preview. Use `--history` for admitted runs.

Connected `activate` and `replace` plans include `previews` when the same
connection and entry have recorded observations. This first page compares
up to 16 recent observations with the proposed `after` validator. It can
include other branches and commits. A successful observation with comparison
digests gets the same `comparison` fields as an admitted trial. Failed plans
and older observations without those digests omit `comparison`. A match
describes the operator's recorded first pass. It says nothing about later
stages, merge ancestry or approved file permissions. Feedback stays outside
the activation digest and historical `--diff`; it cannot authorize a change.
If the journal is unreadable or damaged, the plan reports
`"previews_unavailable":true` and still shows the validator diff. Explicit
history reads and offline audit reject the damaged journal.

After publication, `danube registration NAME --previews ACTIVATION [BEFORE]`
compares against that exact reachable validator. For the HTTP equivalent,
add `"compare":{"registration":"NAME","activation":"ACTIVATION"}` to the
preview request below. The operator can inspect replaced validators after
the original checkout is gone. If the validator evidence is unavailable,
the ordinary preview listing still works independently.

`--previews` returns up to 16 matches newest first. Follow a non-null
`before` to continue. The equivalent operator read is
`POST /dev/trials/previews` with `{"project":"catalog","pipeline":"check"}`
and an optional integer `before`. Closing an exact ID is a repeatable
local operation. An open preview
expires seven days after recording according to the host clock. Closing
and expiry affect the feedback list only; neither deletes history,
cancels work nor changes eligibility to compile a fresh proposal.
`--expect` always checks the newly compiled source digest. A preview ID
cannot authorize a run. After restore, older items have `archived:true`
and cannot be closed in the new installation.

This development journal supports 256 previews and one closure per
preview across the installation. At the limit, use ordinary `--plan`.
Offline audit verifies the chain, connections and recovery generations;
backup includes `previews.json`. Keep an independent history observation
to detect removal of an otherwise valid suffix. The record describes
the trusted operator's observations. Audit does not repeat compilation.

#### Give a trial typed parameters

The [manual trial exercise](checks/manual.mjs) uses a Blood record and
enum to choose a shorter test. A pure function declares the defaults
and field constraints. The pipeline reads the record before declaring
work. For example:

```blood
namespace pipeline

@derive(std.Json)
@std.Json(rename_all:"snake_case")
pub enum Backend { All, Sqlite }

@derive(std.Json)
@std.Json(deny_unknown_fields)
pub struct Input { pub duration: u64, pub backend: Backend }

pub fn describe() -> ci.Definition<Input> {
    ci.Definition<Input> {
        defaults: Input { duration:1800, backend:.All },
        fields: [
            ci.integer("duration", "Duration in seconds", 1, 3600),
            ci.one_of("backend", "Database", ["all", "sqlite"])
        ]
    }
}

pub fn run(mut plan: ci.Plan) needs { ci.Manual, ci.Results } fails { ci.ReadError } {
    let input = ci.read_form(mut plan, describe())?
    let name = match input.backend { .All => "full", .Sqlite => "sqlite" }
    let job = ci.Task { id:name.clone(), label:"Run $name", script:"printf '$name:${input.duration}'" }
    plan.stages.push(ci.Stage { label:"Selected", tasks:[job] })
}
```

```sh
danube trial catalog soak --ref feature/new --describe
params='{"duration":30,"backend":"sqlite"}'
danube trial catalog soak --ref feature/new --parameters "$params" --plan
danube trial catalog soak --ref feature/new --parameters "$params" --expect SOURCE
```

`--describe` compiles a separate [adapter](compiler/description/adapter.blood)
for the committed entry and any explicit local `--library` helpers.
It calls only `pipeline.describe()` in a fresh sandbox. It has no job
planner, results, log service, supplied values or file grants. It returns
the resolved trial identity, entry and helper digests, evaluator,
`description_module` and `form`. It leaves no retained module or run.
This explicit command runs isolated code. Passive discovery still only
lists files.

`form.defaults` is compact JSON text. `form.fields` follows the same order.
Declare one to eight fields for parameters. An integer uses inclusive bounds from zero
through 9,007,199,254,740,991. A choice has one to eight distinct values.
Names and choices use up to 32 ASCII bytes, start with a lowercase letter
and otherwise allow lowercase letters, digits, underscores and hyphens.
Help takes 1–128 bytes without ASCII control characters. Treat it as
untrusted text. The encoded form is limited to 8 KiB.

Check `trial.commit`, the helper pins and the actual `form` in `--plan`
before confirming `source`. A description alone cannot establish what
`run` will do. Only planning checks the program with the selected input.
`ci.read_form` checks the constraints in the guest. The host checks both
the serialized defaults and any override independently. The initial plan
pins this form through dynamic replay. Activation previews include the
form and `--diff` identifies changes to it. An entry without `describe`
can use `ci.manual(mut plan, defaults)?` and check its own ranges. That
entry supports planning and execution but has no inspectable form.

Only a manual trial accepts `--parameters`. Omit it to use the program's
defaults. Supply one complete JSON object of at most 1,024 bytes in the
exact compact encoding produced by Blood, including field order. The
typed reader rejects unknown or duplicate keys and alternate encodings.
The adapter rejects an override the pipeline leaves unread. A registered
check always uses the defaults.

Use public values only. The argument is visible to the operating system
and retained in the private plan and backups. `trial.parameters` in status
and history contains its SHA-256 digest. The pipeline can also expose
values through labels, scripts, output and artifacts. Never interpolate
untrusted text into shell commands. The example uses an unsigned integer
and two fixed words. The controller re-evaluates the submitted plan with
the exact input. Each dynamic pass receives it alongside the ordered job
answers, even after a restart. This version changes the evaluator pin;
retain the earlier executable for `DANUBE_REPLAY_EVALUATOR` while draining
old work and review replacement activations before admitting new commits.

#### Request a connected branch and daily check

Use `triggers:ci.on_push("main")` in a `ci.Definition` to request the
exact connected branch. `triggers:ci.daily("main",2,15)` also requests
a daily check at 02:15 UTC. The hour is 0–23 and the minute 0–59.
Omitting `triggers` preserves the operator's ordinary branch binding.
A definition with no manual inputs can use this complete entry:

```blood
namespace pipeline
pub fn describe() -> ci.Definition<ci.NoInput> {
    ci.Definition<ci.NoInput> {
        defaults: ci.NoInput {}, fields: [], triggers: ci.daily("main",2,15)
    }
}
pub fn run(mut plan: ci.Plan) needs { ci.Manual, ci.Results } fails { ci.ReadError } {
    let _ = ci.read_form(mut plan,describe())?
    let job = ci.Task { id:"night", label:"Nightly", files:["version"], script:"cat version" }
    plan.stages.push(ci.Stage { label:"First", tasks:[job] })
}
```

`ci.NoInput` accepts no `--parameters`, including `{}`. Save the example
as `danube/pipelines/nightly.blood` and commit it with `version`.

To run at 02:15 UTC on Monday, Wednesday and Friday, use
`triggers: ci.weekly("main",[.Mon,.Wed,.Fri],2,15)`. Pick one to seven
distinct days from `.Mon`, `.Tue`, `.Wed`, `.Thu`, `.Fri`, `.Sat`, `.Sun`.
The description preserves the declared order. The calendar uses sorted
weekday numbers with Sunday zero (`15 2 * * 1,3,5` in this example).
Selecting all seven days yields the daily rule.

For several checks on each selected day, use
`triggers: ci.at_hours("main",[.Mon,.Wed,.Fri],[8,12,16],15)`.
This requests 08:15, 12:15 and 16:15 UTC on those days. Choose 2–24
distinct hours (0–23) and one minute (0–59). The derived rule sorts
the hours and weekdays (`15 8,12,16 * * 1,3,5`). Choose just one of
`daily`, `weekly` and `at_hours`. All times on a registration share
the [catch-up and overlap rules](#schedule-a-check-in-utc).

```sh
danube trial catalog nightly --ref main --describe
danube activate nightly --connection catalog --pipeline nightly --input version --plan
danube activate nightly --connection catalog --pipeline nightly --input version --expect ACTIVATION
danube schedule nightly
danube tick nightly ACTIVATION --watch
```

Inspect `after.form.triggers`, `after.cron` (`15 2 * * *`) and `next_utc`
before confirming `after.activation`. The five upcoming calendar matches
are a preview only. Pauses, missed minutes and overlaps can prevent starts.
Historical diffs omit the forecast. The activating CLI compiles the pure
description separately when the plan requests triggers. It requires the
entry, helpers, evaluator and complete form to agree. A trigger request
requires `--connection` and a matching branch. Connected checks reject
`--cron`; the controller derives the expected rule from the retained form.
Neither discovery nor a trial installs a trigger.

Run the watcher separately, or run `tick` periodically. Only minutes
after approval or resumption are eligible. Branch changes supply the
current inputs. They cannot change the approved program or schedule.
Scheduled results never satisfy a required push check. Use `replace`
with a fresh preview to remove or change the schedule. The comparison
marks `triggers` for a changed request and `schedule` for a changed rule.

#### Track changes to branch inputs

For an optional connected check, use `triggers:ci.on_changes("main",["version"])`
in the example above. For a job that also reads `trees:["src"]`, use
`ci.on_changes("main",["version","src"])` and add `--tree src` to both
activation commands. Review `after.form.triggers.paths` before confirming.
Name every branch file and directory root exactly once. Omit `--fixed`
and `--fixed-tree` inputs from this list: those use approved bytes at
every tip. Use one to eight
literal, non-overlapping repository paths. A filter cannot grant additional
inputs. Registered imports are excluded.

Run `danube poll nightly --track ACTIVATION` from the connected checkout.
The first observation after activation or resumption always requests a
check. At each subsequent new tip the CLI and controller independently
read the exact Git object ID and mode at each path. A directory's tree ID
covers all its descendants. Adding a file or changing an executable bit
can therefore start work. A missing input, symlink or change of type
blocks the observation and leaves the cursor in place.

If all entries match the preceding observation, tracking records
`paths_unchanged` with no run. Inspect `event.tip.paths.changed` in
`registration nightly --tips ACTIVATION` or `delivery nightly ID --explain`.
It is null for a baseline, empty for an unchanged tip, and otherwise
lists the changed paths in declaration order. The
comparison covers the two observed commits; it cannot detect an intervening
edit that was reverted before the next observation. Entry continuity is
checked separately. A branch edit to the trigger takes effect only after
an approved replacement.

**A filtered receipt never satisfies a required check.** `poll nightly
--tip ACTIVATION` still reports a missing verdict (exit 3) unless a
separate check covers that commit. An ordinary `poll nightly`, explicit
delivery or scheduled check bypasses this filter. A subsequent validation
leaves the original receipt unchanged. Use `ci.on_push` when every observed
commit needs validation.

### Validate a branch with an activated definition

The [development registration](local/registration.blood) is for one trusted
operator and a local Git repository. From its root, choose a reviewed full
commit ID and the name of a local branch to test. No checkout or index
changes are needed. For a repository with the layout in `checks/repository/`:

```sh
reviewed=$(git rev-parse --verify 'main^{commit}')
danube activate checks "$reviewed" feature/test --pipeline package \
  --fixed tools/pack.sh --input src/message.txt --input tests/expected.txt
danube registration checks
danube poll checks --plan
danube poll checks
danube supervise --once
```

Activation compiles the chosen pipeline and any `--library` files at the
reviewed commit. It retains the module, plan and initial inputs. Mark
scripts and fixtures `--fixed` to keep those bytes from the same commit.
Use `--input` for data that should come from the branch. Grant exactly the
files used in the initial proposal. New registrations do not start a run.

An operator can add `--queue-timeout SECONDS` to `activate` or `replace`
to cap the wait for the first assignment of each branch, merge-group or
scheduled check. The duration (1–86400 seconds) is part of the activated
validator and retained source. `--plan` and `poll` show `queue_seconds`;
an activation diff reports `queue_timeout` when the setting changes.
Omitting the option on replacement removes the limit for new checks.
The branch, event sender and timer cannot override it.

The clock starts at admission, including for a late scheduled occurrence.
If the run expires, the original verdict is `cancelled` (exit 1).
Redelivery or polling that activation and commit returns the original
run. A linked rerun has a fresh deadline and cannot replace the original
verdict. A new activation creates a distinct validation context.

Tasks declaring `trees: ["tools", "src"]` can use `--fixed-tree tools
--tree src`. The first grant freezes every accepted file at the reviewed
definition commit. The second permits additions, deletions and edits
strictly under `src/` at each branch or merge-group commit. Never treat
a script in a branch directory as reviewed. Registration refuses overlap
between a directory and an explicit file grant, even across tasks.
Activation previews show fixed inventories and hashes. An empty `paths`
list in the template marks a directory to resolve from the application.
`poll --plan` lists every concrete path. All roots must be nonempty there.

`poll` resolves `refs/heads/BRANCH` once and reads the declared branch
files by Git object ID. `--plan` reports the two commits, file roles and
snapshot digest. Without it, `poll` queues the retained snapshot. Repeating
a poll for the same activation and commit returns the original receipt.
Run it from an existing timer or after updating a local mirror. It neither
fetches nor enumerates missed intermediate commits. `status` includes
`checkout` with both revisions. A separate `danube check --commit SHA
--pipeline package ...` tries the candidate definition and all its inputs
from the specified commit without changing activation.

Use the digest returned by `registration` in `danube pause checks DIGEST`,
`danube unpause checks DIGEST` or `danube replace checks DIGEST NEW_COMMIT
BRANCH ...` with the complete new grants. Pause stops new polls and persists
across replacements. Unpause explicitly with the new digest. On a
restored installation, append `--recovery GENERATION` to every unpause
using `controller.recovery.generation` from `danube doctor`. Previously
admitted runs keep their original definitions. Replacements retain a link
to the previous registration in the local object store. The pointer in
`registrations/` is private operator state, serialized with polling.
Keep that state outside the repository.

New activations pin the initial validation graph, including each recipe
digest, placement and unresolved wait. For new polls, Git deliveries and
scheduled checks the controller holds a shared registration lock and
checks the current activation, pause, validator and origin. `poll-` and
`tick-` command keys are reserved. A previously accepted event retains
its original receipt. On every worker route the controller checks the
retained snapshot against the historical activation before admission,
assignment, binding, rerun and verdict. The supervisor repeats the check
before execution. The [shared Blood package](snapshots/materials.blood)
allows only declared branch file contents, deferred directory membership
and Git subject metadata to vary. The controller reads the retained
objects by digest without opening a checkout or executing pipeline code.
Offline audit repeats this comparison for completed runs, including
superseded activations. A missing or inconsistent object prevents fresh
work and verdicts; existing receipts remain available. **Replace older registrations**
without a validator digest before admitting new checks; earlier runs and
historical comparisons remain readable.

Offline maintenance follows up to 1024 activations per registration,
starting at its installed pointer. It checks canonical records, the
repository path throughout the chain, fixed input grants, deferred tree
roots, signed helpers and each stored validator digest against its plan.
Every registered run, Git delivery, schedule decision, worker invitation
and scoped worker approval must refer to an activation in that registration's
history. This includes displaced tips, missed schedules and withdrawn
approvals with no run. Keep the pointers and their predecessors even after
retiring a validator. These checks detect detached references; a coordinated
rollback of the entire installation still requires an independent record
to detect.

For a fresh poll, delivery or scheduled run, the controller also needs
read access to the application Git directory recorded at activation. It
checks the exact branch or merge-group ref before and after reading the
commit. It compares all branch inputs to raw Git blobs and enumerates each
deferred tree from its root. A missing ref, changed tip, omitted file or
different byte refuses admission. A new delivery reporting a displaced
tip must also match the current local ref. Retry after refreshing the
mirror. Already admitted runs, receipt recovery, verdicts and offline
audit use retained state and need no Git access. The ref can move after
the last observation. This check neither fetches from a remote nor
authenticates the mirror, its configuration or the sender of an event.

Append `--plan` as the last argument to `activate` or `replace` for a
comparison without retaining or installing the proposal. Inspect `before`
and `after`, then repeat the command with `--expect AFTER_ACTIVATION`
in place of `--plan` to require that exact result. The CLI recompiles and
checks `after.activation` before saving objects. A replacement must also
match the current activation and its pause and resume count. New
replacements include `after.prior_period` (`2 × resumes`, plus one while
paused). A pause or resume between `--plan` and `--expect` invalidates the
preview even if the same commit is active again. Repeating an existing
pause leaves the counter unchanged. Regenerate outstanding replacement
plans after upgrading from a version that omitted this field.

After restore, new approvals bind the current recovery generation, including
first activations. Look for `after.approval_generation` on explicit Git
bindings, `after.connection_generation` on connected registrations, or
`after.renewal.generation` on retained renewals. Two restorations of the
same archive require separate approvals. Once initialized, the controller
must be reachable to check the generation. Use `DANUBE_PORT=auto` when
serving. Offline audit verifies the recorded generation against recovery
history, without requiring the original Git checkout.

```sh
danube registration checks --history
danube registration checks --history BEFORE
danube registration checks --diff ACTIVATION
```

History follows installed revisions newest first, 16 per page. Pass the
returned `before` value for the next page. `--diff` compares an installed
revision to its predecessor using the retained templates and modules.
Both work after checkout deletion. Old records without an entry name show
an empty `pipeline`. Comparisons include workflow and helper identities,
the worker and image, branch and schedule, fixed file hashes, branch paths,
and the initial graph with job recipe digests. `waiting` indicates unresolved
dynamic work. Review scripts in Git; the JSON omits script bodies and file
contents. Changes in a branch input's sample bytes alone do not change the
grant. The complete activation digest still covers the retained snapshot.

The Git repository and host configuration must be trusted. Ref selection
alone does not make a branch safe to run. Use cooperative checks only,
including any tools or scripts reached through branch inputs. The local
registration grants no protected access and cannot enforce a source host's
required-check policy. Hosted identity, delegated enrollment, live event
delivery and source-host status reporting still need qualification.

### Recheck the same commit after restore

A restored check remains [archived](#read-an-exact-validation-verdict).
To give the same subject a fresh check identity, you can reuse a retained
validator with an enrolled worker, a pinned primary evaluator and no
upstream imports. Run these commands from the original trusted mirror.
Use the generation from `danube doctor` and a paused registration.

```sh
danube replace checks OLD --retained --recovery GENERATION --plan
danube replace checks OLD --retained --recovery GENERATION --expect NEW
danube unpause checks NEW --recovery GENERATION
```

Inspect the comparison before substituting `after.activation` for `NEW`.
`changes` must be `["renewal"]`. Both invocations verify the original
snapshot, module and evaluator without compiling the checkout or contacting
a hosting API. For a tag the local object and peeled commit must still
match. The new digest includes the prior activation, the recovery generation
and its predecessor's resume count. A second restore or a resume followed
by another pause invalidates the preview.

Replacement leaves the new activation paused. Reconfigure activation-specific
watchers, keys and grants as needed. After unpausing, approve the worker
for `NEW` and poll the branch or tag normally. Fresh admission still checks
the current Git source and worker policy. The command does not move refs,
copy verdicts, reset a pinned PR base or transfer reader permissions.
Older recoveries without `binding: "fleet_v1"`, changed worker pins,
direct workers and new upstream receipts require an ordinary replacement.

### Check one local Git tag

Use `--tag` in place of the branch argument. Provide the full tag ref
and an independently reviewed definition commit. For example, from the
application root:

```sh
reviewed=$(git rev-parse --verify 'main^{commit}')
danube activate tagged "$reviewed" --tag refs/tags/v1.0 --pipeline package \
  --fixed tools/pack.sh --input src/message.txt --input tests/expected.txt --plan
# Review after.tag and the definition, then substitute after.activation below.
danube activate tagged "$reviewed" --tag refs/tags/v1.0 --pipeline package \
  --fixed tools/pack.sh --input src/message.txt --input tests/expected.txt --expect DIGEST
danube poll tagged --plan
danube poll tagged
danube supervise --once
```

`after.tag` records `reference`, `object` (the ID stored in the ref) and
`commit` (the resolved commit ID). A lightweight tag points directly to
the commit. Changing an annotation can change `object` while preserving
`commit`. Installation requires the reviewed digest. The controller checks
the exact ref before and after reading the inputs and independently resolves
the object to the approved commit. Symbolic refs and tags that resolve to
trees or blobs are refused. `checkout.tag` and activation history retain
the binding after checkout deletion.

Each activation admits one original check. To check a moved tag, review
`danube replace tagged OLD_ACTIVATION ... --plan` with the full definition,
tag and grants and apply with `--expect`. Recreating the identical ref and
object cannot be distinguished by polling. Once admitted, the same binding
returns the original receipt; use a replacement for a new decision.

This opt-in path is for cooperative checks and supports separate
`--definitions` and queue timeouts. Delivery events, schedules, branch
supersession and registered imports are excluded.
It does not verify a tag signature or grant release rights. The local Git
v1 provenance and registered sharing paths exclude tag producers.

### Check a remote branch or tag with Git

Use `--git-url` for an HTTPS Git repository, including one hosted on
GitHub. Access is anonymous unless you explicitly configure
[private reads](#read-a-private-git-repository). Danube uses Git's fetch
and reference advertisement protocols without a hosting API or webhook.
Use `--github` separately when you require a GitHub repository ID, PR
metadata, merge groups or GitHub App access.

Start in a dedicated, trusted `git init` repository with the same object
format as the remote (`sha1` or `sha256`). Keep executable definitions in
a separate reviewed repository. For example, with a validator that reads
`version` as data:

```sh
danube activate verify VALIDATOR_COMMIT main --definitions /work/validators \
  --git-url https://git.example.test/team/project.git --input version --plan
danube activate verify VALIDATOR_COMMIT main --definitions /work/validators \
  --git-url https://git.example.test/team/project.git --input version --expect ACTIVATION
danube poll verify --fetch ACTIVATION
danube supervise --once
danube verdict verify ACTIVATION COMMIT
```

1. Activation works offline. Inspect `remote.url`, `remote.format`, the
   selected branch and all grants in the preview. To check a tag, first
   review it in the local repository and substitute `--tag refs/tags/v1`
   for `main` on both commands. The activation pins the direct tag object
   and its peeled commit. A changed annotation needs a fresh review.
2. `--fetch` transfers the reviewed ref into a disposable bare repository
   at depth one, then imports it into `refs/danube/git/ACTIVATION`. It
   leaves the working tree, branches, tags and `FETCH_HEAD` alone.
   `--expect COMMIT` after the activation checks the fetched commit before
   submission. The private ref may already have moved on a mismatch.
3. `poll verify --plan` inspects the mirror offline. Plain `poll verify`
   uses the existing private ref. Before a fresh admission the controller
   checks the selected blobs, independently runs `git ls-remote` against
   the approved URL and checks the local ref again. The advertised name
   and direct object must both match. A previous receipt can be recovered
   without contacting the remote. Execution uses the retained snapshot.
4. Repeat `poll verify --fetch ACTIVATION` to pick up new commits. For this
   transport, `deliver` fetches before routing a new branch event, and
   `tick` fetches when a due occurrence needs source. No transfer occurs
   for a recovered delivery, a missed tick or an overlapping occurrence.
   `--merge-group` is unavailable for this transport.
   A new URL requires `replace` with preview and confirmation. A registration
   cannot drop its remote check or switch between `--github` and `--git-url`.

The URL must have a lowercase DNS name, an optional nondefault port and
a simple repository path. Credentials in the URL, redirects, escapes, query strings
and fragments are refused. Networked Git runs in Bubblewrap without the
mirror's configuration or user credentials. The host controls DNS, the
CA bundle and the destination repository. Review the endpoint carefully:
the URL identifies a location and cannot detect a change of ownership
at the same address. Polling can miss intermediate changes. The fetch
has a 30-second timeout and no disk quota. Confirmation can block the
development controller for up to six seconds. Keep cooperative jobs
limited to trusted inputs.

#### Read a private Git repository

For development with a trusted Git smart HTTP server, add `--git-basic`
after `--git-url`. Supply the server's TLS public key pin from a trusted
source. Given a certificate supplied independently by the server operator,
calculate the base64 part with:

```sh
openssl x509 -in server.pem -pubkey -noout |
  openssl pkey -pubin -outform DER |
  openssl dgst -sha256 -binary | openssl base64 -A
```

In the dedicated mirror, review `remote.url`, `remote.basic_pin`, the
branch, definition and file grants before confirming `after.activation`:

```sh
danube activate verify VALIDATOR_COMMIT main --definitions /work/validators \
  --git-url https://git.example.test/team/project.git --git-basic sha256//BASE64 \
  --input version --plan
danube activate verify VALIDATOR_COMMIT main --definitions /work/validators \
  --git-url https://git.example.test/team/project.git --git-basic sha256//BASE64 \
  --input version --expect ACTIVATION
```

Neither operation contacts the remote. Generate a dedicated wrapping key
once per installation, outside controller state, repositories and backups.
Use a private directory on a trusted host. With the destination absent:

```sh
export DANUBE_GIT_WRAP_KEY=/private/git-wrap
export DANUBE_GIT_HISTORY=/private/git-history
mkdir -m 0700 "$DANUBE_GIT_HISTORY"
(umask 077; set -C; openssl rand -hex 32 | tr -d '\n' > "$DANUBE_GIT_WRAP_KEY")
```

Set both absolute paths on the controller, polling CLI and any
watcher or schedule service, then restart those services. Use a dedicated
history directory with a stable canonical path, separate from state,
repositories, key and credential inputs. Preserve it independently of
state backups and across wrapping-key changes. Only the operator CLI
needs write access. The wrapping key file must
contain exactly 64 lowercase hex characters with no newline. Do not copy
the key to workers. Pipe a single JSON object from a trusted credential
source, or prepare `/private/read.json` outside controller state, preferably
in private temporary memory. Use canonical paths, single-link regular files
and mode 0400 or 0600 for key and input files. The JSON must fit in 4,096
bytes. Substitute the full confirmed activation:

```json
{
  "activation": "ACTIVATION",
  "url": "https://git.example.test/team/project.git",
  "username": "ci",
  "token": "REPOSITORY_READ_TOKEN",
  "expires": 0
}
```

Replace `0` with an expiry in Unix seconds, strictly in the future and
at most 24 hours away. Use a short-lived token issued for read access to
this repository alone. The server enforces its scope. Username (1–128
bytes, excluding `:`) and token (16–2,048 bytes) must be printable ASCII
without whitespace. Keep the token out of Git, pipelines, shell arguments
and environment variables. Protect the state directory and its parents.

Run `danube git-credential verify ACTIVATION --install -` on the receiving
end of a pipe. The producer must close the pipe after one complete document.
Terminal input and file redirection are refused. For an existing private
file, use `danube git-credential verify ACTIVATION --install /private/read.json`
and remove the plaintext input after import.

Save the returned `revision` for rotation or withdrawal.
The CLI encrypts the credential with a fresh data key and wraps that key
using libsodium XChaCha20-Poly1305. The encrypted record lives at
`$DANUBE_STATE/git-read-ACTIVATION.sealed`. The separate `.current` file
selects its exact SHA-256 revision. A repeated install cannot overwrite it.
The [external history](gittransport/history.blood) at
`$DANUBE_GIT_HISTORY/git-read-ACTIVATION.json` must independently select
that same revision. The sealed credential authenticates the history path.
Each history entry also binds the directory digest, so a misplaced copy
cannot confirm a witness or record a withdrawal for the original.

`danube git-credential verify ACTIVATION --status` reports the local
`status` (`missing`, `inactive`, `unavailable`, `expired` or `ready`).
Check this field in automation; exit 0 means the inspection succeeded.
It returns the revision when present, even after losing the wrapping key,
and `expires` when it can authenticate an active binding. It never prints
the username or token. `ready` checks local configuration and time only.
Run `danube poll verify --tip ACTIVATION` to test the read. A missing
verdict returns 3. Use `--fetch` or `--track` to admit work. Both the
CLI and controller require the credential for their independent network
reads. Git checks the CA, hostname and pinned key. The URL-specific
Basic header enters the sandbox through a temporary config on stdin.
Anonymous registrations ignore these files.

Rotate with a new file or pipe and the last confirmed revision. To withdraw
access use the current revision, including after expiry or key loss:

```sh
danube git-credential verify ACTIVATION --install /private/next.json --replace REVISION
danube git-credential verify ACTIVATION --remove NEW_REVISION
```

Both Git clients check the selected revision, external history, decryption
key and expiry before and after each network operation. Changes commit the
history first, then the local selection, then the encrypted file. Restoring
both local files together cannot reactivate a superseded credential while
the current history is intact. Revoke at the Git server too: an in-flight
request may have sent its header.

```sh
danube git-credential verify ACTIVATION --history
danube git-credential verify ACTIVATION --history --expect HEAD
```

Keep the returned `head` independently after every change. `--expect`
verifies that digest at the end of the history or at an earlier entry.
Check the later entries as well. Each records `install`, `rewrap` or
`remove`, the affected revision, Unix time in seconds and the previous
head. These commands need no wrapping key. The chain detects damage;
an administrator who can replace history and state together can still
roll them back. Verify the last trusted head before restarting after
suspected loss. The check is manual. History holds 4,096 changes per
activation, reserving the last for removal. Review a new activation
before reaching the limit.

An interrupted update can leave reads disabled. Check `--status` and
`--history`. If the last action was `install` or `rewrap`, use **that
entry's revision** for `--install ... --replace REVISION` with a fresh
token or `--remove REVISION`, even if the local encrypted file is older
or missing. After `remove`, clear any remaining local file with `--remove`
and its local revision. If history is damaged, stop polling, revoke at
the provider and recover the verified history or approve a new activation.

**Upgrade:** stop polling and upgrade the controller and clients together.
Earlier sealed records without the history binding cannot be read or
rewrapped. Set both paths and use `--install ... --replace REVISION`
with the old local revision and a newly issued token. Revoke the old token.

For routine wrapping-key rotation, stop private polling, generate a
different private key at a new path and keep `DANUBE_GIT_WRAP_KEY` set to
the current path. Repeat this command for each active binding:

```sh
danube git-credential verify ACTIVATION --rewrap REVISION --to /private/next-key
```

Save each new revision. Rewrapping preserves the encrypted value and
original expiry. Switch all clients and the controller to the new key
path, restart and verify `--status` and `poll ... --tip` before resuming.
Remove or replace expired and inactive credentials. If a key might have
leaked, revoke the tokens at the Git server and import fresh ones under
a new key. Rewrapping cannot protect a copy made with the old key.

A new TLS server key
requires a reviewed replacement and a new credential file. A replacement
cannot remove authentication. Backups exclude these files. After restore,
approve a fresh activation and supply new credentials before polling.
Retained source and artifacts can contain private code; protect backups
accordingly. Keep the controller and operator hosts trusted.
Use a reviewed Git and libcurl build supporting `http.pinnedPubkey`
(tested with Git 2.56.1). Hosted secret custody remains open.

#### Inspect or watch the remote Git tip

```sh
danube poll verify --tip ACTIVATION
danube poll verify --watch ACTIVATION --interval 60
```

`--tip` reads the approved ref advertisement and looks up the original
check without fetching objects or starting work. It works outside the
mirror. For a tag the advertised object must still equal the reviewed
one. The result includes `observed_at`, `coverage.verdict` and
`coverage.archived`. Exit status is 0 for success, 1 for failure or
cancellation, 3 for missing, pending or archived, and 2 when the
observation cannot be verified. An intervening pause and resume
invalidates the observation. The ref can move again after the read.

`--watch` runs in the registered mirror for a branch. It checks at
startup and then waits 60 seconds between observations (configurable
from 5 to 3600). A missing verdict triggers a fetch pinned to the
observed commit, followed by the controller's independent check.
It prints the poll receipt. Existing verdicts, including archived
checks, skip the transfer and produce no output. Use a replacement
activation when a restored check needs fresh validation. A changed
ref during transfer, pause, replacement or failed read stops the
watcher. A restart observes the current ref again. The watcher releases
maintenance and registration locks between observations.

For the [user service](units/danube-git@.service), in the registered
mirror, substitute the reviewed digest for `ACTIVATION`:

```sh
mkdir -p "$HOME/.local/share/danube/git" "$HOME/.config/danube"
ln -sT "$PWD" "$HOME/.local/share/danube/git/verify"
(umask 077; set -C; printf '%s\n' 'DANUBE_GIT_ACTIVATION=ACTIVATION' \
  > "$HOME/.config/danube/git-verify.env")
systemctl --user link "$DANUBE_BACKEND/units/danube-git@.service"
systemctl --user start danube-git@verify.service
```

The unit retries after 60 seconds. Run the worker supervisor separately.
Stop the unit before pausing or replacing the activation and update the
pin explicitly after replacement. No tag watcher is provided.

#### Track observed branch changes

To check the current head **without starting work**, use `danube poll
verify --tip ACTIVATION` for a connected local branch or reviewed
`--git-url` branch. For GitHub use `danube pushes verify ACTIVATION --tip`.
The [coverage response](#receive-signed-github-pushes) reports the original
verdict. `coverage.tracked` appears only if the most recent tracked
observation matches the commit, activation, recovery generation and
current period since resumption. A check can succeed without a matching
observation, for example after an ordinary poll. A read does not advance
the tracker.

Run the connected lookup from the registered repository root. It checks
the direct branch and entry history, even while another branch is checked
out. An interrupted entry stops the lookup with exit 2 and leaves the
registration unchanged. Inspect `registration verify --entry` for details.

To start tracking a connected local branch, a reviewed `--git-url`
branch, a GitHub branch or a pinned same-repository GitHub PR, run from
the registered checkout or mirror:

```sh
danube poll verify --track ACTIVATION
danube registration verify --tips ACTIVATION
danube delivery verify DELIVERY_ID --explain
danube poll verify --track ACTIVATION --interval 60
```

`--track` **can start work** and can [suspend an interrupted connected
entry](#inspect-a-connected-entry). The first call observes the current tip
and requests the ordinary validation. Adding `--interval` repeats the
operation every 5–3600 seconds until interrupted or refused. Each pass
prints its receipt. A repeated tip within the same active period returns
the prior receipt and skips the transfer. After a pause and resume the
next observation starts a new period. Run the supervisor separately.

For A → B → A, the history contains three decisions. With ordinary tracking
the first and third link to the same original validation. A connected
[input filter](#track-changes-to-branch-inputs) can record a decision
without a run. `event.tip.sequence` orders the
observations within this activation, `previous` is the prior observed
commit (empty for the first), and `decided` is the controller's decision
time. This history cannot establish intervening pushes, deletions or
who moved the branch. A failed read or a change during capture leaves
the cursor in place. If two observers disagree, inspect the history
and observe again. A new decision consumes one delivery history entry.

`registration NAME --tips ACTIVATION [BEFORE]` returns up to eight
receipts, newest first. Pass the returned `before` value for the next
page until it is null. The operator equivalent is `POST /dev/tips`
with JSON `{"registration":"verify","activation":"DIGEST"}` and optional
numeric `before`. Reads work after replacement and checkout removal.
Use `event.id.delivery` with `--explain` to verify the historical run
and check whether it is archived. After restore approve a new connected
activation before tracking again. An archived run cannot supply a new
decision.

For GitHub, each observation reads the provider head. A new decision
requires the fetched ref and an independent controller API read to agree
with it. App mode uses separate short-lived credentials for these three
steps. An unchanged head needs only the initial API read. Tracking a PR
also checks that it is open and still has the reviewed base, target and
repository identities. Review a changed base with `refresh-base`. Tags
and merge queues are excluded.

`event.tip.intake` is the last signed webhook ID received for this
activation in this recovery generation when the controller committed
the observation. It is `""` if none had arrived. `delivery --explain`
returns `github_match`, the latest such ID for the observed SHA through
that point, or `""` if no matching delivery was known. This records a
gap in local intake. It cannot establish that GitHub sent an event,
or that a matching delivery caused the run. A delayed webhook is still
routed separately and can share the original validation.

For GitHub, `coverage.latest` can include a webhook that arrived after
the tracked decision. To watch the signed event queue
and track heads in one process, use `pushes NAME ACTIVATION --watch --track`.
Running two watchers on one mirror can cause fetch lock contention.

#### Run the branch and schedule watchers as services

The [tracker](units/danube-track@.service) checks the tip every 60 seconds.
The [schedule watcher](units/danube-schedule@.service) checks immediately
and at UTC minute boundaries. Each starts work independently. For a daily
connected registration named `verify`, run from the registered Git root
with the [controller and supervisor](#optional-systemd-user-services)
configured. Substitute the reviewed activation digest for `ACTIVATION` in
each file. Reuse an existing checkout link only after verifying its target.

```sh
mkdir -p "$HOME/.local/share/danube/git" "$HOME/.config/danube"
ln -sT "$PWD" "$HOME/.local/share/danube/git/verify"
(umask 077; set -C; printf '%s\n' 'DANUBE_TRACK_ACTIVATION=ACTIVATION' \
  > "$HOME/.config/danube/track-verify.env")
(umask 077; set -C; printf '%s\n' 'DANUBE_SCHEDULE_ACTIVATION=ACTIVATION' \
  > "$HOME/.config/danube/schedule-verify.env")
systemctl --user link "$DANUBE_BACKEND"/units/danube-{track,schedule}@.service
systemctl --user start danube-{track,schedule}@verify.service
```

Omit the schedule unit for a branch without a schedule. Choose one Git
watcher per registration (`track` or `git`). These units discard standard
output; inspect `registration verify --tips ACTIVATION` and `occurrences
verify` for decisions. Check stderr with `journalctl --user -u
danube-track@verify -u danube-schedule@verify`. Failed commands restart
after 60 seconds, including while paused or pinned to a stale activation.
Stop the units before maintenance, pause or replacement. Review and update
each pin before restarting.

For a signed trial replacement you can preconfigure a tracker for one
change. Put both exact digests in `DANUBE_TRACK_ACTIVATION=PRIOR:NEXT`,
where `NEXT` is `after.activation` from the signed preview. The equivalent
CLI is `danube poll verify --track PRIOR:NEXT --interval 60`. The tracker
continues checking the published predecessor until the registration
pointer changes. It accepts `NEXT` only as a direct replacement signed by
the predecessor's pinned reviewer. It never publishes an approval. A third
activation, removed key or invalid signature stops observation. Once the
replacement is confirmed, pin `NEXT` alone. Each activation has its own
tip sequence and required validation, even for the same commit.

### Check a public GitHub tag

Use an operator-controlled SHA-1 mirror and a separate reviewed validator
repository. In the mirror, first fetch the exact tag for local review.
For example, with the [data-only validator](checks/github.mjs):

```sh
git fetch --depth=1 --no-tags https://github.com/anomalyco/casket.git \
  refs/tags/v0.1.0:refs/tags/v0.1.0
danube activate tagged "$reviewed" --tag refs/tags/v0.1.0 \
  --definitions /absolute/validators --input workspace.blood \
  --github 1497017216 anomalyco/casket --plan
# Review after.tag, after.github and the validator, then use after.activation.
danube activate tagged "$reviewed" --tag refs/tags/v0.1.0 \
  --definitions /absolute/validators --input workspace.blood \
  --github 1497017216 anomalyco/casket --expect DIGEST
danube poll tagged --fetch DIGEST
danube supervise --once
```

Activation reads the local tag. `poll --fetch` fetches the remote tag
into `refs/danube/github/DIGEST` without updating the local tag. As
with PRs, use a dedicated mirror because shallow history can change.
Plain `poll` uses that private ref. On fresh admission the controller
compares the direct object and its type against GitHub's HTTPS API,
checks the canonical owner and name and verifies the peeled commit and
inputs in Git. A moved tag requires a new review. A prior receipt can
still be recovered without a live API response.

Use `DANUBE_PUBLIC_TAG=1 node checks/github.mjs` for a live public read.

### Check a tag through a GitHub App

Start with the exact tag in a trusted review mirror. Use the same
`--tag` and `--definitions` arguments as above and add `--github-app
APP_ID INSTALLATION_ID` after `--github ID OWNER/REPO` on both activation
commands. Install the [source key](#check-a-branch-through-a-github-app)
for the approved activation. `poll --fetch` uses Contents read and
preserves the direct object through both steps of the isolated transfer.
The controller obtains its own scoped token to check the tag on GitHub.
Each step requires confirmed revocation. Keep private repository data,
including the mirror, job inputs and backups, on a trusted host.

Both GitHub tag modes require explicit polling to run a check. Inspect
the result with `danube verdict NAME ACTIVATION PEELED_COMMIT`. The
`github-check` publisher excludes tags. A tag check establishes neither
a signing identity nor a new release decision.
The [App exercise](checks/github-tags.mjs) uses a simulated provider.

#### Inspect changes to a GitHub tag

Configure [signed pushes](#receive-signed-github-pushes) for the approved
activation. Use `danube pushes NAME ACTIVATION --history` to see creations,
updates and deletions of that exact tag, newest receipt first. The history
also records changes away from the reviewed object. It never routes these
events, changes the pin, or starts a check. Use a replacement activation
to review another object.

Run `danube pushes NAME ACTIVATION --tip` to verify GitHub still reports
the reviewed direct object and type, without fetching or opening the
mirror. On success, `coverage.tag.approved` includes the commit resolved
at review. `coverage.verdict` is the original check of that commit.
`coverage.tag.latest` shows the newest notice for the ref since restore,
even when it reports a deletion or a different object. It can disagree
with the current ref. `coverage.latest` and `coverage.report` stay null.
A missing or changed tag, provider error or unconfirmed token revocation
exits 2. Use `--history` to inspect received events independently.

`push.tag` gives the full `reference` and `action` (`created`, `updated`
or `deleted`). `push.before` and `push.event.subject` preserve the provider's
reported before and after IDs. The absent side of a creation or deletion
has forty zeroes. Compare these observations with `outcome.approved`,
which gives the direct object and peeled commit from activation. A webhook
does not identify the type of the reported object or prove the current
ref. Only the independent Git and API checks can confirm a fresh admission.

Deletion followed by identical recreation can appear as separate events
when both arrive. Delivery order can differ from provider order, and a
missing event leaves a gap. A previously checked object keeps its original
receipt. GitHub App operators can also use `--app-deliveries` and
`--delivery-scan` to compare GUIDs with local intake.

#### Review another creation of the same GitHub tag

Use the latest `push.event.id.delivery` from `--history` (including
`github-`) to request a separate validation of the same direct object:

```sh
danube replace NAME PRIOR --from-tag-creation DELIVERY --plan
danube replace NAME PRIOR --from-tag-creation DELIVERY --expect NEXT
# Install the new activation's read key for an App, then:
danube poll NAME --fetch NEXT --expect PEELED_COMMIT
```

Run both review commands from the original mirror. Each checks that the
latest receipt in the current recovery generation describes an unforced
creation of the approved ref and direct object. Each confirms the object
and type with GitHub using the **prior** activation. The registration lock
excludes new intake during the final receipt and pause-period checks.
`after.from_tag_creation` contains the delivery ID and a digest over the
complete canonical observation. The activation digest binds both. A
changed object, including a different annotation of the same commit,
requires a full `replace` with `--tag`.

The successor retains the validator, worker and GitHub binding. It starts
with a missing verdict. Install its webhook secret and App key separately;
the old endpoint stops accepting events. Admission still needs the exact
object in the new mirror ref and independent GitHub confirmation. A new
notice on the successor or a restore before the first admission requires
another review. A committed poll retains its original receipt. Recover
a lost replacement reply with `registration NAME --diff NEXT`. A webhook
can arrive late or be missed entirely. This review establishes which
receipt prompted validation; it cannot prove continuous ref history,
identify a tag signer or authorize a release.

### Manage validation from another repository

Use `--definitions /absolute/repository` on `activate` or `replace` from
the application repository root. The full commit argument now identifies
the validator in that separate repository. The branch still belongs to
the local application. For example, with a validator that reads `version`
using its own `tools/read.sh`:

```sh
danube activate version-check VALIDATOR_COMMIT main --definitions /work/validators \
  --pipeline shared --library version --fixed tools/read.sh --input version --plan
danube activate version-check VALIDATOR_COMMIT main --definitions /work/validators \
  --pipeline shared --library version --fixed tools/read.sh --input version --expect AFTER_ACTIVATION
danube poll version-check
```

The pipeline, local helpers, shared-library pin files, `--fixed` and
`--fixed-tree` bytes come from the validator commit. `--input` and
`--tree` data comes from the
application, captured at poll or delivery. Those paths can be absent in
the validator repository. A missing application file stops admission.
The application needs no `danube/` directory. The private activation
pins the provider by a digest of its resolved Git directory. Moving the
provider or substituting a clone changes the preview digest. This pin
identifies an operator-selected location, with no source-host attestation.
Both repositories may use different Git object formats.

The [managed registration test](checks/managed.mjs) checks discovery,
provider substitution, conflicting scripts and helpers, a SHA-256 validator
with a SHA-1 application, delivery after deleting the validator, execution
after deleting the application, and paused recovery from backup.
The [directory test](checks/registered-trees.mjs) also checks branch
membership changes, fixed script isolation, rejection of substituted
inventories before assignment and individual file digests in provenance.

### Verify a GitHub App installation

The [offline exercise](checks/github-app.mjs) uses a disposable RSA key,
the system OpenSSL signer and simulated GitHub responses in an isolated
network namespace. Run `node checks/github-app.mjs` without credentials.
It checks the signature, expiry, authorization header transport, rejected
permissions, repository scope and revocation.

For an authorized development installation, the following standalone
preflight **requests a real installation token**. Use only a disposable
test App on a trusted host. Keep its private RSA key outside the checkout
and controller state, in a private directory with file mode 0600. It must
be usable by `/usr/bin/openssl` without a passphrase. The App needs
Contents read access. Use numeric IDs and the canonical repository name.

```sh
danube github-app APP_ID INSTALLATION_ID REPOSITORY_ID OWNER/REPO --key /private/key.pem
```

The CLI checks the repository's installation and App IDs, requests
[a token scoped to one repository](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
with read-only contents access, verifies the returned permissions and
visible repository list, then revokes the token. It sends authorization
headers through a private pipe to `/usr/bin/curl`. Success prints only
the binding, visibility, read permission and revocation result. The CLI
does not save a connection or provide a token to the caller. A lost
response or interrupted process can leave a token live until expiry.
Live installation interoperability and production key custody remain
unqualified.

### Check a branch through a GitHub App

The [development exercise](checks/github-private.mjs) uses a simulated
private repository, real Git and disposable credentials. It runs offline.
For a live development experiment, use a dedicated test App with read-only
Contents access to one non-sensitive repository. The CLI and controller
must run under the same trusted operator. Treat the mirror, selected
files, logs, controller state, viewer and backups as private. This
installation does not enforce per-project confidentiality. Use only a
reviewed, data-only validator and cooperative inputs.

From an empty dedicated Git repository, with `DANUBE_STATE` set to the
absolute path of the private controller directory:

```sh
danube activate verify VALIDATOR_COMMIT main --definitions /work/validators \
  --github ID OWNER/REPO --github-app APP_ID INSTALLATION_ID --input version --plan
danube activate verify VALIDATOR_COMMIT main --definitions /work/validators \
  --github ID OWNER/REPO --github-app APP_ID INSTALLATION_ID --input version --expect ACTIVATION
# Substitute the actual activation digest in the filename and commands.
install -m 0600 /private/key.pem "$DANUBE_STATE/github-app-ACTIVATION.pem"
danube poll verify --fetch ACTIVATION
danube supervise --once
danube verdict verify ACTIVATION COMMIT
```

Activation records the App and installation IDs and makes no network
requests. Each fetch obtains a scoped token and sends a URL-specific
authorization header through a pipe to a read-only Git config inside
Bubblewrap. This Git process sees a fresh bare directory, system tools,
DNS configuration and the CA bundle. It performs a shallow HTTPS fetch.
After revocation succeeds, a separate local fetch imports the ref
into the dedicated mirror. Before fresh admission the controller obtains
its own scoped token, checks the current branch via the numeric API and
requires confirmed revocation. An existing receipt can be read without
the key. The App binding supports branches, [pinned tags](#check-a-tag-through-a-github-app),
same-repository PR heads and signed merge groups. An existing registration cannot switch from
App access to anonymous reads.

The private key file stays out of backup and restore. Reinstall it for
the exact activation after recovery. Keep the webhook secret separate.
An interrupted fetch can leave a private bare directory under
`locks/fetch-UUID` and a token active until expiry. Limit disk usage
externally. Multiple synchronous API calls can block the development
controller for tens of seconds. Keep this experiment separate from
workers requiring short lease renewals. No hosted protection is claimed.

### Report a GitHub App check

Reporting is **off by default**. The [offline exercise](checks/github-private.mjs)
uses a disposable App key and simulated [Checks API](https://docs.github.com/en/rest/checks/runs)
responses. A real `--publish` or `--watch` **can write checks on GitHub**.
Only enable this for an authorized development repository, with a dedicated
App installed on that repository alone. Do not rely on these checks for
merge enforcement. The local worker is cooperative.

The same App needs Contents read and Checks write. For a PR head it
also needs Pull requests read. Install a dedicated
private key of that App at `$DANUBE_STATE/github-check-ACTIVATION.pem`
(regular file, mode 0600). This path opts the activation into reporting
by any trusted operator of the installation. Separate filenames keep
the feature opt-in; every private key of the App carries its full authority.
Both key files stay out of Danube backups.

```sh
danube github-check verify ACTIVATION COMMIT              # inspect locally
danube github-check verify ACTIVATION COMMIT --publish    # request delivery
danube github-check verify ACTIVATION COMMIT --reconcile  # resolve an unknown outcome
```

The command reports the **original terminal branch, PR or group verdict** for an
active App registration without imported artifacts. It excludes schedules,
linked reruns and runs inherited from a backup. The controller determines
the verdict and destination. The request to GitHub contains the check name
`Danube CI - main` or `Danube CI - PR #42` (with the pipeline name
inserted when it differs from the repository name), commit, opaque
activation-bound correlation digest, completed status
and `success`, `failure` or `cancelled`. It includes no logs or checkout
paths. The CLI exit code describes delivery: 0 confirmed (including a
failed build), 3 unconfirmed, 2 invalid or unavailable. Read
`receipt.verdict.state` for the validation outcome.

| `receipt.phase` | Meaning |
| --- | --- |
| `unsent` | No reporting request recorded. |
| `pending` | Intent saved. A subsequent publish can retry preflight. |
| `unknown` | A create may have reached GitHub. Both publish and reconcile now use read-only check access. |
| `confirmed` | The controller recorded the verified GitHub check ID. Further calls return the receipt locally. |

Before creating a check, Danube verifies installation, exact permissions,
repository, absence of an existing check for that App and context, current
branch tip or exact PR or queue head and base, and the original verdict. It
commits `unknown` before the POST.
The branch can move after observation; the create always names the tested
SHA. Recovery requires one completed check with the expected App, canonical
URL, SHA, name, correlation digest and conclusion. Existing confirmed checks
are not renamed. Recovery can still inspect an old `Danube-ACTIVATION` name.
An existing check on the same SHA with a matching display name blocks a
second creation, even across activations. An empty listing after a
possible write never authorizes another POST. This can leave a receipt
unknown indefinitely, including a crash immediately before sending.
GitHub limits listings to the latest 1,000 check suites per ref. A confirmed
receipt describes the original observation; subsequent external edits are
not tracked.

For continuous reporting, run `danube github-check verify ACTIVATION --watch`
in the registered mirror alongside the push watcher and supervisor.
The [optional systemd unit](units/danube-github-check@.service) uses the
[same mirror and environment file](#receive-signed-github-pushes) as the
push watcher. Link and start it separately. For branches and PRs the reporter
checks the most recently fetched tip every five seconds, skipping unfinished
work. An unconfirmed current check stops the watcher. The unit retries
after 60 seconds.

The same watcher also looks for older `unknown` receipts for this activation,
even when the local ref has disappeared. It scans at most 32 reporting
intents per turn, saves its place before contacting GitHub and wraps at the
end. It tries one older check at startup and waits at least 60 seconds after
each such request before trying another. An ambiguous listing leaves the
receipt `unknown` and the watcher continues. This path only requests read
access to checks. It cannot start a send for an older `pending` or `unsent`
verdict, or reconcile receipts from before a restore. Use `--reconcile` to
inspect a specific unknown outcome immediately.

The loopback operator endpoints are `POST /dev/github-check`,
`POST /dev/github-check/unknown` and `POST /dev/github-check/groups`;
local viewers have no access. Each installation can retain up to 4,096
reporting intents. Synchronous reporting can occupy the development controller for
up to the client's 90-second deadline.

### Check a public GitHub branch

Use a **dedicated, trusted Git repository** as the local object store.
Run `git init` in an empty directory; no checkout or configured remote
is required. Keep all executable code in a separate reviewed validator
repository. For example, [this exercise](checks/github.mjs) reads
`workspace.blood` as text and checks the declaration with `grep`.
It never invokes the upstream build.

```sh
danube activate public VALIDATOR_COMMIT dev --definitions /work/validators \
  --github 1497017216 anomalyco/casket --input workspace.blood --plan
danube activate public VALIDATOR_COMMIT dev --definitions /work/validators \
  --github 1497017216 anomalyco/casket --input workspace.blood --expect ACTIVATION
danube poll public --fetch ACTIVATION
danube supervise --once
danube verdict public ACTIVATION COMMIT
```

Obtain `id` and `full_name` from the repository's GitHub API record.
The activation pins both. `--fetch` requires the current activation and
uses Git over HTTPS to update `refs/danube/github/ACTIVATION`. It leaves
the working tree, branch and `FETCH_HEAD` alone. The local Git config
and object store are trusted. Use small projects: a fetch can download
the branch history and has a 30-second timeout but no disk quota.
`poll --plan` inspects the last fetched local ref only. Repeat `poll
public --fetch ACTIVATION` to pick up a newer tip. Polling can miss
intermediate pushes. Other admission paths require an up-to-date ref.

Before fresh admission the controller checks the local commit and
selected blobs, requests the exact branch by numeric repository ID from
`api.github.com` via `/usr/bin/curl`, checks the canonical name and
commit, then rereads the local ref. A disagreement, redirect, API quota
error or unavailable response blocks admission. A new tip after this
observation is possible. Existing receipts and results stay attached to
the original commit. A [signed-in reader](#give-a-person-access-to-check-results)
can follow the result without the checkout.

This path uses public reads without credentials. The numeric GitHub REST
route is a development dependency. It can block the development HTTP
reactor for several seconds.
Anonymous activations keep their results in Danube.
If GitHub returns 429 or a 403 with no remaining requests or a positive
`Retry-After`, the controller records a retry time in
`locks/github-public-limit`. Public GitHub registrations share it across
restarts. The controller uses the later of a valid reset time for an
exhausted quota and a delay in seconds, up to 24 hours. Without a usable
value it waits one minute. It adds one second for rounding. CLI observations
honor this file and can report their own limit without writing it.
During the wait, `--fetch` stops before transfer. Plain `poll` can still
recover an existing receipt. Pending pushes remain queued. This file is
excluded from backups. GitHub App requests have separate credentials and
do not use this limit.

Only use trusted data with cooperative workers. To exercise public
network reads explicitly, run `DANUBE_PUBLIC_GITHUB=1 node checks/github.mjs`.

### Check a public GitHub pull request

For one open pull request from the same repository, add `--pull-request
NUMBER BASE_SHA` after `--github`. The branch argument names the target
branch. Use its `base.ref` and `base.sha` from GitHub's PR record.
Use a dedicated empty Git repository for the mirror: the PR fetch uses
`--depth=1` and can change Git's shallow history boundaries.

```sh
danube activate review VALIDATOR_COMMIT main --definitions /work/validators \
  --github ID OWNER/REPO --pull-request NUMBER BASE_SHA --input LICENSE --plan
danube activate review VALIDATOR_COMMIT main --definitions /work/validators \
  --github ID OWNER/REPO --pull-request NUMBER BASE_SHA --input LICENSE --expect ACTIVATION
danube poll review --fetch ACTIVATION
danube supervise --once
danube verdict review ACTIVATION HEAD_SHA
```

Git fetches `refs/pull/NUMBER/head`. Before a new admission the controller
checks the exact head, open state, number, both repository IDs and names,
target branch and pinned base through GitHub's API. The PR response is
limited to 256 KiB. Changing the base requires a [reviewed replacement](#refresh-a-github-base).
The check evaluates the head alone. It says nothing about a test merge.
The activation distinguishes the PR verdict from a branch verdict even
at the same SHA. Prior receipts stay historical when the PR changes.

For a private repository, add `--github-app APP_ID INSTALLATION_ID` after
`--github ID OWNER/REPO` in both activation commands, then install the
[activation-specific App key](#check-a-branch-through-a-github-app).
Grant the App Contents read and Pull requests read. The isolated Git
fetch requests only Contents read. The controller adds Pull requests
read for the independent API check and repeats it before any
[optional check publication](#report-a-github-app-check).
Closed, retargeted, forked or moved PRs cannot obtain a fresh report
for an old activation and head. Reconciliation reads an already attempted
report by commit even after the PR has changed.

Use reviewed validators that treat selected inputs only as data.
Cooperative workers cannot safely execute unreviewed PR code. Forks,
schedules and registered imports are excluded. PR builds cannot supply
an upstream validator or a Git release component. To exercise public
reads, set `DANUBE_PUBLIC_PULL` to the number of an open same-repository
PR in `anomalyco/opencode` and run `node checks/github.mjs`. The test
reads `LICENSE` and leaves GitHub unchanged.

### Refresh a GitHub base

When the target moves, run these commands from the registration's mirror.
Use the current activation as `OLD` and the preview's `after.activation`
as `NEW`. The same commands work for a PR or merge queue.

```sh
danube refresh-base review OLD --plan
danube refresh-base review OLD --expect NEW
```

Both commands read GitHub. For a PR they verify the same open change,
repository and target branch, then read `base.sha`. For a queue they read
the target branch's commit. Check the proposed change against the intended
target history, especially after a force push. The command checks identity
and exact revisions; it does not require fast-forward ancestry. An unchanged
base, paused registration, stale activation or different proposal stops
the change. A pause and resume or restore also requires a fresh preview.
An App read uses the current activation's source key and must
confirm revocation of its temporary token.

The replacement uses the retained validator, including its inputs, worker,
libraries and evaluator. No recompilation or definition checkout is needed.
Before applying, reconcile outstanding reports under `OLD`. As with
`replace`, the new activation has a different check name and starts without
the previous activation's keys, reader grants, pending events or verdicts.
Configure its keys, routing, required check and watchers separately. Poll
the PR again even if its head is unchanged. For a queue, wait for a fresh
signed group event. Admission verifies the remote revisions again.

### Check a public GitHub merge queue

Pin a target branch and its exact `BASE_SHA` in a separate activation.
Use a dedicated mirror, a separately reviewed validator and data-only
inputs. As for PRs, shallow fetches change the mirror's history boundaries.

```sh
danube activate queue VALIDATOR_COMMIT main --definitions /work/validators \
  --github ID OWNER/REPO --merge-queue BASE_SHA --input version --plan
danube activate queue VALIDATOR_COMMIT main --definitions /work/validators \
  --github ID OWNER/REPO --merge-queue BASE_SHA --input version --expect ACTIVATION
# Configure signed merge_group event forwarding as described below.
danube pushes queue ACTIVATION
danube pushes queue ACTIVATION --next
danube supervise --once
danube verdict queue ACTIVATION HEAD_SHA --merge-group GROUP
```

Only a signed `merge_group` event with action `checks_requested` can
start a new group. `GROUP` is the final segment of
`refs/heads/gh-readonly-queue/main/GROUP`, available in the pending
event's `merge_group` field. The segment must be a Danube token. The
controller checks the signed target ref and base, then independently
reads the target and temporary head through GitHub's API before admission.
The two observations are sequential. A queue rebuild or removal can
race them. A result always applies to one exact group, activation and SHA.

Ordinary GitHub branch activations exclude the temporary namespace.
Queue activations exclude polling, branch supersession, schedules, imports
and release component use. The watcher waits for signed events. It cannot
discover missed groups. It records the next turn before each fetch.
After a failure the watcher exits; restarting it tries the next signed
group, wrapping to the oldest pending group at the end. A failed
observation stays pending. `--next` always selects the oldest pending
delivery, regardless of the watcher's position. [Refresh the base](#refresh-a-github-base)
when the target moves. The [offline exercise](checks/merge-queue.mjs) uses a local
Git origin and simulated API responses. Live GitHub queue interoperability
and merge enforcement remain unverified.

For private groups add `--github-app APP_ID INSTALLATION_ID` after
`--github ID OWNER/REPO` in both activation commands. Install the
[source key](#check-a-branch-through-a-github-app) and an independent
webhook secret. The App needs Contents read. For optional
[reporting](#report-a-github-app-check) install the reporting key and
grant Checks write. Include the group in each exact request:

```sh
danube github-check queue ACTIVATION HEAD_SHA --merge-group GROUP --publish
danube github-check queue ACTIVATION HEAD_SHA --merge-group GROUP --reconcile
```

`danube github-check queue ACTIVATION --watch` selects terminal groups
from signed deliveries in admission order, one per turn. It scans at
most 32 completed runs per turn and skips confirmed reports. The cursor
in `locks/github-report-ACTIVATION` advances before contacting GitHub.
After a failure, restarting the watcher continues past that group and
wraps at the end. Delivery and reporting have independent cursors.
If the temporary ref has disappeared, a fresh create stays pending.
Reconciliation can still verify a previous write by commit. GitHub
identifies checks by App, name and SHA. When two groups in one activation
share a SHA, Danube keeps separate verdicts but allows only one possible
create. The second group cannot inherit the first group's receipt.

### Receive one GitHub App webhook for several validators

The loopback controller accepts `POST /dev/github-app/BINDING` for an
explicit list of 1–16 reviewed GitHub App activations. One signed request
can enqueue several validators. This development route has been exercised
with a simulated sender. Keep the controller private. A trusted forwarder
must expose only the exact configured path, preserve the signed bytes and
headers described [below](#receive-signed-github-pushes), and set the
loopback Host. The browser listener does not forward these requests.

1. Prepare a private UTF-8 JSON file, at most 4 KiB. Replace the example
   values with the numeric App ID and the digests from reviewed activations.
   Sort by registration name in ascending ASCII order with no duplicates.
   Use `""` for `generation` on an original installation and the current
   restore receipt's `generation` after recovery.

   ```json
   {
     "app": 123,
     "generation": "",
     "subscriptions": [
       { "registration": "api", "activation": "API_ACTIVATION" },
       { "registration": "web", "activation": "WEB_ACTIVATION" }
     ]
   }
   ```

2. `BINDING` is the lowercase SHA-256 of the **exact file**, including
   any trailing newline. Install `github-hook-BINDING.json` in the
   controller state directory. Install the independent webhook secret in
   `github-hook-BINDING.key` using the 64-character format below. Both
   must be single-link regular files (mode 0400 or 0600). Keep the App's RSA keys
   separate. Use a fresh secret for every binding. GitHub signs the body;
   the destination URL and delivery headers are outside the signature.
3. Configure the forwarder for this binding. A signed `ping` checks
   matching positive hook IDs, an active hook and coverage of the required
   events (`push`, `pull_request`, `merge_group` or `*`). Every request,
   including a ping, requires the current recovery generation and active,
   current subscriptions for this App. A successful ping returns `204`
   without recording an event. It cannot confirm provider access to each
   repository. For deliveries the signed installation ID, repository ID and owner/name must
   match each selected repository. Each registration retains its own ref,
   PR, queue base or tag checks. An unrelated repository or ref can return
   `204` without creating work.
4. A `202` commits all matches together. Each `push.hook` contains
   `app`, `binding` and the matching `count`. `200` means the complete
   intake was already recorded. Replay and routing check that all matching
   rows occupy consecutive positions in registration order. A stale or paused subscription blocks
   the entire binding with `409`, including its other repositories.
   Reusing a recorded GUID or body for a different subscription set on
   the same App is also a conflict. Each match consumes one of the
   4,096 intake rows. Insufficient space returns `503` without recording
   a subset. Run `pushes NAME ACTIVATION --watch` for each routable
   registration and supervise workers separately. Tag notices remain
   observational. Intake never fetches Git data or starts jobs.
5. To change the list, stop forwarding, drain in-flight requests, remove
   the old secret, review the new file and configure a fresh binding and
   secret. Removing a secret leaves pending events intact. Pause affected
   registrations to stop new routing decisions. Backup excludes both
   files. Restore retains the historical intake and requires new authority.
   Reconcile missed events using [delivery scans](#receive-signed-github-pushes)
   and independent tip observations.

To test the [packaged nginx listener](ingress/github.nginx.conf):

```sh
DANUBE_TEST_NGINX=/usr/bin/nginx node checks/local-release.mjs A02
```

The fixture substitutes two decimal loopback ports and the reviewed
64-character lowercase hex `@BINDING@`. It runs nginx unprivileged
with a private `hooks.localhost` certificate. The listener forwards only
the exact App path and the four required headers, sets the upstream Host,
limits the body to 256 KiB and disables automatic retries. Start the
controller first and stop the listener before releasing the upstream
port. The exercise uses synthetic signed redelivery; it neither installs
a webhook nor requests redelivery from GitHub.

### Receive signed GitHub pushes

The loopback development controller accepts a `push`, `pull_request` or `merge_group` for one
GitHub activation at `POST /dev/github/NAME/ACTIVATION`. Keep the
controller private. Use a trusted local forwarder that delivers only
that path, preserves the exact JSON request bytes and sends a loopback
Host header. Never expose the development API directly. Forward `ping`
and the event matching the activation: `push` for a branch or tag,
`pull_request` for a PR head or `merge_group` for a merge queue. The
[exercise](checks/github.mjs) signs synthetic JSON locally. It needs no
GitHub credentials, installed webhook or external write.

Use an independent high-entropy secret per activation. The literal
secret is **64 lowercase hex characters**. Install it in a single-link regular
`github-ACTIVATION.key` file in the controller state directory, mode
0400 or 0600, with at most one trailing newline. The controller reads the file
for every request. Remove it to stop accepting new pushes. Pause the
registration to stop routing too. These keys are excluded from backups.

Send `Content-Type: application/json`, `X-GitHub-Event` with the selected event or `ping`,
`X-GitHub-Delivery: UUID` (lowercase) and `X-Hub-Signature-256` per
[GitHub's signing contract](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries).
The controller verifies the HMAC before parsing the body. It checks the
active registration, repository ID, exact owner/name and ref, then
commits the delivery ID, body digest, activation, before/after IDs,
creation and force flags, recovery generation and receipt time to SQLite.
It discards the original body. No Git fetch runs in this handler.

For PRs, the same queue records `pull_action` and the head commit.
The push-specific `before`, `created` and `forced` fields stay empty or
false. The action must be `opened`, `reopened`, `synchronize` or
`ready_for_review`. The controller checks the PR identity and pinned
base at intake and independently verifies the current PR before a new
admission. A closure event cannot cancel a run. If a PR closes or changes
base before routing, a pending event can remain blocked. Pause the old
registration and review a replacement when appropriate.

- `202`: recorded. `200`: exact redelivery already recorded.
- `204`: ignored branch deletion, different ref, unrelated PR or action, or a valid repository setup
  ping. A ping checks the signed repository identity, matching hook IDs
  and active subscription to the selected event or all events. It records no delivery,
  changes no configuration and starts no work.
- `409`: conflicting delivery, duplicate body under a changed ID,
  mismatched repository or unavailable activation. The delivery header
  itself is unsigned. It grants no actor identity.
- The development limit is 256 KiB per webhook body and 4,096 recorded events
  per installation, including processed history. Larger bodies and a
  full table are refused. There is no automatic pruning.

In the registered Git repository, using the same controller settings:

```sh
danube pushes public ACTIVATION          # first 16 pending pushes, oldest first
danube pushes public ACTIVATION --after github-UUID   # next page after this delivery
danube pushes public ACTIVATION --delivery github-UUID  # route one pending event by ID
danube pushes public ACTIVATION --next   # fetch and route one, or print an empty queue
danube pushes public ACTIVATION --watch  # continuous alternative to --next
danube pushes public ACTIVATION --watch --track  # include tracked branch or PR observations
danube delivery public github-UUID       # read the committed routing decision
danube pushes public ACTIVATION --history          # newest 16 recorded events
danube pushes public ACTIVATION --history BEFORE   # use the preceding page's before value
danube pushes public ACTIVATION --tip              # compare the current GitHub head with local records
```

Copy the `event.id.delivery` field, including `github-`. An unknown or
out-of-scope cursor returns an empty page. A processed event still works
as a cursor. Explicit selection requires a pending event for the current
activation and recovery generation. The same Git fetch and independent
API checks apply. No other event is acknowledged or removed.

`--history` is an operator read (`POST /dev/push-history` or the private
controller channel). It works without a checkout, fetch or provider key,
including on paused and replaced activations. It rejects a cursor outside
the requested registration and activation. Each item contains the normalized
`push` and an `outcome`:

1. `matched`: the event identifies a run. Compare `outcome.observed` with
   `push.event.subject`. If they differ, an earlier check already covered
   that revision when the event was routed. Multiple events can match one run.
2. `moved`: the provider had advanced to `outcome.observed` and no matching
   run existed at that decision. A later check leaves the decision intact.
3. `pending`, `paused`, `replaced` or `restored`: no routing receipt.
   The last three explain why the event is outside the live queue. A restore
   fences old events permanently, including after a registration resumes.
4. `tag_observed`: a [tag change](#inspect-changes-to-a-github-tag)
   recorded for inspection only. `approved` identifies the original pin.

History covers accepted webhook bodies only. Setup pings, ignored events,
failed authentication and provider deliveries that never arrived are absent.
The history response contains no raw payload, credential or signature.

`--tip` works without a checkout for a current branch, open same-repository
PR or [reviewed tag](#inspect-changes-to-a-github-tag). The CLI reads GitHub with the activation's source credentials, checks
the pinned repository and PR base, and records the local observation time
in `observed_at`. Pause, resume or replacement during that read invalidates
the observation. For merge queues, use the signed group and its exact verdict.
The operator endpoint `POST /dev/check-coverage` compares **local** evidence
for a supplied `{registration,activation,commit}`. Only the CLI reads the
provider. Neither operation changes a mirror, admits work or publishes a check.

1. `coverage.verdict` is the original validation for this activation and SHA.
   Exit status follows the verdict: 0 succeeded, 1 failed or cancelled,
   3 pending or missing, 2 unavailable. `archived: true` always exits 3:
   a pre-restore run cannot establish fresh coverage. Review a replacement
   activation if a new check is needed for the identical SHA.
2. For a branch or PR, `coverage.latest` is the newest recorded webhook in this recovery
   generation for that same subject, with its routing outcome. `null`
   means no such event was found. A poll can still have admitted a check.
3. `coverage.report` shows the local reporting receipt for an eligible
   terminal App check. `unknown` can accompany a successful verdict and
   exit 0. Check `phase` separately before relying on delivery. `null`
    means there is no applicable report. No live check listing is requested.
4. Optional `coverage.tracked` is the [most recent tracked observation](#track-observed-branch-changes)
   when it still matches this head and active period.

The ref can move again after `observed_at`. For a missing check, use
`danube poll public --fetch ACTIVATION --expect HEAD_SHA` in the registered
mirror with `coverage.verdict.subject.commit`. If the fetch finds a
different head, it can still update the private mirror ref, but the
command stops before capturing inputs or submitting work. Omit `--expect`
to check the then-current head. Both forms use the same original check key
and independent controller verification for fresh admissions. Neither
observation establishes which intermediate pushes occurred or who made them.

For an active GitHub App registration, compare [GitHub's delivery listing](https://docs.github.com/en/rest/apps/webhooks#list-deliveries-for-an-app-webhook)
with accepted events. Use this only as an operator authorized to read
delivery metadata **across the entire App**. Supply the private RSA key
explicitly. This command never runs automatically.

```sh
danube pushes private ACTIVATION --app-deliveries --key /private/app.pem
danube pushes private ACTIVATION --app-deliveries --key /private/app.pem --cursor NEXT
```

The CLI checks the App and installation at the registered repository
name, then reads one page of up to 16 attempts across the App. It filters
by installation ID, repository ID, event and supported action before
consulting Danube. `next` is the URL-encoded continuation when GitHub
offers another page. Pass it unchanged, even if `items` is empty.
The CLI uses two GETs, requires curl with `%header{link}` support, and
never requests delivery details, issues an installation token, requests
redelivery or starts work.

1. `attempt` reports the provider attempt ID, delivery GUID with the
   `github-` prefix, time, event, action, redelivery flag and HTTP status.
   The same GUID can appear on multiple attempts.
2. `intake` reports the local subject, receive time and routing outcome
   for that GUID on this activation. `archived` marks pre-restore intake.
   A GUID match cannot identify which attempt supplied the accepted body.
3. `intake: null` warrants investigation. GitHub's summary omits the
   branch, tag, PR number and merge group. The delivery may cover a different
   ref, activation or PR, or an intentionally ignored change. HTTP 2xx
   alone cannot establish admission. Verify the provider record before
   arranging redelivery. For a branch or PR, check `--tip` separately.

The operator `POST /dev/push-history` accepts up to 16 distinct
`deliveries` instead of `before` for this comparison. Only local records
are returned. `--app-deliveries` leaves the listing transient. A successful command
means the page was compared; it cannot establish complete webhook history.

**If GitHub throttles an inspection**, the CLI reports the earliest UTC
retry time and exits with status 2. Both `--app-deliveries` and keyed
`--delivery-scan` commands share one deadline per App in this controller
state, across repositories and installations. The CLI serializes these
two-request inspections. Another active inspection can return a busy
error. After a rate limit, repeat the same command with the same revision
once the deadline passes. A keyless read still works during the wait.

The CLI recognizes HTTP 429 and HTTP 403 with an exhausted quota or a
positive `Retry-After` delay. It takes the later of a valid delay and
the reset time for an exhausted quota, allowing up to 24 hours for either
and falling back to 60 seconds. It includes the final second. The file
`locks/github-delivery-limit-APP_ID` contains only the observation and
retry times in Unix seconds. A malformed record or a clock earlier than
the observation blocks new inspections. Backup excludes this file. This
deadline applies only to delivery inspection. Other App operations and
other Danube installations do not coordinate their provider quotas.

**Resume a delivery scan.** An operator with the same App-wide permission
can save progress across CLI or controller restarts. Start with the first
command. Read the saved page with the second, including after a lost reply.
Use `scan.revision` from the saved page to advance or restart:

```sh
danube pushes private ACTIVATION --delivery-scan --key /private/app.pem
danube pushes private ACTIVATION --delivery-scan
danube pushes private ACTIVATION --delivery-scan --key /private/app.pem --next REVISION
danube pushes private ACTIVATION --delivery-scan --page 1 --expect REVISION
danube pushes private ACTIVATION --delivery-scan --key /private/app.pem --restart REVISION
```

`scan.page` starts at 1. The keyless read defaults to the latest page.
On that page, follow `next` even if `items` is empty. Its absence means
GitHub offered no continuation. Each advance changes `scan.revision`.
Only one process can advance a scan at a time per activation.

To check a late delivery, read the latest scan and use its **current**
revision with `--page NUMBER --expect REVISION`. Choose a number from
`scan.first_page` through `scan.latest_page`. An older installation may
have discarded earlier pages. Danube compares the original attempts with
current local intake, keeping `observed_at` and the provider status codes.
For example, an attempt with HTTP 503 can now have `intake.outcome.kind`
equal to `pending`, then `matched` after routing. Inspect `outcome.run`
on the matched receipt. A GUID shared by several attempts cannot identify
which transport attempt succeeded.

These reads need no App key, make no provider requests and leave the
scan position unchanged. Earlier pages omit `next`. A stale revision
fails before provider access. On an expired cursor or a loop, save any
findings before `--restart`, which replaces the scan starting at page 1.

The private `locks/github-scan-ACTIVATION` file holds filtered attempt
metadata, the latest continuation and hashes of used cursors. It excludes credentials,
webhook bodies and other repositories' records. Each scan is limited to
256 pages and 1 MiB. Pause and resume, replacement or restore require a new scan.
Backup excludes the file. The checksum detects accidental damage; saved
pages supply no authority to run or publish. The listing can change while
paging and cannot prove that all events reached Danube.

Run `danube supervise` separately. The watcher checks the queue every
two seconds. For branches and PRs, after the first successful queue turn
and at five-minute intervals thereafter, it also fetches and polls the
current tip to catch a missed notification. A backlog of displaced events
doesn't delay this poll until the queue drains. Merge queues remain restricted
to signed groups. `--watch --track` uses a tracked observation for the
periodic branch or PR poll. It prints each signed routing receipt and
each periodic observation on separate lines. Each new observation uses
a delivery slot. The default `--watch` keeps the ordinary periodic fetch.
It exits on errors, pause or replacement. Use process supervision with
backoff. A failed fetch or unconfirmed tip leaves the push pending.
Reconciliation can find today's tip but cannot reconstruct intermediate
pushes. If a pushed commit is already displaced, Danube records the
observed tip without starting a replacement under the old event. A
matching check already admitted by a poll or push keeps its original run.
The routing receipt and any admission commit together. After restore,
old pending pushes are fenced even after unpausing. Install a fresh key
and reconcile the tip explicitly.

For the [user systemd installation](units/danube-github@.service), the
instance name selects the registration. Link the operator-controlled
repository root and pin its activation in a private environment file.
For example, from the registered Git repository named `public`:

```sh
mkdir -p "$HOME/.local/share/danube/github"
ln -sT "$PWD" "$HOME/.local/share/danube/github/public"
(umask 077; set -C; printf '%s\n' 'DANUBE_GITHUB_ACTIVATION=ACTIVATION' \
  > "$HOME/.config/danube/github-public.env")
systemctl --user link "$DANUBE_BACKEND/units/danube-github@.service"
systemctl --user start danube-github@public.service
```

Replace `ACTIVATION` with the reviewed digest. The watcher starts the
controller and retries failures after 60 seconds. It discards normal
output; inspect errors with `journalctl --user -u danube-github@public`.
Stop the watcher before pausing or replacing a registration. Update its
pin explicitly after replacement. The queue supervisor runs separately.

### Receive a local Git event

An operator-controlled adapter can supply a stable delivery ID, the
activation it observed and an exact Git commit. From the registered root:

```sh
danube deliver checks push-17 ACTIVATION COMMIT
danube delivery checks push-17
danube delivery checks push-17 --explain
danube deliver checks push-18 ACTIVATION FEATURE_COMMIT --branch feature/new
danube deliver checks group-5 ACTIVATION GROUP_COMMIT --merge-group batch
```

The default subject is the registered branch. `--merge-group batch` uses
the local ref `refs/danube/merge/batch`; the operator supplies that ref.
Delivery IDs and group names use the same token syntax as command keys.
The [controller](controller/deliveries.blood) commits the decision and any
new run in one transaction. `observed` is the ref tip read by the CLI.
If it differs from the event's subject, Danube returns a prior matching
run or records `run: null`, without starting new work. Missing refs, paused
registrations and stale activations refuse new deliveries. The local
operator and adapter are trusted to establish the observation.

For a connected local repository, `--branch BRANCH` identifies the branch
that received the push. Use its short name. The receipt includes
`event.branches.pushed` and `event.branches.subscribed`. A push to the
subscribed branch follows normal routing. For another branch, the CLI
and controller independently require a direct tip at `COMMIT` descended
from the enrolled revision. A stale, symbolic or missing side branch
cannot produce a new filtered receipt. The controller checks the published
validator and stores a decision without compiling the side branch or
attaching a run. Even an existing check for that commit on the subscribed
branch stays separate. This verifies local Git state; it cannot establish
who pushed or when. Omit `--branch` for providers and older registrations.

Repeat the same command after a lost response. The original decision
survives a pause, replacement, moved ref or deleted checkout. Changing
the event under the same registration and delivery ID conflicts, including
adding or removing an explicit branch. Matching deliveries for the same
activation, subject and group share one run; subscribed branch deliveries
also converge with `poll`. Each replacement commit gets its
own check. Use `danube status RUN_ID` to read the outcome for the exact
subject. A completed check makes no assertion about the current ref tip.
The [integration test](checks/deliveries.mjs) exercises an independently
passing preview, a failed activated check and a successful replacement.

Monitor `danube doctor` → `controller.deliveries` and
`controller.occurrences`. Each journal holds 16,384 decisions across
the installation, including decisions without a run. At capacity, a new
decision in that journal fails with HTTP 507 or a history-full CLI error
before admitting any work. Existing receipts and schedule previews remain
readable. These development limits are independent of the database backup
size limit. There is no supported journal compaction yet. Keep the history
intact and take a verified backup before reaching either limit.

`--explain` reads the stored receipt, walks the published activation history
and verifies the original template. It works without a checkout or provider
access. The operator HTTP route is
`GET /dev/deliveries/{registration}/{delivery}/explain`.

| `reason` | What the original decision established |
| --- | --- |
| `matched_tip` | The subject matched the observed ref. Another delivery or poll may have admitted the same run. |
| `previously_admitted` | The ref had moved, but an earlier run already covered this subject and activation. |
| `tip_moved` | The ref had moved and there was no matching run at that decision. `result` stays null even if the ref later moves back. |
| `branch_filtered` | The pushed branch differed from the subscribed `reference`. `observed` records the pushed tip. `run` and `result` stay null. |
| `tracked_tip` | The watcher observed this commit and requested its ordinary validation. An earlier poll may have started it. |
| `paths_unchanged` | All approved branch input objects and modes matched the preceding observation in this period. Tracking requested no run. |
| `pinned_import` | A [registered artifact receipt](#deliver-an-approved-artifact-receipt) matched the consumer activation and commit. `producer` describes the original successful check. |
| `external_check` | A [signed request](#relay-a-signed-check-request) from the approved producer selected the connected branch at the observed commit. |

`reference`, `definition`, `pipeline` and optional `connection` describe
the historical binding. `current` is today's registration pointer.
For a linked run, `result` gives its latest verified revision, source,
conclusion and archive flag. A null conclusion means the run is open.
The controller replays its history and checks the retained source and
worker evidence. Missing evidence can prevent explanation while the plain
receipt remains readable. Refused requests have no receipt to explain.
Use `verdict` for the current required check.

When `DANUBE_PORT` is set, concurrent CLI processes prepare Git inputs
independently. The CLI waits up to five seconds for `locks/git-admission`
and rechecks the controller identity before sending. Ordinary branch polls
share this lock. Other Git decisions, including deliveries, scheduled
admissions and polls with imports, require exclusive access. A CLI lock
timeout means the decision request was never sent. Direct HTTP clients
bypass this scheduling convention.

The [poll handler](controller/poll_lane.blood) holds at most eight requests
per listener. Up to two Blood tasks run independent isolated evaluations
while the controller can serve reads, leases and cancellations. The runtime
can reduce concurrency to one. Allow scratch space for both tasks plus an
inline evaluation. A full lane returns HTTP 503 with `Retry-After: 1`.
Reconcile a lost response by submitting the exact same command: a closed
socket does not cancel verification. The controller checks for a matching
receipt before opening the current registration, including after restart.

Only the HTTP reactor reads the registration and writes the database.
It checks the capture and library signatures before dispatch and again
under a fresh registration lock after evaluation. It requires the same
activation and reading period, reopens the module, confirms the Git inputs
and tip, then holds the lock through commit. A pause followed by a resume
invalidates pending work. Completions may arrive out of order. Concurrent
copies of one command can produce only one run. The [exercise](checks/poll-lane.mjs)
covers these races, saturation and a lost response.

Branch file capture, staged inputs and worktree comparisons require Git
`cat-file --buffer --batch-command` with `%(objectmode)`. The
[driver](local/branch_inputs.blood) asks for metadata for all moving
inputs in one batch. For staged changes the index diff supplies the
mode and object ID. It checks modes and byte limits before requesting
the exact blob IDs in a second batch. The explicit `flush` lets Git finish
reading a large request before writing the first blob. Fixed inputs stay
in the approved template. The [controller](controller/git.blood)
checks the exact commit ID and object type in the same process that reads
the selected blobs. Directory membership still comes from `ls-tree`.
It verifies every blob header, byte and delimiter, and checks the local
ref again after the provider checks. Admissions without branch files use
a separate commit type query.

### Relay a signed check request

A connected local registration can accept requests from one external
producer. Each request selects the ordinary check for an exact branch
tip. The producer supplies no scripts, file grants, parameters, worker
settings or credentials. A poll for the same activation and commit shares
the run. This opt-in route leaves normal polls and Git deliveries enabled.

Use a dedicated Ed25519 key per producer and installation. The operator
approves its public half with the definition. Inspect `after.event_key`
and the rest of the preview before applying it:

```sh
danube activate checks --connection catalog --input version --event-key /keys/build.pub --plan
danube activate checks --connection catalog --input version --event-key /keys/build.pub --expect ACTIVATION
danube request-check checks build-42 ACTIVATION COMMIT > /private/request.json
```

Send `request.json` to the producer. After checking the registration,
activation and commit independently, the producer signs the exact bytes:

```sh
ssh-keygen -Y sign -f /private/build -n danube-external-check-v1 /private/request.json
```

The operator relays the original request and returned signature from
the registered repository. Keep both files outside the checkout.

```sh
danube deliver-check checks /private/request.json /private/request.json.sig
danube delivery checks request.build-42 --explain
```

The [packet](flow/external_check.blood) is compact UTF-8 JSON followed by
one newline, in field order `registration`, `activation`, `subject`, `id`,
`issued`, `resumes`, `generation`. The last three fields are a canonical
UTC timestamp, the activation's resume count and the restore generation
(empty initially). Both files are bounded to 1,024 bytes each. A new
decision requires the current tip, active registration, approved key
and matching generation, with `issued` less than five minutes old and
never in the future. Use synchronized clocks. The controller checks
the deadline again inside the database transaction.

Retry with the **original files** after an uncertain reply. A committed
`request.ID` remains bound to one packet and signature for that registration
across replacements and restores. The receipt includes the controller's
decision time in `event.external.decided`. Explanation and offline audit
verify the historical signature. A pause and resume invalidates outstanding
requests. Replace the registration to rotate the key or omit `--event-key`
to revoke it. After restore, approve a fresh connected activation before
accepting new signed requests. The restored worker fleet needs its own
approval for that activation.

The loopback operator `POST /dev/deliveries` accepts `event.external`
with `request` and `signature`, alongside the matching delivery identity,
activation, subject, observed tip and complete ordinary admission. Never
give the producer the operator token. The relay is responsible for intake
limits. This experiment provides no public ingress or hosted identity.

### Replace queued branch checks

Danube keeps all checks by default. When only the newest pending branch
validation is useful, add `--branch-queue latest` to `activate` or `replace`:

```sh
danube activate checks "$reviewed" main --input version --branch-queue latest --plan
danube activate checks "$reviewed" main --input version --branch-queue latest --expect DIGEST
```

Each fresh `poll` or branch delivery must pass the usual ref, snapshot,
placement and input checks. Admission and cancellation of the previous
unassigned check for that activation commit together. The old run's
`status` shows `superseded_by` with the new run ID and its verdict is
`cancelled`. If its queue deadline has passed, `queue_expired` takes
precedence. Watched clients receive the old run's terminal revision.

The policy leaves assigned work, linked reruns, schedules, merge groups
and other activations alone. Replaying a delivery or returning the branch
to a previously admitted commit retrieves the original result, even if it
was cancelled. A replay never replaces pending work. As with other local
Git operations, the ref can move again after the controller checks it.
See the [rollback and recovery test](checks/branch-queue.mjs).

### Read an exact validation verdict

```sh
danube verdict checks ACTIVATION COMMIT
danube verdict checks ACTIVATION GROUP_COMMIT --merge-group batch
```

The CLI returns JSON for the named validation context. Exit 0 means the
original validation succeeded, 1 means failed or cancelled, 3 means missing,
pending or archived and 2 means the verdict could not be established. Only exit 0
is a pass. A paused or replaced activation is refused. The controller checks
the activated graph and reconstructs the original run from recorded commands.
For worker-initiated SSH it rechecks the signed placement approvals,
preparations and results using the keys in effect at each transition,
even after withdrawal. The same verification applies to a producer whose
artifact is required by another registration. Ordinary `status` reports
recorded state and cannot substitute for a live verdict. A missing
verifier or invalid signature prevents a verdict.
An optional preview, schedule, linked rerun or different merge group cannot
substitute for this run. A pending manual retry stays pending.

After a restore, unpausing allows inspection of earlier results. Both
`verdict` and `checks` return **exit 3** for an archived run, including a
success. The JSON has two fields: `archived` holds the latest recovery
generation and `verdict` holds the original result. There is no top-level
`state`. `--wait` returns immediately for an archive. The same shape
applies to the operator and signed-reader HTTP verdict endpoints.

An archived validation cannot satisfy a current candidate source pin,
new provenance signing or a new registered artifact import. To inspect
an archived consumer, restore both registrations and renew its exact
shares first. To check the same commit afresh, review a replacement
activation, approve its worker and run the check again. A replay of
the old admission still returns its original receipt.

The worker-only `POST /dev/verdict` accepts `registration`, `activation`,
`commit` and optional `merge_group`. Reads need no checkout or worker access.
The caller supplies the exact commit independently. This local verdict
does not check whether a remote ref has moved or publish to a source host.

### Give a person access to check results

The operator first adds the person and `check_readers` to the
[local roster](#maintain-the-local-reviewer-roster). The reader then
proves possession of a **separate login key**.
Each rule names an exact activation and a person or team. Without a
`group`, it covers original branch or PR head checks only. A team grant
applies only to active people. Review the affected recipients with
`roster set ... --plan` before applying the change.

```json
{
  "members": [
    {
      "id": "ada",
      "kind": "person",
      "active": true,
      "teams": ["qa"],
      "key": "SIGNING_KEY_BASE64"
    }
  ],
  "check_readers": [
    {
      "subject": { "kind": "team", "id": "qa" },
      "validator": { "registration": "checks", "activation": "ACTIVATION" }
    }
  ]
}
```

Merge these fields into a complete, freshly observed roster. `key` is
the second field of the signing public key. It cannot authenticate a
check reader. A login key cannot approve a review or claim a job invitation.

1. **Operator:** verify the person's identity and obtain their new
   Ed25519 **public** key through a trusted channel. Confirm the
   installation ID (`record.installation.id` in `danube roster show`)
   with the reader independently of the invitation. Issue an invitation:

   ```sh
   danube login invite ada /private/ada.pub > /private/invitation.json
   ```

2. **Reader:** check the installation ID and person, then sign offline
   with a private development key (owner-only, no passphrase, matching
   `.pub` alongside). If the invitation contains `member_key`, follow
   [the additional authorization step](#require-the-members-signature-for-login-changes)
   before returning the acceptance to the operator.

   ```sh
   danube login accept INSTALLATION ada /private/invitation.json --key /private/key > /private/acceptance.json
   ```

3. **Operator:** review the installation, person, key and nonce in
   `impact.invitation`, the affected members, check readers and reviews.
   Apply the exact preview digest:

   ```sh
   danube login enroll ada /private/acceptance.json --plan
   danube login enroll ada /private/acceptance.json --expect DIGEST
   ```

4. **Operator:** after enrollment, give the reader a ready-to-load selection
   for the [signed workspace](#signed-solid-workspace-on-one-linux-server).
   This is a read-only helper, not a new identity, grant or bearer:

   ```sh
   umask 077
   danube login welcome ada north https://ci.localhost:46783 checks > /private/welcome.json
   ```

   Omit `checks` for a directory-only selection. To follow the latest run
   on multiple ordinary branches, append the registration names in order.
   The member needs `directory: "registrations"` and separate `follow: "latest"`
   coverage for each requested validator. Missing grants, duplicate names,
   paused or replaced activations and oversized selections fail closed.
   Send the file privately: it contains names and activation IDs but no keys,
   invitation nonce, signatures or session. Confirm the origin and installation
   ID independently. The reader loads it under **Login selection** and signs
   the challenge. One session follows new admissions across those registrations;
   a saved selection is reusable, not a persistent login. Reissue it after an
   activation change. To include job inspection on the latest admission,
   generate an opt-in selection instead:

   ```sh
   danube login welcome ada north https://ci.localhost:46783 --inspect-latest checks > /private/welcome.json
   ```

   Each visible job must have one matching `check_readers` rule with
   `directory: "registrations"`, `follow: "latest"`, and `diagnostic` with
   the job name, exact first-pass recipe and `listed: true`. That rule
   must also have **both** `logs: true` and `tests: true` to read evidence.
   Otherwise the job only shows status. No grant is added by the command.
   The reader signs `inspect_latest: true` explicitly, without a selected
   commit or retry capability. The controller checks the current admission,
   scope, run, membership and recipe on every read. Historical evidence
   and invited retry still require an exact, separately signed selection.

Invitations expire after five minutes or at the roster deadline, whichever
comes first. Reissuing replaces the offer for that person. To cancel one,
run `danube login cancel ada NONCE`. Enrollment atomically advances the
roster revision. Any roster change supersedes outstanding offers and ends
previous sessions and grants. After a lost reply check `danube roster show`
for `record.enrollment` and the current key before reissuing. Backups keep
accepted proofs and exclude pending invitations.

To rotate a login, repeat enrollment with a fresh key. This retires the
previous login and preserves membership observation time and signing
identity. Copy the resulting `logins` array from `record.roster.members`
into subsequent observations. `roster set` and `resume` can retire a key
by setting `"state": "retired"`; they cannot add keys. Retain all entries
in order. Only the last may be active. A retired key cannot be reused,
including as another member's signing key. Services cannot enroll login keys.

When a replacement would take a person's list past eight entries or the
roster past 32 KiB, enrollment moves that person's prior keys into
`record.retired_logins` in order. Check the keys being moved in
`impact.retired_logins` before applying. Copy only the resulting `logins`
array into subsequent membership files. The controller preserves the
retired keys independently and verifies each move against the previous
revision during audit. The resulting membership file must still fit 32 KiB,
and the directory is limited to 1,024 revisions.

Older rosters without `record.installation` require a fresh observation
with all previously listed login keys retired. Enroll a new key after the
observation. Historical sign-ins remain auditable. The installation ID
identifies this directory across observations and restore. It does not
authenticate an HTTP server. Keep HTTP on trusted loopback. A remote
reader can use the [restricted SSH command](#read-a-check-over-ssh).

After **each restore**, retire all archived login keys in the first
fresh observation, including keys belonging to inactive people. Enroll
fresh keys for authorized readers. Confirm `impact.invitation.generation`
against the recovery receipt. A person with eight archived keys can enroll
a ninth under the same identity. An ordinary controller
restart or roster suspension does not require key replacement.

Give the reader the loopback controller port, registration name and
activation digest. With the private development Ed25519 login key
(regular file, owner-only permissions, no passphrase), the reader runs:

```sh
danube checks PORT PERSON checks ACTIVATION COMMIT --key /private/key --wait 60
```

To grant access to one merge group, include the group name and full
commit in the rule. For example, add this entry to `check_readers`:

```json
{
  "subject": { "kind": "member", "id": "ada" },
  "validator": { "registration": "queue", "activation": "ACTIVATION" },
  "group": { "name": "batch", "commit": "GROUP_COMMIT" }
}
```

```sh
danube checks PORT ada queue ACTIVATION GROUP_COMMIT --merge-group batch --key /private/key
```

This rule grants only that pair. A replacement commit on `batch`, a
different group with the same commit and the branch check all require
separate rules. The reader needs the exact name from the operator.

#### Limit check readers to an organization

To keep teams with the same name separate, assign the registration to
one organization. For example, merge these fields into the complete
roster for an installation that already knows `ada`:

```json
{
  "check_organizations": [{
    "id": { "name": "north" },
    "registrations": ["checks"],
    "members": [{
      "person": { "name": "ada" }, "active": true, "period": 1, "teams": ["qa"]
    }]
  }],
  "check_readers": [{
    "organization": { "name": "north" },
    "subject": { "kind": "team", "id": "qa" },
    "validator": { "registration": "checks", "activation": "ACTIVATION" }
  }]
}
```

Use `roster set` or `resume` with `--plan`, then `--expect DIGEST`.
Inspect the changed organizations and the added and removed readers.
The reader includes the organization in the signed request:

```sh
danube checks PORT ada checks ACTIVATION COMMIT --organization north --key /private/key
```

For a group, put `--organization north` before `--merge-group GROUP`.
Every check rule for `checks` must name `north`. Membership in the
installation's `qa` team or another organization's `qa` team has no effect.
Direct grants also require active membership. A registration stays with
its organization across activation changes. A new activation needs new
grants. There is no unassign or transfer operation.

Start each membership at period 1. To suspend it, retain the entry and
period, set `active` to `false`, remove its teams and withdraw any direct
grants. To rejoin, increment the period by one and explicitly restore
the desired teams or grants. Old challenges and sessions remain invalid.
`sessions list` and `sessions history` include the organization and
`membership_period` for these readers. One local roster supports up to
16 organizations, 64 assigned registrations and 64 assigned review
targets in total. The host operator manages all of them. Membership
alone grants no review, artifact sharing or deployment authority.

#### Require a team to approve check readers

An organization can permanently assign a team to approve every
`check_readers` entry for one registration. Put the following field on
the owning `check_organizations` entry, alongside `registrations` and
`members`:

```json
{ "reader_owners": [{ "registration": "checks", "team": { "name": "maintainers" } }] }
```

1. Install the owner assignment **without any reader rules for that
   registration**. Admit the signer and recipients to the organization,
   add the signer to `maintainers`, and enroll all recipient login keys.
   The signer uses their separate roster signing key. Membership in
   `maintainers` gives no implicit read access.
2. Prepare a newer complete roster with the desired unsigned direct or
   team rule. In this example `bo` is a maintainer and the rule is the
   first entry of `check_readers`. Use the one-based position to select
   a rule. Send the resulting request to `bo` privately.

   ```sh
   danube readers request /private/roster.json 1 bo > /private/request.json
   ```

3. On the signer's machine, check the installation ID independently.
   Inspect the organization, registration, activation, merge group or
   diagnostic permissions, owner team, membership periods and **every**
   recipient. `login` is the lowercase SHA-256 of `danube-reader-key-v1:`
   followed by the base64 field of that person's enrolled Ed25519 public
   key. A signer cannot approve access for themselves, including via a team.

   ```sh
   danube readers sign INSTALLATION bo /private/request.json --plan
   danube readers sign INSTALLATION bo /private/request.json --expect DIGEST --key /private/bo > /private/approval.json
   ```

4. Return the approval to the operator. Insert its complete JSON as
   `approval` on that reader rule. Repeat for each delegated rule, then
   use `roster set REVISION /private/roster.json --plan` and apply with
   `--expect DIGEST`. Withdrawing a rule requires no owner signature.

The [signature](flow/reader_approval.blood) uses `danube-check-reader-v1`
and binds the previous roster, observation time, installation and recovery
generation. The signer must represent the same owner team before and after
the update. The approval covers the exact recipients, including everyone
in a named team. Changes to the reader rule or membership observation need
new signatures. Unrelated login enrollments preserve approvals. Remove
affected grants before rotating a recipient's login. Resume a suspended
directory without delegated rules, then request fresh approvals.

The controller verifies approvals when accepting a signed check claim and
when replaying history. This [development workflow](checks/reader-owners.mjs)
covers check verdicts and optional job diagnostics. A guarded directory can
[require approval for membership changes](#delegate-organization-membership).
Separate job invitations, reviews and artifact shares have their own rules.

#### Test the nginx listener

Run the packaged recovery scenario as an unprivileged user with the A04
prerequisites above and nginx with TLS and HTTP/2 support (tested on
1.30.8):

```sh
DANUBE_TEST_WORKER_VM=1 DANUBE_TEST_BROWSER=1 \
  DANUBE_TEST_NGINX=/usr/bin/nginx node checks/local-release.mjs A04
```

For the [sidebar exercise](checks/browser-sidebar-tls.mjs) use:

```sh
DANUBE_TEST_BROWSER=1 DANUBE_TEST_NGINX=/usr/bin/nginx node checks/local-release.mjs A11
```

The listener limits each client IP to 24 active requests. Twenty signed
streams leave room for four concurrent requests from that address. The
exercise compares each changed view against one direct read per team.

The [fixture](checks/nginx.mjs) renders both port numbers in the
[standalone configuration](ingress/checks.nginx.conf), checks it with
`nginx -t`, and starts a private foreground process on IPv4 loopback.
Only the temporary Chromium profile trusts the test certificate. Keep
the whole host trusted. Stop nginx before stopping `serve`; on restart
use the new controller port. A stale mapping could send browser
requests to a different process.

The listener requires `ci.localhost` for TLS, the exact HTTPS authority
for `Host` and the matching `Origin` on POST. GET `/` returns a test
title. The only upstream paths are POST `/dev/browser/` followed by
`challenge`, `sign-in`, `session`, `sign-out`, `verdict`, `job`,
`job-events`, `branches`, `activity`, `activity-events`, `slots`,
`slots-events`, `retry` or `stop`, without query strings. The last two
also require separate signed decisions and grants. The listener disables
access logs, response buffering, caching and upstream retries. Keep
stderr private. This configuration is for local qualification only.

#### Inspect a job in Solid

The optional [Solid client](../web/src/check.tsx) shows one signed Git
check and one job. It uses a dedicated development HTTPS origin and an
enrolled login key. It works independently of `danube view`. Keep both
the machine and reverse proxy trusted. This development login still
requires manual challenge review and signing.

1. Build the [development bundle](Makefile) with a new absolute `OUT`:

   ```sh
   npm --prefix ../web run bundle:local
   npm --prefix ../web run bundle:inspection
   make bundle WITH_INSPECTION=1 OUT=/absolute/new-installation
   ```

2. Ensure the person has an [enrolled login](#give-a-person-access-to-check-results)
   and membership. For a **fresh** installation with a reviewed `wheel`
   activation and no existing roster, an operator can draft the complete
   first roster. Independently confirm the person's identity, membership,
   signing public key and ownership of the registration before doing so.

   ```sh
   umask 077
   danube roster first-reader north ada /private/signing.pub wheel ACTIVATION \
     --job suite --tests --logs > /private/members.json
   danube roster set new /private/members.json --plan
   danube roster set new /private/members.json --expect DIGEST
   ```

   `first-reader` prints a draft. It takes the recipe from the current,
   unpaused activation, records the observation time and assigns the
   registration to this organization. **That ownership persists across
   replacements.** The draft contains no login key. Omit the entire
   `--job` clause for verdict-only access, or use `--job JOB` for status
   and add only the necessary flags. Add `--listed` after `--job JOB`
   to allow signed CLI discovery of this job and its status. For a producer,
   `--artifact` allows [downloads of the entire output](#download-a-successful-build-with-a-check-login)
   across successful checks on this activation. Inspect the file and preview, then
   use its exact digest. Follow the [invitation and proof steps](#give-a-person-access-to-check-results)
   with a separate login key. For two-custodian setup feed the draft into
   `recovery request new` **instead of** `roster set new`. See also
   `danube help roster` and `danube help checks`.

   For an existing installation, merge into the full current roster.
   In the organization's `check_readers`, use one rule for that person or
   team and exact validator with the following `diagnostic`. Take the
   job recipe digest from the reviewed activation preview.

   ```json
   {"job":"suite","recipe":"RECIPE_DIGEST","tests":true,"logs":true}
   ```

   Existing rules with both permissions qualify. Separate log and test
   grants cannot be combined. Each inspection signs
   `{"job":"suite","access":"inspection"}` under
   `danube-browser-inspection-v1`. The controller rechecks the actual job
   recipe before delivery. The grant covers status, test reports, saved
   output pages and search for that job on the exact check. Live output,
   comparison history, timings, artifact export, retry and stop require
   their own authority. The API also supports a fixed inspection alongside
   independently granted branch following under
   `danube-browser-follow-inspection-v1`. The default listener and page
   support only the fixed job.

   To show exit codes and failure reasons as well, add `--diagnosis` to
   the draft command or `"diagnosis":true` to that same rule. Select
   **Include exit codes and failure reasons** before reviewing the request.
   This signs `access: "detailed_inspection"` under
   `danube-browser-detailed-inspection-v1` for one fixed check. The page
   requests `{"kind":"diagnosis","run":"RUN"}` separately from the test
   report and shows the selected attempt's result. Logs still load on demand.
   Leave the box unchecked for ordinary inspection.

3. Use a private nginx prefix and a trusted `ci.localhost` certificate.
   Put `tls.crt`, `tls.key` and the verified bundle's `inspection/` there.
   Start `danube-controller serve` in the state directory with
   `DANUBE_CHECK_ORIGIN=https://ci.localhost:8443`. Starting from
   the bundle's `ingress/inspection.nginx.conf`, substitute `8443`
   for `@HTTPS_PORT@` and the new loopback port for `@CONTROLLER_PORT@`.
   Save it as `nginx.conf` in the prefix. Run `nginx -p "$prefix/" -c nginx.conf -t`
   before `nginx -p "$prefix/" -c nginx.conf -g 'daemon off;'`. Stop nginx
   before releasing the upstream port. Keep the whole hostname dedicated
   to this client. Never serve `web/`, a checkout or state through this listener.
4. Open `https://ci.localhost:8443/`. Enter the trusted installation
   ID, organization, person, registration, activation, full commit and job.
   Optionally load the JSON output of `danube verdict` or a signed
   `danube checks` verdict (including `--latest`) for the three Git fields.
   Only the subject of an admitted branch check is copied into the form.
   Verify all fields, including any imported ones.
5. In a private directory, prepare the CLI shown on the review screen.
   Download the challenge from your own browser. Check the filename,
   origin and installation against independent information. Run
   `--plan`, inspect the exact request, then sign with `--expect` as
   [below](#browser-sessions-for-one-check). Select the **response JSON**
   in the same page within 30 seconds. Keep the private key off the page.
   Delete both files after use. Start again with a fresh challenge if
   time runs out.
6. The page waits for a missing admission, then follows this job through
   retries. Tests load when a report is available. Select **Logs** to
   read a saved attempt and search its lines. A CLI retry uses the
   original inputs. A new commit needs a new inspection. Reload shows
   the signed selection for confirmation before reading job data. On
   disconnect the page clears the view and checks the session before
   reconnecting. Use **Sign out** before switching jobs or accounts.

Run the [Chromium exercise](checks/browser-inspection.mjs) with the Python
worker, web dependencies, OpenSSL, `certutil`, and an HTTP/2 nginx build:

```sh
DANUBE_TEST_BUNDLE=/absolute/new-installation DANUBE_TEST_NGINX=/usr/bin/nginx \
  node checks/check-login.mjs --inspection
```

It uses a disposable browser profile, controller and certificate. It
imports a CLI verdict, tests a failed wheel through a retry, waits for a
corrected commit, verifies revocation and audits the stopped controller.
To start with a new worker as well, add `WITH_TOOLS=1 WITH_WORKER=python`
to the bundle command and append `--install` to `--inspection`. This
uses the packaged tools, example and worker kit in a fresh private home.

#### Watch new commits while inspecting a failure

Use `WITH_INSPECTION=activity` in place of `WITH_INSPECTION=1` to expose
the additional POST route `/dev/browser/activity-events` and enable the
sidebar option. Use the HTML and nginx configuration from the **same**
verified bundle. The listener still excludes direct activity reads,
standalone directory reads, retry, stop and operator routes.

1. For a first roster, put `--activity` before `--job` on `roster first-reader`.
   This adds `"directory":"registrations"` and `"follow":"latest"` to the
   rule for one ordinary branch. It discloses the registration and activation,
   plus the latest admitted commit and its verdict, including future admissions.
   Review and install the draft and enroll the separate login key as above.
   For an existing roster, review [discovery](#discover-registrations) and
   [branch access](#follow-branch-admissions) separately. A listed registration
   can still lack permission to follow it.
2. Obtain the controller port and installation ID independently. On the same
   machine, use the signed loopback commands below, or use the
   [SSH equivalents](#read-a-check-over-ssh) from another host.

   ```sh
   umask 077
   danube checks PORT ada --directory --organization north \
     --installation INSTALLATION --key /private/login > /private/directory.json
   danube checks PORT ada wheel ACTIVATION --latest --organization north \
     --installation INSTALLATION --key /private/login > /private/verdict.json
   ```

   Take `ACTIVATION` from the directory. `--latest` returns JSON even on
   exit 1 (failed or cancelled) or 3 (pending, or `null` before admission).
   Only SSH supports `auto`. Neither lookup reads the operator credential.
3. Use the verdict to fill the Git fields, or enter an earlier commit.
   Select **Show accessible registrations**. This follows the selected
   branch and lists your accessible registrations. To follow other checks,
   import `directory.json` and tick each desired registration. The upload
   only supplies proposed coordinates. Review every activation in display
   order before signing. The [activity limits](#combine-discovery-and-branch-activity)
   include the selected branch. A stale or unauthorized choice can prevent
   the entire sign-in.
4. With diagnosis selected, this combination uses
   `danube-browser-activity-inspection-v1`. Without diagnosis it uses
   `danube-browser-follow-inspection-v1`. **Latest checks** follows admissions
   while the job stays on the signed commit and selected attempt. **Also
   accessible** shows remaining directory entries. A new job or commit
   inspection always needs a new signature. The two streams check freshness
   independently. A dropped sidebar clears and tries once to reconnect after
   rechecking the same session. Reload if it stays unavailable.

For the packaged Chromium exercise above, append `--activity` after
`--inspection` or `--inspection --install`. It checks directory changes,
separate stream recovery and a corrected admission alongside the original
failure and its saved output.

#### Browser sessions for one check

This opt-in development API uses the same organization reader rules as
the CLI. It can show [up to four exact verdicts](#watch-several-checks)
or one verdict and an explicitly granted job diagnostic.
The bundled local viewer still uses its separate
viewer credential. The [signed job client](#inspect-a-job-in-solid) uses
only the browser API.

Set `DANUBE_CHECK_ORIGIN=https://ci.example.test` for `danube-controller
serve` to enable the browser routes below. Use a dedicated DNS host, lowercase,
with no path or trailing slash. Omit port 443. The listener remains on
loopback. Only use this in a controlled test installation with a trusted
same-host HTTPS reverse proxy. The controller trusts that host and proxy.

See [Test the nginx listener](#test-the-nginx-listener) for a runnable
example covering the routes needed for two-service recovery.

1. Serve the trusted client on that exact HTTPS origin. Keep the whole
   hostname, including other ports, under the same administration.
   Forward only the named read/session POST routes to the current
   loopback port. Enable the [directory](#discover-registrations),
   [branch](#follow-branch-admissions), [activity](#combine-discovery-and-branch-activity),
   [slot](#monitor-slots-without-pipeline-access),
   [live output](#follow-live-output-in-a-browser) and
   [combined watch routes](#watch-several-checks)
   only if needed. Forward [retry](#retry-from-a-browser) and
   [stop](#stop-a-branch-run-from-a-browser) separately on installations
   that allow those specific decisions.
   Validate the public host, replace `Host` with `127.0.0.1:PORT`, preserve
   browser headers and cookies, disable caching, CORS and automatic retries,
   and exclude headers and bodies from logs. Set `Cache-Control: no-store`
   on all responses. Blood's SSE writer sends `no-cache` on the private
   hop. Disable buffering on `/dev/browser/events`, `/dev/browser/job-events`,
   `/dev/browser/watch-events`, `/dev/browser/directory-events`, `/dev/browser/branches-events`
   `/dev/browser/activity-events`, `/dev/browser/slots-events` and `/dev/browser/output-events`,
   and cancel upstream requests on disconnect. Keep every other `/dev` path
   private. The controller does not terminate TLS.
2. Send JSON (`Content-Type: application/json`) with `Danube-Browser: check-v1`.
   The browser supplies `Origin` and `Sec-Fetch-Site: same-origin`. Omit
   `Authorization`. POST `/dev/browser/challenge` with this shape:

   ```json
   {
     "person":"ada", "organization":{"name":"north"},
     "installation":{"id":"INSTALLATION"}, "browser":"https://ci.example.test",
     "check":{"registration":"checks","activation":"ACTIVATION","commit":"COMMIT"}
   }
   ```

   A `diagnostic` request, if present, is part of the signed login.
   The response sets an HttpOnly start cookie for 30 seconds. Save the
   challenge JSON privately. Only sign a challenge just obtained by your
   own browser on the independently verified origin. Never sign a request
   supplied by a third party. Check the installation, person, organization,
   activation, commit and requested diagnostic before signing:

   ```sh
   danube checks sign-browser https://ci.example.test INSTALLATION ada /private/challenge.json --plan
   danube checks sign-browser https://ci.example.test INSTALLATION ada /private/challenge.json --expect DIGEST --key /private/login
   ```

3. POST the returned claim to `/dev/browser/sign-in` from the same browser
   before the challenge expires. A basic exact verdict login uses
   `danube-browser-check-v1`. Broader requests use their documented purposes.
   On success the server sets a separate session cookie and returns
   `{login, expires, scope}`. Both cookies use `__Host-`, `Secure`,
   `HttpOnly`, `SameSite=Strict` and `Path=/`. Keep the scope in memory.
4. POST `/dev/browser/session` with `{}` after reload to recover the
   current context. Compare it with the intended check before rendering.
   Send `Danube-Scope: SCOPE` on `/dev/browser/verdict` (the exact `check`
   object), `/dev/browser/job` (a diagnostic read) and `/dev/browser/sign-out`
   (`{}`). Verify the echoed scope. Discard old data on context change,
   expiry or refusal. Sign out before changing identities. A live cookie
   blocks starting another login in the same browser.
5. To follow the current check, use a streaming POST to `/dev/browser/events`
   with the same headers and body as `/dev/browser/verdict`. Verify the
   scope header, then consume `text/event-stream`. Each `check.snapshot`
   replaces the complete verdict for the signed subject. The first snapshot
   can be `missing`. A reconnect starts with the latest snapshot; omit
   `Last-Event-ID`. An archived verdict is available by direct read only.
   A `check.reset` event carries `{}`. Abort the connection, clear private
   state and recheck the session before reconnecting. Apply the same rule
   on disconnect, expiry or an unexpected subject or scope.
6. With a signed `diagnostic` for `access: "status"`, `"inspection"` or
   `"detailed_inspection"`, follow that job by
   streaming POST `/dev/browser/job-events` with `{"kind":"status","run":"RUN"}`
   after the verdict identifies a run. Use the same headers as `/dev/browser/job`.
   A `job.snapshot` contains `verdict` and `status` from the same revision.
   The status fields are exactly the direct job response, including the
   current and previous attempt IDs when present. Replace both together.
   Verdict-only, test and log sessions cannot start a job stream. The
   `check.reset` and reconnect rules above apply to both streams.
7. Expect `view.current` after the initial snapshot and about every
   four seconds on a healthy server, even on an idle check. Its JSON
   carries `type: "view.current"`, `confirmedAt` (UTC) and `cursor`
   (`check.` followed by the decimal verdict revision, including `check.0`
   for a missing verdict; `job.` plus the verdict revision on the job
   stream). Only use this position within that stream.
   Apply all preceding snapshots before accepting the confirmation.
   Check for increasing, recent timestamps. After 12 seconds without
   a valid confirmation, mark the view stale and reconnect. Ignore
   transport heartbeats when measuring freshness.

The [check feed](controller/check_watch.blood) allows two subscriptions
per single-check session. All browser feeds share the following limits:

1. 16 active subject slots per person, across tabs, sessions and organizations.
   One [combined activity stream](#combine-discovery-and-branch-activity)
   with 5–50 latest results reserves 15, leaving one for a fixed selection.
2. 80 active subject slots across the controller and a separate allowance
   for 20 large sidebars. Each such sidebar uses one subject slot for
   the directory and one sidebar slot for its 5–50 results. All other
   streams keep their full subject charges. Overlap between readers has
   no effect on admission. Session and subscription limits return 429.
3. 24 browser connections within the shared 48-stream limit. A reset stops
   delivery; the connection still counts until closed. A full connection
   allocation returns 503. Direct reads and sign-out need no stream slots.

The feeds exclude sibling jobs, log contents, test results and installation
activity. The controller checks
authority after commits and on the 500 ms timer. Changed verdicts and
periodic confirmations repeat the direct evidence checks, including
upstream grants. Direct browser requests and feed refreshes may reuse
one decoded roster record only after rereading the current pointer and
verifying the entire object's digest and byte-for-byte equality. Recovery,
suspension, deadlines, membership and permissions are checked again.

For each of up to 64 indexed branch admissions, the controller retains
the inputs to the last successful comparison of the source capture and
its activation template. A repeat read still opens and hashes the
activation, capture, template and compiled module. Only the decoding and
structural comparison of the two snapshots can be skipped, and only for
the same Git checkout, source, validator, worker and image. A newer
admission clears this entry. Module reads may be shared within one locked
refresh. Each reader needs current discovery and follow grants.

Preparing a validator replacement holds its registration
lock except during connected compilation. Readers can continue to verify the published activation during
compilation. Publishing the replacement requires the source policy lock,
and mutations retain their separate registration checks.
During contention on the source policy or roster lock,
direct reads return 409 and the controller sends no new snapshots or
confirmations. It retries on the next refresh and rechecks the full view.
At 1.5 seconds of observed contention it resets the streams. Missing
evidence or failed verification can also reset a stream. Already delivered
or buffered data cannot be recalled. The proxy must enforce connection
and idle limits.

The session lasts at most five minutes and ends on membership revision,
registration pause, revocation or controller restart. Restored checks
remain archived. The [HTTP tests](checks/browser-checks.mjs) run with
`node checks/check-login.mjs`. Add `DANUBE_TEST_BROWSER=1` in a checkout
with the web test dependencies, Chromium, OpenSSL and `certutil` for the
[local TLS exercise](../web/checks/browser-login.mjs). Set
`DANUBE_TEST_ACTIVITY_HISTORY=1` to measure the same three-validator view
before and after 512 unrelated runs in a private copy of the test state.
The exercise then starts and cancels 32 more runs while subscribed and
checks that the visible cursor stays unchanged. Production proxy
operation, phishing-resistant login and hosted account recovery remain open.

Run `node checks/check-login.mjs --viewers` to exercise [twenty independent
readers](checks/browser-viewers.mjs) on loopback. Each signs a directory and
three branch subscriptions in a single view. Two teams share two of four
registrations. The test compares streamed replacements to direct replies
under concurrent log reads, then checks revocation, sign-out, connection
limits and recovery. This test measures HTTP decoding without a rendering
engine. It also runs as part of packaged A11.

Run `node checks/check-login.mjs --sidebar` for [20 full sidebars](checks/browser-sidebar.mjs).
It activates 51 registrations. Two teams share 49 results, each with a
private 50th result. The exercise keeps an older commit selected as a
branch moves. It checks evidence loss, pause and resume between reads,
session capacity, paginated history, revocation, replacement and offline audit.
Four concurrent Git polls followed by four concurrent cancellations test
successive replacements larger than 32 KiB. Each reader must receive
every change to its signed view.

Use `node checks/check-login.mjs --sustain` for [concurrent Git polls and
live output](checks/browser-sustain.mjs). One viewer gives up a followed
branch to select an independently signed log, keeping all 80 subject slots
occupied during each build. Four registrations receive concurrent polls,
then cancellations. Two clients read pages from a separate 128 KiB log.
The test compares every changed row with a direct read started after CLI
acknowledgment and checks the final view for every reader. It reports
decision-to-decode latency, preview file times, skipped lines, command
throughput and direct read times. Like `--viewers`, it runs under A11.

`node checks/check-login.mjs --jobs` runs the same readers alongside
four concurrent direct drivers. Each executes eight short Casket jobs
from an admitted branch. Each viewer checks every assignment, binding
and report in order. A separate client reads the three distinct signed
views in rotation. Only identical run revisions count toward direct
latency comparisons. The test reports throughput during the worker
commands, during the live log windows and across the full exercise.
After the workers finish and the log readers stop, `signed-activity-idle`
measures 300 direct requests in rotation over the three final views.
It reports mean controller time, mean reactor CPU time (Linux `schedstat`,
including ticks) and loopback request p95/p99 in microseconds.
These requests are excluded from the mixed workload measurements.

`node checks/check-login.mjs --wide-jobs` repeats the four-driver exercise
with 50 results per reader. The first viewer follows two changing branches
and 48 completed runs, including one only that person can read. The other
19 viewers follow three changing branches and 47 completed runs each.
Every replacement must keep the unchanged results intact. This exercise,
like `--jobs`, runs in A11 and uses direct HTTP on loopback.

#### Discover registrations

A person can discover active validators in one organization without a
commit, activation ID or registration name. Opt in by adding
`"directory":"registrations"` to each eligible `check_readers` entry.
The entry must name an organization and cannot have a merge group. This
is an additional permission on a verdict grant. Existing rules stay
unlisted. A delegated owner must sign the changed rule.

Request a separate browser challenge using this shape:

```json
{
  "person":"ada", "organization":{"name":"north"},
  "installation":{"id":"INSTALLATION"}, "browser":"https://ci.example.test",
  "directory":"registrations"
}
```

Use the same `sign-browser` preview and sign-in procedure. The CLI uses
`danube-browser-directory-v1`. Omit `check`, `watch` and `diagnostic`.
The session can list registrations, recover its context and sign out.
Sign out and request a new, exact check login before reading verdicts,
job data or submitting a retry.

POST `{"organization":{"name":"north"}}` to `/dev/browser/directory`
or `/dev/browser/directory-events` using the session cookie and
`Danube-Scope`. Each direct response and `directory.snapshot` replaces
the entire list:

```json
{
  "organization":{"name":"north"},
  "registrations":[{"registration":"build","activation":"BUILD_ID"}]
}
```

The list is sorted by registration name. Duplicate paths to the same
validator give one entry. No branch names, commits, job details, team
memberships or hidden counts are included. A pause hides the entry, and
resuming the same activation makes it eligible again. Replacing the
activation requires a new grant. Roster changes, revocation, restart and
expiry end the directory session. The usual pause fence still applies to
all check sessions and challenges.

The controller checks registration pointers on its 500 ms tick. A brief
pause between observations may be invisible. For `view.current` compare
`directory.` followed by lowercase hex SHA-256 of
`danube-browser-directory-snapshot-v1:` and the exact `directory.snapshot`
JSON bytes, without framing or a newline. Apply the same reset and
freshness rules as for checks. Each directory stream uses one subscription;
the roster supports at most 64 reader rules.

#### Follow branch admissions

To see the latest original check Danube admitted for a branch, add
`"follow":"latest"` to its organization `check_readers` rule. This
permission exposes new commit IDs. It is independent of directory access.
Reapprove delegated rules after editing them. Tags, pull requests, merge
groups, scheduled runs and reruns are excluded.

Use a separate browser challenge. Sign the ordered list of one to four
distinct registrations and their exact activation IDs:

```json
{
  "person":"ada", "organization":{"name":"north"},
  "installation":{"id":"INSTALLATION"}, "browser":"https://ci.example.test",
  "follow":[{"registration":"build","activation":"BUILD_ID"}]
}
```

The `sign-browser` command uses `danube-browser-branches-v1`. Omit
`check`, `diagnostic`, `watch` and `directory`. A pause or replacement
of any listed validator ends both pending and active access to the set.
This session cannot read other commits, request diagnostics or retry jobs.

POST `{"follow":[{"registration":"build","activation":"BUILD_ID"}]}`
to `/dev/browser/branches` or `/dev/browser/branches-events` with the
session cookie and `Danube-Scope`. Include every signed entry in order.
The direct response and each `branches.snapshot` contain a `branches`
array in the same order. Each row has `validator` (the signed pair) and
`latest` (the exact verdict or `null` before the first check).

Replace the whole set together. A new run can have a lower revision.
An older run finishing or Git returning to a previously admitted commit
does not move the selection. This view makes no Git requests. For current
ref verification the operator can use `poll NAME --tip ACTIVATION`.
An unverifiable or archived latest result blocks the view. Never fall
back to an earlier success.

The controller indexes up to 64 recently requested validators in memory.
A cold lookup searches first commands and stored graphs independently.
Subsequent lookups search the additions since both recorded positions and
require the exact winning receipt. A direct read, replacement or freshness
confirmation still verifies the selected run and its evidence. Restart
or eviction requires another cold lookup. This relies on exclusive writer
ownership and immutable admissions. It cannot detect arbitrary changes
to older database rows by another process.

For a direct branch with no fleet, imports or external attempt proofs,
the index can also remember a digest of the complete command journal
and its reconstructed graph. Repeated reads of that exact history can
skip applying the same deterministic steps. A new revision, changed
command or changed graph requires replay. Source files, activation,
authorization, recovery state, reservations and sharing records are
checked independently. The optimization excludes delegated decisions,
worker turns, supersession, expansion and legacy reports. Audits,
mutations and restart recovery always run the full reconstruction.

One branch stream uses one subscription per entry.
Apply the usual reset and freshness rules. The `view.current` cursor is
`branches.` followed by lowercase hex SHA-256 of
`danube-browser-branches-snapshot-v1:` and the exact `branches.snapshot`
JSON bytes, excluding SSE framing and any trailing newline.

#### Keep a selected check open

To keep investigating an earlier failure while new commits arrive, include
the selected `check` in the same challenge as `follow`. The selected
registration and activation must appear in `follow`; its commit is fixed.
For example:

```json
{
  "person":"ada", "organization":{"name":"north"},
  "installation":{"id":"INSTALLATION"}, "browser":"https://ci.example.test",
  "follow":[{"registration":"build","activation":"BUILD_ID"},
            {"registration":"docs","activation":"DOCS_ID"}],
  "check":{"registration":"build","activation":"BUILD_ID","commit":"FAILED_SHA"},
  "diagnostic":{"job":"unit","access":"status"}
}
```

This example uses `danube-browser-selection-v1`. Check the selected
commit as well as the ordered list. The login must fit 1,536 bytes
unless it uses the larger combined activity view below.
Omit `diagnostic` for a verdict alone. A diagnostic requires the matching
job, access class and recipe grant. A branch summary cannot authorize a
diagnostic for a newer commit. Changing the selection or access class
requires another signed login. These sessions cannot submit retries.

Use the branch routes above with only `follow` in the body. In parallel,
use the exact-check routes for the selected commit. One branch stream
and one selected stream (`events`, `job-events` for status, or
[`output-events` for live output](#follow-live-output-in-a-browser)) may
be open together. A pause or replacement anywhere in `follow` invalidates
both. Check each stream's freshness independently. If the newest check
loses evidence, the branch feed can reset while a separately verifiable
older selection remains readable. Clear the affected view before recovery.

#### Combine discovery and branch activity

For one live sidebar, include `"directory":"registrations"` alongside
`follow` in the browser login. Optionally select one fixed check as above.
With no diagnostic, the `sign-browser` preview uses `danube-browser-activity-v1`.
For inspection signatures see [the sidebar walkthrough](#watch-new-commits-while-inspecting-a-failure). Verify the
organization, the request to list its accessible registrations and
each validator whose future commits the reader will see.

For latest results, `follow` accepts 1–50 distinct registrations. Lists
of 5–50 need an activity login and its canonical JSON must fit 7,168 bytes.
Long names and optional selections count toward this limit. `sign-browser`
accepts a challenge file of at most 8 KiB. Check the complete ordered list
in the preview. Changing even the final activation requires a fresh signature.
Standalone `branches` still accepts at most four. The smaller limits for
concurrent work and dedicated capacity also still apply.

Use `/dev/browser/activity` for a direct read or `/dev/browser/activity-events`
for a stream. POST the same JSON with the usual scope header to either:

```json
{
  "organization":{"name":"north"},
  "follow":[{"registration":"build","activation":"BUILD_ID"}]
}
```

Both replies use one snapshot with `directory` (the complete directory
response) and `branches` (the ordered branch rows). Replace both together
on `activity.snapshot`. Confirm with `activity.` plus lowercase SHA-256
of `danube-browser-activity-snapshot-v1:` followed by the exact snapshot
JSON bytes. Allow up to 64 KiB per update, including SSE framing and
confirmation. The activity stream send queue holds up to 256 KiB for
four changes arriving together. Other check streams retain 32 KiB.
On overflow or a five-second write stall, reconnect for a fresh snapshot.
A large sidebar uses one of 20 [sidebar slots](#browser-sessions-for-one-check).
The controller verifies each distinct latest result once per locked
refresh across these feeds. The current roster permits at most 64 reader
rules. Every reader still needs their own grants and activation periods.
A selected check uses its own stream. The standalone
branch and directory routes require their respective logins.

Discovery and branch grants are independent. Listing a registration
cannot reveal its commits. A validator explicitly named in `follow`
can have a branch grant without appearing in the directory. A pause of a
directory-only registration removes that entry while the others stay
visible. Pausing a followed validator ends the entire session. A change
to either part of the snapshot requires verification of both parts.
The response contains no installation totals or worker inventory.

Within one direct request or stream refresh the controller can use a
verified branch activation for the directory and hash identical retained
Wasm modules once. This evidence lasts only while it holds both policy
locks. Every capture must match its own registration, template and run.
The next direct read, replacement or confirmation checks the files again.

#### See overlapping branch checks

For validators that can have several commits in flight, add
`"work":"concurrent"` to each eligible `check_readers` rule alongside
`"follow":"latest"`. This exposes older commit IDs, admission times and
job counts. Have the delegated owner sign the revised rule. The reader
then includes `"work":"concurrent"` in both the combined activity login
and its reads. The signing preview uses `danube-browser-work-v1`. Omit
`work` from both to request only the latest results.

```json
{
  "organization":{"name":"north"},
  "follow":[{"registration":"build","activation":"BUILD_ID"}],
  "work":"concurrent"
}
```

Each branch retains `latest` and gains `work`:

1. `completed` is the newest **by admission** among finalized checks,
   including failures and cancellations. It is `null` until one finishes.
   A late result from an earlier commit cannot displace it.
2. `active` lists unfinished original checks, newest admission first.
   Each item contains `verdict`, `admitted`, `cancelling` and logical job
   counts for `queued`, `preparing`, `running` and `awaiting_retry`.
   An assigned attempt counts as preparing until bound. A bound attempt
   awaiting exit still counts as running. Waiting dependencies count in
   none of these categories. A dynamic run can be between stages with
   every count at zero.
3. Use the same `activity.snapshot` and confirmation rules. Keep the
   separate signed selection fixed. Seeing a retry count confers no
   authority to inspect that job, change the selection or decide a retry.

Follow up to three validators with this option. Reserve four subject slots
per validator, one for the directory and optionally one for the selected
check. The development controller can verify three unfinished checks per
validator. A fourth, missing evidence or an archived result in this view
returns 409 on reads and resets the stream. Clear the view and reconnect
once it is available. The controller never truncates the active list.

#### See dedicated worker slots

Add `"capacity":"dedicated"` alongside `"work":"concurrent"` to each
eligible reader rule, the signed activity login and the activity request.
Reapprove delegated rules. The reader signs `danube-browser-capacity-v1`.
Here is the body for `/dev/browser/activity` and
`/dev/browser/activity-events`:

```json
{
  "organization":{"name":"north"},
  "follow":[{"registration":"build","activation":"BUILD_ID"}],
  "work":"concurrent",
  "capacity":"dedicated"
}
```

An eligible branch row includes, for example,
`"capacity":{"dedicated":{"slots":2,"reserved":1,"cleanup":1}}`.
One of the two controller slots remains reserved after a job has finished.
`cleanup` counts the subset of reservations awaiting retirement. Subtract
`reserved` once from `slots` for the controller's remaining allowance.
When jobs are queued, `dedicated.oldest_queued` is the recorded UTC time
of the earliest continuous wait among them. It follows scheduler order:
a retry rejoins at its decision and a dependent job joins when it becomes
ready. `dedicated.wait` describes the same queue:

1. `slots_full`: every slot is assigned or bound.
2. `cleanup`: all slots are occupied and at least one awaits retirement.
3. `dispatch`: a controller slot is free. The reason work has not started
   is unknown.

Both fields disappear once no job is queued. A job pending a retry
decision is counted separately and has no current place in the queue.
An idle slot gives no information about host health, reachability or
whether a specific job can start. Watch for changes even at the same run
revision: cleanup, withdrawal and approval can change capacity independently.

The enrollment must be approved exclusively for this activation and have
no shared pool. The controller reports `{"dedicated":null}` for all other
cases, including withdrawal. It omits `capacity` entirely from narrower
sessions. Worker identifiers, fleet generation, reservation owners and
other registrations' usage stay private. A failure to verify the retained
template, approval or a holder blocks the view. Follow at most two
validators with this option. Each costs six subject slots, including
room for two holders outside the displayed results.

#### Monitor slots without pipeline access

For someone who needs occupancy alone, add a separate `check_readers`
entry. Use an organization member or team and the exact activation:

```json
{
  "subject":{"kind":"team","id":"operators"},
  "organization":{"name":"north"},
  "validator":{"registration":"build","activation":"BUILD_ID"},
  "capacity":"slots_only"
}
```

Obtain the registration owner's approval when required. Omit `group`,
`directory`, `follow`, `work` and `diagnostic` from this rule. It grants
no check or job access. The browser challenge names one or two authorized
validators, in order, and uses the `danube-browser-slots-v1` signature:

```json
{
  "person":"sam","organization":{"name":"north"},
  "installation":{"id":"INSTALLATION"},"browser":"https://ci.example.test",
  "follow":[{"registration":"build","activation":"BUILD_ID"}],
  "capacity":"slots_only"
}
```

POST just `organization` and `follow` from the signed login to
`/dev/browser/slots` or `/dev/browser/slots-events`. Each `slots.snapshot`
replaces the full result, for example:

```json
{"resources":[{"validator":{"registration":"build","activation":"BUILD_ID"},"dedicated":{"slots":2,"reserved":1,"cleanup":0}}]}
```

The same eligibility and verification checks apply as for dedicated
activity. There are no queue times, admission details, job identities or
worker identifiers. A change to a reservation can produce an update even
when the run revision stays fixed. Each activation costs three subject
slots. One stream per session is allowed. Check `view.current` against
`slots.` followed by the lowercase SHA-256 digest of the UTF-8 bytes of
`danube-browser-slots-snapshot-v1:` and the exact snapshot JSON. Handle
`check.reset` and loss of confirmations as for other signed streams.

#### Watch several checks

For verdicts from two to four distinct registrations in one organization,
add `watch` to the [browser challenge](#browser-sessions-for-one-check):

```json
{
  "person":"ada", "organization":{"name":"north"},
  "installation":{"id":"INSTALLATION"}, "browser":"https://ci.example.test",
  "check":{"registration":"build","activation":"BUILD_ID","commit":"BUILD_SHA"},
  "watch":[{"registration":"docs","activation":"DOCS_ID","commit":"DOCS_SHA"}]
}
```

Review **every** subject in the `sign-browser` preview. The CLI uses
`danube-browser-watch-v1` for the whole ordered request. The canonical
login must fit 1,536 bytes. Each subject needs its own reader rule and
any required team approval. A `diagnostic` is invalid here. Sign out and
request a single-check session for job data or a retry.

Use the same cookie and scope for all reads. For a combined view POST
`/dev/browser/watch` (JSON) or `/dev/browser/watch-events` (SSE) with
`{"subjects":[CHECK,...WATCH]}`. Put the primary object first, followed
by every additional object in signed order. Do not send `Last-Event-ID`.
Both the direct response and each `watch.snapshot` contain
`{"verdicts":[...]}` in that order. Replace all rows together. Each
revision belongs to one subject. The server verifies all results on a
change or confirmation. If any evidence becomes unavailable, discard
the whole view on `check.reset`. Read archived results individually.

On the combined stream, compare the `view.current` cursor with `watch.`
followed by lowercase hex SHA-256 of `danube-browser-watch-snapshot-v1:`
and the exact UTF-8 `watch.snapshot` JSON data, without SSE framing or
a trailing newline. Use the same freshness and reload rules as for one
check. This stream uses one connection and one subscription per subject,
the session's entire subscription allowance.

For individual reads send one exact object from `check` or `watch` per
`/dev/browser/verdict` or `/dev/browser/events` request. Keep revisions
and freshness separate per stream, including when two checks share a
commit. A pause or replacement of **any** registration invalidates the
whole challenge or session, even if it resumes between reads. See the
[four-check exercise](checks/browser-watch.mjs).

#### Stop a branch run from a browser

The operator can add up to 64 `stops` to the roster. A rule authorizes
one whole run under one exact branch activation. It grants no reads.
Use a separate `check_readers` grant and an enrolled login. For example:

```json
{
  "stops": [{
    "organization":{"name":"north"},
    "subject":{"kind":"team","id":"build"},
    "validator":{"registration":"checks","activation":"ACTIVATION"},
    "run":"RUN"
  }]
}
```

`{"kind":"member","id":"ada"}` selects an individual. Check the names
in the roster plan, including changes when someone joins or leaves the
organization's team. Only original, supervised branch validations without
imports qualify. Schedules, trials, pull requests, merge groups, tags,
reruns and acceptance shards are excluded.

1. Sign in for the one exact verdict, without a diagnostic, watch,
   directory or follow selection. Read the verdict. Save its `run` and
   numeric `revision` alongside `login` and `scope` from this session
   in a private JSON file. Keep the cookie in the browser.
2. Preview and sign offline with the person's **member signing key**.
   Verify the independently known origin, installation, person,
   organization, activation, commit, run and revision before signing:

   ```sh
   danube checks sign-browser-stop https://ci.example.test INSTALLATION ada /private/stop.json --plan
   danube checks sign-browser-stop https://ci.example.test INSTALLATION ada /private/stop.json --expect DIGEST --key /private/member
   ```

3. POST the signed JSON to `/dev/browser/stop` with the same browser
   headers, cookie and `Danube-Scope`. Check the returned scope,
   `Danube-Stop: DIGEST`, run and next revision. HTTP 201 commits the
   stop. An identical request can recover that receipt with HTTP 200
   while the same session and permissions remain live. A stale revision
   returns 409. Refresh the verdict and review any new decision.

Cancellation prevents further starts. A bound attempt keeps the verdict
pending until its exit is recorded. Pause, replacement, roster change,
expiry, sign-out or restart ends receipt access. Replay checks the
`danube-browser-stop-v1` signature and historical login using the public
session ID. The private scope and cookie stay out of the journal. The
controller reserves `stop-signed-` followed by a lowercase SHA-256 digest.
Check custom clients for old cancellation keys of this form before
upgrading. Earlier controllers cannot read these grants or signed stops. Exercise with
[`node checks/check-login.mjs --stop`](checks/browser-stop.mjs).

#### Retry from a browser

This optional route requires three things: a current browser session
for the exact job (`status` or `inspection` with explicit top-level
`"invited_retry":true` in the signed login), an independent
[organization retry invitation](#delegate-one-retry) for that person, and
the person's roster signing key. Keep the key outside the browser. The
operator delivers the invitation privately. A check reader rule alone
grants no decision authority.

1. Compare the current `job.snapshot` or direct status and verdict with
   the invitation. Require `awaiting_retry`, matching run and job and the
   failed attempt in `previous`. Save a private JSON object containing
   `login` and `scope` from the browser session and `invitation` containing
   the complete invitation object. Never copy the session cookie.
2. Review on the signing machine with the independently known origin,
   installation and person:

   ```sh
   danube checks sign-browser-retry https://ci.example.test INSTALLATION ada /private/request.json --plan
   danube checks sign-browser-retry https://ci.example.test INSTALLATION ada /private/request.json --expect DIGEST --key /private/member
   ```

   Verify the preview including commit, activation, organization, roster,
   job, run, attempt, decision, client and expiry before signing. The
   `danube-browser-retry-v2` signature binds the installation, port,
   pending permission, public session ID and exact login. The preview
   digest also covers the private scope and invitation challenge.
   The signer works offline. The controller checks the actual run, recipe,
   worker retirement and live authorization again before accepting.
3. POST the signed JSON to `/dev/browser/retry` using the browser headers,
   cookie and `Danube-Scope` from the same session. Require the exact scope
   and `Danube-Retry: DIGEST` response headers and check the receipt's run
   and attempt. HTTP 201 reserves one replacement. An identical signed
   request can recover the receipt with HTTP 200 while both authorizations
   remain current. A failed signature consumes the invitation. If the reply
   is lost and recovery fails, inspect the current status before taking
   further action.

The claim and decision commit together. The controller retains the
decision signature separately from the access journal and verifies it
against the signed login during replay. It stores neither the invitation
challenge nor the private browser scope.
Sign-out, revocation, expiry and restart end receipt access. An accepted
decision survives them. See the [two worker transports](checks/worker-retry.mjs)
and [browser protocol tests](checks/browser-retry.mjs).

Run `node checks/browser-pair.mjs` in a checkout with the browser test
dependencies and a native installation. This exercises the two-service
pipeline through sandboxed Chromium and a temporary HTTPS proxy, first
on an enrolled local worker and then over worker-initiated loopback SSH.
Two signed submissions compete for one retry. The browser reconnects
after a reload and signs in again after controller termination. The
fixture verifies the exact live job status against direct reads, the
unchanged sibling and all three released reservations. A separate run
races a whole-run stop against a job retry from isolated browser
contexts. Exactly one command can commit at the observed revision. If
the retry wins, cancellation requires a new signature. The exercise
recovers the stop receipt after page reload and checks that no additional
attempt started.

#### Read timings for one browser job

1. On a branch validator, grant `"timings":true` on the `diagnostic`
   rule for the exact first-pass job and recipe. Renew any owner approval.
2. Sign in for one exact commit with
   `"diagnostic":{"job":"build","access":"timings"}` under
   `danube-browser-timings-v1`. Omit directory, follow and watch options.
   To compare with known earlier checks, include `"baseline":["FULL_SHA",…]`
   inside `diagnostic` before signing. Supply up to four distinct earlier
   commits on the same registration and activation.
3. Use the signed verdict to obtain the run ID. POST
   `{"kind":"timings","run":"RUN_ID"}` to `/dev/browser/job` with the
   session scope. Read again after the verdict changes. This operation
   grants no log, test, retry or job event stream access.

The response contains `run`, `job`, `clock_regressed`, `steps` and
`estimate`. Each step supplies `phase`, UTC `since`, nullable `elapsed_ms`
and an attempt ID when applicable. The final step has no duration.
The response omits other jobs' transition times and revision numbers.
Use the current assignment time for progress, including preparation.

The controller rechecks every signed comparison commit under the current
roster and source policy. A missing, archived, incomplete or later result,
a different recipe or lost evidence prevents comparison. The `estimate`
uses the [operator median and p95](#inspect-run-timings) over successful
attempts from the signed list alone and is null without usable samples.
This is a user-selected comparison; it can differ from the operator's
automatic history window. Sample IDs, output and sibling names stay private.
Exercise with `node checks/check-login.mjs --timings`.

#### Compare test attempts in a browser

1. Grant `"tests":true,"test_history":true` on the same first-pass job
   and recipe. Renew any required owner approval. A grant for reading
   individual attempts alone does not permit comparisons.
2. Sign in under `danube-browser-test-history-v1` with an exact branch
   check and `"diagnostic":{"job":"build","access":"test_history","baseline":["FULL_SHA"]}`.
   The optional list selects up to four distinct commits on that validator.
   Each must have finished before the selected check was admitted.
3. POST `{"kind":"test_history","run":"RUN_ID"}` to `/dev/browser/job`
   with the session scope. Read again when the signed verdict changes.
   `current` and each row in `previous` contain the signed commit, job
   state, outcome and ordered test attempts. Compare each attempt's
   `coverage` and `cases` against the returned `policy`.

The response preserves the signed order. Omitting `baseline` returns
only the selected check. A lost comparison input invalidates the whole
comparison. Earlier run IDs, source digests, sibling jobs, log streams
and timestamps stay private. A timing or single-attempt session cannot
read this projection. Exercise with `node checks/check-login.mjs --timings`.

#### Follow live output in a browser

This development API exposes **unfiltered, provisional text**. Use only
with a cooperative direct worker and non-sensitive inputs. A failed
command can disclose text that never appears in the final report.

1. Enable the [browser origin](#browser-sessions-for-one-check) and set
   `DANUBE_BROWSER_PREVIEWS` on `danube-controller serve` to the canonical
   absolute path of the dedicated worker's private `DANUBE_NATIVE_DIR`.
   Keep that directory outside the web root and backup tree. The controller
   must trust the worker account. Run the supervisor with
   `DANUBE_LOCAL_BUDGET=live-build`. The [same restrictions](#following-a-local-attempt)
   apply: log-only direct shell commands without an artifact, test report,
   service or scratch envelope.
2. Set `"logs":true,"live":true` on the **same** `diagnostic` rule for the
   job and recipe. Renew any owner approval. A grant for committed logs
   alone cannot expose a preview.
3. Use an exact browser check login with
   `"diagnostic":{"job":"build","access":"live"}`. This uses the signature
   purpose `danube-browser-output-v1` when used alone. Omit `watch`.
   Use the signed verdict to obtain the run ID. POST
   `{"run":"RUN_ID","job":"build"}` to `/dev/browser/output` or
   `/dev/browser/output-events` with the session scope. Page reads,
   search, status, tests and retry require their own sign-ins.

To keep the sidebar updating, include `follow` in the same login, as in
[Keep a selected check open](#keep-a-selected-check-open). Include the
selected activation in `follow` and pin its commit in `check`. You can
also request discovery, concurrent work and dedicated counts with their
usual grants. Check every requested field in the signing preview:

1. `live` with `follow` uses `danube-browser-follow-output-v1`.
2. `live_history` with `follow` uses `danube-browser-follow-live-history-v1`
   and requires the additional history permission below.

Open the branch or activity stream and the output stream with the same
cookie and scope. Each stream has its own cursor. New admissions change
the sidebar only. A pause, even a brief one on a different followed
registration, ends access to **both** streams. Clear both on session loss.
Earlier controllers cannot verify sign-in history containing these combined
requests.

Each `output.snapshot` fully replaces both streams for the selected job.
For example:

```json
{
  "run":"RUN_ID","job":"build","attempt":"ATTEMPT_ID","state":"provisional",
  "stdout":{"total":1,"records":[{"id":"stdout-1","stream":"stdout","text":"building"}]},
  "stderr":{"total":0,"records":[]}
}
```

`waiting` can have a null attempt. `provisional` includes complete lines
only. `committed` uses the verified report, including any unterminated
last line. A retry can replace a committed attempt. Clear the old window
on replacement. Never infer an outcome from output. Render as plain text.
Each stream carries at most 100 recent records within a 12,800-byte
encoding budget. `total` includes earlier lines; intermittent or fast
output can skip intermediate windows. Use committed pages for history.

On a quiet stream the controller can reuse the rendered tail for that
subscription after rereading the worker evidence and hashing the entire
preview file. The attempt, launch and packet must still match. A missing
or empty file after a valid packet resets the stream. Direct reads and
reconnects start fresh.

For a following tail, optionally send `"catch_up":true` on `output-events`
only. If two successive provisional snapshots of one attempt leave a gap,
the controller sends `output.catchup` just before the second snapshot:

```json
{
  "run":"RUN_ID","job":"build","attempt":"ATTEMPT_ID","next":"output.DIGEST",
  "stdout":{"after":100,"omitted":2,"records":[{"id":"stdout-103","stream":"stdout","text":"done"}]},
  "stderr":{"after":0,"omitted":0,"records":[]}
}
```

`after` is the preceding total for that stream. Skip `omitted` lines,
then read the supplied records up to the start of the new tail. Show
any remaining gap explicitly. The supplement keeps at most 100 records
per stream nearest the new tail. Both events together use at most
31,744 JSON bytes. Hold the supplement until the next snapshot matches
the run, job, attempt and `next` cursor computed as below. Discard it on
disconnect, reset or mismatch. It never advances the cursor by itself.
There is no catch-up on first connection, reconnection, a change of
attempt or transition to a committed report.

#### Recover earlier browser output

For a reader who needs to fill a gap or scroll back after reconnecting,
set `"logs":true,"live":true,"live_history":true` on the same recipe rule.
Sign a new exact browser login with
`"diagnostic":{"job":"build","access":"live_history"}` using
`danube-browser-live-history-v1` alone or `danube-browser-follow-live-history-v1`
with `follow`. This grants the selected job’s current
output, including provisional lines outside the tail. It does not enable
the general `job` route, search or lookup of earlier attempts.

1. Read `output` or follow `output-events` as above. With this login only,
   snapshots include an opaque `earlier` cursor when either stream has
   lines before the window. Keep the snapshot and cursor together.
2. To read backwards, POST `{"run":"RUN_ID","job":"build","before":"CURSOR"}`
   to `/dev/browser/output` using the same session and scope. Each stream's
   `total` is now the last line number covered by that page, equal to the
   previous `total` minus its record count. Prepend the records per stream.
   Stop when `earlier` is absent or the gap is filled. A page never changes
   the active SSE subscription. `before` is invalid on `output-events`.
3. Keep pages with the originating snapshot. The controller checks the
   original byte prefixes of **both** streams on every read. New lines can
   arrive while paging. A retry, final report, missing preview or changed
   prefix invalidates the walk (409). Discard it and fetch the current
   window. Clear all output if access ends. A new session requires a fresh
   snapshot. No preview archive is retained.

#### Confirm a browser output stream

Verify `view.current` against `output.` followed by the lowercase SHA-256
digest of `danube-browser-output-snapshot-v1:` and the exact snapshot JSON
in UTF-8. On `check.reset` clear the window. Reconnect from a complete
snapshot without a last-event ID. The controller allows one output stream
per session and four across the installation. Each costs one subject.
The [implementation](controller/browser_output.blood) samples active
previews every 100 ms while enabled. A missing or inconsistent binding
can interrupt delivery; it does not prevent normal report collection.
Each active subscription remembers the lengths and digests of both
provisional streams. Losing or rewriting a previously seen prefix within
an attempt resets that subscription, even if the change is outside the
visible tail. Direct reads and new connections have no earlier prefix
to compare. A verified report can replace the preview in full.
Run `node checks/check-login.mjs --output` to exercise this path. Add
`DANUBE_TEST_BROWSER=1` for the optional Chromium exercise over private TLS.

#### Diagnose one job with a check login

An organization can give a person or team standing access to a first-pass
job on a reviewed branch or pull request. Copy `recipe` from that job in
the activation preview. For example, use this entry in `check_readers`:

```json
{
  "organization": { "name": "north" },
  "subject": { "kind": "team", "id": "qa" },
  "validator": { "registration": "checks", "activation": "ACTIVATION" },
  "diagnostic": { "job": "suite", "recipe": "RECIPE_SHA256", "listed": true, "logs": true, "tests": true, "diagnosis": true }
}
```

`diagnostic` adds job status. Omit `listed`, `diagnosis`, `logs` or `tests` to
withhold that permission. Logs and tests can disclose repository or tool output. One rule
must match the person, organization, registration, activation, job,
recipe and requested access. Each CLI call signs in with the person's
login key. It requires no per-run invitation.

To find a job without knowing its name, pin the installation and the
exact commit from the verdict:

```sh
danube checks PORT ada checks ACTIVATION COMMIT --organization north \
  --installation INSTALLATION --key /private/key --jobs
```

`--jobs` signs a separate request under `danube-check-jobs-v1` and
returns `{run, jobs}`. Each entry is a job status with its `job`, `state`,
`outcome`, `attempt` and `previous` fields and the same `run`. Results
are sorted by job ID. Each visible job needs `listed: true` on a matching
reader rule for its actual first-pass recipe. A grant for a different
recipe can yield an empty array. A reader without any listing grant for
this validator cannot sign in for this operation. Registration discovery
and job discovery have separate permissions. Select a listed job by ID
to request further details:

```sh
check() {
  danube checks PORT ada checks ACTIVATION COMMIT --organization north \
    --installation INSTALLATION --key /private/key --job suite "$@"
}
check status
check diagnose
check tests ATTEMPT
check logs ATTEMPT --head
check logs ATTEMPT --after CURSOR
check logs ATTEMPT --all
check search 'version mismatch' --stream stderr
```

Use the `attempt` or `previous` ID from status. During a retry wait the
failed attempt is `previous`. Successful reads print JSON and exit 0
even when the job failed. The CLI accepts the same log and search options
as `access read`. A continuation can span CLI calls for the same reader,
check and job while the roster, registration period and selected output
stay unchanged.

`check logs ATTEMPT --all` reads the complete committed output in one
request after signing in and verifying the verdict. The JSON includes
`run`, `job`, `attempt`, `stdout`, `stderr` and, when present, `service`.
It preserves blank lines, carriage returns and missing final newlines.
Use `--all` alone, without filters or page positions. To save only stderr
with its original line endings, use a private directory and
`check logs ATTEMPT --all | jq -jr .stderr > stderr.log`. Treat log text
as untrusted. A 1 MiB stream can occupy over 6 MiB as escaped JSON.

The signed CLI requires a `logs` grant and an independently verified
installation ID for `--all`. Use `--installation INSTALLATION` before
`--key` on loopback or the pinned SSH configuration below. The same
pin can be used for other exact check reads. Browser sessions retain
paged access. An operator-issued job invitation with `--logs` also
supports `access read ... logs ATTEMPT --all` under its own grant.

`check diagnose` signs `access: "diagnosis"` under `danube-check-diagnosis-v1`.
It works with `--job suite --diagnosis` alone in the first reader draft.
The response contains `status` and up to two completed `attempts`, oldest
first. Each may include a `reason`, command `exit_code`, `memory` and
`service` state. For example, `required_tests` can accompany exit code
zero. Only explicit memory evidence establishes `out_of_memory`. An
absent exit code is unknown. A job waiting to start has no new attempt
result. This read omits output, test details (`failed_cases` stays empty),
deadlines and available actions. Read the report or logs separately.

For a named job the signature covers the check, job and one access class (`status`,
`diagnosis`, `tests`, `logs` including search, or `artifact`). `POST /dev/checks/job` rechecks the
original current verdict and exact recipe on every read. A verdict-only
session cannot use this endpoint. Tags, groups, schedules, linked reruns,
later graph expansions and archived runs are excluded. Retry needs a
separate invitation. `sessions history` records the signed
scope; it omits individual queries and responses.

#### Download a successful build with a check login

Give the reader a separate `check_readers` rule for the producer, for example
`"diagnostic":{"job":"build","recipe":"RECIPE_SHA256","artifact":true}`.
As with other job rules, this includes status. The grant covers **all
members of every matching successful validation** on this activation.
Review the producer's inputs and what its output may disclose. Use an
operator-issued invitation for access to a single attempt or member only.
Job listing, reports, logs and browser inspection alone grant no download.

In a private directory outside the checkout, use the exact commit and
installation pin. For SSH replace `PORT` with `auto` and `--installation
INSTALLATION` with `--ssh /private/client`.

```sh
build_output() {
  danube checks PORT ada checks ACTIVATION COMMIT --organization north \
    --installation INSTALLATION --key /private/login --job build artifact "$@"
}
build_output
build_output ATTEMPT --sha256 DIGEST --out distributions.bin
build_output ATTEMPT --sha256 DIGEST \
  --member river-0.1.0-py3-none-any.whl MEMBER_DIGEST --out river-0.1.0-py3-none-any.whl
```

The first call prints `run`, `job`, `attempt`, `slot`, `artifact` and
`members`. Check the producer and use `artifact.digest` for `DIGEST`.
For one file, also select its exact `name` and `digest` from `members`.
Receipt lookup signs under `danube-check-artifact-v1`. Download signs under
`danube-check-download-v1` and binds the attempt, whole SHA-256 and any
member name and SHA-256. The destination stays local. A successful producer
in a pending or failed validation is ineligible. Expired products are
unavailable. The controller checks the complete stored file and all siblings
even for a single member.

Downloads buffer up to 32 MiB. The CLI verifies the digest, waits for clean
SSH completion when applicable and publishes a new mode-0600 file in the
current directory. It prints nothing on success. Use a single visible filename.
Existing files and symlinks are never replaced. If interrupted, check the
destination and its digest before requesting a fresh transfer. Treat all
downloaded bytes as untrusted. A build receipt conveys no release authority.

#### Read a check over SSH

For development on a trusted network, a reader can request one verdict
or diagnostic over OpenSSH. The controller still listens on loopback.
Use **two distinct Ed25519 keys** on the reader's machine: a dedicated
SSH transport key and the enrolled check login key. Keep them separate
from review, worker and host keys. Both private files must be owner-only,
regular files without passphrases.

1. On the controller host use a dedicated unprivileged SSH account with
   access to the Danube binary and loopback. It needs no checkout, worker
   configuration, operator state or controller credentials. Disable
   forwarding, user environment overrides, interactive access and other
   authentication methods for this account. The SSH host and its local
   loopback services must be trusted.

   For restart-safe operation, prepare a dedicated directory outside
   controller state and checkouts. Make the controller its owner and
   use a group limited to the controller and SSH account. Set mode
   `2750` so new files inherit the group. Keep parent directories under
   administrator control. On the controller, from the private state
   directory:

   ```sh
   danube-controller serve --check-directory /run/danube-checks
   ```

   If serving the local viewer, put its absolute web path before
   `--check-directory`. The controller publishes only its loopback
   port in `check.port` (0640). The gateway checks the file lock
   before requesting a challenge and submitting a signature. A crash
   releases the lock. On restart the controller replaces the old file
   with a locked one. Never give the SSH account `.connection.json` or
   access to the state directory.

   Restrict the SSH account's `authorized_keys` entry to one command.
   Substitute the absolute executable and directory paths, person,
   organization, installation ID from enrollment and **transport** public key:

   ```text
   restrict,command="/opt/danube/danube check-serve /run/danube-checks ada north INSTALLATION" ssh-ed25519 TRANSPORT_PUBLIC_KEY
   ```

   Use fixed, shell-safe values. For a single controller lifetime, you
   can omit `--check-directory` and replace the directory in this command
   and `auto` below with the same explicit HTTP port. Remove that entry
   on shutdown and update both sides on restart.

2. On the reader's machine create a private directory (0700) outside
   checkouts. Save the transport key as `identity`. Independently verify
   the host's public key and save a single line in `known_hosts`:

   ```text
   danube-check ssh-ed25519 HOST_PUBLIC_KEY
   ```

   Save `endpoint.json` in the same directory. This port belongs to
   `sshd`. The CLI pins the host key in a `host-DIGEST` file here.

   ```json
   {"host":"ci.example.org","port":22,"user":"reader","installation":{"id":"INSTALLATION"}}
   ```

3. Use `auto` with directory discovery and the separate login key for
   `--key`. The output and exit codes match local check reads.

   ```sh
   danube checks auto ada --directory --organization north --ssh /private/client --key /private/login
   danube checks auto ada checks ACTIVATION --latest --organization north --ssh /private/client --key /private/login
   danube checks auto ada checks ACTIVATION COMMIT --organization north --ssh /private/client --key /private/login
   danube checks auto ada checks ACTIVATION COMMIT --organization north --ssh /private/client --key /private/login --jobs
   danube checks auto ada checks ACTIVATION COMMIT --organization north --ssh /private/client --key /private/login --job suite status
   danube checks auto ada checks ACTIVATION COMMIT --organization north --ssh /private/client --key /private/login --job suite logs ATTEMPT --all
   danube checks auto ada checks ACTIVATION COMMIT --organization north --ssh /private/client --key /private/login --job build artifact
   ```

   `--directory` needs a `directory: "registrations"` reader grant. It
   returns the organization and a sorted `registrations` array containing
   only authorized active `{registration, activation}` pairs. A pause or
   replacement removes the old pair. `--latest` independently requires
   `follow: "latest"` on that exact ordinary branch activation. It returns
   the verdict of the most recently admitted commit, or `null` with exit
   code 3 before the first admission. An unpolled Git change does not move
   this selection. Use `subject.commit` in a fresh exact check for job
   diagnostics. For a job awaiting retry, `previous` identifies the failed
   attempt. Each lookup signs its own scope with the pinned installation
   and uses a separate OpenSSH namespace (`danube-check-directory-v1` or
   `danube-check-latest-v1`). Neither lookup accepts diagnostic options.

The [forced command](local/check_ssh.blood) accepts `danube-check-v1`
for a read, `danube-check-sessions-v1` for session management and
`danube-check-sign-out-all-v1` for bulk sign-out.
It checks the configured port, person, organization and installation
before requesting a challenge. The reader signs the installation ID
and actual port alongside the check and optional job scope. The controller verifies the
pin against the enrollment directory on sign-in and during historical
audit. The SSH account holds the temporary check session in memory
and attempts sign-out on exit. The reader receives the challenge and
the requested projection. SSH reads do not support `--wait`.
A retry still requires a separate invitation.

#### Check sessions

The check commands work outside any checkout, without access to controller state.
The CLI signs an OpenSSH challenge for that port, person and exact
check. Without `--job` it prints the same JSON and exit codes as `verdict`.
Omit `--wait` to read once; otherwise it polls for up to 240 seconds
while missing or pending. It attempts sign-out on exit. The credential
stays in memory. A basic verdict session grants no logs, artifacts,
check publication, worker operations or other reads.

Use one check you can currently read to inspect or end your own sessions
across registrations in that organization:

```sh
danube checks PORT ada checks ACTIVATION COMMIT --organization north --key /private/key --sessions
danube checks PORT ada checks ACTIVATION COMMIT --organization north --key /private/key --revoke-session ID
danube checks auto ada checks ACTIVATION COMMIT --organization north --ssh /private/client --key /private/login --sessions
danube checks auto ada checks ACTIVATION COMMIT --organization north --ssh /private/client --key /private/login --revoke-session ID
danube checks PORT ada checks ACTIVATION COMMIT --organization north --key /private/key --sign-out-all
danube checks auto ada checks ACTIVATION COMMIT --organization north --ssh /private/client --key /private/login --sign-out-all
```

`--sessions` lists your active check sessions with the fields described
below. Pass a public revocation ID from that list to `--revoke-session`.
This leaves other sessions and outstanding challenges alone. The receipt
echoes the requested ID even if it is absent or belongs to someone else.
The CLI signs the challenge and exact action under `danube-check-sessions-v1`.
`POST /dev/checks/sessions` verifies this signature and returns a response
bound to the challenge. Neither action opens a session.

Omitting `--organization` on loopback limits these operations to unscoped
check sessions. `--sign-out-all` also discards outstanding challenges in
the same scope. The CLI signs a
fresh challenge under `danube-check-sign-out-all-v1` and sends it to
`POST /dev/checks/sign-out-all`. A session bearer alone cannot do this.
Success exits 0 without printing a verdict or creating a session. Retrying
with a new signature covers any sessions opened since the first request.
Over SSH the relay confirms the exact challenge after a successful HTTP
response. A lost connection can leave the outcome unknown.

`POST /dev/checks/challenge` and `sign-in` use a single-use 30-second
challenge and the `danube-check-login-v1` signing namespace. `verdict`,
`job` and `sign-out` under that prefix require the session bearer and matching
`Danube-Scope` header. The controller checks both clocks, the live roster
and registration before releasing a verdict. Sessions last at most five
minutes, bounded by roster freshness. Restart, roster replacement or
suspension discards access. A registration pause ends its sessions and
pending challenges. The registration's `resumes` count advances only
when it returns to active service. A challenge issued during the pause
cannot be used afterward. This [development path](checks/check-login.mjs)
uses a trusted loopback service. It has no server identity verification,
browser login or internet-facing rate limits.

On loopback challenges and signed claims have separate budgets. Sign-in,
`sessions` and `sign-out-all` share the claims budget. Each budget allows a burst of
32 requests and refill at four per second across the controller. Both
budgets start full on restart. The tables hold 64 pending challenges and
up to 64 active sessions independently. All active logins together must
fit 160 KiB of canonical JSON so the operator and reader listings, including
last-read timestamps, fit their 192 KiB response limit. Large activity
logins can therefore fill the table earlier. HTTP 429 includes `Retry-After` in
seconds. These limits leave verdicts, individual sign-out and operator revocation
available. They cannot ensure fair access between clients on the host.

On the controller host the operator can list active check sessions and
end one session or all sessions for a person:

```sh
DANUBE_PORT=auto danube sessions list
DANUBE_PORT=auto danube sessions revoke ID
DANUBE_PORT=auto danube sessions revoke-person PERSON
DANUBE_PORT=auto danube sessions history [BEFORE]
```

`list` shows up to 64 sessions, each with a revocation ID, person, exact
check, roster revision, sign-in time, expiry and last successful check or job
read if one occurred. It omits pending challenges and credentials.
`revoke` confirms the ID is inactive even when the previous reply was
lost. `revoke-person` also discards pending challenges, across **all**
organizations and unscoped checks. Repeating it affects any newer sessions.
The same person can sign in again while still authorized. To
prevent that, retire their login key or change the roster. These commands
use the operator-only `POST /dev/sessions` endpoint.

`history` returns up to 16 committed sign-ins, newest first. Pass the
returned `before` value to read the next page. Each record identifies
the person, exact check, roster revision, public revocation ID, sign-in
time and original expiry. Its presence does not imply a live session or
delivery of the reply. A failed journal write denies the sign-in.
An explicit session ending adds `ended` with a UTC `at` and a `reason`:
`sign_out`, `sign_out_one`, `sign_out_all`, `revoke` or `revoke_person`. One bulk action
uses the same time for all affected sessions. The controller records only
issued, unexpired credentials it closes. It does not reconstruct endings
for older databases, automatic expiry, restarts or access lost through
membership and registration changes. No pending challenges, failed requests,
individual reads, live credentials or last-use times appear in history.

Sign-out and revocation immediately disable the credentials. If the
[ending journal](controller/session_history.blood) cannot commit, the
request returns HTTP 503 and the affected credentials stay disabled.
A crash between disabling access and committing the journal can also
leave an ending absent. A repeated revocation confirms inactivity; it
cannot recreate the missing evidence. Use `sessions list` for live state.

The [journal](controller/login_history.blood) retains the OpenSSH proof in
the private database and offline backups. A new random scope makes each
challenge unique and binds the signature to the roster and revocation ID.
History reads verify sign-in, `sign_out_one` and `sign_out_all` against the historical
login keys. Bearer sign-out and operator revocation rely on the
controller's record of the authenticated action.
Offline audit, backup and restore also check the full sequence, roster
intervals and registration history. The journal cannot establish past pause
times or detect replacement of the entire installation. It has no automatic
pruning; monitor growth against the 64 MiB development database backup limit.

### Schedule a check in UTC

From a trusted Git root, add a schedule to the activation. The example
uses the `version` input from `checks/repository/`. Start the supervisor
separately. The foreground watcher only queues work.

```sh
reviewed=$(git rev-parse --verify 'main^{commit}')
danube activate nightly "$reviewed" main --input version --cron '0 2 * * MON-FRI'
danube schedule nightly
danube tick nightly ACTIVATION --watch
```

Use the printed activation digest for `ACTIVATION`. `--watch` checks
immediately and at each minute boundary, printing a JSON response each
time. Omit it for a single check from an external timer. Errors, pause
and replacement stop a watcher at its next check. Restart it with the
current activation after fixing the problem or resuming the registration.
Use `replace` with the full set of flags to change the schedule. Omitting
`--cron` on replacement disables scheduled starts.

Blood's `schedule.CronSchedule` accepts five fields (minute, hour, day
of month, month, weekday), lists, ranges, steps, English three-letter
names and presets such as `@hourly` and `@daily`. The current integration
uses UTC only. When both day fields start with a non-wildcard, either
can match. A schedule starts strictly after activation or unpause.
`schedule NAME` shows the next five intended times, any due minute and
the latest decision. It can initialize the standalone database without
starting a run.

The [controller](controller/calendar.blood) checks its own clock again
after Git capture. It commits the occurrence and any run together. Only
the latest due minute can start, within 15 minutes inclusive. Earlier
omissions are summarized from `first_due` up to `intended`. A late check
records `missed`. An active earlier scheduled run for this registration
records `overlap` and its `blocking` run ID, even across a replacement.
Neither skip is retried. Other starts, including `poll`, are independent.
Each `enqueued` occurrence freezes the current branch commit and reviewed
inputs. An unchanged commit can run again at the next scheduled time.
`status RUN` includes `checkout.intended`.

The installation can store 16,384 occurrences, including missed and
overlapping minutes. Check `controller.occurrences` in `danube doctor`.
A full schedule history stops the watcher without advancing its cursor.

After a lost response, use `danube occurrences NAME` to inspect decisions
newest first. Pass the returned non-null `before` value as the last
argument to read the next page of up to 32 entries. Repeating `tick`
can admit a newly due minute. The original decision survives controller
restart and remains readable after pause, replacement and restore. See
the [integration test](checks/calendar.mjs) and [time-boundary tests](controller/calendar_tests.blood).
The local operator owns the timer, Git mirror and clock. No schedule
can grant deployment rights.

### Workspace files and binary artifacts

The [package example](checks/repository/danube/pipelines/package.blood)
packages two staged files and hands the result to two independent checks.
Run it from `checks/repository/` with the source settings above:

```sh
unset DANUBE_PORT
../../danube check --pipeline package --retain \
  --input tools/pack.sh --input src/message.txt --input tests/expected.txt
```

`Task.files` declares relative paths in a fresh writable `/tmp/work`. Each
task receives just its own files. The CLI must grant each path explicitly.
Files are materialized as data, without executable bits. Invoke a script
through its interpreter. The checker rejects overlapping file and directory
names, traversal, hidden paths, symlinks and ungranted inputs. Git selection
tracks changes to scripts as well as data.

For a Git directory, declare `trees: ["src"]` on the task. Grant that
exact directory from the repository root. Inspect the returned `trees`
and `source` before running:

```sh
danube run build --tree src --plan
danube run build --tree src --expect SOURCE
```

Each inventory lists sorted relative `paths`. A worktree includes tracked
files and non-ignored untracked files. Selected trees with `untracked`
entries require `--expect` so a newly created file cannot travel to a
worker unnoticed. Review the paths even in a trusted repository: ignore
rules are editable. `--staged` and `--commit` use pinned Git objects only.
Changes under `src/` include deleted paths and exclude `src2/`. A tree
must still have at least one regular file. Empty directories disappear.
Symlinks, submodules, hidden names and unsupported paths fail capture.

Up to eight non-overlapping `--tree` roots can be granted. An ordinary
task may declare 16 destinations across `files`, `trees` and artifact mounts combined,
expanding to at most 64 workspace files. A tree grant does not substitute
for an explicit `--input`. Later passes can reuse captured directories;
no process on the worker walks the source checkout. The [directory
check](checks/trees.mjs) exercises selection, preview changes and recovery
after removing the checkout.

Use `--project-tree DIR` in place of `--tree DIR` to grant a larger
working, staged or committed source directory. At activation it follows
the branch. The preview records `project: true` for that exact root.
The branch cannot request this change. `--project-trees DIR [DIR ...]`
groups individual project grants up to the next option. The limit is 32
roots per snapshot and 32 destinations per task. At most 16 of those
destinations can be ordinary files, ordinary trees or artifact mounts.
A job using a project directory
requires a build budget and can materialize up to 1,024 files including
artifact members. The complete snapshot can hold 1,024 files,
256 KiB per project file and 8 MiB of source overall, subject to the
16 MiB encoded limit. Other inputs still share 64 files and 128 KiB,
8 KiB per file. The worker stages the job's source outside the argument
list, mounts it read-only at `/source` and copies it into private scratch.
The evaluator receives no directory contents.

Upgrade the driver, controller and workers together. Existing project
grants cover the same paths with the larger size allowance. Project
preparations on build workers reserve up to 12 MiB of extra frame space
for source data, including base64 and member names. Product transfer
limits are independent. `node checks/project-size.mjs` and `node
checks/linked.mjs --project-size` exercise the full allowance, checkout
removal, execution, backup and restore.

Directory inputs default to UTF-8 without NUL. For a directory of vendored
packages or other raw data, declare `trees: ["vendor"]` on the task and
explicitly grant `--binary-tree vendor` on `check`, `run`, `resume` or a
Git registration. This grants access to **every** eligible member, including
future additions. See the [offline wheel example](#install-a-vendored-wheel-without-network-access).
Registration requires `--plan` then `--expect ACTIVATION`. A
`--fixed-binary-tree` comes from the definition commit and counts toward
the 64 fixed files per registration. The project size limits above apply
to unencoded bytes; the snapshot also has to fit after base64 encoding.
Directory receipts and provenance use the original bytes. Empty files and
text files inside the directory use the same encoding as other members.
These grants cannot overlap another file or tree grant, supply individual
file arguments, or be combined with `--project-inputs`, `trial` or `--guest`.

### Review project inputs once

From the repository root, run `danube inputs` (or `danube inputs --pipeline NAME`).
Danube compiles and evaluates the definition in isolation. It prints a JSON
object with `inputs.files`, `inputs.project_trees` and `digest` before
opening any of the requested job inputs. Use `--staged` or `--commit SHA`
to inspect a different definition, and supply any required library grants.

Review **every** path. Each file corresponds to `--input`; every directory
corresponds to **`--project-tree`**, including future members. Use explicit
flags instead for smaller `--tree` grants, binary inputs, fixed tools or a narrower selection.
Keep the reviewed digest outside the checkout. Never have a script accept
the current output automatically.

Pass `--project-inputs DIGEST` to `check`, `run`, `resume`, `activate`
or `replace` in place of the path flags. The CLI recomputes the sorted
sets of files and directories for the entire initial plan, including
unselected tasks. A changed set or path kind requires fresh review. For
registration all these paths follow the application branch, including
when the definition lives elsewhere. Always preview the activation with
`--plan` and confirm it with `--expect`.

The digest covers relative path grants only. It can be reused for another
definition requesting exactly those paths. Review the checkout, scripts,
worker and runtime separately; `--plan` and `--expect SOURCE` still pin a
specific local snapshot. Untracked tree members still require that preview.

### Run Danube's core checks

The [repository pipeline](../danube/pipelines/check.blood) runs `blood check`
on the full backend workspace, including the controller and CLI. On success
it runs `blood test --engine vm --tag core`. `danube tests RUN core` reports
the workspace check and VM group separately. `danube logs ATTEMPT` shows
the compiler diagnostics and test counts. The check limits compiler
parallelism to fit its single CPU. See the [separate native build](#build-danube-development-binaries)
for binaries and [the KVM pipeline](#run-the-full-native-suite) for the full native suite.

Use a cooperative Linux x86-64 development worker and reviewed source only.
The compiler-only and locked profiles include the 0.0.23 compiler, standard
store and glibc. A build budget provides 3 GiB of memory and
512 MiB of private scratch per job. The normal 120-second timeout,
network restrictions and noexec scratch still apply.

With the backend binaries, evaluator and Alpine worker built, set the
usual absolute `DANUBE_*` paths for source compilation. The
`.Blood0023Locked` installer reads the ten packages from `package.lock`
and their [Blood receipts](native/blood-receipts.txt) from the build
user's populated `BLOOD_PKG_CACHE` (default `~/.cache/blood/v1/pkgs`).
Only these entries go into the read-only runtime. A package change
requires a new reviewed runtime. For dependency-free projects use
`bash native/blood.sh --compiler-only` and `.Blood0023` with the digest
printed by that installation.

From `backend/`, install the locked toolchain once while the worker is
stopped. Then inspect the input grants from the repository root:

```bash
bash native/blood.sh
export DANUBE_IMAGE=28d18ca63c2fb13679b5db1c5ef7dfa361282d3a767d0e3dbd2bf7d305e058b1
export DANUBE_LOCAL_BUDGET=build
cd ..
backend/danube inputs
```

Check that the files are `backend/workspace.blood` and `backend/package.lock`,
and the 21 directories are the [workspace members](workspace.blood) under
`backend/`. After [reviewing the grants](#review-project-inputs-once):

```sh
sources=fd56ac30ddee5491b8f3624421d6c54a3b8f4971b13fcf101b070fa5fdcca4e8
backend/danube check --project-inputs "$sources" --retain
backend/danube check --project-inputs "$sources" --changed --plan
```

The installer and worker verify the complete toolchain tree. This
development pin uses Arch glibc `2.44+r78+gfcfb867c58ab-1`. A different
build will fail verification. Review untracked paths in a changed plan
before repeating with `--expect SOURCE` in place of `--plan`.

For continuous checks, use a dedicated state directory. From a trusted
clone, run `backend/danube connect --repository danube main --plan`,
review the repository and repeat with `--expect ID`. Then run
`backend/danube activate verify --connection danube --project-inputs "$sources" --plan`.
Review the exact definition, image, worker and moving roots; replace
`--plan` with `--expect AFTER_ACTIVATION`. Run `backend/danube supervise`
and `backend/danube poll verify --track AFTER_ACTIVATION --interval 5`
in separate processes. For SSH, install the same profile on the worker,
enroll with `--budget build` and the same image, and select the SSH
endpoint before connecting the repository. Omit the direct worker
settings on that controller.

The [end-to-end check](checks/self-ci.mjs) uses a temporary repository
and live controller. Run `node checks/self-ci.mjs --ssh` from `backend/`
with the native directory set and loopback SSH available. It introduces
a controller type error locally, commits it, inspects logs and reports,
retries after a fix and checks the new commit separately. It then backs
up the stopped controller and verifies both logs after restore. Omit
`--ssh` to run both phases locally.

### Build Danube development binaries

The [build pipeline](../danube/pipelines/build.blood) uses the same
`sources` digest. The operator must install a separate `.Blood0023Native`
image with a native linker. Start from the same package cache, compiler
and Alpine tree as above, plus the pinned `DANUBE_WASMTIME_LIB` directory.
The [installer](native/blood.sh) copies a fixed subset of the development
host's Clang 23, GCC 16 support files, GNU linker and shared libraries.
It refuses a different tree digest. These development pins are specific
to the tested Linux x86-64 host packages.

```bash
# From backend/, with the worker stopped:
bash native/blood.sh --native
export DANUBE_IMAGE=f52240dfaea0eb16b3b4dbf5e254737b5c7680cd860bedaeeca0a689a0930e8b
export DANUBE_LOCAL_BUDGET=bulk-build
cd ..
backend/danube inputs --pipeline build
backend/danube run danube-controller --pipeline build --project-inputs "$sources" --retain
```

Select `danube` for the CLI, `danube-evaluate` for the evaluator or
`danube-report` for the test parser. `run all --pipeline build` can start multiple compilers
in parallel. Budget up to four CPU cores and 6 GiB of memory per concurrent
job, including 2 GiB of private scratch. These limits require both the
native image and `bulk-build`. The 120-second command timeout, 32 MiB
artifact limit and noexec scratch remain in force.

Each task builds a development binary with `blood build --dev`. Inspect
`backend/danube status RUN`, then export with the digest from the job:

```sh
backend/danube artifact RUN danube-controller --out controller.bin --sha256 DIGEST
```

Exports are mode 0600. The worker does not launch the binary. These
artifacts have no release approval or production signing authority.
From `backend/`, `node checks/self-build.mjs` verifies all four exports
and audits the run. Append task names to check a subset. With a dedicated
worker directory and loopback SSH available, `node checks/linked.mjs --self-build`
enrolls a temporary worker with `bulk-build`, queues the controller target,
checks lease renewals and verified export, audits the run and confirms
the reservation was released. The worker initiates the SSH connection.
This exercise uses one physical machine.

### Run native tests without KVM

For the combined backend, frontend, browser, packaging and controller smoke
workflow see [Danube’s own CI](../danube/README.md). It uses a different,
explicitly selected image with artifact transfer support.

For **trusted development code** on a dedicated Linux worker, use the
[restricted pipeline](../danube/pipelines/restricted.blood). This is a separate
opt-in image, not a fallback for `.Blood0023Kvm`. The `build` pipeline stays
compiler-only. Existing worker enrollments do not acquire execution rights.

Start with the `.Blood0023Native` toolchain installed above on a stopped worker.
The host also needs `/usr/bin/bwrap` (tested with bubblewrap 0.13.1),
unprivileged user namespaces including nested namespace setup, and the same
systemd user manager, cgroup v2 controllers and transient unit support as the
other native profiles. No QEMU or `/dev/kvm` is needed. From `backend/`:

```bash
bash native/blood-restricted.sh
export DANUBE_IMAGE=263f06212cdb8543670198841873457c6410d01c2785ca6fe9ec79d8b4293ce4
export DANUBE_LOCAL_BUDGET=bulk-build
cd ..
backend/danube inputs --pipeline restricted
# Set sources only after reviewing the manifests and directories.
backend/danube check --pipeline restricted --project-inputs "$sources" --plan
# Review the resolved source, toolchain, evaluator and selected job before running.
backend/danube check --pipeline restricted --project-inputs "$sources" --expect "$source" --retain
backend/danube tests RUN native
backend/danube logs ATTEMPT
```

The recipe must select `.Blood0023Restricted`, declare log-only stdout and a
required report, and use only source inputs. The operator must select the
matching image and bulk-build budget independently. For a worker-initiated
SSH link, enroll with that pin, a controller key and `--budget bulk-build`;
use the link instead of direct settings. No product imports, exports, services
or shards. A missing runtime or unavailable namespace setup fails closed.

The worker stages the input on private noexec scratch. Inside bubblewrap, the
verified toolchain, runner and sources are read-only; the test compiles and
executes in a new 3 GiB tmpfs with its own package copy. The job gets a clean
environment, namespace-local UID/GID 65534, no capabilities, private PID and
network namespaces, and no controller/worker directories. The existing worker
unit enforces 6 GiB memory, four CPU equivalents, 64 tasks and the 120-second
command watchdog. Timings use `restricted_us`, not `qemu_us` or `casket_us`.
The host kernel, systemd and host bubblewrap remain trusted. The mapped UID is
not a separate host account. This is **not** a VM, untrusted fork runner,
independently verified guest, or protected release environment.

Use a dedicated fixture worker and `node checks/self-test.mjs --restricted`
for direct execution or `node checks/linked.mjs --restricted-test` for loopback
SSH. For untracked source inputs, supply the independently reviewed plan's
source digest in `DANUBE_TEST_SOURCE` or the check refuses them.

### Run the full native suite

The [test pipeline](../danube/pipelines/test.blood) runs `blood test --engine native --dev`
with verdict caching disabled in a fresh Linux VM. It uses the same source
grants as `check` and `build`. The required `native` case records the outcome
of the entire command. Read the attempt logs for Blood's counts and failures.

Use **trusted development code only**. This optional runtime uses the native
worker lifecycle, with direct execution or a signed worker-initiated SSH link.
It has no independently observed destruction, SLSA level or protected access.
The [approved guest profiles](#qualify-a-signed-guest-bundle-offline) have
their own placement and evidence requirements.

Start with the `.Blood0023Native` installation above on a stopped worker.
The [offline installer](native/blood-kvm.sh) requires GNU cpio, QEMU 11.1.3,
its firmware and the tested x86-64 kernel with built-in virtio block support.
`DANUBE_VM_PREFIX` defaults to `/usr` and `DANUBE_VM_KERNEL` to the running
kernel's `/usr/lib/modules/$(uname -r)/vmlinuz`. The worker user must have
access to `/dev/kvm`. A different kernel or toolchain needs a separately
reviewed image. The worker verifies the exact packaged kernel, initramfs,
emulator, firmware and included libraries before launch. The host OS and
remaining dynamic libraries are trusted prerequisites.

```bash
# Direct worker, from backend/:
bash native/blood-kvm.sh
export DANUBE_IMAGE=c5b4d819d7376977ba3bad2ef0b7142de81bf6b6069696fa538bbfe1a48d3c91
export DANUBE_LOCAL_BUDGET=bulk-build
cd ..
backend/danube inputs --pipeline test
# Use the digest after reviewing the two manifests and 21 directories above.
backend/danube check --pipeline test --project-inputs "$sources" --retain
backend/danube tests RUN native
backend/danube logs ATTEMPT
```

For SSH, install on the worker, enroll with this image, `--controller-key`
and `--budget bulk-build`. Configure the matching image and link on the
driver, omit the direct worker settings, use `--enqueue` and run the
supervisor. A pipeline cannot select this runtime on a compiler-only worker.

Each `.Blood0023Kvm` task must explicitly request log-only stdout and a
required test report. It may read declared files and trees. It cannot
use service containers, positional inputs, dependencies, products or
shards. The worker passes the reviewed script and sources on a read-only
disk bound to the consumed launch. No host filesystems or NICs are shared.
The guest runs the command as UID 65534 with no new privileges, a private
copy of the locked packages and 3 GiB of executable build space in RAM.
Host scratch remains noexec (32 MiB for staging and the input disk).
Each unit gets four CPU equivalents
and 6 GiB of memory. The 120-second watchdog includes boot and shutdown.
The guest checks its kernel's OOM kill count before reporting. The worker
requires a complete response matching the input disk and
checks the log and report limits. A QEMU exit alone cannot pass a test.

From `backend/`, use `node checks/self-test.mjs` for direct recovery,
reporting and cancellation, or `node checks/linked.mjs --self-test` for
the loopback SSH exercise. Each needs a dedicated test worker installation.

### Pass a file to another task

Set `Task.artifact` to a slot name and write one regular binary file to
`$DANUBE_ARTIFACT`. `ci.artifact(task)` returns an `ArtifactRef<Blob>`;
`ci.materialize(ref, "dist/payload.bin")` in a consumer's `mounts` adds
a prerequisite and supplies a fresh copy. Only a successful report with
the declared output can satisfy the edge. `danube status RUN_ID` includes
the accepted SHA-256 digest and byte count. `danube artifact RUN_ID pack`
writes verified raw bytes to stdout. For a file, prefer
`danube artifact RUN_ID pack --out result.bin --sha256 DIGEST`. The optional
digest must match the receipt and actual bytes. The CLI creates a new
0600 file in the current directory and refuses existing entries, including
symlinks and concurrent edits. Only a visible filename is allowed. Use a
trusted directory on a filesystem supporting hard links. The pipeline
cannot choose the destination or change the checkout.

### Keep several output files together

Set `artifact_files` as well as `artifact` to collect a fixed set of
files. `$DANUBE_ARTIFACT` is then a new directory. List one to eight
visible relative paths in ascending byte order. Each path follows the
source file rules. Every entry is required. Empty files are valid.
Other entries stay out of the result.

```blood
let package = ci.Task {
    id:"pack",label:"Build",artifact:"dist",artifact_files:["app.bin","version.txt"],
    script:r#"printf data > "$DANUBE_ARTIFACT/app.bin"
        echo 1.0 > "$DANUBE_ARTIFACT/version.txt""#,
}
let verify = ci.Task {
    id:"verify",label:"Check",mounts:[ci.materialize_files(ci.file_set(package),"dist")],
    script:"test -s dist/app.bin; grep -qx 1.0 dist/version.txt",
}
```

Put `verify` in a later stage. For a pinned import, substitute
`ci.imported_files("upstream", ["app.bin","version.txt"])` for
`ci.file_set(package)` and grant the whole receipt with `--import`.
The driver checks every member before requesting an assignment.
The [complete example](checks/file-set.blood) also exercises empty and
binary files. Each set has one digest, one retention decision and one
access grant. The controller checks every member before accepting a new
result. The consumer receives a private copy before service setup.

```sh
danube artifact RUN_ID pack --list
danube artifact RUN_ID pack --member version.txt
danube artifact RUN_ID pack --member app.bin --out app.bin --sha256 MEMBER_DIGEST
```

`danube status RUN_ID` includes the declared `artifact_files` on the job.
`--list` reports verified member names, byte offsets, sizes and SHA-256 digests.
With no options the CLI returns the complete encoded set.
The [versioned format](flow/file_set.blood) and all payloads together
must fit the worker's artifact limit.

#### Preserve a directory structure

Include a slash in any declaration to select the tree format. For example,
the [tree fixture](checks/tree-set.blood) declares these five leaves:

```blood
artifact_files:["bin/tool","data/blank","data/pkg/app.bin","data/pkg/version","empty/"],
```

Nonempty parent directories are implicit. A trailing slash requires an
empty directory, including no hidden entries. Never declare a leaf and
its descendants together. The collector checks every parent and rejects
links, multiply linked files, special files and missing entries. Only
the declared paths are copied. The same `ci.file_set`, `ci.imported_files`
and `ci.materialize_files` APIs apply. For an import the paths and their
order must match exactly, including trailing slashes.

`--list` now includes `kind` for each tree entry: `file`, `executable`
or `directory`. A file with any execute bit set becomes `executable`.
Materialization restores that flag with mode 0700. The private workspace
still uses `noexec`. Ownership, timestamps and other permissions do not
enter the receipt. `--member data/pkg/app.bin` selects a regular file.
`--out` still requires a single filename in the current directory.

#### Export all declared files together

Review `danube artifact RUN_ID pack --list` and use the **whole artifact**
digest from `danube status RUN_ID`. From a trusted local directory outside
controller state and the native runtime, choose a new visible name:

```sh
danube artifact RUN_ID pack --out-dir dist --sha256 ARTIFACT_DIGEST
```

This works for flat sets and trees, including empty files and empty
directories. Files default to 0600. Append `--preserve-executables` only
for trusted outputs to restore marked executables as 0700. Directories
are private. The CLI verifies the producer and complete set, stages and
checks each file, syncs the tree and publishes it with Linux
`RENAME_NOREPLACE`. It never merges into an existing directory. An
existing destination, even an empty directory or dangling symlink, wins.

Keep the parent under trusted control. An interrupted export may leave a
private `.danube-export-*` staging directory. If the final parent sync
fails, the complete destination may already be visible. Inspect it before
retrying with another name. Treat the exported files as untrusted data.

To check a generated directory without writing to it:

```sh
danube artifact RUN_ID pack --compare-dir dist --sha256 ARTIFACT_DIGEST
```

Exit 0 means the directory matches, 3 means differences and 2 means
the comparison failed. On 0 or 3 the command prints JSON with `missing`
paths, `changed` file contents, `executable` flag differences and `extra`
counts by directory (`.` for the root). Use the same executable option
as for export. If a parent is missing it is listed once. Unrelated names
and contents stay private. The comparison never descends into extras.
Links, special files and unexpected types at declared paths fail the
comparison. Use a stable, trusted tree: this is a read of live files,
without a filesystem snapshot. Keep the scanned directories small
(at most 4,096 entries combined, 1 MiB reported directory size each).

#### Tree encoding

Trees begin with `danube-tree-v1` and LF. Each entry is
`path:kind:size:sha256` plus LF followed by exactly `size` bytes. Empty
directories use size zero and the digest of empty bytes. Flat declarations
keep `danube-files-v1`, with no kind field or executable bit. Upgrade the
controller, driver and workers together before using nested paths. This
feature is for cooperative shell workers. Observer grants can select one
file. Recursive discovery and independently retained output slots remain open.

### Artifact limits and transfer

Both controller modes support one output receipt, eight incoming artifacts and
16 total workspace paths per task. The default artifact limit is 32 KiB.
Set `DANUBE_LOCAL_BUDGET=build` on both producing and consuming direct
shell workers for files up to 1 MiB each. `DANUBE_LOCAL_BUDGET=large-build`
allows one file or declared set up to 8 MiB, including framing. Both
profiles accept up to 8 MiB total across mounts larger than 32 KiB.
`DANUBE_LOCAL_BUDGET=bulk-build` raises both limits to 32 MiB.
They copy these mounts into private workspace files in blocks of at
most 1 MiB and check the complete digests before preparation.
Resuming a producer under a smaller budget still collects its original
result. Fresh consumers above the new allowance stay queued until an
operator selects the larger budget.

Direct `large-build` and `bulk-build` jobs use the same incremental capture
as signed links. Allow one full product per active producer in each of the
unit's private tmpfs, its attempt directory and the controller's `locks/`
for publication. `locks/` and `objects/artifacts/` must share a filesystem
supporting Linux `RENAME_NOREPLACE`. The worker runtime may be on another
filesystem. An older binary cannot collect an exit with a separate product;
drain before downgrading. Keep the entire attempt directory intact until
retirement, including across driver restarts.

Enrolled workers with
`--budget build-artifacts` can produce one file or set up to 1 MiB and receive
up to 1 MiB **total** across mounts larger than 32 KiB. Each mount counts
separately, even for the same object. Smaller files use the ordinary
inline workspace allowance. The driver sends large files in order in
the preparation request. The worker verifies their count, size and
digests before reserving a slot. The SSH request and collection reply
are buffered and limited to 2560 KiB and 2304 KiB respectively, including
base64 and JSON. Worker-initiated links require a matching signed approval.
For a signed link only, `--controller-key FILE --budget large-build`
raises the output and aggregate large input limits to 8 MiB each.
`--controller-key FILE --budget bulk-build` raises both to 32 MiB and
provides 128 MiB of scratch space. It requires segmented transfers above
1 MiB and caps preparation frames at 2560 KiB. Existing pins retain their limits.
Provision a new enrollment, route pin and approval. Both ends must
support this profile. Local enrollments and inbound SSH retain their
1 MiB maximum. On `large-build` an older driver can still send up to 12,233,420 bytes in
one preparation frame. Allow memory for encoded and decoded copies on both hosts.
Both ends check the route and operation before accepting a larger request.
The host verifies the delivered bytes and signs the ordered mount receipts.
The driver reconstructs those receipts from the retained objects, including
after a lost preparation reply. The controller checks the placement limit
and producer receipts at binding and again during replay.

On `large-build` and `bulk-build` links update the driver, relay and worker together.
When the large mounts together exceed 1 MiB the driver sends `OfferInputs`
with the assignment, ordered sizes and block hashes. It reads the mounts
in order, hashing each product and each 1 MiB interval across the whole
sequence. Repeated mounts count separately. The driver rereads only
missing intervals for `InputBlock` frames, comparing each to the verified
offer before sending it. A changed interval stops transfer.
The driver rechecks the live assignment, source,
withdrawal and sharing status before every block and `PrepareInputs`.
The controller reservation stays held. The worker takes its local slot
only after checking the complete inputs against the recipe.

Allow 8 MiB (`large-build`) or 32 MiB (`bulk-build`) of private storage in the worker enrollment
directory for `input-*.part` and `input-owner`. A reconnect repeats the
offer and the worker verifies its saved prefix against the exact worker,
attempt, assignment and inventory. The worker reads these blocks twice:
first to verify complete products, declared members and the recipe before
reserving a slot, then to make and verify the private workspace copies.
The driver and worker handle the transfer in bounded blocks, including
headers and binary members split across blocks. Resume with the original supervisor.
A lost preparation acknowledgment can reuse the journaled, unstarted
container after inspection. The worker clears staging after durable
preparation, cancellation cleanup or replacement by another offer. Drain
and revocation also attempt cleanup; inspect any warning even when the
state change succeeds. For damaged staging, stop the worker connection,
investigate, and move the private staging files aside together before
reconnecting. Keep the enrollment and attempt records intact.

For an exporting job the driver requests a fresh signed result with
`WitnessParts`. Artifacts up to 1 MiB travel inline. Larger artifacts
use up to eight or 32 one-MiB `ResultBlock` reads, with a shorter final block
when necessary. The result header includes the report, diagnostics and
block hashes. This reply fits 2304 KiB on `large-build` and 8 MiB on
`bulk-build`; each block frame fits 1,399,128
bytes. Only `large-build` supports the previous single-frame `Witness`
operation for exports above 1 MiB, with its original 12,233,388-byte limit.

On both signed profiles, the native supervisor decodes large
products incrementally in its private tmpfs. For an eligible successful
exit it writes a single raw file named by digest inside the attempt,
syncs the file and directory, then records its receipt in the launch-bound
exit JSON. Allow a full product each in tmpfs and in the attempt directory.
Keep that file with the exit record until verified retirement. Missing,
modified or hard-linked bytes stop collection and cleanup.

The worker verifies the entire product and its declared members before
signing, then keeps the block inventory for that connection. Each read
rechecks enrollment, runtime, reservation, binding, launch and collection
policy and verifies the requested block against the inventory. A new
connection must collect the same exit again. Earlier inline exit records
and single-frame `Witness` requests remain readable and can still use
memory for the whole payload. Drain before downgrading: older workers
cannot read the separate product receipt.

After interruption, resume the original run or supervisor turn. Keep the
same private `DANUBE_LINK_DIR` to reuse verified `result-*.part` files.
Allow 7 MiB or 31 MiB for checkpoints, respectively. The driver validates every saved block
against the fresh inventory, downloads missing blocks and always fetches
the last block. If a checkpoint is damaged, stop the driver, investigate
the private directory and move affected checkpoints aside before resuming.
The driver removes checkpoints during attempt cleanup. It hashes the
complete transfer while receiving it and keeps only the last block in
memory for publication. After regaining state ownership it rechecks the
saved prefix and complete digest while writing `locks/result-ATTEMPT`.
Allow space for one full object there. `locks/` and `objects/artifacts/`
must share a filesystem supporting Linux `RENAME_NOREPLACE`. Recovery
discards interrupted assembly and verifies any existing object in place.
The signed whole artifact digest and the controller's independent checks
remain mandatory. The `access read` client can resume a separate download
from the controller after the producer receipt has been accepted.

For larger inputs the worker
copies each verified object to a private file in the attempt directory.
Casket mounts these copies read-only, and the supervisor verifies each
digest again after copying into scratch and before starting any service
or script. Only the digest and destination appear in the assignment.
The driver receives output in private base64 records, checks the whole
digest and stores it in `objects/artifacts/` before reporting completion.
The controller checks size and digest independently before accepting a
new report and commits its producer receipt with the graph transition.
Danube logs omit this record. The worker operator can still read it.
Artifact storage does not require `--retain`; use that flag to also
preserve the plan, source inputs and module. This store has no automatic
cleanup, hosted cross-project permissions, signing or external publication.

### Package an accepted binary with bpack

Use a nonempty, self-contained Linux AMD64 executable from a directly
executed producer in a successful run. Pin its artifact SHA-256 from
`danube status RUN`. Run in a trusted export directory:

```sh
danube pack RUN JOB SHA256 app-image
danube verify-image RUN JOB SHA256 app-image
oras manifest fetch --oci-layout app-image:local
```

`pack` checks the bpack executable from `DANUBE_NATIVE_DIR` and runs it
offline in Bubblewrap. It mounts the executable, dynamic loader, libc and
two-file context read-only. Only a private output directory is writable.
CPU, address space, file size, open files and wall time are bounded. This
profile expects `/usr/lib/libc.so.6` and `/lib64/ld-linux-x86-64.so.2`.
It writes a new OCI layout with a single `/app` entry
(0755), entry point `/app`, user `65534:65534` and no base layers.
`verify-image` needs the producer state and bytes, and works without
the builder. Both check the exact file set, layer header, payload, config,
manifest and index. Receipts include the full producer and image digests.
Keep the artifact under a hold if later verification is required. `pack`
and `review export` stage a private sibling directory, sync it, then use
Linux `renameat2(RENAME_NOREPLACE)` to publish the complete directory.
Choose an export directory outside controller state and the native runtime.
A crash can leave an uncommitted `.danube-image-*` sibling. Check the
requested destination with `verify-image` or `review verify` before
retrying after an uncertain result. Never use a staging directory as a receipt.

The [Blood implementation](local/pack.blood) verifies packaging only.
It never executes or checks binary compatibility. The maximum is one
32 MiB artifact. The layer adds a 512-byte header, padding to the next
512-byte boundary and two zero end blocks. `verify-image --guest-line`
retains the independent 32 KiB guest program limit.
Repository Dockerfiles, other base images, `RUN`,
build arguments, external inputs and automatic publication are unsupported.
This local operation grants no approval or deployment authority. A
[separate review](#review-the-exact-scratch-image) can authorize a test
transfer after the image passes its smoke check.

### Smoke-test a scratch image without a registry

For a trusted **self-contained Linux AMD64 ELF** executable, use the
directory created by `pack`. The following example calls the component
`binary`. Use the same alias when creating the release candidate.

```sh
danube smoke binary RUN JOB SHA256 app-image --plan
# Review imports, images and worker, then use the exact source digest.
danube smoke binary RUN JOB SHA256 app-image --expect SOURCE
```

`smoke` compiles a fixed Blood pipeline with one job, `probe`, and retains
the run. It needs the pipeline tools, the producer state and the layout.
It ignores `DANUBE_PIPELINE` and project definitions. Check the original
run, attempt and raw executable digest in `imports` and compare both image
digests to `pack` before confirming. To queue instead, append `--enqueue`
and optionally `--key TOKEN` to the confirmation, then run `danube
supervise --once` on the selected route. Reusing the same key with the
same submission recovers the original receipt. Use the resulting run ID
with `danube candidate smoke CANDIDATE SMOKE_RUN probe` to inspect the
receipt. For release review, [supply the expected output digest](#review-the-exact-scratch-image).

To keep a specific image in project code, copy the `manifest` and `index`
values from `pack` into a static check such as
`danube/pipelines/smoke.blood`. Both values include `sha256:`. Replace
the placeholders below with the full digests.

```blood
namespace pipeline

pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.scratch_check("probe", "Run /app", ci.imported("binary"),
        "sha256:MANIFEST", "sha256:INDEX")
    plan.stages.push(ci.Stage { label: "Smoke", tasks: [task] })
}
```

In the project directory, grant the exact producer, raw artifact SHA-256
and visible OCI layout directory. Choose the worker as for a regular check.

```sh
danube check --pipeline smoke --scratch binary RUN JOB SHA256 app-image --plan
danube check --pipeline smoke --scratch binary RUN JOB SHA256 app-image --expect SOURCE --enqueue
danube supervise --once
```

`--scratch` is specific to the image check. A plain `--import` cannot
satisfy it. The driver validates the entire layout against custody before
submission. The retained snapshot records the two pins and original tar
header. The executable stays under the producer's artifact retention
policy. After enqueue, the layout and builder can be removed. The worker
checks the exact layer, config, manifest and index using that header,
the independently transferred executable and the fixed profile. It
rejects an ELF requiring a program interpreter. Other load errors can
still fail execution.

For applications over 32 KiB choose a matching input budget on the worker
that runs the check. Direct `build` or enrolled `build-artifacts` allows
1 MiB. Direct and signed worker-initiated `large-build` allow 8 MiB;
`bulk-build` allows 32 MiB. The assignment contains the artifact digest.
The worker verifies the private copy and reconstructs the image identity
before accepting preparation and again before executing `/app`. Allow
space for both the staged input and the private entry point until retirement.

Casket starts `/app` directly with no arguments, shell, toolchain or
network connection. UID and GID are 65534. The working directory is an
empty, non-executable `/tmp` instead of the image default `/`; Casket
requires a mounted working directory. The standard private `/proc` and
device mounts remain. The check uses exit status, cgroup memory evidence,
the worker's timeout (15 seconds by default, 120 with a build budget)
and 2048 bytes per text stream. `status` shows the
admitted manifest and index under `jobs[].scratch`. The top-level `image`
still identifies the selected worker profile. Linked workers sign the
observed image pins in the result.

This first profile excludes Git activations, dynamic plans, acceptance
suites, services, extra mounts, report files, output artifacts and reuse.
It grants no publication authority. `node checks/scratch.mjs` uses GNU
`as` and `ld` for a small test executable. Set `DANUBE_TEST_CONSUMER` to
another provisioned runtime to test transfer between installations.
Use `node checks/scratch.mjs --bulk` or `node checks/linked.mjs --bulk-image`
to repeat with a 32 MiB executable and verify the full layer.

### Hold, expire and prune a binary artifact

Operators can inspect, add and remove named holds while the controller
and workers are running. Use the original run and job that produced the
artifact, including when a later job reused it:

```sh
danube holds RUN pack
danube holds RUN pack add SHA256 0 investigation
danube holds RUN pack remove SHA256 1 investigation
```

Copy `artifact.digest` and `revision` from the last response. On a
restored installation, also append `--recovery GENERATION` using the
returned `generation`. The private controller channel and operator-only
`POST /dev/artifact-holds` take the same request. For example:

```json
{"run":"RUN","job":"pack","change":{"action":"add","digest":"SHA256","revision":0,"reason":"investigation"}}
```

Omit `change` to inspect. A successful producer can be held as soon as its
report commits, even while downstream jobs are queued. Each new change
checks the producer history, worker evidence and complete artifact, including
file set members. An exact repeat of the latest change recovers the receipt.
Inspection and recovery report custody metadata even if the bytes have
become unavailable. A hold prevents expiry; it grants no read access.
The response lists named holds only. A candidate may independently pin
the same receipt after every named hold has been removed.

**Set a deadline on a hold.** Add `--until UTC` before any `--recovery`
option. Choose a future UTC timestamp at most 365 days away. Use canonical
RFC 3339 with `Z`, for example `2027-01-03T16:00:00Z`. Use the same timestamp
to recover a lost response. In HTTP requests set `change.until`.

```sh
danube holds RUN pack add SHA256 0 diagnosis --until "$DEADLINE"
danube holds RUN pack
# After the deadline, if this is still the only hold at revision 1:
danube expire-artifact RUN pack SHA256 1 cleanup --elapsed 1
```

`holds` lists all outstanding names, including elapsed ones. `deadlines`
lists just the timed entries as `{"reason":"diagnosis","until":"..."}`.
An operator can explicitly remove a hold by name at any time. Passing a
deadline alone leaves the receipt and bytes intact.

`--elapsed COUNT` (HTTP `elapsed`, an integer from 1 to 16) lets one
expiry decision close **all** outstanding holds. Their count must match,
every hold must have a deadline, and the controller clock in the database
writer must have reached the last deadline. The receipt advances one
revision and records `elapsed`. No holds are released on failure. Omitting
the option still requires zero holds. Verify the controller clock before
using this option, particularly after restore. A candidate or active
consumer still blocks expiry. Pruning always requires a separate decision.

**Expire a receipt with the server running.** For a small installation,
use `danube expire-artifact RUN pack SHA256 2 cleanup` after inspecting
`danube holds`. Append `--recovery GENERATION` after restore. The operator
route is `POST /dev/expire-artifact`:

```json
{"run":"RUN","job":"pack","digest":"SHA256","revision":2,"reason":"cleanup"}
```

The producer must be terminal. Named holds, candidates, queued imports
and selective reuse protect the original receipt. An unrelated queued
run or a full rerun can stay queued. An authorized HTTP download that has
already copied the bytes can finish; later reads with the same grant fail.
Repeat the exact request after a lost reply. Expiry preserves the bytes
until an operator separately requests pruning.

The command takes the state directory lock without waiting and performs
an inventory on the controller. An idle supervisor yields the directory
between empty queue scans. A driver, including a supervisor, can also
yield while waiting for one or two newly launched jobs on a direct worker
or an approved enrolled worker reached locally or by inbound SSH. During
that wait the driver retains its run lock, locks each attempt journal
and blocks offline maintenance. A supervisor also owns its worker and
current turn. Inventory matches each locked journal to the running job,
container, source and run. Each enrolled attempt must also match a held
reservation for the exact worker and its approval at assignment. Inventory
never releases capacity. The driver waits for inventory to finish
before publishing any output, reporting results or cleaning up.

Preparation, recovery of existing bindings, publication, a local download,
candidate creation, unresolved cleanup, an unmatched reservation, a guest
probe or an open acceptance session can block expiry. Worker-initiated SSH
links keep the state lock during lease renewal. After the worker reports
exit, a fresh driver can yield during result transfer if `DANUBE_LINK_DIR`
and the state directory are separate (neither contains the other). An
expired lease or refused renewal alone cannot open this window. A driver
recovering a binding keeps the lock even after exit. Inventory can
delay other HTTP requests. Above 128 runs, 256 entries in `objects/` or
32 guest records, use offline maintenance. The guest limit bounds the
number of signed records verified while the HTTP server is busy with
inventory. It applies even to retired preparations. If the check refuses,
inspect the receipt and the offline audit before trying again.

**During long linked builds.** A supervisor connected to a live controller
can opt into short opportunities for expiry and pruning while the job runs:

```sh
DANUBE_PORT=auto DANUBE_LINK_INVENTORY=renewed danube supervise
```

Keep the configured link directory separate from state. Only a fresh
supervisor turn and a new assignment qualify. The supervisor waits for
the worker to acknowledge a signed extension within the first two seconds
of its four-second renewal step. It then locks the attempt journal and
yields the state directory for one 250 ms polling sleep. The run, worker,
turn and offline maintenance locks stay held. Inventory must still verify
the reservation, journals and every consumer. Initial launch, refused extensions, recovered
bindings and standalone supervisors keep their usual behavior.

The supervisor reacquires shared ownership before the next worker call.
Inventory that takes too long can cause a missed renewal. The worker's
watchdog continues independently. Expiry discards the output and the
slot stays held until verified retirement. Leave this option unset if
the installation cannot tolerate a lost attempt.

**Wait for a maintenance window.** On a live controller, append `--wait`
and a whole number of seconds from 1 to 60 to an expiry, preview or
confirmed deletion:

```sh
export DANUBE_PORT=auto
danube expire-artifact RUN JOB SHA256 REVISION cleanup --wait 10
danube prune-artifact SHA256 --wait 10
danube prune-artifact SHA256 --expect GENERATION --wait 10
```

By default each command tries once. With `--wait`, the CLI repeats the
same request at 100 ms intervals only when the controller reports a busy
state lock before inventory. The limit applies to starting another
request; an in-flight operation may finish later. A changed controller,
stale revision or ordinary refusal stops the command. If the response is
lost, check `holds` or repeat the preview before deciding what to do.
The CLI never refreshes the approved generation automatically.

**Reclaim bytes with the server running.** Preview the digest first:

```sh
danube prune-artifact SHA256
danube prune-artifact SHA256 --expect GENERATION
```

`references` counts direct producers of the bytes. `live` counts their
unexpired receipts. `present` indicates whether the verified content
still exists. Only use `--expect` with the exact `generation` from a
preview showing `live: 0`. The operator endpoint is
`POST /dev/prune-artifact` with `{"digest":"SHA256"}` for preview and
`{"digest":"SHA256","expect":"GENERATION"}` for deletion.

Both operations require the same exclusive access and small inventory
as live expiry. Queued work and the driver waits described above can
remain. A new job can produce the same bytes after deletion and receive
its own receipt. If a driver stops between staging a file and reporting
it, reconcile that attempt before pruning. Missing, stale, replaced or
unlocked journals block collection. A run transition, change to a producer's custody
history or restore invalidates the preview. Offline and live generations
are separate. The controller checks all producers and candidate pins,
verifies any remaining bytes, removes just that file and syncs its parent
directory. A successful apply reports `present: false`. After a lost
reply repeat the exact request. If it conflicts, preview again and
review the current inventory before proceeding.

**Offline maintenance.** Run the following in the private controller state directory after stopping
the server and drivers, draining runs and finishing or invalidating suites.
They require the same exclusive ownership and inventory checks as backup.

```sh
danube-controller retention RUN pack
danube-controller retention RUN pack hold SHA256 0 investigation
danube-controller retention RUN pack release SHA256 1 investigation
danube-controller retention RUN pack expire SHA256 2 cleanup
danube-controller prune SHA256
danube-controller prune SHA256 --expect GENERATION
```

Inspect the direct producer first. Each change requires the artifact
digest and current `receipt.revision` (initially zero). The last change can
be repeated after a lost response. Use a lowercase token for the reason.
The offline `hold` and `expire` commands also accept `--until UTC` and
`--elapsed COUNT` respectively, before `--recovery`. A receipt supports
16 concurrent holds and up to 1024 changes. Stored candidates independently pin their
components indefinitely in this version. The `candidates` array shows
the applicable IDs. There is no timer or implicit expiry.

**Expiry is irreversible in the current database.** It preserves the
receipt, run history and logs. `danube status` marks the output
`artifact_expired: true`, including on a linked reuse. Old downloads,
imports, reuse and new artifact grants are refused even when the bytes
remain under another producer. A full rerun may produce a fresh receipt.

`prune` previews physical deletion for one exact digest. `--expect` requires
the generation returned by that preview, no live receipts and verified
bytes (or an already absent file). Prune and backup both refuse hard-linked
artifact objects, including those whose last receipt expired. Prune checks
the whole object in blocks and checks its file identity again before removal.
Keep the containing directories under trusted control. A new producer or
custody change invalidates the plan. Untracked files are never selected. This operation
does not erase previously exported files, worker result files, retained inputs
or older backups. Restoring an older archive also restores its older
retention decisions. Reconcile those decisions before releasing data.
On a restored installation, append `--recovery GENERATION` to each
`retention` mutation. Get the value from `recovery.generation` in
`danube-controller audit`. Repeat the `prune` preview after restoring:
all earlier deletion plans are invalid. See [retention checks](checks/retention.mjs).

### Import a previous run's output

Separate repositories sharing one operator's private state can exchange
an accepted artifact. The [consumer](checks/repository/danube/pipelines/consume.blood)
names a slot with `ci.imported("upstream")`, then mounts it with
`ci.materialize` like a local artifact. The operator selects the producer
and expected digest independently:

```sh
danube status PRODUCER_RUN
danube check --pipeline consume --input tests/expected.txt \
  --import upstream PRODUCER_RUN pack SHA256 --plan
```

Omit `--plan` to execute. Up to eight distinct aliases may be granted.
Every grant must match an input of the selected initial graph. Each origin
must be a successful run with a directly executed successful producer.
Use the original producer for a reused result. A failed run cannot supply
an import even when the bytes match another successful run.

For local imports the controller reconstructs each direct producer's
history, verifies its worker signatures where applicable and compares a
retained producer's initial graph with its snapshot. It reads the artifact
by digest and checks the length. It repeats these checks at admission
(including linked reruns), assignment, workspace transfer, binding and
linked lease renewal. The database writer
rechecks the exact receipts, producer graphs, signature evidence and
custody before committing. An identical prior command can recover its
receipt after expiry. This check covers the direct producer only; it does
not require continued custody of that producer's own inputs.

`status` and rerun previews retain the exact bindings. The driver also
checks the bytes before admission and again before assignment.
Before sending a workspace, the driver checks the live assignment with
the controller, including on recovery after a lost preparation reply.
An interrupted transfer may leave an unstarted sandbox. Recovery can
discard it and prepare the same attempt when the input is available again.
Replay can use only the original aliases. Use full or named checks, optionally
with `--commit`. Change selection does not track external changes. Imports
confer no permission to publish or deploy.

### Pin an upstream artifact in a branch validator

For a standing dependency, choose an original, successful branch check
from a different registration in this installation. Review the consumer
activation with the exact receipt:

```sh
danube activate app COMMIT main --pipeline consume --input tests/expected.txt \
  --import upstream PRODUCER_RUN pack SHA256 --plan
```

For an [enrolled repository](#inspect-a-connected-entry), use the connected
branch instead of spelling out `COMMIT main`:

```sh
danube activate app --connection application --pipeline consume \
  --input tests/expected.txt --import upstream PRODUCER_RUN pack SHA256 --plan
```

Producer and consumer can use different Git object formats. The artifact
digest is always SHA-256. A connected consumer keeps the entry continuity
checks, including on `deliver-import` and `poll --track`. A missing or
withdrawn share blocks new matched deliveries. `poll --tip` requires
current sharing authority to return an existing verdict. Connected imports
exclude schedules, external event keys and trial review keys. A trial
cannot import a product or replace a validator that uses one.

Inspect `after.imports` and `after.required_shares`. Replace `--plan` with
`--expect AFTER_ACTIVATION` to install the consumer. This does not grant
access. For each desired binding, copy the exact object from
`after.required_shares` to the `shares` list in the
[installation roster](#maintain-the-local-reviewer-roster). Keep the
other members and rules, use a fresh observation, then install the
complete roster. `registration app --diff AFTER_ACTIVATION` recovers the
requirements of an installed version.

If either registration has an [organization owner](#limit-check-readers-to-an-organization),
both must have the same owner. Add `"organization":{"name":"north"}`
to the copied object for registrations owned by `north`. Preview the
roster with `--plan` and apply with `--expect DIGEST`. An unowned pair
must omit this field. Assigning an owner requires updating or removing
affected shares in the same observation. Cross-organization imports
are refused. Older grants without an owner remain historical evidence
and cannot authorize a fresh transfer for an owned registration.

Each share has `producer` and `consumer` (each a registration name and
activation digest) and `input` (the complete import receipt, including
alias, run, source, job, attempt, slot, digest and byte count). Permit at
most one receipt per consumer activation and alias, up to 32 rules within
the roster size limit. Each rule covers the entire consumer activation,
including dynamic jobs. Every alias must have its own matching rule.
An absent, suspended or stale roster, or an omitted share, denies use.
Removing a share blocks fresh dispatch and live verdicts. Explicitly
reinstating that exact share permits use again while both activations and
the receipt remain valid. Restore requires a new roster observation.

For independent approval, add `share_owners` to the owning organization.
Each assignment is permanent, including across activation replacements.
For example:

```json
{
  "share_owners": [
    { "registration": "dist", "team": { "name": "builders" } },
    { "registration": "verify", "team": { "name": "clients" } }
  ]
}
```

Once either end has a share owner, both ends need one. Two distinct
active people must sign, one from each organization-local team, using
their signing keys. A person on both teams can sign only one side.
To give both teams a say in who joins them, configure
[managed teams](#require-a-team-to-approve-its-own-additions) for `builders`
and `clients`. To stop sharing, remove the grant; the team assignments
stay in place.

1. Start with an installed roster and a proposed new observation. Include
   the complete scoped share without `approval`. Ask for a request using
   the consumer registration, alias and two people:

   ```sh
   danube shares request /private/roster.json verify upstream ada bo > /private/share.json
   ```

   During a handover the same alias may appear under two consumer
   activations. Append `--activation DIGEST` to select exactly one.
   Request and sign each grant separately for the new observation.
   An ambiguous request or an already signed selection is refused.

2. Give each person only `share.json` over a private channel. Confirm the
   installation ID separately. Each person can review the exact receipt,
   both activations, teams, membership periods, signing keys, observation
   time and recovery generation offline. For example, the exporter runs:

   ```sh
   danube shares sign export INSTALLATION ada /private/share.json --plan
   danube shares sign export INSTALLATION ada /private/share.json --expect DIGEST --key /private/ada
   ```

   The importer uses `import` and `bo`, reviews their own digest and
   signs with their own key. The OpenSSH namespace is `danube-artifact-share-v1`.

   For an independent check, save the exact matching object from the
   reviewed activation preview's `after.required_shares` array as
   `/private/grant.json`. Obtain it independently of the roster proposal.
   Keep the object as issued, without `organization` or `approval`.
   Set the organization and **your** team from your own records:

   ```sh
   danube shares sign export INSTALLATION ada /private/share.json \
     --grant north builders /private/grant.json --plan
   danube shares sign export INSTALLATION ada /private/share.json \
     --grant north builders /private/grant.json --expect DIGEST --key /private/ada
   ```

   Look for `checked_grant: true`. Both commands compare the entire
   grant, including the producer and consumer activations, alias,
   attempt and artifact receipt. A different run producing identical
   bytes fails this comparison. The preview digest requires the same
   check at signing. Review the people, keys, membership periods,
   recovery generation and time separately: the activation preview
   does not establish those facts.
3. Add `approval` to that share with `exporter` and `importer` set to the
   respective JSON results. Preview and install the roster without changing
   `observed`. A new observation requires both signatures again. Login
   enrollment preserves an existing observation. Neither signature can
   grant access after restore.

Use `replace` to change the pin. The activation comparison reports `imports`
even when two producers emitted identical bytes. A new producer run does
not update the binding or trigger a consumer. The branch supplies neither
the producer identity nor the expected digest.

The controller checks the share, both activations, the original successful Git
verdict, the producer receipt, retention and bytes at admission, assignment,
container binding and live verdict lookup. Before transferring inputs to
a worker, including recovery after a lost preparation reply, the driver
rechecks the outstanding attempt and holds shared registration policy and
roster locks through preparation. A pause can stop future work.
It cannot recall inputs already sent to a worker. Resume by unpausing the
same activation. Replacement or expiry requires a new pin and activation.
Use a named retention hold if necessary. Historical receipts and `status`
remain available even when a live verdict is withheld.
Live checks walk the retained roster chain to confirm that neither
endpoint dropped a required team. A missing predecessor blocks the
transfer. A linked worker renewing a lease must still have a current
share after the final reservation check.

`danube shares RUN` lists the exact directional grants for a registered
consumer and a chronological `decisions` array. Each `admit`, `assign`
and `bind` entry gives the run revision, decision time, roster digest and
attempt ID where applicable. Each scoped decision includes its original
`organization`. Ownership can start between admission and assignment,
so `grants` describes the requested inputs independently of that field.
For independently signed grants, `approvals` lists the verified exporter
and importer, their teams and membership periods once per roster digest
and alias. Match a decision's `roster` and a grant's `input.alias` to
that pair. The response omits public keys and signatures.
These are authorizations. They cannot establish
which bytes a worker actually received. A retry or recovered preparation
can involve additional live checks. A replay of an accepted command returns
the original receipt and adds no decision. Runs without registered imports
have empty arrays, including local operator imports.

The controller commits the roster reference with the transition. History
reads and offline audit verify the roster signatures, including approvals
to join managed teams, issue times and every grant against the original
producer and consumer. The history remains
available after withdrawal, replacement, expiry or restore. Pre-upgrade
decisions have `legacy: true` and no recorded roster. They convey no current
authority. The HTTP equivalent, `GET /dev/runs/{id}/shares`, requires the
development operator credential.

These [registered imports](checks/registered-imports.mjs) are limited to
one hop between original branch checks, via `poll`, `poll --track`,
`deliver` or `deliver-import`. Schedules,
merge groups and linked reruns cannot inherit them. A consumer's products
cannot be used as registered inputs or direct Git provenance sources.
Only grant data that every branch input and the selected worker may see.
The development operator controls both registrations and the roster,
and still has direct local access to stored artifacts. The rules govern
automated validators. They do not restrict that operator's local `check`,
`artifact` or candidate commands. Hosted project ownership and protected
environment access are separate requirements.

### Follow successful producer jobs

Read the product history for a particular registered branch, activation
and first-pass artifact job. Run this from any directory:

```sh
danube registration library --products PRODUCER_ACTIVATION pack
danube registration library --products PRODUCER_ACTIVATION pack AFTER
danube registration library --products PRODUCER_ACTIVATION pack --run RUN
```

The operator endpoint is `POST /dev/products` with JSON
`{"registration":"library","activation":"…","job":"pack","after":"…"}`.
Omit `after` on the first read. Each page contains `items`, `after` and
`more`. Process the items in order, then save the returned `after` cursor
even on an empty page. Read again immediately while `more` is true.
Otherwise retain the cursor for the next poll. An empty cursor means
the journal was empty; omit it on the next request.

Use `--run RUN` (HTTP `"run":"RUN"`) in place of `after` for exact
lookup. This reads the terminal transition directly. The page has at most
one item, an empty cursor and `more:false`. Missing, pending, failed and
out-of-scope runs yield no item. Damaged matching evidence fails the read.

One page scans at most 32 committed transitions and returns up to four
products. A check enters this history when the **whole original branch
validation succeeds**. A later test failure prevents publication of a
package produced earlier in the run. The controller reads the same
transition that committed the final result, so recovery needs no second
notification write. Scheduled runs, PRs, merge groups, tags, trials,
linked reruns and validators with imported products are excluded.

Each item carries `sequence`, `id`, `archived`, the original `validation`
and the complete `receipt`. The receipt uses the producer job as `alias`.
The consumer can choose a local alias when approving an import. Match
`id` to `product` in `delivery NAME ID --explain` to trace the same
receipt across aliases. Equal bytes from different runs have distinct IDs.
Deduplicate by ID when recovering from a lost reply.

The cursor binds the query, recovery generation and boundary transition.
After restore, start again with no cursor. Earlier records keep their IDs
and appear as archived. Historical evidence remains available after pause,
replacement and artifact expiry. This feed grants no transfer authority
and makes no claim that the bytes are still available. Approve an exact
receipt and its directional share separately before delivery.

### Find newer products for a connected import

Start from the consumer's approved input. This also works for an earlier
activation, from outside either checkout:

```sh
danube registration app --updates CONSUMER_ACTIVATION upstream
danube registration app --updates CONSUMER_ACTIVATION upstream AFTER
```

The equivalent operator request is `POST /dev/updates` with
`{"registration":"app","activation":"…","alias":"upstream","after":"…"}`.
Omit `after` on the first read. Danube verifies the consumer template,
recovers the producer activation and job from the pinned receipt, and
starts immediately after that producer run finished.

The response includes the `consumer`, `alias`, original `pinned` product,
`start` cursor used for this page and `products` in the same format as
the [producer feed](#follow-successful-producer-jobs). Process
`products.items` and save `products.after` even on an empty page.
Continue immediately while `products.more` is true. Cursors are specific
to the consumer activation, alias, pinned product and recovery generation.
They cannot be exchanged with producer feed cursors. A new approval or
restore requires a new first read.

This view can show expired or archived products. It neither requests
transfer nor changes the activation. Use a replacement preview to check
that a selected product is still available and compatible.

### Update one connected import

When an approved consumer already uses a product, select a later result
from the same producer activation and job. Use `receipt.run` and `id`
from the product feed. From the consumer repository:

```sh
danube replace app PRIOR --from-product upstream RUN PRODUCT --plan
danube replace app PRIOR --from-product upstream RUN PRODUCT --expect NEXT --deliver
```

Review `after.from_product`, the complete `after.imports` and
`after.required_shares`. `NEXT` is `after.activation`. The shortcut
retains the compiled program, evaluator, files, worker, queue policy and
all other imports. Only the selected receipt can change. Its slot and
ordered file names must match. “Later” refers to the producer's completion
sequence. Review the commit itself: an older commit can finish later.
Both products must be from this recovery generation. The consumer must
be active and its integration branch must still point at the approved
definition. Use an ordinary replacement to change the definition or
select a different producer.

Arrange independent approval of **all** the shares for `NEXT`, including
unchanged inputs. Keep the existing shares while the old validator is
needed. Confirmation exits 3 while awaiting grants and leaves `PRIOR`
installed. Exit 2 indicates a refusal or error. A pause and resume before
publication requires a new preview. The controller checks the update
against the predecessor, both producer histories and the product ID on
registration reads and offline audit.

Without `--deliver`, confirmation prints the new registration pointer.
With it, Danube publishes the replacement and then submits a pinned
import batch for the approved definition commit. These are separate
durable steps. If delivery fails, the new activation can already be
installed. Repeat the exact command to finish or recover the batch.
Fresh admission still requires a matching tip, live sharing and custody,
and the new activation's first active period. A completed retry never
unpauses a check. After restore use the historical delivery receipts.

The optional [product service](units/danube-product@.service) runs this
confirmation with `--deliver`. Use the same private checkout and controller
as the [import service](#retry-a-pinned-batch-as-a-user-service). In
`~/.config/danube/product-app.env` (mode 0600), set `DANUBE_PRIOR`,
`DANUBE_ALIAS`, `DANUBE_PRODUCER_RUN`, `DANUBE_PRODUCT`, `DANUBE_EXPECT`
and the absolute `DANUBE_WASMTIME_LIB` directory. Link the unit and
start `danube-product@app.service` for this update. It retries failures
every 60 seconds, up to 30 starts per hour. It stops on successful
delivery. Each subsequent update needs its own review and approvals.

### Delegate one product selection to two signers

For a connected consumer with **one** imported artifact, an operator
can authorize the two existing share signers to choose a later product.
This requires a guarded directory with separate producer and consumer
teams. The authorization expires with the opening roster observation,
at most 24 hours after that observation. The subscription covers one
change in the immediately following roster. An unrelated roster change
ends the opportunity. No branch program can start a subscription.

1. Read `danube roster show` and use its current revision for `ROSTER`.
   In the consumer checkout, review the existing grant, both signing
   identities and keys, consumer definition, registration period and
   expiry:

   ```sh
   danube replace app PRIOR --follow-product upstream --roster ROSTER --plan
   ```

2. To authorize this scope, supply the returned `policy` as `POLICY`:

   ```sh
   danube replace app PRIOR --follow-product upstream --roster ROSTER --expect POLICY
   ```

   This checks once. Exit 3 means the original roster is still current.
   Repeat the exact command or use the [follow service](units/danube-follow@.service).
   Put `DANUBE_PRIOR`, `DANUBE_ALIAS`, `DANUBE_ROSTER`, `DANUBE_POLICY`
   and `DANUBE_WASMTIME_LIB` in `~/.config/danube/follow-app.env` (0600).
   Use the same private checkout as the product service. Link and start
   `danube-follow@app.service`. It retries every three minutes on failure
   and exits on delivery. Stop it to withdraw pending automation. Pausing
   the registration invalidates the approval even after a resume.

3. Select a result from `registration app --updates PRIOR upstream`.
   Preview the exact change before installing a new roster:

   ```sh
   danube replace app PRIOR --follow-product upstream --roster ROSTER --propose RUN PRODUCT
   ```

   Review the producer commit, `after.from_product.follow.policy` and
   `after.required_shares`. The activation digest differs from an ordinary
   `--from-product` change. Prepare **both** the original and new grants
   in the next observation. Use `shares request ... --activation DIGEST`
   separately for each. The same two people must sign both grants with
   unchanged keys, teams and membership periods. Install the roster only
   after checking the exact activation and input in each request.

4. The next confirmation checks the signatures, current bytes, Git tip,
   placement and approval period, installs the exact successor and
   delivers the batch. Exit 0 confirms a delivery receipt. Check the
   returned run separately for compatibility. Exit 2 means refusal or
   an operational error. If publication succeeded before an interruption,
   replay can finish delivery using the published successor and live
   grants. The opening deadline bounds publication; it does not expire
   a published activation. Later changes require a new authorization.

The policy digest binds `danube-follow-product-v1:NAME:PRIOR:ALIAS:PERIOD:ROSTER`
(SHA-256, no newline). The registration keeps the policy and opening
roster digest. Historical verification checks the original grant and
both signatures on each grant in the immediate successor. Keep the
operator configuration separately if you need evidence of when the
operator enabled the service. Danube records the installed change and
delivery, not the time a waiting service was started.

### Deliver an approved artifact receipt

After approving the [registered import](#pin-an-upstream-artifact-in-a-branch-validator)
and its share, run this from the local consumer repository:

```sh
danube deliver-import app ACTIVATION CONSUMER_COMMIT upstream PRODUCER_RUN pack SHA256
danube delivery app DELIVERY_ID --explain
danube shares CONSUMER_RUN
```

Use the consumer activation, its exact current branch tip, the import alias
and the producer run, job and artifact digest. The registration supplies
the complete receipt, including source, attempt, slot and ordered members.
Danube checks every required share and the producer's successful branch
validation before accepting a new delivery. The consumer check, its
admission grant and the routing decision commit together. An existing
poll for the same validator and commit can supply the check if its
admission has a recorded grant.

Save `event.id.delivery` and `run` from the response. Repeat the command
after a lost reply. Each consumer activation gets one decision for a
producer run and job. Changing the consumer commit or alias conflicts.
Polling can still validate subsequent branch commits. A stale tip or
unavailable grant on the first attempt leaves the delivery undecided.
Withdrawal before transfer blocks preparation even after admission.

For new receipts, `event.import_decision` identifies the roster, UTC
decision time, consumer resume count and recovery generation at delivery.
When a poll started the run earlier, the delivery can have a different
roster from the `admit` entry in `danube shares RUN`. The historical
explanation and offline audit check all the consumer's grants against
both decisions. Older receipts omit `import_decision`; only their original
admission and subsequent worker decisions have recorded grant evidence.
Keep an independent history pin to detect removal of that optional field
or replacement with another plausible observation.

The operator API uses `POST /dev/deliveries` with the full import in
`event.upstream`, `observed` equal to `event.subject`, and the ordinary
consumer admission. Omit the controller-generated `event.import_decision`
on both initial delivery and retries. Use `import.` followed by the lowercase SHA-256
of `danube-import-delivery-v1:ACTIVATION:PRODUCER_RUN:JOB` (no newline)
for this delivery ID. `--explain` verifies the historical consumer,
producer and sharing decisions after replacement, expiry or restore.
It confers no download rights. Only the local operator can deliver this
event. There is no automatic subscription to future producer output.

#### Deliver all pinned inputs together

For a consumer comparing several approved products, inspect the delivery
IDs before starting the check:

```sh
danube deliver-import app ACTIVATION CONSUMER_COMMIT --all --plan
danube deliver-import app ACTIVATION CONSUMER_COMMIT --all --expect DIGEST
```

`--plan` reads the approved template and the recorded delivery history.
It lists each alias, producer run, job, delivery ID and `received` flag
in pipeline order. It does not check the current branch or authorize a
transfer. `run` is null until at least one of these receipts has been
recorded, even if an ordinary poll has already admitted a check.

For an active, incomplete set, use the returned `expect` digest to
condition new writes on this name, activation, consumer commit, resume
count and recovery generation. The digest stays valid as individual
receipts or required approvals arrive. Pause and resume require a new
preview. The digest grants no permissions. A direct `--all` without
`--expect` uses the current period. A complete set is always a read.

Run the second command from the registered consumer checkout. Danube
verifies all current grants, then commits every missing receipt together
with any new admission. A full journal or failed insert leaves the entire
request uncommitted. Previously accepted individual receipts must agree
on the consumer commit and run. If a single producer job supplies two
aliases, choose one explicitly with the individual command. They share
one delivery ID.

Repeat the exact request after a lost response. Once complete, the batch
can be read without either checkout, including after replacement or
withdrawal. Every recorded receipt needs its historical explanation.
Restored batches show `archived: true` and cannot be extended.

For `POST /dev/deliveries`, set `all_imports: true` alongside `event`,
`observed` and `admission`, using a missing import as the event. The
controller derives the full set from the verified admission. HTTP 200
returns the supplied event's receipt and means the whole set is recorded.
If another client recorded that event alone, inspect the remaining IDs
and retry with a missing one. HTTP 507 means there was insufficient space
for all missing entries.

To guard an API write, pass `import_expect` with `all_imports: true`.
It is the lowercase SHA-256 of
`danube-import-batch-v1:NAME:ACTIVATION:COMMIT:RESUMES:GENERATION` with
no newline. Use decimal `0` before the first resume and an empty final
field before recovery. The writer compares the digest under the
registration lock using the current database generation.

#### Retry a pinned batch as a user service

The [import service](units/danube-import@.service) makes one delivery
and exits successfully once every receipt is recorded. It can start
before the teams finish approving the shares. Use a private checkout
and the [user controller](#optional-systemd-user-services). For example,
from the consumer checkout, substitute the reviewed values from the
preview in this new file:

```sh
mkdir -p "$HOME/.local/share/danube/git" "$HOME/.config/danube"
ln -sT "$PWD" "$HOME/.local/share/danube/git/app"
(umask 077; set -C; printf '%s\n' \
  'DANUBE_IMPORT_ACTIVATION=ACTIVATION' \
  'DANUBE_IMPORT_COMMIT=CONSUMER_COMMIT' \
  'DANUBE_IMPORT_EXPECT=DIGEST' > "$HOME/.config/danube/import-app.env")
systemctl --user link "$DANUBE_BACKEND/units/danube-import@.service"
systemctl --user start danube-import@app.service
```

Verify any existing checkout link before reusing it. The unit retries
failures after 60 seconds with a limit of 30 starts per hour. Inspect
`journalctl --user -u danube-import@app` and rerun `--all --plan` if it
stops. A manual start does not enable the service at login. Start it
again to reconcile a lost reply. It cannot change the approved commit,
adopt a different artifact, or run the worker. Success means admission
or recovery of the original receipts; check the resulting run separately.

### Test a release candidate

Freeze one to eight distinct producer attempts, naming each component. Use
the `artifact.digest` from `danube status` as its SHA-256. A candidate ID
covers the sorted component names and their complete origin receipts.
Reordering arguments leaves it unchanged; swapping two identical files
between producers changes it. `create --plan` previews without writing.

```sh
danube candidate create --import api API_RUN pack API_SHA256 \
                        --import web WEB_RUN pack WEB_SHA256
danube candidate show CANDIDATE_ID
danube check --pipeline joint --candidate CANDIDATE_ID --retain
danube candidate evidence CANDIDATE_ID TEST_RUN pair
```

The [joint example](checks/repository/danube/pipelines/joint.blood)
mounts both components using `ci.imported`. Use `--candidate` in place
of individual grants. The selected graph must use all and only those
components. `evidence` checks the original artifacts, successful run and
one directly executed, required test job that mounted every component.
It returns the exact attempt, recipe and evidence digest, counts of
passed and skipped tests and whether the job retried. A reused or partial
check cannot supply this record. The test author still controls the
assertions and report. This local record grants no release authority.

When evidence is used for a candidate, review, QA result, artifact export,
import, rerun, image or provenance statement, the CLI requests a replay.
The operator-only `GET /dev/runs/{id}/evidence` and private `Evidence`
query return the work record for one run after checking its command
history, worker proofs, recorded share grants and retained materials.
An ordinary status read can still succeed when this check fails. The
CLI follows each rerun's parents through the original admission, with a
limit of 4,096 runs including the requested run. Keep CLI and controller
versions together. There is no fallback to `/work` on a failed replay.

The read does not execute pipeline code, fetch Git history or reconstruct
unretained foreground inputs. It does not recursively audit a producer's
own dependencies. The consuming command still checks the exact receipts,
artifact bytes and any required current permissions. Use offline audit
with independent history for installation-wide verification.

For a candidate built by activated Git checks, `danube candidate sources
CANDIDATE_ID` returns one source record per component in canonical order.
It checks each original run against the current registration. A preview,
schedule, linked rerun or matching file from another origin cannot
substitute. This works after the original checkouts are deleted. The
operator must separately decide which registrations, commits, merge
groups, validators and producer jobs to accept.

### Run a sharded acceptance suite

The [acceptance example](checks/repository/danube/pipelines/acceptance.blood)
tests a candidate with one `api` component. Open a session from the
repository root. This example reserves the local target name `qa` for
80 sequential shards, generation `fixture-42`, with an eight-hour budget:

```sh
danube suite open qa new fixture-42 80 28800 --pipeline acceptance --candidate CANDIDATE_ID
danube suite show qa
danube suite run qa SESSION_ID fixture-42 --once
danube suite run qa SESSION_ID fixture-42
```

`record.session` stays constant for one suite. `revision` identifies a
specific immutable snapshot of its progress. Replace `new` with the last
revision to open a subsequent session on that target. `suite show qa
REVISION` rechecks a historical record. A competing opener is refused
until the current session is terminal and all pending cleanup is resolved.
Each target can retain 1,024 sessions. Before replacing a session the
CLI verifies the chain of terminal records and checks that another entry
fits the offline audit limit. A full history still permits inspection
and cleanup of the existing session.

The pipeline must propose a single static `ci.Task` with `shard:
ci.shard()`, required tests, and mounts for every candidate component.
The command gets its one-based ordinal as `$1`, total count as `$2` and
generation as `$3`. It must report exactly one passing `shard-N` case
for its own ordinal. Additional cases must pass and have names outside
that prefix. With `ci.inventory`, declare the 1–31 ordinary cases
required on **each** shard. The driver adds the appropriate marker to
the expected names at admission and replay. A skipped case, missing report or wrong ordinal
prevents suite success. A single shard never qualifies as joint review
evidence. Each shard is a retained run, so `status` and `logs` work as
usual. Use `suite run` to recover an interruption. `--once` handles one
shard; omit it to continue until the session ends. Inspect `record.state`
for `passed`, `active`, `closing`, `failed`, `expired` or `invalidated`.

The controller reserves `suite-SESSION_ID-N` for the exact shard,
where `N` is its one-based ordinal. It reads the pending session under
a shared lock, verifies the claim when required and reconstructs the
exact source from the frozen template. Assignment and binding also need
the recorded run ID and an active session within budget at commit time.
Recovery can still retrieve an admission to cancel after invalidation.
It derives the key from the stored graph and replays the accepted shard histories, including worker
proofs. Registered checks similarly derive their keys from the activation
and commit (including any merge group), or the intended schedule time.
Reconstruction also requires the recorded occurrence for a scheduled run
and signed intake history for a GitHub queue run.

The local operator supplies the generation. A different generation on
`suite run` invalidates an active, closing or passed session. Use `danube suite
invalidate qa SESSION_ID` to abandon it explicitly or retire its evidence.
Stop the driver first if it holds
the target lock. Invalidation reconciles an outstanding admission,
cancels unfinished work and drains bound containers. Repeat it after
an interrupted cleanup. An active or pending session blocks backup.
The budget is 1–86400 seconds, checked at shard boundaries; each job
still has the ordinary container timeout. The [test](checks/suites.mjs)
uses four shards by default; `DANUBE_LONG_SUITE=1` exercises 80.

### Inspect tests across an acceptance suite

```sh
danube suite tests qa
danube suite tests qa REVISION
```

The operator gets one JSON report in ordinal order. The CLI pins the
current progress revision once, or uses the historical revision supplied.
It prints only after checking every page. Exit 0 means the read succeeded.
Check `state` separately: all shards can be accepted while a signed suite
is still `closing`.

1. `items[].disposition` is `accepted`, `pending`, `rejected` or `unstarted`.
   A pending slot can lack a recorded run ID after a lost admission reply.
   The read leaves recovery to `suite run`. For a known run, `history`
   gives its latest verified job attempts, as in `danube tests RUN JOB`.
   Even for a historical pending slot the run may have advanced since the
   progress record. `outcome` is the run conclusion; a successful run can
   still be rejected for a missing shard marker.
2. `summary` counts dispositions, failed and cancelled runs, archived runs,
   report attempts and coverage. `executions` counts passed and failed
   ordinary case occurrences. Skips, matching `shard-N` markers and
   unexpected markers are separate. `distinct_names` counts ordinary names,
   including skips. Repeated names keep every occurrence. `retried` counts
   shards with two reports. A passing second attempt leaves the first
   failure, decision and case occurrences in the report.
3. Operator `POST /dev/suite-tests` takes `{"target":"qa","revision":"…"}`
   and optional one-based `first`. It returns up to eight slots with the
   next ordinal in `next` or null. Use the same revision for every page.
   Each read checks the template, candidate and any observer signatures,
   then replays the requested runs and verifies their admission, worker
   proofs and accepted receipts. It neither contacts the target nor grants
   release authority. Restored runs carry `archived:true`.

### Require a signed QA claim and cleanup

For a target with an independent owner, add `--observer-key` immediately
after the session budget. Use a dedicated Ed25519 public key. Keep the
private key outside Danube, the checkout and all worker environments.

```sh
danube suite open qa new fixture-42 80 28800 --observer-key /private/qa.pub \
  --pipeline acceptance --candidate CANDIDATE_ID
danube suite request qa SESSION_ID claim > claim.json
# Obtain claim.json.sig from the target owner.
danube suite attest qa SESSION_ID claim claim.json.sig
# Exit 3 and state "closing" mean the results still need confirmation.
danube suite run qa SESSION_ID fixture-42
danube suite request qa SESSION_ID confirm > confirm.json
# Obtain confirm.json.sig only after the owner verifies cleanup.
danube suite attest qa SESSION_ID confirm confirm.json.sig
```

The target owner checks the request independently, then signs the exact
bytes including the final LF with OpenSSH namespace `danube-suite-target-v1`.
Use `suite show qa` to compare the session ID, candidate, generation,
template, count, deadlines and public key. The core actions mean:

1. `claim`: the owner has checked the actual deployment and holds the
   target exclusively for the session. No shard starts before this signature.
2. `confirm`: all shards passed and the suite is `closing`. The owner
   verified uninterrupted use of that deployment, drained all users,
   reset the fixtures and released the reservation. Two matching endpoint
   reads cannot establish continuity. Danube accepts confirmation only
   before the session deadline. The resulting `passed` revision is the
   one to pin in the review.
3. `discard`: the owner verified cleanup without certifying the results.
   For a changed target, missing history or a missed confirmation deadline,
   first `suite invalidate qa SESSION_ID`. For a failed or expired session,
   finish any pending cleanup. Then use `suite request` and `suite attest`
   with `discard`. A lost initial claim response also requires cleanup.

Both release requests include `completion`, the lowercase SHA-256 of
compact UTF-8 JSON with ordered keys `claim`, `results`, `run` taken
from the session record (use `""` for absent strings). The owner should
reconstruct it from the exact records it checked. Resubmitting the same
signature returns the current receipt for that session. While release
is unresolved, the local target stays reserved and backup is blocked.
Invalidating an already confirmed suite preserves both signatures.

#### Compare individual shards on the QA host

For an observed suite without retries, an operator can export each accepted
job while the session is `active` or `closing`:

```sh
danube suite run qa SESSION_ID fixture-42 --once
danube suite sample qa SESSION_ID 1 > /private/shard-1.json
```

Use the one-based ordinal. The last run returns 3 while awaiting confirmation.
`sample` rechecks the current session, candidate bytes, retained template,
source and selected receipt. It exports the shard binding, candidate proof
and complete job including test data and inline output. Share only with a
target owner authorized to read that material. The command keeps execution
and target state unchanged.

The owner starts with its own signed claim and the pinned component
receipts. For each expected ordinal, `flow.observed_shard` checks the job
digest, recipe, attempt, required tests, candidate and shard identity.
Run the corresponding target check and advance the owner's receipt list
only on a match. Samples alone cannot establish run authenticity, exclusive
custody or target health. Compare the entire resulting ordered list with
the closing record. Danube independently rechecks it when accepting the
signature. Use `discard` if custody or coverage is uncertain.

The [development owner](checks/qaowner/main.blood) runs on an unprivileged
account inside a separate networkless VM. It loads a verified candidate
price list into an in-memory SQLite catalog and reads it back before claiming.
Each [worker](checks/catalog/danube/pipelines/lookup.blood) derives an expected
row from the immutable artifact. The owner queries the deployed catalog
for that ordinal and compares the answer to the accepted job's stdout.
All deployments, including emergency replacements, advance a counter in
the same transaction as the data change. A replacement followed by an
exact restoration breaks continuity. The owner checks the counter again at
confirmation and verifies an empty table before signing cleanup. If the
confirmation reply is lost and the controller invalidates that session,
the owner can sign `discard` for the same complete evidence while the
catalog is still empty and no new claim has intervened.

This owner exercises one fixed data service. The harness controls its serial
console and supplies the candidate. A lost VM loses its key and cannot
confirm or discard; Danube keeps the target reserved. Independent production
administration, recovery after owner loss and other services need their
own fencing and recovery procedures. Shards receive no deployment access.

### Retry one observed acceptance shard

Retries are off by default. For a test that can safely repeat, declare
`retry: ci.manual_retry(300)` alongside `shard: ci.shard()` and
`testing: ci.inventory(.Json, ["prefix"])`. Use an observed suite, no
service and a decision window of 1–3600 seconds. The claim covers that
policy. Only a zero-exit, complete report with a passing ordinal marker,
at least one failed ordinary case, no skips and no memory kill opens a
decision. A second failure ends the suite.

`suite run` returns 3 and a receipt with `state:"active", pending:true`
when waiting. Inspect `suite tests qa` and `diagnose RUN JOB`. A plain
`retry` cannot requeue this job. To decline, use
`finish RUN JOB ATTEMPT DECISION`, then `suite run` and signed `discard`.
If deployment continuity, isolation or test data are uncertain, invalidate
the session and verify cleanup before starting over.

```sh
danube suite request qa SESSION_ID retry > retry.json
# Obtain retry.json.sig from the QA owner.
danube suite attest qa SESSION_ID retry retry.json.sig
danube suite run qa SESSION_ID fixture-42
```

The QA owner must independently verify exclusive custody, unchanged
deployment generation and candidate, reset test data, isolation and
coverage before signing under `danube-suite-target-v1`. The `retry`
packet includes the suite, concrete shard, run, source, job, recipe,
failed attempt, decision, deadline and SHA-256 of the original serialized
failure with its choice still null. Approval must commit before **both**
deadlines. It queues one fresh attempt on the same run. Resubmit the
same signature after a lost response while the shard is pending.

Before approval, assignment and binding the controller rechecks the
accepted shards, pending history, claim, frozen inputs and session.
If the controller manages worker reservations, the failed attempt must
already be retired before approval. After an interrupted cleanup, resume
`suite run` to finish cleanup before submitting the signature again.
The decision signature stays in the run history, verified again before
launch and when inspecting or auditing the result. The original suite
deadline still governs execution and signed confirmation. A successful
retry appears as `retried:true` in the signed completion's receipts.

### Maintain the local reviewer roster

The private installation now requires an independent roster before opening
a review. The operator verifies each person's identity, direct teams and
OpenSSH Ed25519 public key. Include the requester and record automation as
`service`. Only `person` accounts may approve. Use the actual observation
time in UTC and the second field of each public key line.
Choose [two-person recovery](#require-two-people-to-resume-a-directory)
before the first `roster set` if you need it.

```json
{
  "observed": "2026-12-23T12:00:00Z",
  "members": [
    {"id": "dev", "kind": "person", "active": true, "key": "DEV_PUBLIC_KEY_BASE64"},
    {"id": "ana", "kind": "person", "active": true, "key": "ANA_PUBLIC_KEY_BASE64"},
    {"id": "cam", "kind": "person", "active": true, "key": "CAM_PUBLIC_KEY_BASE64", "teams": ["clients"]},
    {"id": "ben", "kind": "person", "active": true, "key": "BEN_PUBLIC_KEY_BASE64", "teams": ["clients"]},
    {"id": "lab", "kind": "service", "active": true, "key": "LAB_PUBLIC_KEY_BASE64", "builder": "local_git"}
  ]
}
```

```sh
danube roster set new /private/members.json
danube roster show
danube roster set ROSTER_REVISION /private/updated-members.json --plan
danube roster set ROSTER_REVISION /private/updated-members.json --expect DIGEST
danube roster suspend ROSTER_REVISION
danube roster resume SUSPENSION /private/verified-members.json
```

`set` takes a complete, newer observation less than 24 hours old. Copy
its `revision` into the review policy. A review expires at most 24 hours
after the opening observation, even if a newer roster arrives. Record
**every** departure and reentry separately. Mark departing accounts
`active: false`. IDs and kinds stay fixed, including for inactive accounts.
Only [dedicated job services](#give-an-integration-access-within-one-organization)
can rotate signing keys. This development directory accepts 64 accounts, 16 teams per
account, 32 KiB per input and 1024 revisions. Each successful
[check login enrollment or rotation](#give-a-person-access-to-check-results)
consumes one revision. Human signing key rotation and external directory
synchronization remain open.

`set` and `resume` accept `--plan` to print the proposed change without
installing it. Compare `impact.removed` and `impact.added`: each contains
the affected member records, organizations, check and job rules with the
recipients affected through each rule, and exact directional artifact
shares. Recipients show the membership match; use `access explain` to
check an exact run's registration and the requested streams. A changed rule
appears on both sides. Independent rules may still cover a recipient.
Every installation ends previous observer invitations and grants, even
when the rules are unchanged.

`impact.reviews` covers each current, unclosed target, including expired
and rejected requests. Compare `before` and `after` to see which votes
survive, who remains eligible for each slot, whether membership has been
continuous and whether distinct reviewers can fill all slots (`feasible`).
Check `expires` and `observed_until` separately. The preview verifies
signed ballots and membership history. It makes no decision about source
validity, suite state, publication or deployment.

To apply a preview, pass the top-level `digest` to `--expect` with the
same input, including `observed`. Danube recomputes the plan under the
roster lock. A new vote or changed review head requires another preview.
The installed revision also includes the installation time and differs
from the preview digest. Preview and pinned application support up to
64 review targets. Observations with `check_organizations` require pinned
application. Other observations can use ordinary revision-checked updates.
Emergency suspension remains available independently of review history.

Removing a team relationship affects every open review that depends on
it. Danube checks each intervening roster revision, even if nobody looked
at the review during the absence. A replacement must have been eligible
continuously since opening. New relationships require a new review. A
ballot prepared before a roster change needs a fresh signature. A
successful `suspend` blocks all new decisions and exports. `resume` needs
the current `suspension` ID and a newer observation. Restore creates its
own suspension ID. Resumption permits fresh requests only. A concurrent operation may
hold the roster lock; retry a refused update and confirm `roster show`.
Each registry write checks the roster again under that lock. An accepted
write cannot be recalled.

For a shorter freshness requirement, set `"roster_max_age": 300` in
the review policy. The signed value is in seconds (1–86400). It applies
to the observation used at opening, every approval and each export or
registry write. `review show` reports `roster_expires`. At that instant
the status becomes `stale_roster`, even when every slot has a vote.
Withdrawal and rejection remain available to eligible reviewers.
Historical verification and read-only reconciliation remain available.

A newer roster can restore freshness within the original `expires`
deadline. It cannot restore a revoked vote. Danube still checks all
intervening revisions. This relies on the operator recording each
membership change; a missed departure and reentry can go undetected.
Without `roster_max_age` the original 24-hour limit applies.

### Require two people to resume a directory

On a new private installation, two custodians can approve the initial
roster and every resumption, including after a restore. **Both keys are
required every time.** This development mode has no key replacement or
single-person recovery. Verify that two different people control the keys
and can recover them independently before enabling it. An existing
directory cannot opt in or out.

1. On the host, verify the identities and dedicated Ed25519 public keys.
   Custodian names and keys must be distinct from each other and from
   directory members, including retired credentials. Use the same complete
   roster input as above, initially without login keys. Keep the proposal
   and responses private: the proposal contains every member and rule.

   ```sh
   danube recovery request new /private/members.json setup \
     iris /private/iris.pub radu /private/radu.pub > /private/proposal.json
   ```

2. Give each custodian the proposal. Each confirms `request.installation.id`
   independently, reviews the complete roster, reason, keys and expiry, then
   signs on their own machine. Here are Iris's commands; Radu substitutes
   his name, key and output path. `sign` needs no controller connection.

   ```sh
   danube recovery sign INSTALLATION iris /private/proposal.json --plan
   danube recovery sign INSTALLATION iris /private/proposal.json \
     --expect SIGNING_DIGEST --key /private/iris > /private/iris.json
   ```

3. Return only the two signed responses to the host. Pass them in setup
   order. Review `impact.recovery`, the membership changes and affected
   reviews. Use the **operator preview digest** from this step.

   ```sh
   danube recovery apply /private/proposal.json /private/iris.json /private/radu.json --plan
   danube recovery apply /private/proposal.json /private/iris.json /private/radu.json --expect DIGEST
   danube roster show
   ```

4. Continue using `roster set REVISION`, `login invite` and `roster suspend`
   as usual. To reopen a suspended directory, obtain the current suspension
   from `roster show`, record a fresh observation, then repeat steps 2 and 3
   with a new proposal. Replace `maintenance` with a short reason identifier.

   ```sh
   danube recovery request SUSPENSION /private/verified-members.json maintenance > /private/proposal.json
   ```

Requests expire after five minutes or when the roster goes stale, whichever
comes first. Reissue to invalidate a request, or run `danube recovery cancel
NONCE` with `request.nonce`. A pending first setup blocks `roster set new`
until cancelled. Reissuing initial setup generates a new installation ID.
After a lost apply response, inspect `roster show` before proceeding.

If `roster show` reports **Interrupted guarded setup**, recover the
installation ID from the independently reviewed setup proposal
(`request.installation.id`). Run `danube recovery suspend-setup INSTALLATION`.
This verifies the initial record and both signatures and leaves the
directory suspended. Follow step 4 with a fresh observation and both
custodians. If interrupted again, check `roster show` first. The command
accepts only an unfinished initial setup on the original host. A missing
pointer after setup requires recovery from a verified backup. Never change
the marker or recreate a pointer by hand.

Backups retain the setup pin, public keys and signed decisions. Pending
requests stay on the original host. Restore changes the suspension and
generation; retire all archived login keys and rotate active job service
credentials before resuming. Old signatures cannot approve that change.
Live directory checks walk the history and verify both signatures on each
setup and resumption. Long histories can slow requests.

Custodians gain no account, release vote or worker access. The host
operator controls the files and executables and maintains membership.
This procedure assumes trusted host administration. It does not enroll a
hosted administrator or provide an external trust anchor.

### Require the member's signature for login changes

In a [two-custodian directory](#require-two-people-to-resume-a-directory),
set `"login_policy":"member"` at the top level of the roster during
setup or resumption. Adoption requires retiring every active login key,
including keys belonging to inactive people. Verify `impact.added.login_policy`
in the recovery preview. **The policy is permanent and installation-wide.**
Keep it in every subsequent membership file. A lost member signing key
prevents that person from enrolling another login. This development
installation has no signing-key recovery or custodian override.

1. Follow the [usual invitation and acceptance procedure](#give-a-person-access-to-check-results).
   The invitation includes the person's existing `member_key`. The new
   login key signs it first. Keep both private keys on their respective
   devices.
2. On the member's signing device, use an independently verified copy of
   the **new login public key**. Confirm the installation ID, member,
   both public keys, roster revision, recovery generation and expiry:

   ```sh
   danube login authorize INSTALLATION ada /private/acceptance.json /private/login.pub --plan
   danube login authorize INSTALLATION ada /private/acceptance.json /private/login.pub \
     --expect SIGNING_DIGEST --key /private/member > /private/authorized.json
   ```

3. Give `authorized.json` to the operator. Use that file in both `login
   enroll` commands. The second signature covers the same invitation
   under OpenSSH purpose `danube-login-authorization-v1`. The operator's
   enrollment command verifies both signatures. Reissuing an invitation
   requires starting over. The original five-minute limit still applies.

The [development exercise](checks/login-authorization.mjs) covers key
rotation, active sessions, historical evidence and restore. Trust in
the host and initial registration of each person's signing key remains
necessary. The operator can still retire a login or suspend the directory.

### Delegate organization membership

During two-custodian setup or resumption, add
`"membership_team":{"name":"admins"}` to an entry in `check_organizations`.
Include at least one active member of this team. **The team name is
permanent.** Both custodians review the complete membership during setup
and every resumption. A regular `roster set` cannot introduce, rename or
remove this policy.

On subsequent observations a representative must approve admissions,
reinstatements and additions to any team in that organization, including
the managers themselves. The signer must already represent the team,
remain active in it and gain no team memberships in this update. Each
recipient must already be an active person in the installation. Register
a new person's signing identity in a preceding observation. Reinstatement
increments the organization membership period by one.

1. Prepare a fresh roster observation. Remove any older `membership_approval`
   fields. On the host, request approval for each affected organization:

   ```sh
   danube memberships request /private/roster.json north mira > /private/north.json
   ```

2. The representative checks the installation independently. On their own
   machine they review the organization, previous revision, observation
   time, generation, people, signing keys, periods and complete resulting
   team lists. The request omits unrelated members and other organizations.

   ```sh
   danube memberships sign INSTALLATION mira /private/north.json --plan
   danube memberships sign INSTALLATION mira /private/north.json \
     --expect SIGNING_DIGEST --key /private/mira > /private/approval.json
   ```

3. Put the returned JSON object in `north`'s `membership_approval` field.
   Keep the same observation time. Collect any separate reader, service
   or artifact approvals. Preview the full impact and use that digest:

   ```sh
   danube roster set REVISION /private/roster.json --plan
   danube roster set REVISION /private/roster.json --expect DIGEST
   ```

The [signed request](flow/membership_approval.blood) uses OpenSSH purpose
`danube-organization-membership-v1`, with a 16 KiB limit. Split larger
changes across observations. The controller checks the historical signer
and predecessor during live directory reads and offline audit. Login
enrollment preserves the observation and its evidence.

Removing teams, suspending people and refreshing unchanged memberships
require no membership signature. Separate grants can still require renewal
or removal. If the last manager leaves, suspend the directory and have both
custodians staff the original team during resumption. The operator still
administers login enrollment, installation identities and resource rules.
The [recovery exercise](checks/membership-owners.mjs) uses local test keys.

### Require a team to approve its own additions

For a project team that signs artifact transfers, an organization manager
and an existing team member can jointly control who gains that authority.
During two-custodian setup or resumption include these fields in the
organization, alongside its members and registrations:

```json
{
  "membership_team": { "name": "admins" },
  "managed_teams": [
    { "team": { "name": "builders" } },
    { "team": { "name": "clients" } }
  ]
}
```

Each listed team must have an active representative distinct from an
active manager at setup and resumption. The manager team itself cannot
appear in `managed_teams`. The installation supports eight entries total.
Each assignment is permanent. Both custodians review the complete roster
during recovery, including any replacements for people who left.

On an ordinary update, clear previous `approval` fields from these entries.
Obtain the organization approval above. For each managed team gaining
members, request a second signature for the same observation. For example,
if `ada` already belongs to `builders`:

```sh
danube memberships request /private/roster.json north ada --team builders > /private/builders.json
```

Give Ada only that request. It lists the people joining `builders`, their
membership periods and signing keys. It omits their other teams and changes
unrelated to `builders`. Ada verifies the installation, organization,
team, predecessor, generation, timestamp and recipients on her own machine:

```sh
danube memberships sign INSTALLATION ada /private/builders.json --team builders --plan
danube memberships sign INSTALLATION ada /private/builders.json --team builders \
  --expect SIGNING_DIGEST --key /private/ada > /private/builders-approval.json
```

Place the result in `managed_teams` as the `approval` of the `builders`
entry. The OpenSSH purpose is `danube-team-membership-v1`. The signer
must remain on that team, gain no team memberships in the organization
and differ from the organization approver. A person already on multiple
teams may sign separately for each. Removals still take effect without
these approvals. A person rejoining needs fresh approval. Collect any
resource signatures separately before previewing and installing the roster.

### Verify the origin of a Git build

The [local Git v1 profile](snapshots/provenance.blood) uses in-toto
Statement v1 and the SLSA provenance v1 predicate. Its cooperative local
builder has **no SLSA Build level**. This workflow exercises custody and
signature checks with a separate development key. Never give the key to
a pipeline, worker or repository.

For each component, select its exact candidate ID and alias. From a
private directory outside the checkout, inspect the sources and export
the evidence for one component:

```sh
danube candidate sources CANDIDATE_ID
danube provenance export CANDIDATE_ID api --out-dir api-evidence
```

`api-evidence` must be a new name in the current directory. Danube
publishes all three files together: `candidate.json` (the receipts for
**all** components), `statement.json` and `artifact.bin` (only `api`).
For a file set, the artifact is the collected container, including its
headers. Keep these files private: the statement lists every granted
path and digest. `danube provenance statement CANDIDATE_ID api` prints
the same statement alone.

Copy the directory to the offline signer under a trusted private parent.
Preserve its mode (0700) and each file's mode (0600 or read-only 0400).
Use a canonical absolute path. Supply the candidate ID, alias, activation,
full Git commit and trusted service public key independently. The offline
machine needs the `danube` CLI and `/usr/bin/ssh-keygen`. It needs no
checkout, worker installation, controller connection or controller state.

```sh
danube provenance sign CANDIDATE_ID api ACTIVATION COMMIT \
  /private/api-evidence /private/lab-key.pub --plan
```

Check the full preview against your trusted build records, including
registration, repository, ref, definition commit, job, attempt, builder,
inputs and artifact digest. The signer checks the candidate identity,
selected receipt, explicit Git pins, statement format and artifact bytes.
For a file set, it checks the collected headers, names, lengths and hashes,
and shows each member in `context.members`. The signature binds the
complete collected artifact; it cannot verify an extracted member alone.
It cannot establish the truth or completeness of the reported inputs
offline. The controller reconstructs them again during verification.

After review, supply the preview's `digest` explicitly. Keep the private
Ed25519 key and matching `.pub` file together on the signing machine,
separate from transferred evidence. Return only the detached signature:

```sh
danube provenance sign CANDIDATE_ID api ACTIVATION COMMIT \
  /private/api-evidence /private/lab-key.pub \
  --expect REVIEWED_DIGEST --key /private/lab-key > api.sig
```

On the controller, verify with the expected roster revision and service ID:

```sh
danube provenance verify CANDIDATE_ID api ROSTER_REVISION lab \
  api-evidence/statement.json api.sig api-evidence/artifact.bin
```

This reconstructs the statement from retained records and checks the
delivered file against the original artifact. The signer must be an
active service with `"builder": "local_git"` in the roster. Copy each
verification result into the review policy's `attestations` array in
the same order as `sources`. The service must be distinct from the
requester. Removing its signing authority supersedes dependent reviews,
even if restored before the next vote. The [integration test](checks/provenance.mjs)
uses disposable keys and two independent producers with identical bytes.

Append `--minimum unqualified|l2|l3` to `provenance verify` to check a
target requirement. The default is `unqualified`. This builder always
refuses `l2` and `l3`, even for a valid signature. A refusal returns exit
code 2 and no attestation.

For registry publication, pin each expected signer, public key and
builder ID independently in the review policy, in `sources` order:

```json
{
  "build_policy": {
    "minimum": "unqualified",
    "builders": [
      {"alias": "api", "builder": "urn:danube:builder:cooperative-local:v1", "signer": "lab", "key": "LAB_PUBLIC_KEY_BASE64"}
    ]
  }
}
```

Use the second field of the signing service's trusted OpenSSH public
key. Never infer these expectations from the delivered artifact. The
signed ballot includes the complete policy. Historical reviews without
these pins remain available for verification and reconciliation. Open
a new review before starting a transfer from an older approval.

### Review a candidate with OpenSSH

The local operator opens a review with a JSON policy outside the checkout.
Use the exact `source` from the reviewed joint test plan, its job ID and
the second field of each reviewer's `ssh-ed25519` public key line. Keep
private keys on the reviewers' own machines. For example:

```json
{
  "target": "commerce", "requester": "dev", "lifetime": 3600,
  "roster": "ROSTER_REVISION",
  "test_source": "TEST_SOURCE_SHA256", "test_job": "pair",
  "reviewers": [
    {"id": "ana", "key": "ANA_PUBLIC_KEY_BASE64"},
    {"id": "cam", "key": "CAM_PUBLIC_KEY_BASE64", "teams": ["clients"]},
    {"id": "ben", "key": "BEN_PUBLIC_KEY_BASE64", "teams": ["clients"]}
  ],
  "slots": [
    {"id": "api", "people": ["ana", "cam"]},
    {"id": "web", "teams": ["clients"]}
  ]
}
```

```sh
danube review open commerce new /private/policy.json CANDIDATE_ID TEST_RUN pair
danube review show commerce
danube review record commerce REVISION > record.json
danube review ballot commerce REVISION ana api approve > ballot.json

# On Ana's offline signing host, with an independently confirmed REVISION:
danube review sign commerce REVISION ana api approve \
  /private/record.json /private/ballot.json --plan
# Inspect policy, component origins, evidence, roster, seat and expiry.
danube review sign commerce REVISION ana api approve \
  /private/record.json /private/ballot.json --expect DIGEST \
  --key /private/review-key > ballot.json.sig
# Return the original bytes and signature to the operator.
danube review vote commerce ballot.json ballot.json.sig
```

Confirm the current review revision and intended inputs through a trusted
channel independent of the file transfer. The record includes the original
policy, opening time, nonce and previous decisions. Keep both files private
and preserve their exact encoding, including the final newline. The record
is limited to 128 KiB and the ballot to 16 KiB. `--plan` needs neither a
key nor controller state. Compare the displayed policy, candidate, test
evidence and roster revision with your own expectations before copying the
plan's `digest` to `--expect`. Signing verifies the key against the pinned
reviewer and emits an OpenSSH `danube-review-v1` signature over the ballot.
Use the same procedure with `reject` or `withdraw` in both commands.

Offline checks bind the decision to the record and the signer's clock.
They cannot establish current membership, independently verify underlying
artifacts, or determine whether the review has since closed. The operator's
`vote` command replays the history, verifies the signature and checks live
eligibility. A membership change can require a new ballot and preview even
when the review revision stays the same.

Each decision prints a new revision. Repeat with that revision for the
next slot. An identical submission returns its original receipt. Use
`withdraw` for your own approval or `reject` for an open slot. The
[matching rules](flow/reviews.blood) exclude the requester and require
distinct reviewers. An approval must leave a feasible choice for every
remaining slot. `show` verifies all recorded signatures, component bytes
and test evidence again. `show TARGET REVISION` inspects an immutable
record with status `historical`.

#### Scope candidate reviews to an organization

Add `review_targets` to the [organization entry](#limit-check-readers-to-an-organization)
in the roster. A target has one permanent owner across replacements.
For example, the following entry assigns the `commerce` target and
its two Git registrations to `north`:

```json
{
  "id": { "name": "north" },
  "registrations": ["api", "web"],
  "review_targets": ["commerce"],
  "members": [
    { "person": { "name": "dev" }, "active": true, "period": 1 },
    { "person": { "name": "ana" }, "active": true, "period": 1 },
    { "person": { "name": "cam" }, "active": true, "period": 1, "teams": ["clients"] },
    { "person": { "name": "ben" }, "active": true, "period": 1, "teams": ["clients"] }
  ]
}
```

In the review policy above, add `"organization":{"name":"north"}`,
set `roster` to the applied revision and set `sources` to the complete
output of `danube candidate sources CANDIDATE_ID`. Every source must
belong to `north`. Unscoped reviews of those components lose live
eligibility even if the policy omitted the Git sources. The requester
and each reviewer must be active people in `north`. Only `north`'s
teams count. Check the organization on the ballot before signing.
Losing membership removes a reviewer's vote and eligibility for this
request. Losing the requester supersedes the request. Rejoining cannot
reverse either change. Open a new review to use new relationships.

For signed provenance, list the permitted signing service IDs in
`review_signers` on that organization (up to 16). Each must also be an
active local Git signing service. Remove the entry when revoking its
builder role. The loopback publication receipt includes the organization;
any required prior publication must have been reviewed in the same one.
Assigning an older publication's target cannot change its receipt.
This development setup grants no protected publication authority.

#### Replace a review or require acceptance

To replace a review, pass its current revision in place of `new`. A target
can have up to 1024 reviews, including its first. Opening a replacement
checks the prior links and rejects a clock that predates the last decision.
At the limit the current review still accepts eligible votes and withdrawals.

To require a completed acceptance suite **in addition to** the joint test,
add this field to the policy. Use the `revision` returned after all
shards passed and check the target, generation, expected shard count and
`record.suite.template` against the intended test plan.

```json
{
  "acceptance": {
    "target": "qa", "generation": "fixture-42", "count": 80,
    "template": "TEMPLATE_SHA256", "revision": "COMPLETED_SUITE_SHA256",
    "max_age": 43200
  }
}
```

For a signed QA session, also set `acceptance.observer` to the base64
key field of the independently trusted Ed25519 public key. Omit it for
ordinary local suites. The observer must differ from every reviewer
and component attestation key. The ballot includes this requirement.
By default a retried shard prevents approval. To accept an observed
retry explicitly, also set `acceptance.allow_retried` to `true`. The
separate joint test must still pass on its first attempt.
Every review rechecks the target signatures when present, the exact
candidate and all shard receipts. `max_age` is 1–86400 seconds from
**suite opening** and caps the review expiry independently of the suite
execution budget. Replacing or invalidating the suite makes the review
`superseded` and blocks new approvals and exports. Withdrawals, removal
and historical verification remain available. A new suite requires a new
review. See the [paired example](checks/repository/danube/pipelines/paired.blood).

`danube review remove TARGET REVISION PERSON` permanently removes a
reviewer from this request, including team eligibility and any existing
approval. Other approvals stay in place. `close TARGET REVISION` stops
new decisions. To change the policy or add people, use `open` with the
current revision in place of `new`. This clears all approvals.

Limits: 16 KiB each for the policy and ballot, 32 named reviewers, eight slots, 32 signed
decisions including withdrawals, lifetime 1–86400 seconds. The selected
test must have no skips or retries. Older reviews without a pinned roster
can be inspected and verified historically. Replace them before new votes,
exports or publication. The local operator controls identity,
team membership, removal, time and state. No external directory is
consulted and this review grants no protected authority. Run
`node checks/candidates.mjs` for the [signed workflow](checks/reviews.mjs).

### Export a reviewed candidate as an OCI artifact

From a trusted working directory outside Danube state, use the revision
printed by the final vote. The last argument is one visible directory
name in the current directory.

```sh
danube review export commerce REVISION candidate-oci
danube review verify commerce REVISION candidate-oci
```

`export` requires the current, unexpired, fully approved revision. It
replays the signatures and reviewer changes under the review lock, checks
the test and producer receipts, writes a new 0700 directory and rechecks
expiry immediately before publishing it atomically. By default the
[layout](local/layout.blood) contains one OCI 1.1
artifact. Its config is the exact review record, **including reviewer
identities, team assignments, public keys and signed votes**. The first
layer is `candidate.json`, followed by `ALIAS.bin` layers in candidate
order. Signed builds add `ALIAS.intoto.json` layers with their detached
signatures in the review config. A review requiring a suite also includes its exact `acceptance.json`
record with all shard receipts. Keep the unencrypted output private. The manifest digest
in the JSON receipt identifies this entire set, including the review.

After an interrupted export, `verify` compares every entry against local
history and returns the same receipt for an intact copy. It can verify
an earlier revision even after a withdrawal or restore. It makes no
claim about current authorization. Neither command repairs an existing
directory. If the copy is incomplete, inspect it and export to a fresh
name while approval is current.

To check compatibility with ORAS, set `DANUBE_ORAS` to the absolute path
of `oras` and run `node checks/candidates.mjs`. It fetches the manifest
and extracts the layers by digest from the local layout. The artifact
contains data only. This operation grants no registry or rollout rights.

### Review the exact scratch image

For a disposable loopback registry, a review can authorize the executable
image tested by [a scratch check](#smoke-test-a-scratch-image-without-a-registry).
Use one component from a current successful Git validation. The alias,
run, job and raw artifact digest in `candidate create --import` and the
smoke check's import must agree. `danube smoke` retains the run. For a
project pipeline, use `--scratch` with `--retain` or `--enqueue` and
a standalone, single-task check. A linked
rerun, a retry, an interrupted preparation or an unsuccessful run cannot
qualify. Run the normal required test against `--candidate` as well.

```sh
danube candidate evidence CANDIDATE TEST_RUN TEST_JOB
danube candidate smoke CANDIDATE SMOKE_RUN probe --expect-stdout SHA256
```

For `SHA256` use the lowercase digest of independently expected standard
output, including every space and final newline. Obtain the expected bytes
from the application's specification or a reviewed fixture. Never derive
the expectation from the run being evaluated. A mismatch fails without
printing a receipt, even if the application exited successfully. This
assertion covers stdout only; inspect stderr separately.

Inspect the second receipt and add the entire object as `scratch` in the
review policy **before signing**. It records the run, source, job, recipe,
attempt, result evidence digest, `stdout_sha256`, manifest, index and `/tmp` working
directory override. The policy must also include the original `test_source`,
`test_job`, `sources`, `attestations`, `build_policy`, `roster` and `test_registry`.
Open the review with `TEST_RUN TEST_JOB`. Every ballot includes the smoke
receipt. The ordinary candidate test and its approvals remain mandatory.
Danube rechecks the expectation against the accepted report when opening
or using the review and during offline audit. Older scratch reviews without
this field can be inspected and reconciled. Open a replacement review with
the assertion before further approvals, export, publication or rollout.

For this policy, `review export` reconstructs the original image from the
retained tar header and accepted bytes. It checks both digests before the
layout becomes visible. No builder, original directory or checkout is
needed. `verify-image` and `review verify` can both check the export.
The [registry commands](#exercise-publication-on-a-disposable-loopback-registry)
transfer the tested manifest, config and one layer. The layout index stays
local. Review records, signatures and provenance also stay in Danube;
adding them to the image would change its digest. The provenance statement
covers the executable. The signed ballot binds it to the tested image.
Keep Danube state and the exported layout for later verification.
These development checks confer no protected delivery authority.

### Exercise publication on a disposable loopback registry

Use **synthetic, non-sensitive data on an isolated development machine**.
The test registry has no authentication or transport encryption. Any
local process with access to it may see the entire review, including
reviewer identities, public keys, signatures and component contents.
The first blob upload can disclose data before a manifest is visible.
Only use a trusted registry you control for the entire operation.

Add `"test_registry": {"port": 5000, "repository": "pair"}` and the
complete reviewed array from `danube candidate sources CANDIDATE_ID` as
`sources` in the policy **before** opening the review. Include the
[verified attestations and build policy](#verify-the-origin-of-a-git-build)
for every source. The ballot includes the destination, exact source records and
signatures. Local export alone can opt into `sources` with or without
attestations. A pause blocks new approvals,
export and further writes. Unpausing the same activation permits them
again, subject to the original deadlines and publication intent. Replacing
an activation requires a new validation and review. Historical verification
and reconciliation use the pinned receipts even after restore.
After collecting signatures and exporting the layout, set the exact
destination independently and use the same local directory:

```sh
export DANUBE_TEST_REGISTRY=127.0.0.1:5000/danube-lab/pair
danube review publish commerce REVISION candidate-oci
danube review publication commerce REVISION
danube review reconcile commerce REVISION
```

The [Blood client](local/publication.blood) supports one repository name
under `danube-lab/`, ports 1024–65535 and single-request blob uploads.
It sends no credentials, follows no redirects and writes by digest only.
Publication requires the current approved revision and an intact local
export. It verifies existing contents, records intent before the first
write, uploads missing blobs and commits the manifest last. It checks
the roster, each validation and expiry before each write and fetches
each object back to verify its bytes.

New registry ballots include `transfer_profile: "danube-loopback-transfer-v1"`.
The resulting `publication.transfer` names the roster at handoff, the
UTC time `at` and the ordered `missing` digests observed during preflight.
Before each upload Danube durably appends a timestamp to `issued` at
the same position as that digest. Three timestamps mean the first three
uploads may have started. The last one can be uncertain even if the
process stopped before sending it. A destination that already had all
the bytes has two empty arrays. The readback's top-level `missing` list
separately shows what is absent now.

Use `review publication TARGET REVISION` to inspect the local record
without an exported directory or registry connection. It prints the
exact `publication` object, including uncertain writes, after replaying
the evidence. It leaves `verified_once` unchanged. Use `review reconcile`
for a fresh observation of the destination.

Offline audit checks the recorded roster interval, continued eligibility,
membership freshness, time window and upload order against the original
review and reconstructed inventory. Every publication must belong to the
target's retained review history. A later vote or replacement ends the
write interval for that revision. Reconciliation remains available for
an earlier approval even after withdrawal. Tag observations must follow
the recorded transfer decisions. This local journal relies on trusted
storage and time. It cannot prove delivery or detect every rollback.
Older receipts remain readable and reconcilable without this history.
Open a new review for any new transfer from an older registry approval.

Once an intent exists, repeated commands for that revision only read
the registry. `reconcile` works after withdrawal or restore. The JSON
`present` and `missing` lists describe this observation; `verified_once`
records historical success. Exit 0 means every digest was observed, 1
means some are missing, and 2 means verification or authorization failed.
Danube reconstructs the exact digest list from retained evidence, so
reconciliation also works after loss of the exported directory. Pass
`review reconcile TARGET REVISION DIRECTORY` to additionally verify that
local copy before making any network request. If a submission stopped
partway through, inspect the destination and open a fresh review for any
further writes. There is no automatic repair, deletion or service rollout.

#### Inspect partial registry visibility

After an upload decision, use the same `DANUBE_TEST_REGISTRY` setting to
record a read of every required object. The second command reads retained
evidence offline and also works after withdrawal or restore:

```sh
danube review visibility commerce REVISION
danube review visibility commerce REVISION --history
```

The [report](local/visibility.blood) separates three questions:

1. `publication` records the original handoff and whether a complete
   publication was ever verified. A scan leaves `verified_once` unchanged,
   even when all objects are present. Use `review reconcile` to confirm
   an uncertain upload.
2. `history.names` lists the reviewed SHA-256 digests in upload order,
   manifest last. Each `history.samples[].reads` follows that order.
   The UTC `at` is the end of one GET. `present` requires matching bytes
   and digest header, plus the required manifest media type. `missing`
   means HTTP 404. `invalid` means an inconsistent HTTP 200 response.
   `unavailable` covers transport failures and other statuses. A failed
   read still allows the remaining objects to be checked. These separate
   reads cannot establish simultaneous presence or identify the uploader.
3. `service` is `not_requested`, `unrecorded`, `pending` or `resolved`.
   `issued` identifies the recorded update time. Check `outcome.state`
   for success, rollback or permanent rejection. `unrecorded` means this
   review requested deployment but no local decision was found. Use an
   independently pinned history to detect a missing journal. Neither
   command contacts the service owner.

Live scans exit 0 for all present, 1 for missing objects or 3 if any
read was invalid or unavailable. Each prints the full report after saving
the sample. A successful `--history` exits 0 regardless of prior results.
Exit 2 indicates a command or evidence error. Scans are explicit; ordinary
publication and reconciliation do not append samples.

The journal retains up to 128 complete scans (256 KiB) per revision.
Keep an independent history digest to detect removed or rewritten
samples. Backups include the journal. Earlier controllers refuse this
publication inventory once a scan has been recorded.

### Verify a development service rollout

The [development adapter](local/rollout.blood) talks only to a disposable
loopback service owner. Use `DANUBE_CRANE=/absolute/path/to/crane node
checks/candidates.mjs` with the usual test installation to run the
[simulated owner](checks/rollout.mjs). No cloud account is involved.
The owner signs service reads. The loopback HTTP transport has no
encryption or client authentication, including on updates. Keep real
infrastructure, secrets and protected environments outside this experiment.

1. Select one [tested scratch image](#review-the-exact-scratch-image).
   Include the registry, signed build policy, `roster_max_age`, and
   `test_service` in the review. The target name is the service name.
   Reviewers sign the existing service revision, its running manifest,
   the configuration digest, cluster, container and desired count (1–16).
   Pin the observer's OpenSSH Ed25519 public key (the Base64 field alone).
   Use a dedicated key distinct from reviewers, build signers and any QA
   observer. Replace the digest placeholders with lowercase SHA-256:

   ```json
   {
     "test_service": {
       "port": 5001,
       "cluster": "east",
       "container": "front",
       "configuration": "CONFIGURATION_DIGEST",
       "previous": "PRIOR_REVISION",
       "previous_manifest": "sha256:PRIOR_IMAGE_DIGEST",
       "desired": 2,
       "observer": "OBSERVER_PUBLIC_KEY"
     }
   }
   ```

2. Obtain approval, export and publish as above. Independently select the
   service and preserve the registry and any prerequisite settings:

   ```sh
   export DANUBE_TEST_SERVICE=127.0.0.1:5001/danube-lab/east/binary
   danube review rollout binary REVISION
   danube review rollout binary REVISION --history
   danube review rollout binary REVISION --observe
   danube review rollout binary REVISION --current
   ```

3. Before issuing an update, Danube verifies the prerequisite and image
   bytes again, then reads the service. It requires the signed baseline,
   one deployment and the complete set of distinct, healthy, serving tasks
   on the expected revision and digest. Fresh updates require the current
   approval, live sources, original publication roster and write window.
   A durable decision precedes the POST. The service owner must atomically
   check the signed preconditions and enforce a unique operation per review
   revision. Reading the baseline alone cannot prevent a competing write.
4. A separate GET by operation ID checks the exact request, deployment,
   configuration, traffic revision and every running task. A fresh service
   GET must match the complete recorded serving set, in order. Exit 0
   confirms the requested image. Exit 1 means the owner rolled back to
   the reviewed prior revision and digest (`rolled_back`) or permanently
   rejected the operation without applying it (`fenced`). Exit 3 returns the outstanding
   decision with `receipt:null`. Exit 2 means refusal or unavailable or
   inconsistent evidence; check history before planning recovery.

After durable issue even a lost response permits only observation for
that revision. `--history` is offline. `--observe` can complete an earlier
operation after replacement, withdrawal or restore. A completed receipt
is historical and never refreshed. An unresolved operation blocks fresh
updates for that target across reviews, including when a process stopped
before sending the POST. There is no manual clearance or automatic retry.
For `fenced`, the owner must guarantee that **no request for this exact
operation ever applied or can apply later**, including delayed deliveries.
Its signed operation record must contain the complete request, an empty
`deployment` string and the healthy prior service. Danube checks that
service again. A timeout, 404, unchanged image alone or HTTP rejection
does not release the reservation.

**Check for drift after completion.** Use `--current` for a fresh signed
GET against the exact service in a completed review. This works for older
revisions too. The command keeps the original outcome and journal intact.
It cannot clear pending work or issue another update. For a dependent
service, the owner must sample both services together.

1. Exit 0 requires an originally successful deployment, its reviewed
   configuration, revision, traffic and image still serving, and a matching
   prerequisite if applicable. Replacement task IDs are fine when the
   full set is distinct, healthy and serving the same revision.
2. Exit 1 reports a changed or unhealthy service, a prerequisite mismatch,
   or an originally rolled-back or fenced operation. Compare `outcome`,
   `service` and `service_matches`, plus `dependency` and `dependency_matches`
   for a joint sample. A rollback can still match its recorded prior image.
3. Exit 2 means the observation could not be verified. For example, the
   operation may still be pending, the service name may differ, or the
   owner may have sent a stale signature. No inspection JSON is returned.

The JSON includes `endpoint` and the fresh `proof`. A sample covers the
instant of the owner's read. It carries no authority for a later write.

The [owner protocol](flow/service_proof.blood) uses one fresh 32-byte
random challenge per GET. The headers `Danube-Operation`, `Danube-Phase`,
`Danube-Parent` and `Danube-Nonce` supply the review revision, phase, parent
digest and lowercase hex challenge. The owner returns compact canonical
JSON and a single `Danube-Signature` header: standard Base64 of the
complete armored OpenSSH signature in namespace
`danube-service-observation-v1`. Sign compact JSON with fields in order
`service`, `operation`, `phase`, `parent`, `nonce`, `body`, followed by
one LF. `service` equals `DANUBE_TEST_SERVICE`; `body` is the lowercase
SHA-256 of the response bytes. Parent digests bind the reads in order:

1. `baseline`: SHA-256 of the proposed update JSON.
2. `operation`: SHA-256 of `danube-rollout-v1:` followed by the stored
   decision JSON, including the signed baseline.
3. `current`: SHA-256 of the operation proof JSON (`nonce`, then
    `signature` containing the original armored text).
4. `inspection` (only for `--current`): the completed `--outcome` receipt
   digest. Return the service view or the same joint JSON shape as the
   baseline, including the dependency named by `Danube-Dependency` when
   present. The original `current` phase remains part of completion.

History reads and offline audit verify the recorded signatures without
contacting the owner. Previously completed unsigned records remain readable
under their original policies. Resolve pending unsigned operations before
upgrading: this version cannot complete them. New reviews require an
observer and subsequent updates must retain its key. Rotation is pending.
The installation
retains up to 1,024 decisions, each bounded to 32 KiB including its receipt.
Offline audit verifies issue ordering, authority and outcomes. Backup and
external history pins preserve the decision and receipt separately.

**Updating again or recovering an earlier image.** Obtain the last
confirmed outcome before opening the next review:

```sh
danube review rollout binary PREVIOUS_REVIEW_REVISION --outcome
```

`--outcome` reads local evidence only. Exit 0 returns a JSON object for
any verified state (`succeeded`, `rolled_back` or `fenced`); missing or pending
evidence exits 2. Copy the complete object to `test_service.after` and
set `previous` and `previous_manifest` to its `revision` and `manifest`.
Only the first operation omits `after`. The object includes the previous
operation ID, observation time and receipt digest. Verify the actual
service and compatibility of the intended version before signing.

Approve the exact candidate and image again. Export and publish under
the new review revision; an intact destination needs no further uploads.
The same publication, source, provenance, authority, freshness and
baseline checks apply to recovery. A ballot prepared while the previous
update was pending cannot authorize recovery. Neither a different
organization, changed service configuration nor a skipped operation can
continue the chain. External drift can therefore block further updates.

Run `danube-controller audit --delivery` from the stopped, drained state
directory to list every unresolved `publication` and `rollout`. The
`publications` and `rollouts` arrays are ordered by review revision.
Each item identifies the target, revision, manifest and decision time
(`at`, omitted for legacy publications). No provider calls occur. The
command requires a successful full audit before printing either list.

The owner supplies the observations and implements the concurrency fence.
Real provider identity, independent runtime observations, coordinated
service updates and compatibility checks for data migrations remain open.

#### Require another service to be running

The loopback adapter supports one directional prerequisite. For example,
deploy `edge` only while `binary` is serving its reviewed image. Danube
leaves `binary` running. Start with two offline reads:

```sh
danube review publication binary BINARY_REVISION
danube review rollout binary BINARY_REVISION --outcome
```

In the `edge` policy, put the entire first result in `prerequisite`.
Add the following object to `test_service`, replacing `OUTCOME` with
the entire second result and using `binary`'s reviewed configuration:

```json
{
  "dependency": {
    "service": "binary",
    "container": "front",
    "configuration": "BINARY_CONFIGURATION_DIGEST",
    "desired": 2,
    "outcome": "OUTCOME"
  }
}
```

Both services must use the same organization scope, loopback port,
cluster and observer, and each may have one to eight tasks. The pinned
operation must have succeeded. Its own policy may contain an artifact
prerequisite, but no service dependency. `edge` still uses `after` for
its own previous operation. Set `DANUBE_TEST_PREREQUISITE` to the
`binary` registry path. Publishing `edge` may expose its image before
the live service check. The live check gates only deployment.

1. Danube holds a shared lock on the prerequisite review through the
   update request. It checks the complete local chain and refuses an
   outstanding or newer upstream operation. A new review of `edge` is
   required to select a different outcome.
2. The baseline GET includes `Danube-Dependency` with the upstream
   operation ID. The owner signs one JSON object with `service` and
   `dependency` in that order, each a full service view. Both must be
   healthy. Replacement tasks may have new IDs on the same revision.
3. The POST includes the approved `dependency` object. The owner must
   recheck both services atomically with the update. A signed operation
   for success or rollback must include the complete upstream view at
   that instant in `dependency`, after `current`. Missing or inconsistent
   observations keep the operation unresolved. A permanent `fenced`
   result omits the upstream view because the update never took effect.
4. Later upstream changes do not rewrite this evidence. The condition
   applies at update time; there is no continuous health guarantee or
   simultaneous cutover. Use a provider with the required atomic check.

### Observe registry tags independently

For a [reviewed scratch image](#review-the-exact-scratch-image), optionally
include `"observe_tags": ["canary", "v1.0.0"]` in the policy. Reviewers
sign the exact case-sensitive names in ascending ASCII order. Supply up to
eight unique OCI tags, each at most 128 characters. Danube never writes
tags. After `publish` or `reconcile` verifies all digests, inspect the
bindings maintained by the registry operator:

```sh
export DANUBE_TEST_REGISTRY=127.0.0.1:5000/danube-lab/binary
danube review tags binary REVISION
danube review tags binary REVISION --history
```

The first command reads each name separately and checks the manifest
bytes against the registry digest header and the reviewed image. Each
result has its own timestamp. `matched` and `conflict` include the observed
manifest. A 404 gives `missing`. Invalid bytes or headers give `invalid`;
a failed request or other HTTP status gives `unavailable`. Exit 0 means
all matched, 1 means missing or conflicting bindings and 2 means at least
one inconclusive read or a command error. A failed read still allows the
other names to be checked. These observations cannot establish simultaneous
visibility, layer availability or deployment.

The private journal keeps up to 128 samples per review, including partial
results. `--history` reads it offline. Neither command needs the exported
directory. Backup and restore preserve the observations separately from
the original publication. A historical read grants no write authority.

### Restrict publication times and dependencies

Two optional policy fields restrict publication. Both appear in the signed
ballot. They apply to new registry and test service writes; local export and historical
readback remain available under their ordinary rules.

- `window` sets one absolute UTC interval of up to 24 hours, with up to
  16 freezes. Use RFC 3339 timestamps ending in `Z`. Starts are inclusive
  and ends exclusive. Each upload needs more than five seconds left before
  review expiry, window end or the next freeze, allowing for the HTTP
  timeout. A remote server can still finish an in-flight write later.
  Example: `"window": {"allowed": {"start": "2027-01-12T10:00:00Z",
  "end": "2027-01-12T12:00:00Z"}, "freezes": [{"start": "2027-01-12T10:30:00Z",
  "end": "2027-01-12T10:45:00Z"}]}`.
- `prerequisite` takes the entire `publication` object from an earlier
  successful `publish` or `reconcile` in this installation. It must identify
  a different review target and repository destination. Set
  `DANUBE_TEST_PREREQUISITE` to the exact earlier destination, for example
  `127.0.0.1:5000/danube-lab/contract`. At opening and before each write,
  the client replays the prerequisite approvals, reconstructs the earlier
  publication and checks its local receipt. Before each write it also fetches the earlier manifest,
  config and all layers by digest. A missing or changed object blocks
  further writes. The client never writes to the prerequisite or runs its
  pipeline. This checks availability at observation time. It cannot reserve
  the remote bytes, establish service health or confirm a deployment.

Set `DANUBE_CRANE` to an absolute path to `crane` (tested with v0.20.7)
and run `node checks/candidates.mjs` to include the [registry test](checks/publication.mjs).
It uses an ephemeral in-memory instance and loses responses after actual
blob and manifest commits. It also hides an independently reviewed
prerequisite after a blob upload and verifies the manifest stays unpublished.
The scratch case uses GNU `as` and `ld` and checks publication after
the original layout is gone, read-only recovery of a lost manifest reply,
reuse as a prerequisite and historical verification after restore.
Pass `--bulk-image` to the Crane exercise to use a 32 MiB binary. This
requires the ordinary offline signer; the signer VM fixture accepts
smaller files. Registry blob reads allow the maximum layer size.
Manifest reads, tag reads and upload replies retain the 1 MiB bound.

### Dynamic stages

From `backend/example/` with the same environment:

```sh
export DANUBE_PIPELINE=$(realpath ../fanout.wasm)
danube check --input components
danube run discover --input components
```

The [components pipeline](example/danube/pipelines/components.blood)
validates one to eight distinct names, creates a check per name, then
uses the first check's output to label the final job. The final job
consumes every check's output in declaration order. The second command
selects only discovery. Named selection is limited to the first proposal.

`ci.value(mut plan, ci.stdout(task))?` uses the typed
[Results service](sdk/results.blood). An unavailable value propagates
`Pending` to the [guest adapter](compiler/bridge/adapter.blood). The controller
stores the wait and its stage boundary. A successful producer keeps
the run open. The CLI starts a new evaluator with the pinned module digest
and only the ordered answers on stdin. The guest has no host imports.
On resume, the CLI checks each committed proposal against the saved graph
before dispatch. A failed producer supplies no answer and fails the run.

`--plan` reports the SHA-256 digests of the evaluator executable and
Wasmtime. Both enter the snapshot, activation comparison and local Git
provenance. A changed binary, missing pin or runtime mismatch stops
dynamic replay without committing a rejection. Restore the exact
evaluator to resume. To drain older work alongside a new build, set
`DANUBE_REPLAY_EVALUATOR` to the absolute path of one trusted previous
executable or a directory containing several. Configure it for both the
controller and the CLI or supervisor (`evaluator.env` and `worker.env`
for the supplied units). All versions must use the pinned Wasmtime
library. The primary `DANUBE_EVALUATOR` must remain readable. Only replay
of accepted runs can use an older binary, after matching its digest
against the original snapshot. Every
fresh admission, including a linked rerun, requires the primary evaluator.
Complete older acceptance sessions before switching. Replace registrations
that lack evaluator pins before admitting new commits. Historical snapshots
and signatures remain readable. Already admitted static jobs can still
execute without starting an evaluator.

For several releases, keep a dedicated directory outside state, checkouts
and worker storage. Use a canonical absolute path without symlinks. Verify
each installation against its independently trusted release manifest.
For each retained evaluator, substitute its verified lowercase SHA-256:

```sh
export DANUBE_REPLAY_EVALUATOR=/private/danube-replay
mkdir -m 0700 "$DANUBE_REPLAY_EVALUATOR"  # once
install -m 0500 /previous/danube-evaluate "$DANUBE_REPLAY_EVALUATOR/danube-evaluate-SHA256"
```

The directory and executable must prohibit group and other writes.
Danube looks up the exact digest filename. It never searches for
alternatives. A missing or mismatched file blocks that replay. Keep the
verified releases available separately for recovery. Before removing
any, stop the services and [check the runtime](#checking-a-runtime-update-without-a-schema-change)
to identify active requirements.

For retained, queued and registered runs, the [controller](controller/passes.blood)
independently evaluates the initial submission before creating a run.
This includes Git polling, deliveries, scheduled admissions and acceptance
shards. It checks the complete public graph against the private snapshot,
the runtime and file grants, and the recipes against the pinned module.
Registered checks require the entire first plan. Local static selections
may omit tasks while preserving stage boundaries, order, messages, recipes
and prerequisite closure. A named task from a dynamic plan must match its
exact prerequisite closure. For several named tasks, the snapshot retains
the names in declaration order. The controller independently selects them
from the full first pass and compares the entire result. The controller
does not infer local change impact from the checkout.

The controller also verifies each fresh expansion or rejection. It reads the
original module and snapshot by digest, derives ordered answers from
accepted reports, runs the same isolated evaluator and compares the entire
command, including the canonical request key, messages and failure reason.
This happens outside SQLite. The writer compares the verified graph and
command before committing. A duplicate receipt requires no evaluator.
When using HTTP, set `DANUBE_EVALUATOR` and `DANUBE_WASMTIME_LIB` on the
server as well as the driver. If either installation differs from the
snapshot, restore the pinned files and retry the pending pass.
Standalone mode forwards those two settings to the controller for these
commands only. The development HTTP server handles requests serially;
other requests may wait while a pass is being verified.

Foreground runs without retained inputs have no independent module to
replay. Their submissions and expansions still undergo graph validation.
Linked reruns derive the initial graph from committed parent history.
Offline audit reconstructs committed commands and checks retained
admissions against the stored plan, input grants and placement. It does
not execute historical Wasm, so it cannot independently prove that the
module produced the plan.

[Expansion](flow/replay.blood) requires the same source, current revision,
matching ordered producer IDs, accepted report digest and unchanged
stage, job, dependency and recipe prefix. New stages and the next wait
or closing marker commit in one transaction. Repeating an accepted
command returns the original receipt. The Casket/browser check drops
the replies to both a report and an expansion and restarts the controller
after each. No completed job runs again.

Each producer can be observed once. Reuse its returned value in Blood.
Additional tasks can only use files already captured by the first
proposal.

### Typed JSON and rejected expansions

The [matrix example](checks/matrix/danube/pipelines/check.blood) reads
`{"names":["api","web"],"full":true}` from a discovery job:

```blood
@derive(std.Json)
@std.Json(deny_unknown_fields)
priv struct Matrix { names: Vec<str>, full: bool }

// Inside run, after declaring the discovery task:
let output: ci.Output<Matrix> = ci.json_output<Matrix>(discover)
let matrix = ci.read_json(mut plan, output)?
if matrix.names.is_empty() || matrix.names.len() > 8 { fail ci.ReadError.InvalidOutput }
```

Decoding uses the pipeline's `std.Json` implementation in the isolated
guest. The same 2048-byte stdout limit and ordered wait rules apply.
`ci.inputs([output.clone()])` adds a data edge and passes the original
JSON text as a command argument. Validate business rules independently
and keep all job data out of shell source. A pipeline can catch an
`InvalidOutput` and choose a fallback; propagate `Pending` to the bridge.

An unhandled decoding failure, invalid proposal, guest trap or request
outside the captured file or image grant closes that wait with a failed
expansion. The driver binds a rejection to the current source, revision
and exact observed report. A rejected pass adds no stages, jobs or log
lines. Previously admitted work can finish. `status` shows `rejection`
with `after`, `reason` and `input_revision`. The producer keeps its own
exit and outcome. The inbox records a failure and the final Git verdict
fails. A linked rerun starts discovery again.

An unavailable evaluator, a timeout or a changed module cannot establish
a guest failure. Fix the problem and resume. During recovery, disagreement
with any earlier accepted proposal still stops the driver for investigation.
The [integration test](checks/matrix.mjs) exercises both kinds of failure
with a pinned Git validator, Casket, the inbox and browser protocol.

### Pipeline messages

The [logging service](sdk/logging.blood) is available to pipeline code
and helpers. The bridge provides `ci.Capture`. A native test can provide
that layer and inspect `plan.messages`, or supply `ci.Silent`.

```blood
ci.log(mut plan, .Info, "components", "Planning checks", [
    ci.field("count", "${checks.len()}"),
])
```

`danube logs --pipeline RUN` returns `{run,records}` as JSON. Each record
has a one-based `position`, the one-based `pass` that first committed it
and a `message`. An `error` line alone cannot fail a job. Passes commit
the messages with the graph, including a final pass that adds no work.
Replay must reproduce the accepted prefix exactly. Repeated text at two
positions survives. A linked dynamic run starts with just the first pass.
Use `danube logs ATTEMPT` for process output.

The development limit is 12 lines and one final `truncated` marker.
`ci.Capture` stops at the first invalid or excess line and records that
marker. Levels are `.Debug`, `.Info`, `.Warn` and `.Error`. Logger and up to
four distinct field names use lowercase tokens of at most 32 bytes each.
Text is 1–192 bytes and field values up to 128 bytes, without ASCII
controls. All names, text and values together must fit 224 bytes per line.
The usual evaluator, proposal and request budgets still apply.

Treat messages as private, untrusted data. They can contain job output.
The controller retains them with run history, including in backups.
The worker-only `GET /dev/runs/RUN/messages` and private pipe expose them
on demand. Browser snapshots, job-only grants, command search and ordinary
`status` omit them. There is no separate expiry or redaction yet.

### Execution boundaries

- The [SDK](sdk/plan.blood), pipeline and [domain](flow/graph.blood) have
  `caps: []`. The [adapter](guest/adapter.blood) exports a single plan
  function alongside the Blood runtime exports. The dynamic bridge
  also exports `danube_replay`. Build only trusted workspaces.
- The [Blood evaluator](evaluator/main.blood) instantiates a fresh Wasmtime
  store without WASI or imports. Each process runs one pass, so Cranelift
  compiles at `WASMTIME_OPT_LEVEL_NONE` with four native compiler threads.
  Wasm threads remain disabled. This changes the evaluator pin.
  Keep the previous binary for `DANUBE_REPLAY_EVALUATOR` while older
  runs need it and review replacement activations before new admissions.
  Limits: 1 MiB module, 4 MiB linear memory,
  10 million fuel units and a 64 KiB plan. The [launcher](planning/evaluation.blood)
  places every pass in a fresh Bubblewrap sandbox. Its read-only root
  contains the exact staged module, evaluator, Wasmtime and individually
  mounted system libraries. Each pass reads the installed Wasmtime library
  through one descriptor, hashes the same 256 KiB chunks it stages and
  checks the complete digest before launching. Runtime preflight uses the
  same verification without writing a copy. Budget space for a full
  private library copy per simultaneous evaluation in `TMPDIR`.
  No checkout, controller state, `/proc`,
  external network or writable volume is mounted. The environment
  contains only the internal library path and fixed `RAYON_NUM_THREADS=4`
  and `MALLOC_ARENA_MAX=2`. A launcher without both settings uses serial
  compilation. Allow CPU capacity for concurrent evaluations. On a
  single CPU the thread pool can add overhead. Native limits: 512 MiB address
  space, three CPU seconds, five seconds elapsed, 64 descriptors, no file
  growth or core dumps. Direct `danube-evaluate` invocations for ABI
  testing bypass this outer sandbox. Use the CLI for pipeline evaluation.
- The [CLI](local/main.blood) validates the plan, selects dependencies and
  reads each granted file once. Up to 16 distinct ordinary source inputs (64 with
  directory grants) are regular UTF-8 files of at most 8 KiB each and
  128 KiB combined, relative to the project root. Project and binary trees
  have separate [limits and grants](#install-a-vendored-wheel-without-network-access).
  The snapshot digest covers module bytes by digest, selected recipes,
  file names and contents, and image ID. Files are read individually;
  concurrent edits across files can produce a mixed snapshot.
- Two local worker tasks can run at once. The CLI passes the declared
  input as `$1` and accepted `Output<Text>` values as `$2` onward. Jobs
  have no host mounts or external network and a read-only root. Defaults: a 2 MiB temporary
  filesystem, no Linux capabilities, non-root UID, 64 MiB memory, half a
  CPU and 32 processes. The cooperative wrapper applies a 15-second
  timeout and by default rejects output above 2 KiB per stream. Direct local workers
  can opt into `DANUBE_LOCAL_BUDGET=build`; enrolled local and SSH
  workers can use `--budget build` at enrollment. Hostile workloads
  require a separate isolation boundary.
- The [controller](controller/main.blood) persists the graph and reports.
  It receives no script or input file payload at submission and requires
  no access to the worker runtime. The local CLI coordinates evaluation. Hosted
  verification of the evaluator and assignment authority are pending.

### Manual API exercise

For a controller-only walkthrough, omit the web path from `serve` and
set `DANUBE_STATE` as above. This uses `curl`
and `jq` and simulates worker actions without starting any containers:

```sh
connection="$DANUBE_STATE/.connection.json"
base="http://127.0.0.1:$(jq -r .port "$connection")/dev"
call() { jq -r '"Authorization: Bearer " + .worker' "$connection" | curl -q --noproxy '*' -fsS -H @- "$@"; }
post() { call --json "$1" "$base/commands"; }
run=$(post '{"kind":"start","key":"push-1","source":"abc123"}' | jq -r .run)
call "$base/runs/$run" | jq
api=$(post "{\"kind\":\"assign\",\"key\":\"a1\",\"run\":\"$run\",\"job\":\"api\",\"revision\":1}" | jq -r .attempt)
web=$(post "{\"kind\":\"assign\",\"key\":\"a2\",\"run\":\"$run\",\"job\":\"web\",\"revision\":2}" | jq -r .attempt)
post "{\"kind\":\"complete\",\"key\":\"c2\",\"run\":\"$run\",\"job\":\"web\",\"attempt\":\"$web\",\"outcome\":\"succeeded\"}"
post "{\"kind\":\"complete\",\"key\":\"c1\",\"run\":\"$run\",\"job\":\"api\",\"attempt\":\"$api\",\"outcome\":\"succeeded\"}"
call "$base/active/0" | jq
```

At revision 5, `verify` is queued. Assign it with that revision, then
complete its returned attempt. To inspect changes since admission, use
`call -N -H "Last-Event-ID: $run.1" "$base/runs/$run/events"`. This streams
the backlog and stays open for new changes. Stop with Ctrl+C.

## Development protocol

All `/dev` routes require a current `Authorization: Bearer …` header.
Missing, expired and unrelated credentials return 401. A valid job
observer without the requested log, test or artifact grant receives 403. Static assets
contain no run data and are available without the header.

| Request under `/dev` | Behavior |
| --- | --- |
| `POST /commands` | [Typed commands](flow/protocol.blood): `start` and `complete` for manual simulation, `submit`, `rerun`, `expand`, `reject`, `bind`, `report`, `decide`, `replace_unstarted` and `retire` for worker runs, `assign` and `cancel` for both. Body limit 32 KiB, or 48 KiB for `report` to accommodate JSON escaping. Keys and manual source labels accept 1–96 lowercase ASCII letters, digits or hyphens, starting with a letter or digit. |
| `POST /polls` | Worker-only, 32 KiB. Same `submit` and receipt format as `/commands`, limited to [ordinary supervised branch checks](flow/source.blood). Excludes providers, imports, tags, merge groups, scheduled work, trials, acceptance shards and guest jobs. |
| `GET /runs/{id}` | Read a consistent snapshot including stages, dependency edges and attempts. |
| `GET /runs/{id}/work` | Worker snapshot with accepted reports for resolving downstream inputs. |
| `GET /runs/{id}/messages` | Worker-only pipeline messages in accepted replay order. |
| `GET /queue/{after}` | Worker-only supervised work, target pins, registration and scheduling state. Scans up to 32 active runs or runs holding reservations. Advance by `through` while `more` is true. |
| `POST /deliveries`, `GET /deliveries/{registration}/{delivery}` | Worker-only local Git routing and receipt lookup. |
| `POST /access` | Operator CLI, using its local worker credential. Manage temporary job grants. |
| `POST /job/retry` | [Retry grant](#delegate-one-retry) only. Exact attempt and decision. 201 committed, 200 replayed, 409 decision unavailable. |
| `POST /workers` | Operator-only worker policy: `show`, `restrict`, `allow` and `withdraw`. |
| `GET /workers/{pin}/budget`, `POST /workers/cleanup` | Operator-only reservations and idempotent cleanup receipts. |
| `GET /job`, `GET /job/logs/{attempt}`, `GET /job/tests/{attempt}`, `GET /job/artifact/{attempt}` | [Job observer](#give-a-local-automation-client-access-to-one-job) reads only. |
| `POST /job/log-pages/{attempt}`, `POST /job/search` | Audited job observer pages and literal search with a live log grant. |
| `GET /logs/{attempt}` | Completed stdout, stderr and optional service output plus exact run, job and attempt IDs. |
| `GET /logs/{attempt}/tail/{lines}` | Operator only. Last 1–4096 command lines as `{attempt, lines}`. |
| `POST /log-pages` | Read or search up to 50 lines of job or named service output for one completed attempt. |
| `POST /viewer/rotate` | Worker credential only. Revoke the current local viewer by fingerprint and install a fresh credential. Returns 204 without the new token. |
| `GET /activity` | Compact local sidebar window: revision, active count and up to 32 run summaries in descending run number. `pipelineId` matches the run's `about` projection. `reason: "awaiting_retry"` marks a pending decision. No attempts, reports or logs. |
| `POST /run-history` | Worker-only [run discovery](#find-a-run). Send `{}`, `{"active":true,"before":65}` (either field optional), or `{"number":42}`. Includes `sourceRevision` and an optional exclusive `next` cursor. |
| `GET /activity/events` | Supply the positive decimal activity revision as `Last-Event-ID`. An older cursor receives the current `activity.snapshot` immediately. A future cursor returns 409. Each event replaces the whole window. |
| `GET /recent/{after}` | Activity revision and active count. Include the latest 32 snapshots when the supplied revision differs. Start at 0. |
| `GET /active/{after}` | Up to 32 active snapshots in ascending run number, strictly after the supplied number. Start at 0. This is a live scan for recovery. |
| `GET /runs/{id}/events` | Supply a `Last-Event-ID` from the snapshot's `cursor` or a received event. Resume strictly after that run revision, then follow live `run.changed` events. |
| `GET /runs/{id}/changes` | Same cursor and authorization as the run stream. Read up to four verified changes and resume with `next`. |

Commands return 201 for a new receipt, 200 for an identical accepted
command, 409 for conflicting key reuse or an invalid transition, and 404
for a missing run. Use a distinct key for each command. On a lost response,
retry the identical command. Receipt keys are installation-wide in this
single-user development protocol. Assignment checks the run revision;
completion checks the active attempt for the specified job. A sibling's
completion cannot invalidate that attempt.

## Offline backup and restore

If [remembered GitHub sessions](ingress/github-login.md#remember-this-browser)
are enabled, never copy, back up or restore `github-sessions` or
`github-grants`. Use a fresh binding epoch when restoring the mapping.

Finish all runs, reconcile pending cleanup, and stop supervisors, clients,
Git timers and the HTTP controller. Use the same binary version for both
operations. Run `backup` from the state directory and `restore` from a new
empty 0700 directory. Choose a new canonical absolute backup path under
a trusted parent, with no symlink components. Keep both directories
outside repositories. For example:

```sh
cd "$DANUBE_STATE"
danube-controller backup /private/backups/checks-001
# Save the printed SHA-256 independently of the archive.
danube-controller inspect-backup /private/backups/checks-001 MANIFEST_SHA256
mkdir -m 700 /private/checks-recovery
cd /private/checks-recovery
danube-controller restore /private/backups/checks-001 MANIFEST_SHA256
export DANUBE_STATE=$PWD
unset DANUBE_PORT
danube status RUN_ID
```

For a small installation, `danube-controller backup /private/backups/checks-002 --early-resume`
can shorten the time spent offline. Stop and drain the installation just
as above. After the checkpoint, audit and database close, the process
captures all parts in memory. The total limit is 64 MiB **including**
the database and retained objects. Allow extra memory for verification.
If the limit is exceeded, use ordinary backup with a new destination.

For larger artifact stores, use
`danube-controller backup /private/backups/checks-002 --early-resume --pin-artifacts`.
Place both flags before any history options. The same drain, audit and
checkpoint are required. The 64 MiB staging limit now covers the database
and all non-artifact parts. The process opens up to 128 verified artifact
files, including expired and unreferenced files, before releasing the locks.
Budget one extra descriptor per artifact and memory for copying and
verifying one product at a time. If the count or descriptor limit is
exceeded, use ordinary backup in a new directory.

On Linux, pruning removes a name while an open file continues to occupy
space. Allow up to 4 GiB of deferred reclamation for 128 full-size products
per writer, in addition to the archive itself. Keep artifact contents
immutable. The writer reads the original descriptors and verifies each
digest again. An in-place change can make the backup fail after restart.

Wait for this line on standard error before restarting services:

```text
Snapshot captured; installation may resume. Backup incomplete.
```

The offline writer has released both locks. It uses the captured bytes
even if new work changes the database or an operator prunes artifacts.
The writer must still finish. Keep the previous backup until the command
exits successfully, prints the new digest on standard output and the
archive passes independent verification. Never restore an incomplete
directory or reuse it for another backup. Changes after capture require
a later backup.

**Keep the HTTP controller running during a drained backup.** On this
development build, finish all runs, reconcile cleanup and stop supervisors,
timers and other publishers as for offline backup. Leave `serve` running.
From the private state directory, with the same controller binary:

```sh
danube-controller backup /private/backups/checks-live --live
```

`--live` includes early resume and descriptor pins. It accepts the same
history options below. It uses a locked request in private state; there
is no network backup endpoint. The serving controller performs a full
WAL checkpoint and hashes its database between HTTP requests. Allow for
a pause in request handling during that step. The backup process waits
up to five seconds for the reply, verifies the image and audits a private
copy. It refuses mismatched bytes, incomplete checkpoints and active runs.
If the server is unavailable, the command fails. Use a fresh destination
on retry. The ordinary offline command remains available after shutdown.

Allow space in state for one extra database and its SQLite sidecars.
A crash can leave `backup-checkpoint-<64 hex digits>/` in state. Treat
it as private database material and remove abandoned copies during
stopped maintenance. Wait for the same capture message before resuming
publishers. The HTTP server keeps its writer lock throughout. Decisions
committed after the checkpoint belong to a later backup.

To capture an [independent history record](#compare-history-against-a-record-kept-off-host)
and archive under the same locks, append `--history new` for an initial
observation, or `--history /previous.json SHA256` to check the latest
trusted record before creating the destination. The history requirements
and 1 MiB record limit are the same as for `audit --history`. A previous
record can come from either command. Use `new` only when establishing the
first trusted baseline.

```sh
# Run from stopped state. Use fresh private output paths outside it.
umask 077
set -C
danube-controller backup /private/backups/checks-003 --early-resume \
  --history /private/previous.json "$PIN" > /private/receipt-003.json
```

With `--history`, success prints one JSON receipt after manifest
publication. `manifest` is the archive digest, `previous` is the supplied
history digest (empty on first use), and `history` is the SHA-256 of
`record`, a string containing the exact audit bytes with a final newline.
Keep this receipt private and separate from the archive. After a successful
exit, retain the SHA-256 of the **entire receipt file**, including the final
newline, in independent custody. Use that trusted value for `RECEIPT_SHA`
below. Reformatting the JSON invalidates it.

```sh
danube-controller inspect-backup /private/backups/checks-003 \
  --receipt /private/receipt-003.json "$RECEIPT_SHA" --max-age 3600

# In a fresh private restore directory:
danube-controller restore /private/backups/checks-003 \
  --receipt /private/receipt-003.json "$RECEIPT_SHA" --max-age 3600
```

`--receipt` selects the manifest and the exact `danube-history-v5`
observation together. Inspection verifies the receipt, archive bytes and
age without opening the database. Restore also reconstructs the captured
history before releasing `.restoring`. It accounts for automatic pauses
and review closures while keeping both in force. Even an earlier valid
prefix paired with a newer manifest fails this comparison. The recovery
result identifies `manifest` and the embedded `history` digest.

On the stopped installation, use the same receipt for a later audit or
backup. Both allow subsequent work after the verified prefix. Neither
needs the earlier archive. `audit` prints a history record, and `backup`
prints a new receipt whose `previous` is the prior **history** digest.
With `backup --receipt`, `parent` also binds the prior **receipt file**
digest. This distinguishes consecutive captures with identical histories.

```sh
danube-controller audit --receipt /private/receipt-003.json "$RECEIPT_SHA"
danube-controller backup /private/backups/checks-004 --early-resume \
  --receipt /private/receipt-003.json "$RECEIPT_SHA" > /private/receipt-004.json
```

Always check which observation is newest. If a separate, later audit
record exists, use the manifest digest with `restore --history` and that
later trusted record. The two restore modes are mutually exclusive.
Anyone able to replace both the receipt and its trusted digest can defeat
the comparison. The archive format is unchanged.

The `danube-offline-2` manifest records the time when the controller
held exclusive ownership (`capture.snapshot`) and when all files had
been copied and checked (`capture.copied`). `inspect-backup` checks the
manifest and every listed part without opening SQLite or creating state.
It prints both timestamps, snapshot age in whole seconds, part count
and total part bytes. A restore also checks the database relationships.

Both commands default to **86,400 seconds maximum snapshot age**. Append
`--max-age SECONDS` to either command to specify another limit (1–9223372036).
The controller checks the precise age at the start of the operation.
Future or reversed timestamps fail even with a larger limit. Check both
hosts' clocks and independently confirm the latest trusted digest. An age
limit cannot detect a more recent backup or events missing since capture.

The [offline controller](controller/backup.blood) requires exclusive state
ownership, checks database integrity, completed graphs and required objects,
and closes the checkpointed database before copying. It writes the manifest
last. A new archive includes the main database, all retained objects (even
unreferenced data), artifacts, Git registrations, suite pointers, publication
records, roster history and reviews including public reviewer keys. Local OCI export
directories and registry contents are external. Connection credentials, locks, worker enrollments,
SSH private keys and checkouts are excluded. Protect
the archive like the original data. It is **unencrypted**; the digest
only protects integrity when obtained independently from a trusted source.

`audit`, backup and restore follow each target's replacement history
(up to 1024 reviews per target) and check the reviews referenced by
publication records. They reconstruct the exact ballot bytes at each
revision, verify OpenSSH signatures, replay reviewer removals, and
check the roster in effect at each decision. They also compare joint
test and acceptance results with the original runs and frozen shard
inputs. For each reviewed candidate they check component custody and
any pinned Git origins, reconstruct signed build statements and verify
their signatures. Publication records must match the reconstructed OCI
manifest and any recorded prerequisite. Scratch checks use the retained
executable and tar header to rebuild the tested image metadata. These
checks need neither the checkout nor the exported image directory and
make no registry calls. They cannot establish current registry contents.
Keep `/usr/bin/ssh-keygen` available during offline maintenance.
Historical verification grants no permission to reopen a closed review.

Restore verifies each part and keeps a `.restoring` marker until the
restored state passes inspection. After committing the new generation,
it closes and reopens SQLite under the installation locks and repeats
the offline audit. It checks the recovery receipt, archived run boundary,
empty worker approvals, disabled notification routes, suspended roster,
paused registrations, closed reviews and retired acceptance sessions
before publishing any witness receipt. It syncs the directory before
and after removing the marker. Discard an interrupted destination and
use a fresh directory. Never remove the marker to bypass validation.
Success prints a JSON receipt. `danube doctor` and `danube-controller audit`
can retrieve the same receipt after a lost reply. Each restore allocates
a fresh `generation`, including a second restore of the same archive.
`elapsed_ms` measures local copying, verification and file resets on the
monotonic clock, ending before the final SQL commit. Use a
[rehearsal](#rehearse-a-restore-offline) to measure through the second audit.

Restored reviews are closed. Reconcile membership and record an observation
strictly after `recovery.verified`. If the archive contained a roster,
use `danube roster show` and `danube roster resume SUSPENSION /private/members.json`.
For an archive without a roster, use `danube roster set GENERATION /private/members.json`
with the receipt's generation.
Mark every archived `logins` entry `retired`. Disable dedicated job services
or rotate their keys. Check the preview and apply
with `--expect` when using organizations. [Enroll new login keys](#give-a-person-access-to-check-results)
after resuming. Previously restored installations whose active roster
lacks `record.generation` need the same retirement and a fresh `roster set`
before check login becomes available.
**Every restore disables unmanaged `access issue`**,
including restores of archives that predate the first roster.
Notification history is retained. Restore disables delivery with a new
route revision and suppresses queued sends. Reconcile uncertain events
only after explicitly configuring the original destination again.
Passed suites are invalidated on restore:
their original revisions remain inspectable but cannot qualify a new review.
Restored registrations start paused; review the original checkout and
activation before `danube unpause NAME ACTIVATION --recovery GENERATION`.
The receipt's `through_run` identifies the last archived run number.
New restores put `binding: "fleet_v1"` on the receipt. The same transaction
records a checksum of the entire receipt as `recovery` in `workers show`.
Startup checks both copies before accepting work or returning verdicts.
This distinguishes a restore whose receipt has been lost from an operator
running `workers restrict`. Earlier receipts remain readable with their
original generation and run boundary checks. They lack this checksum.
Archived work stays readable. `resume` and `drain` cannot use it to contact
an old engine. A linked rerun requires [fresh approval](#require-controller-approval-for-workers)
of its original enrollment and image. For an unenrolled snapshot,
submit a new check against an approved enrollment instead.
Do not start a second copy of an installation
against live workers. This development procedure supports up to 4096 runs,
8192 files, 16384 Git delivery receipts, 16384 schedule decisions,
a 64 MiB database, 1024 suites per
target and 1024 activations per registration. Older
foreground runs may lack an explicit retention flag, so missing optional
snapshots from those versions cannot always be detected.

Run `danube-controller audit` in the same drained, private directory to
perform the consistency checks without making an archive. Success prints
the controller counts. The [history check](controller/history.blood) rebuilds
each graph from its original command, recorded attempt IDs, reports,
expansions and decision times using the same rules as the live writer.
Startup checks active runs this way before processing deadlines. Offline
audit, backup, restore and retention check completed runs too. These
checks do not launch code, contact a worker or repair state. They detect
inconsistent records; an operator able to rewrite all copies is still
trusted. Rendered historical browser payloads are outside the comparison.
The development event stream regenerates missed frames from the committed
commands using the current viewer format. It checks the complete history
and its worker signatures before returning any missed frame. An obsolete
cached rendering is ignored. A failed reconstruction returns HTTP 503.

The [live guest test](checks/guest-live.mjs) follows assignment, binding,
successful execution, assigned loss and queue expiry. Assignment and
binding share a transaction and publish two ordered revisions after it
commits. A reconnect receives the same sequence. Guest attempts show
the approved guest pin and profile. A lost attempt has a `guest_lost`
reason without an exit code or readable logs. Replay uses the same
single HTTP reactor as reads, so a long history with many signatures can
delay other requests.

### Check a restored disk after reboot

Save the exact standard output of a successful `restore` in a private
file. Retain its SHA-256 separately from the recovered host. Before
starting services or reauthorizing any work, run this from the stopped
state directory, using the digest from the independent copy:

```sh
danube-controller audit --recovery "$RESTORE_OUTPUT_SHA256"
```

Include the final newline when hashing. The digest selects one completed
restore, including its new generation. A backup manifest digest, backup
receipt or another restore of the same archive will fail. Only restores
with `binding: "fleet_v1"` are supported.

The command runs the full offline audit, matches the stored recovery to
that digest, checks the run boundary, empty worker policy and disabled
notification route, and checks that every installed registration is
paused, the roster suspended, reviews closed and passing suites retired.
Success prints the audited counts and recovery. No archive is required.
It checks the restrictions currently in force. Only the original restore
compares the inventory counts to the archive. Keep independent history
to detect missing records or subsequent changes. Use ordinary `audit`
after intentional reauthorization.

### Rehearse a restore offline

Use an empty private directory in an isolated recovery environment.
`rehearse-restore` accepts the same archive, digest, maximum age and
history arguments as `restore`. It performs the actual copy, migration,
recovery transaction and both audits. The `.restoring` marker stays in
place on success. The controller refuses to serve the copy. Protect and
discard it as sensitive data. Always use a new directory for real recovery.

```sh
danube-controller rehearse-restore /incoming/archive \
  --witness-head /private/project-receipts "$LATEST_SHA" --max-age 3600
```

Keep the `danube-restore-rehearsal-v1` JSON report only on exit zero:

1. `archive` records the manifest, capture times, part count, verified
   bytes and age of the snapshot in whole seconds at restore start.
2. `state` contains the reopened controller counts and `recovery` receipt.
   `fenced: true` means the recovery marker remains in the destination.
3. Top-level `elapsed_ms` measures from before evidence and lock checks
   through the final audit, directory sync and any witness publication.
   `reopen_ms` covers the second database open, verification and close.
   Both round down on the monotonic clock. The nested receipt timer covers
   a shorter interval. Budget separately for transfer, operator checks,
   external reconciliation and service startup.

`--witness-head` reads a chain. **`--witness` can append to a chain**
even during rehearsal. Use it only when acting as the designated custodian.

### Keep a chain of verified restores

A custodian can retain one chain of backup receipts per installation.
Use a private `0700` directory on an independent host under trusted
parents. Deny the live controller and backup writer access to it. Transfer
the archive and receipt separately, authenticate the expected digest,
and run the matching controller build in an isolated recovery environment.
The custodian must be able to read all archived data. No service needs to
listen there. Never start the restored test installation.

1. Start with a `backup --history new` receipt. In a fresh private restore
   directory, verify the first capture and retain its exact receipt:

   ```sh
   danube-controller rehearse-restore /incoming/archive-1 \
     --receipt /incoming/first.json "$FIRST_SHA" \
     --witness /private/project-receipts new
   danube-controller witness /private/project-receipts
   ```

2. Keep the latest accepted receipt digest independently. Give the backup
   operator a copy of the receipt and digest to use for `backup --receipt`.
   In another empty restore directory, verify the successor:

   ```sh
   danube-controller rehearse-restore /incoming/archive-2 \
     --receipt /incoming/second.json "$SECOND_SHA" --max-age 3600 \
     --witness /private/project-receipts "$FIRST_SHA"
   ```

3. Check `witness /private/project-receipts` after an interrupted command.
   It checks all file digests, canonical receipts, sequence numbers and
   predecessor links and returns `sequence`, `receipt`, `parent`, `manifest`
   and `history` for the latest entry. Each file is named `SEQUENCE-SHA256`.
   This read requires no state directory or archive. Compare the latest
   digest to independent records before using it. Preserve an unexpected
   directory intact for investigation.

### Recover from the latest witnessed backup

For recovery, obtain the latest accepted **receipt file digest** through
an independent channel. Mount a trusted copy of the complete witness
directory read-only, with private permissions. Use an empty, private
state directory and a compatible controller:

```sh
danube-controller inspect-backup /incoming/archive-2 \
  --witness-head /private/project-receipts "$SECOND_SHA" --max-age 3600
danube-controller restore /incoming/archive-2 \
  --witness-head /private/project-receipts "$SECOND_SHA" --max-age 3600
danube-controller audit
```

Each command using `--witness-head` verifies the whole chain and requires
the supplied digest to be its last entry. A previous valid archive and
its matching old digest fail against an updated directory. A rolled-back
directory fails against the independently retained newer digest. Keep
that digest separate: reading it from the supplied directory would lose
the second check. Neither command appends a receipt. A shared directory
lock excludes cooperating writers during each command. A copied directory
cannot observe later appends on another host.

Inspection checks archive age and bytes. Restore also reconstructs the
exact history before releasing `.restoring`. The recovery receipt includes
`witness_head` (outer digest), `history` (embedded observation digest)
and `manifest`. Compare all three on the subsequent offline audit.
`--witness-head` replaces the manifest or `--receipt` arguments and
excludes `--history` and `--witness`. All ordinary restore fences apply.

### Continue from a witnessed backup

The operator can use a read-only copy of the witness directory with an
independently authenticated latest receipt digest. Keep the custodian's
writable directory off the controller host. Run these commands from the
stopped, drained installation:

```sh
danube-controller audit --witness-head /incoming/receipts "$SECOND_SHA"
danube-controller backup /private/archive-3 --early-resume \
  --witness-head /incoming/receipts "$SECOND_SHA" > /private/third.json
```

Both verify every receipt and check that local history still contains
the selected observation. Later decisions are allowed. The audit prints
the current history. Backup sets `parent` to the supplied receipt digest
and `previous` to its embedded history digest. Choose a new destination
outside state and the witness directory. The shared witness lock lasts
through receipt output, including after early release of state ownership.
Only retain the new receipt on successful exit. The custodian still has
to verify an isolated restore with `--witness` to advance the chain.

### Witness custody limits

Restore checks the previous observation against the incoming database
and files, then checks the exact new observation. It rechecks the latest
receipt under an exclusive directory lock before appending. Only one
competing successor can advance the chain. Retrying the latest receipt
with its original arguments in a new destination creates another recovery
generation and keeps a single receipt. A failure during publication may
leave a verified receipt and a fenced destination. Discard incomplete
restore directories. Protect the original archives separately.

The development limit is 4,096 receipts per directory. Appends and
retries verify the complete chain twice: before copying and again
under the publication lock. An unreadable or damaged ancestor stops
the operation even if the latest receipt matches. Allow time for both
scans as the directory grows. All checks assume trusted ownership and
local filesystem locking. This cannot detect a rollback of the entire
custodian host without an independently retained latest digest. It does
not authenticate the source host, encrypt the files, transfer them or
observe changes between backups.

### Compare history against a record kept off-host

After draining the installation, run the following in its private state
directory. Choose a **new** file in a separate private directory.

```sh
umask 077
danube-controller audit --history > /private/first.json
sha256sum /private/first.json
```

Check the exit status before retaining the file. Store the exact bytes
and their SHA-256 digest independently of the controller and backups.
Track which record is newest for this installation. At the next audit,
use that trusted digest for `PIN` and supply the file unmodified:

```sh
danube-controller audit --history /private/first.json "$PIN" > /private/next.json
```

On success, retain the new record and digest independently. If comparison
fails, preserve the old record and investigate before continuing. Use the
same check during recovery in an empty private destination:

```sh
danube-controller restore /private/archive "$MANIFEST" --max-age 600 \
  --history /private/first.json "$PIN"
```

The optional history check runs while the restored installation is still
fenced. A mismatch leaves `.restoring` in place. A successful receipt
includes the verified file digest in `history`. The normal restrictions on
restored credentials, reviews, workers and registrations still apply.
The controller checks the archived pause counter before applying the
recovery pause. An older active copy cannot stand in for a witnessed pause.

The [record](controller/history_pin.blood) covers completed run commands
and attempt IDs, every direct artifact's custody history, job authorizations,
check sign-ins, explicit session endings and the roster observation chain.
Since `danube-history-v2` it also covers worker policy and retirement.
`fleet.seq` counts generation boundaries (including the unrestricted
baseline) and worker invitations, approvals and withdrawals. The checksum
also binds the migration boundaries for older reports and cleanup proofs.
`retirements`, when present, covers each reservation's assignment, release
order, container and proof. A successful restore adds a fleet generation:
records taken after two independent restores of one archive will differ.
For generations with `fleet_v1` receipts the checksum also covers the
receipt digest. A later restore keeps earlier digests in worker history.
An independent observation taken **after** a restore can detect changes
to both its receipt and the matching worker record.
`danube-history-v3` added [registration and trigger history](controller/source_pin.blood):

1. `sources.activations` lists the sorted digests of the installed registration
   heads. Each binds the registration name, definition and prior activations.
   A replacement must retain the recorded head in its history.
2. `sources.periods` follows the same order. Each decimal string counts
   pauses and resumptions (`2 × resumes`, plus one while paused). For the
   same activation this number cannot decrease. Restore pauses every
   registration. A replacement starts its own counter. New Git
   replacements preserve the predecessor's final counter in `prior_period`.
   A retained renewal or entry restoration also records the predecessor's
   final pause. Where available, audit uses this evidence to check earlier
   pins, tracked tips and signed requests after replacement. Older ordinary
   replacements can lack a final counter.
   The counter cannot establish who paused a registration.
3. `sources.pushes`, `sources.deliveries` and `sources.occurrences` record
   separate counts and checksums in database insertion order. They cover
   normalized GitHub notices, routing decisions including displaced refs,
   and scheduled checks including missed and overlapping ticks. A pending
   notice may acquire a routing receipt later. Deleting the notice or
   rewriting the earlier decision breaks comparison.

`danube-history-v4` added `guests`, the count and rolling
checksum of retired guest observations in reservation order across fleet
generations. It includes standalone qualifications, failed preparations,
cancellations and the controller's retirement timestamps. A missing final
probe can leave no trace in run history. The [independent comparison](checks/guest-history.mjs)
can still detect its loss. Drain held probes before capturing the record.
The journal accepts up to 4,096 entries.

The current `danube-history-v5` adds [notification and inbox history](controller/notice_pin.blood),
[GitHub check reports](controller/report_pin.blood) and
[release decisions](controller/release_pin.blood).
When the operator records [trial previews](#keep-a-proposal-review-history),
`sources.previews` binds the event count and checksum through the latest
preview or closure. Older observations omit this optional field.
`sources.suspensions` binds the sorted checksums of connected entry
suspensions, including those acknowledged by replacement activations.
Without an independently retained pin, a local checksum alone cannot
detect removal of the entire suspension record.
For each completed run it binds the set of notice IDs, their original
positions and the final failure summary, including its causes. The record
stores delivery states, attempt counts, scheduled times and acknowledgment
flags. It omits addresses, destination fingerprints and message contents.
Delivery can advance, pending work can be suppressed and unread summaries
can be acknowledged. An `unknown` can only stay unchanged or become
`accepted` on the same attempt. An acknowledgment cannot be undone. The
[recovery exercise](checks/notifications.mjs) compares the record before
restore disables queued sends. Stop senders before taking a record.
Comparison does not prove a relay accepted a message, authenticate the
receipt, or recover the configuration or pause deadline of the route.

For GitHub checks the record binds the ordered intent journal, including
the exact verdict, generation and external ID. A pending intent can
advance to an uncertain or confirmed write. An uncertain write cannot
return to pending, and a confirmed check keeps its exact provider ID.
Later intents may refer to already completed runs. The comparison needs
no network access or GitHub credentials.

For releases, the record includes the latest review revision and closure
flag for each target, sorted by revision. A later vote or replacement must
preserve the recorded decision in its history. A closed review can be
replaced, but cannot reopen or gain another vote. Restore checks the
original closure flag before closing the archived review. Once replaced,
the former head's closure flag is no longer available for comparison.

`releases.suites` lists the sorted revision digests of all drained QA
targets. Each revision commits the target, generation, session, observer
proofs, accepted shard receipts, any rejected run and predecessor. The
[history check](controller/suite_pin.blood) permits a passed revision
to become invalidated with all other evidence intact. Later sessions
must preserve that withdrawal. Restoring a pre-withdrawal backup against
a newer pin fails before recovery automatically retires passed suites.
Older v5 records without `suites` remain readable and give no independent
coverage for those targets. Retain the next verified record off-host.
Once a witness has accepted suite coverage, it refuses a successor that
omits the field, even when the previous list was empty.

The [registry exercise](checks/publication.mjs) covers a lost reply,
a partial upload and a publisher killed after a manifest write. Capture
binds each handoff, including the precise list of possible uploads.
Reconciliation can mark the publication verified. A later observation
can append tag samples. Neither operation may erase an earlier sample,
alter the issued requests or insert a new publication under a review
that was already closed or superseded. These checks cover local records
and cannot prove current registry contents.

For [test service updates](#verify-a-development-service-rollout), a
publication pin gains a `rollout` digest at issue and a `receipt` digest
after a verified outcome. A later comparison requires both recorded
digests to remain unchanged. A pending operation may acquire a receipt
after its review closes, including on a restored installation. No new
operation may be added under a previously closed or replaced review.

V1 through v4 files check their original coverage only. Retain the newly
emitted v5 record and its independent digest to check delivery and release history
from that point on. Capture refuses to emit a file larger than 1 MiB.

An initialized installation needs a completed run, a registration, a roster or a restricted fleet. Comparison
allows later entries, including new runs, hold releases and expiry. It
requires the immutable history to remain unchanged. The file
records whether the roster was suspended. At that revision the roster
must remain suspended, or the next observation must record resumption.
The suspension identifier stays private and can change on restore.
The file contains counts, digests and one revision number per direct
producer, in run admission order then job name. It excludes credentials
and job output.
The reader requires canonical JSON with one final newline, at most 1 MiB,
in a regular file. It refuses a symlink at the final path.

Keep the latest digest under independent custody. An older trusted record
can only check history up to that point. The comparison does not cover
changes since capture, schedule enable times, unrecorded provider actions
or every administrative decision. It cannot detect webhooks that never arrived.
It cannot establish that the exporting host was honest or recover lost
entries. Keep backup manifests and reconcile providers independently.

## Persistence and limits

Danube uses Blood's `sql.sqlite`
adapter over `bsqlite`. [Storage](controller/store.blood) commits the
current graph, active index update, immutable transition, receipt and
event together. It publishes only after commit. The controller checks
WAL, `synchronous=FULL` and foreign keys, validates active graphs and
their revision sequences, and performs a full startup checkpoint. A
process lock prevents two controllers using the same state directory.
The development format is `danube-dev-20`. Upgrade establishes separate
[checksums](controller/history_heads.blood) for the job authorization
journal and each direct artifact producer's custody history. Upgrading
`danube-dev-19` retains both sign-ins and explicit session endings.
`danube-dev-18` retains sign-ins and gains an empty ending journal.
`danube-dev-17` gains both journals. Restore migrates a verified
copy of any of these formats while it is still fenced. The recovery receipt
includes the previous format in `upgraded_from`.
Existing installations still require an explicit offline `upgrade`.
The new controller refuses earlier archive database formats.

For `danube-dev-17` through `danube-dev-19`, stop the controller and clients, preserve a
private copy including the WAL, then run `danube-controller upgrade --plan`
in the state directory. It reports the source and destination formats,
active runs, unreleased reservations and runs waiting for dynamic replay.
For dev-18 and dev-19 it also checks the entire sign-in history against the retained
roster, signatures and activations, and reports the count in `sign_ins`.
For dev-19, `session_ends` counts verified explicit endings. `custody`
counts all direct artifact receipts when present, including expired
ones. The controller checks each history against its original producer.

For all three predecessors `job_access` appears when there is job access
history. It counts `runs`, `events`, directly `issued` grants,
`invitations`, `claims`, `reads`, `retries` and `revocations`. The
controller replays completed runs as well as active ones. It checks each
authorization against the recorded job revision, historical roster and
applicable registration. A delegated retry needs its invitation, claim
and retry event even when the run has finished. The journal preserves
authorization decisions, without retaining claim signatures or proving
receipt by a reader. No grant survives restart or migration.

On dev-20 each authorization updates `access_head` in the same transaction.
Startup and append verify the final event; offline audit and service
inventory recompute the entire chain. Each accepted artifact report and
subsequent custody edit updates `custody_heads` atomically. Reading a
receipt checks its producer, digest and full history against that checksum.
A truncated list cannot silently remove a hold or undo expiry while the
checksum survives. These checks detect inconsistent local records. They
cannot detect coordinated changes to the records and checksums, rollback
of a whole database, or an otherwise unreferenced final event already
missing before migration. Keep independent backup digests.

`assigned` counts running attempts without a binding and `bound` counts
those with one. Neither count proves that the worker is still running.
`retained` counts active, uncancelled, non-guest runs whose retained
execution inputs were checked, including manual retry waits. Missing
snapshots, modules or required library signatures block migration.
`queue_waits` counts runs still subject to a first-assignment deadline;
`retry_waits` counts open job decisions. `first_queue` and `first_retry`
identify the earliest deadline in each group when present. Preview and
migration leave elapsed waits intact. Normal service resumes expiry.

`worker_holds` lists each outstanding managed reservation, including
withdrawn workers and completed runs awaiting cleanup. Each entry gives
the worker `pin`, current `approved` status, common `observed` time and
the verified `slot` history (run, revision, job, attempt, phase and
timestamps). Match entries by attempt. Preflight rejects inconsistent
history, stale generations and more than 128 outstanding reservations.

For a bound worker-initiated SSH attempt, `lease_not_after` is the binding
time plus the original placement's maximum interval (32 seconds, or 144
for builds). `max_remaining_ms` rounds up at observation and stops at
zero. The worker may have received fewer renewals. A clock regression
suppresses both estimates. Even a zero estimate requires reconciliation
and verified retirement before the reservation can be released.

`guest_hold` identifies the physical domain, reservation and observation
times and phase (`preparing`, `awaiting_result` or `cleanup`). It can
appear with zero worker reservations. A qualification has no pipeline
run; preparation can have a run without an attempt. After job assignment,
match its attempt to `worker_holds` to avoid counting the slot twice.
The controller omits both fields when there are no corresponding holds.

`products` appears for active, uncancelled, non-guest runs with input
receipts, reused jobs or produced artifacts. `imports` counts direct
imports across those runs; `shared` counts the subset from registered
sharing. `reused_jobs` includes results without artifacts. `produced`
counts original artifact receipts on those runs. A file set counts once.
Preflight checks direct producer and parent histories, custody, product
bytes, file membership, sealed diagnostics and recorded sharing decisions.
It never refreshes a revoked share. A consumer that lost access after
admission stays blocked until authorized or cancelled.

`github_checks` and `notifications` appear when those journals have
unresolved entries. Each gives `pending` and `unknown` counts; notifications
also count `scheduled` retries. `first_unknown` identifies the earliest
recorded unresolved check subject or notification event in journal order.
The inventory includes historical routes and restored records, even if
they can no longer be reconciled. The controller checks local records
without contacting providers or authorizing sends. A possible write
still requires read-only reconciliation.

`sender_windows` lists each configured sealed sender's purpose, `issued`,
`until` and `generation_matches`, even with an empty delivery queue. It
excludes historical credentials and disappears when no sealed route
remains. Preflight uses controller records only. Check key custody,
credential files and receiver availability separately.

`registry` counts loopback publications without a verified receipt.
`preflight` means no upload was issued, `partial` means a prefix was
issued, `issued` includes the manifest, and `legacy` means issue history
is unavailable. Counts refer to publications. Even an issued manifest
may never have reached the registry. `first` gives the target, review
revision, manifest digest and, when available, preflight time. Undated
records come first, then the earliest time; ties use the revision digest.
Both preview and migration replay the roster, review chains, publication
records, rollout decisions and tag journals offline, including previous approvals and already
verified publications. No registry access occurs. Use `review reconcile`
for a previous intent after migration. `registry.rollouts`, when present,
lists outstanding service operations by review revision. Use
`review rollout TARGET REVISION --observe` to obtain their outcomes.

`acceptance` appears when a suite target remains reserved, even between
shards when `active` at the top level is zero. `acceptance.active` counts
open sessions. `acceptance.pending` counts in-flight shard submissions,
including cleanup for closed sessions. The counts can overlap. `first`
shows the earliest expiry, target, generation, session, accepted count,
expected count and any pending run recovered from the original receipt.
The controller checks the template, accepted shard evidence, candidate
bytes and producer history. When another submission may be needed,
`acceptance.primary` must match `DANUBE_EVALUATOR`. A replay-only binary
cannot admit a fresh shard. If necessary, finish or invalidate the session
with the old installation before upgrading. An already admitted final
shard can recover its receipt without an evaluator.

`replay_waits` counts runs waiting on a dynamic result. `replay_prefixes`
counts runs whose accepted expansions must be reconstructed on resume,
even after discovery closed. One run can count in both groups. If either
is nonzero, provide `DANUBE_EVALUATOR`, `DANUBE_WASMTIME_LIB` and, when
needed, `DANUBE_REPLAY_EVALUATOR`. In order of first use by admission
number, the first two distinct pins appear as `evaluator` and
`second_evaluator`. Further pins appear in `additional_evaluators`.
Unused fields are omitted. Preflight accepts up to 16 distinct evaluator
pins required by active runs. The preview verifies the retained replay inputs
and executable and library digests without running pipeline code. It
changes no schema or run state. `danube-controller upgrade` repeats these
checks under the maintenance locks before opening the migration transaction.
Missing or incompatible replay inputs block this upgrade. Restore the
original inputs or resolve the affected work with the old installation.
The preview does not qualify worker availability or estimate downtime.

#### Checking a runtime update without a schema change

For a dev-20 installation, stop the controller and supervisors. Keep the
old binaries and a complete copy of the stopped state including the WAL.
Run the proposed controller from the private state directory:

```sh
export DANUBE_EVALUATOR=/new/danube-evaluate
export DANUBE_WASMTIME_LIB=/trusted/wasmtime/lib
export DANUBE_REPLAY_EVALUATOR=/previous/danube-evaluate
/new/danube-controller upgrade --check-runtime
```

The check uses the offline upgrade locks, verifies the proposed primary
and Wasmtime bytes, and checks active replay and pending shard requirements
as above. It compares all published registration heads against the primary.
An older replay executable can finish admitted work. Fresh admissions
require an activation with the primary evaluator. The JSON plan includes
`runtime.primary`, `runtime.registrations`, `runtime.blocked` and
`runtime.replacements` in registration name order. Each mismatch lists
the activation, pause status and required evaluator (`null` if absent).
Superseded activations do not count.

1. Exit 0: all unpaused registrations match. Review any paused mismatches
   before re-enabling them.
2. Exit 3: the JSON plan lists one or more unpaused mismatches. Keep the
   old installation or pause those registrations and review replacements.
   Repeat the check before restart.
3. Exit 1: the check failed, for example because a waiting run requires
   unavailable bytes. Exit 2 indicates invalid arguments.

`--check-runtime` accepts the optional guard arguments below in place of
`--plan`. It never migrates state, changes approvals, sweeps deadlines,
contacts providers or runs any evaluator. It checks compatibility of
pinned files only. Verify distribution authenticity separately and rehearse
actual execution on a private installation. No runtime setting is saved;
use the verified paths again when starting the controller and supervisors.

For a stopped and drained dev-20 installation, the runtime guard can
also require a specific independently verified recovery point:

```sh
/new/danube-controller upgrade --check-runtime \
  --min-free 268435456 --window 120 --backup /incoming/archive-2 \
  --witness-head /incoming/receipts "$SECOND_SHA" --max-age 3600
```

Use `--receipt /incoming/second.json "$SECOND_SHA"` instead when only the
trusted receipt is available. That form checks a single receipt and does
not establish its position in a chain. Both forms apply all the inventory,
checkpoint, space and time checks below and perform an offline audit.
The history must match the capture exactly. Even a legitimate change
since backup requires a new capture. The `guard` reports `history` and
either `witness_head` or `receipt`, alongside `backup.manifest`. These
two forms are limited to `--check-runtime`. Schema migrations use the
predecessor's manifest digest.

#### Guarding an offline upgrade

For dev-17 through dev-19, supply a free-space floor in bytes and a
maintenance window in seconds. Use the same options on preview and
migration. Both commands repeat the checks under the maintenance locks.
For example, after draining the old installation and using its controller
to create an offline backup, with the trusted digest in `MANIFEST`:

```sh
danube-controller upgrade --plan --min-free 268435456 --window 120 \
  --backup /private/pre-upgrade "$MANIFEST" --max-age 3600
danube-controller upgrade --min-free 268435456 --window 120 \
  --backup /private/pre-upgrade "$MANIFEST" --max-age 3600
```

1. The [guard](controller/upgrade_guard.blood) measures available bytes
   on the state directory's filesystem with `/usr/bin/stat` before opening
   SQLite and again after preflight. It refuses outstanding assignments,
   bindings, reservations, guest preparations and local cleanup markers.
   Queue deadlines, retry decisions and acceptance expiries must remain
   strictly beyond the window measured from the final check. Every
   configured sealed sender credential must match this recovery generation,
   have reached its issue time and expire strictly after that window.
   Replace or explicitly withdraw affected routes before retrying.
2. `--backup` requires `--max-age`. The guard verifies the manifest
   digest and all parts, then compares their names, sizes and digests
   against a fresh inventory of the stopped installation. A changed
   database or pointer, added object or unexpected rollback journal stops
   the upgrade. Even a guarded preview with `--backup` performs a full
   SQLite checkpoint, then compares the database digest again to catch
   newer committed WAL frames. Reconcile with the old controller
   and take a new backup if needed. Never delete a journal to pass the
   check. The snapshot must stay within the age limit through the window.
3. If an active wait prevents offline backup, preserve the complete
   stopped installation, including the WAL. `--min-free` and `--window`
   work together without `--backup`; that mode leaves backup verification
   to the operator. Bare `upgrade` retains its existing behavior.

The preview's `guard` reports the second measurement, thresholds,
`checked` time, `preflight_ms` and, when requested, backup inspection.
Choose thresholds from a rehearsal on an isolated copy. The example
values are illustrative. Free space can change, quotas may be lower,
and an upgrade can exceed the planned interval. Deadlines keep running.
The guard does not check remote availability, pause notifications or
prove that a backup will restore on another host.

#### Older development formats

Upgrading `danube-dev-16` also
adds an empty GitHub check journal. Upgrading `danube-dev-15` also
adds an empty GitHub push journal. Retire any outstanding
`danube-dev-14` guest probe using the old binaries before upgrading.
Completed legacy probes remain unsigned. New reservations require a
distinct observer key. Upgrading `danube-dev-13` adds
an empty guest probe journal. Before upgrading `danube-dev-11`
or `danube-dev-12`, finish and reconcile every worker-initiated SSH reservation
using the old binaries, including any on withdrawn workers. For `danube-dev-10`,
finish and reconcile every reserved attempt. Stop the controller and all
clients, back up the private directory including WAL files, and run
`danube-controller upgrade` in that directory. The transaction records the
last legacy transition. Later reports require cgroup memory observations
and linked workers must sign preparations and results. Upgrades from `danube-dev-11` and
earlier also record a boundary for historical share decisions. An active `danube-dev-11` run can
span that boundary. Upgrading `danube-dev-10` also records the last old
reservation in each generation. Those releases remain unsigned. Later
linked assignments require signed retirement.
Earlier formats also gain the worker policy and reservation tables.
A restored `danube-dev-9` installation must first
drain; the upgrade archives all its runs and requires new approvals.
Other installations predating `danube-dev-10` start unrestricted. Upgrades from earlier formats also
add an empty recovery record,
catalog directly produced artifacts and add inbox summaries, schedule
history, Git deliveries, observer history and notification tables where needed. Existing
inbox acknowledgments and notification routes are preserved. New routes
start disabled. Unrestored `danube-dev-2` through `danube-dev-9` databases can have
active work, including pending retry decisions. Deadlines keep
advancing while offline. For `danube-dev-1`, finish all runs with the
original binaries first: those assignments lack durable container IDs.
That upgrade also widens revision limits. Serving never migrates automatically.
Restore older archives with their matching binaries before upgrading.
An upgrade alone cannot infer a prior restore. For legacy archives,
keep the destination isolated, upgrade, back up again with this version
and restore that copy into a new private directory to apply these fences.
Track the original snapshot age independently during that conversion.

The graph is a bounded typed JSON value in `runs`; `transitions` stores
the accepted command and full entity updates per revision. This first
format supports up to 16 jobs and 64 revisions. A dynamic graph must
reserve three revisions per job, four additional revisions per job with
a manual retry policy, one per accepted pass, one for
cancellation and another for closing an outstanding wait. There is one HTTP reactor
and one writer. Reads, writes and subscription setup are serialized;
slow storage can delay other requests. Revisit batching, payload sizes
and subscriber handoff before adding concurrency or large graphs.
The crash tests cover process restart and a drained offline restore. Power loss,
backups during active runs, long-running WAL management and production load remain
separate qualification work.
