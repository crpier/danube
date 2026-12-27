#!/usr/bin/env bash
# Resource checks require the helper, cgroup v2 and the user manager.
# No KVM, session daemons, kernel or guest bundle are needed.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
DANUBE_BACKEND=$here "$here/danube" guest limits
slice=$(systemctl --user show --property=ControlGroup --value app.slice)
[[ $slice = /*/app.slice ]]
scope="danube-guest-$(cat /proc/sys/kernel/random/uuid).scope"
if output=$(systemd-run --user --quiet --scope --slice=app.slice --unit="$scope" \
    -p RuntimeMaxSec=10s -p MemoryMax=1G -p MemorySwapMax=0 -p CPUQuota=125% -p TasksMax=128 \
    bwrap --die-with-parent --unshare-all --new-session --cap-drop ALL \
    --ro-bind /usr /usr --symlink usr/lib /lib64 --ro-bind "$here/danube-vm-probe" /agent \
    --ro-bind "/sys/fs/cgroup$slice/$scope" /limits --proc /proc --dev /dev --clearenv /agent limits 2>&1); then
    echo "Unexpected acceptance of a changed CPU quota" >&2
    exit 1
fi
[[ $output = "Expected bounded guest scope" ]] || { echo "$output" >&2; exit 1; }
echo "Passed: verified systemd guest scope and refusal of changed host limits"
