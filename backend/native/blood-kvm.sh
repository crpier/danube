#!/usr/bin/env bash
# Offline development image for trusted project tests. Install only on a
# stopped worker. Package the reviewed native toolchain, never a checkout.
set -euo pipefail
export LC_ALL=C
unset TAR_OPTIONS
umask 022
here=$(cd "$(dirname "$0")" && pwd)
root=${DANUBE_NATIVE_DIR:?}
prefix=${DANUBE_VM_PREFIX:-/usr}
kernel=${DANUBE_VM_KERNEL:-/usr/lib/modules/$(uname -r)/vmlinuz}
dest=$root/blood-kvm-0.0.23
[[ $EUID -ne 0 && $root = /* && $prefix = /* && $kernel = /* && ! -e $dest && ! -L $dest ]]
stage=$(mktemp -d "$root/.kvm-XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir -p "$stage"/{root,image/lib,image/firmware}
cd "$stage/root"
cp -a "$root"/blood-native-0.0.23/{bin,etc,lib,sbin,usr,lib64} .
digest=$(tar --format=gnu --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  -cf - bin etc lib sbin usr lib64 | sha256sum)
[[ $digest = 'f52240dfaea0eb16b3b4dbf5e254737b5c7680cd860bedaeeca0a689a0930e8b  -' ]] ||
  { echo 'Native compiler image mismatch' >&2; exit 1; }
mkdir dev proc sys tmp build
install -m 0755 "$here/blood-kvm-init" init
find . -exec touch -h -d @0 -- {} +
find . -print0 | sort -z | cpio --quiet --reproducible --null -o -H newc --owner=0:0 > ../image/initrd
cd ../image
install -m 0644 "$kernel" kernel
install -m 0755 "$prefix/bin/qemu-system-x86_64" qemu
install -m 0644 "$prefix"/share/qemu/{bios-256k.bin,kvmvapic.bin,linuxboot_dma.bin} firmware/
install -m 0755 "$prefix"/lib/{libcapstone.so.5,librdmacm.so.1,libibverbs.so.1,libslirp.so.0,libvdeplug.so.3,libxdp.so.1,libdaxctl.so.1,libfdt.so.1,libaio.so.1} lib/
digest=$(tar --format=gnu --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  -cf - kernel initrd firmware qemu lib | sha256sum | cut -d' ' -f1)
echo "$digest"
[[ $digest = c5b4d819d7376977ba3bad2ef0b7142de81bf6b6069696fa538bbfe1a48d3c91 ]] ||
  { echo 'KVM runtime mismatch' >&2; exit 1; }
mv -T "$stage/image" "$dest"
