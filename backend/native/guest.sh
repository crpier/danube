#!/usr/bin/env bash
# Offline developer bundle for fixed qualification checks. No enrollment
# identity, signing material, runtime inventory or repository inputs.
set -euo pipefail
umask 022
export LC_ALL=C
unset TAR_OPTIONS GZIP
here=$(cd "$(dirname "$0")/.." && pwd)
native=${DANUBE_NATIVE_DIR:?Set the path to a verified native installation}
kernel=${DANUBE_VM_KERNEL:-/usr/lib/modules/$(uname -r)/vmlinuz}
[[ $EUID -ne 0 && $(uname -sm) = 'Linux x86_64' ]]
[[ $native = /* && $kernel = /* && -f $kernel && -r $kernel ]]
[[ $OUT = /* && ! -e $OUT && ! -L $OUT ]] || { echo 'Set OUT to a new absolute directory' >&2; exit 2; }
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
root=$work/root
mkdir "$root"
cp -a -- "$native"/alpine/{bin,etc,lib,sbin,usr} "$root/"
(
    cd "$root"
    digest=$(tar --format=gnu --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
        -cf - bin etc lib sbin usr | sha256sum)
    [[ $digest = '51eee47e53372a2d795e034c60b0e31ff115ad470459b5e168e60fb91e9b5a5e  -' ]] ||
        { echo 'Alpine toolchain digest mismatch' >&2; exit 1; }
    mkdir dev proc sys work lib64 tmp
    install -m 0755 "$here/vmprobe/init" init
    install -m 0644 "$here/vmprobe/check" "$here/vmprobe/action.json" "$here/vmprobe/scratch.json" .
    if [[ -n ${GUEST_WHEEL_FILES:-} ]]; then
        [[ -z ${GUEST_WHEEL:-} ]]
        GUEST_WHEEL=$GUEST_WHEEL_FILES
        touch wheel-files
    fi
    if [[ -n ${GUEST_WHEEL:-} ]]; then
        [[ -z ${GUEST_PROGRAM:-} && $GUEST_WHEEL = /* && -f $GUEST_WHEEL && ! -L $GUEST_WHEEL ]]
        [[ -s $GUEST_WHEEL && $(stat -c %s -- "$GUEST_WHEEL") -le 8192 ]]
        install -m 0755 "$native/python/usr/local/bin/uv" uv
        echo '65d1b99a123b3b1d5e2adaf160748fb5b39ac44baab7ddba2fe56b7d935cc36f  uv' | sha256sum --check --quiet
        install -m 0644 -- "$GUEST_WHEEL" pyproject.toml
        install -m 0644 "$here/vmprobe/wheel.json" .
    fi
    if [[ -n ${GUEST_PROGRAM:-} ]]; then
        [[ $GUEST_PROGRAM = /* && -f $GUEST_PROGRAM && ! -L $GUEST_PROGRAM && $(stat -c %s -- "$GUEST_PROGRAM") -le 512 ]]
        install -m 0644 -- "$GUEST_PROGRAM" program.json
    fi
    install -m 0755 "$here/danube-vm-probe" agent
    install -m 0755 "$here/danube-guest-db" usr/bin/danube-guest-db
    install -m 0755 "$native/casket" casket
    [[ $(sha256sum casket) = "$(<"$native/casket.sha256")  casket" ]] ||
        { echo 'Casket digest mismatch' >&2; exit 1; }
    install -m 0755 /usr/lib/libc.so.6 /usr/lib/libm.so.6 usr/lib/
    install -m 0755 /lib64/ld-linux-x86-64.so.2 lib64/ld-linux-x86-64.so.2
    find . -exec touch -h -d @0 -- {} +
    find . -print0 | sort -z | cpio --quiet --reproducible --null -o -H newc --owner=0:0 |
        gzip -n > "$work/initrd"
)
mkdir -m 0700 -- "$OUT"
install -m 0600 -- "$kernel" "$OUT/kernel"
install -m 0600 -- "$work/initrd" "$OUT/initrd"
