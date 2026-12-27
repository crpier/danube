#!/usr/bin/env bash
# Only the fixed probe and a synthetic input enter the guest. Keep the
# disposable libvirt session separate even on hosts already running one.
set -euo pipefail
[[ $EUID -ne 0 && $(uname -sm) = 'Linux x86_64' && -c /dev/kvm ]]
here=$(cd "$(dirname "$0")" && pwd)
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
kernel=${DANUBE_VM_KERNEL:-/usr/lib/modules/$(uname -r)/vmlinuz}
native=${DANUBE_NATIVE_DIR:?Set the path to a verified native installation}
[[ $native = /* && $kernel = /* && -f $kernel && -r $kernel ]]
usr=(--ro-bind /usr /usr)
if [[ -n ${DANUBE_VM_PREFIX:-} ]]; then
    [[ $DANUBE_VM_PREFIX = /* && -x $DANUBE_VM_PREFIX/bin/virtqemud ]]
    usr=(--overlay-src /usr --overlay-src "$DANUBE_VM_PREFIX" --ro-overlay /usr)
fi
make -C "$here/.." guest-bundle OUT="$stage/bundle"
OUT="$stage/repeat" bash "$here/../native/guest.sh"
cmp "$stage/bundle/kernel" "$stage/repeat/kernel"
cmp "$stage/bundle/initrd" "$stage/repeat/initrd"
bash "$here/guest-limits.sh"
timeout -k 1 5 bwrap --die-with-parent --unshare-all --new-session --cap-drop ALL \
    --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib /lib64 --proc /proc --dev /dev \
    --ro-bind "$here/../danube-guest-db" /guestdb --ro-bind "$here/guest-db.mjs" /test.mjs \
    --tmpfs /tmp --chdir / --clearenv /usr/bin/node /test.mjs
fixture=()
if [[ ${DANUBE_VM_TRANSFER:-0} = 1 ]]; then
    node "$here/guest-input.mjs" "$stage/build" --scratch
    fixture=(--ro-bind "$stage/build/state" /fixture)
    node "$here/guest-sqlite.mjs" "$stage/bundle" "$stage/build/state"
    node "$here/guest-scope.mjs" "$stage/bundle" "$stage/build/state"
    node "$here/guest-program.mjs"
    if [[ ${DANUBE_VM_WHEEL:-0} = 1 ]]; then
        node "$here/guest-wheel.mjs"
        node "$here/guest-wheel.mjs" --files
    fi
else
    node "$here/guest-scope.mjs" "$stage/bundle"
fi
scope="danube-guest-$(cat /proc/sys/kernel/random/uuid).scope"
slice=$(systemctl --user show --property=ControlGroup --value app.slice)
[[ $slice = /*/app.slice ]]
systemd-run --user --quiet --scope --slice=app.slice --unit="$scope" \
    -p RuntimeMaxSec=96s -p TimeoutStopSec=2s -p MemoryMax=1G -p MemorySwapMax=0 -p CPUQuota=150% -p TasksMax=128 \
    timeout -k 2 90 bwrap --die-with-parent --unshare-all --new-session \
    --ro-bind "/sys/fs/cgroup$slice/$scope" /limits \
    "${fixture[@]}" \
    "${usr[@]}" --symlink usr/lib /lib --symlink usr/lib /lib64 --symlink usr/bin /bin \
    --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group --ro-bind /etc/nsswitch.conf /etc/nsswitch.conf \
    --ro-bind /sys /sys --proc /proc --dev /dev --dev-bind /dev/kvm /dev/kvm --dir /run --dir /var \
    --ro-bind "$here/../danube-vm-probe" /agent --ro-bind "$stage/bundle/kernel" /kernel \
    --ro-bind "$here/../danube-vm-probe" /backend/danube-vm-probe --ro-bind "$here/../danube" /backend/danube \
    --ro-bind "$here/../danube-controller" /backend/danube-controller \
    --ro-bind "$stage/bundle/initrd" /initrd --ro-bind "$here/kvm.mjs" /kvm.mjs \
    --size 268435456 --tmpfs /tmp --chdir /tmp --clearenv --setenv PATH /usr/bin /usr/bin/node /kvm.mjs
