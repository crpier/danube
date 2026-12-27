#!/usr/bin/env bash
# Two hosts boot this read-only input independently. It contains neither
# private keys nor proposals, repositories, artifacts or the controller.
set -euo pipefail
export LC_ALL=C PATH=/usr/bin
[[ $EUID -ne 0 && $(uname -sm) = 'Linux x86_64' && -c /dev/kvm ]]
here=$(dirname "$(realpath "$0")")
mkdir "$1/root"
cd "$1/root"
umask 022
mkdir -p dev proc sys tmp etc usr/{lib,bin}
ln -s usr/bin bin
ln -s usr/lib lib
ln -s usr/lib lib64
ln -s bash usr/bin/sh
install -m 0755 "$here/owner-vm-init" init
install -m 0755 "$2" usr/bin/danube
files=(/usr/bin/{base64,bash,cat,chown,date,env,id,mkdir,mount,setpriv,sha256sum,ssh-keygen,stty})
cp -L --parents "${files[@]}" .
ldd "${files[@]}" usr/bin/danube > ../deps
if grep 'not found' ../deps; then exit 1; fi
awk '$2 == "=>" && $3 ~ /^\/usr\/lib\// {print $3}' ../deps | sort -u | xargs cp -L --parents -t .
cp /usr/lib/ld-linux-x86-64.so.2 usr/lib/
for id in 1731 1732; do
    echo "user$id:x:$id:$id:user$id:/tmp/$id:/bin/false" >> etc/passwd
    echo "user$id:x:$id:" >> etc/group
done
find . -print0 | cpio --quiet --null -o -H newc --owner=0:0 > ../initrd
