#!/usr/bin/env bash
# Only for synthetic qualification archives. Build the cold boot image
# first, before any archive bytes or history observations are staged.
set -euo pipefail
export LC_ALL=C PATH=/usr/bin
[[ $EUID -ne 0 && $(uname -sm) = 'Linux x86_64' && -c /dev/kvm ]]
here=$(dirname "$(realpath "$0")")
out=$1
mkdir "$out/root"
cd "$out/root"
umask 022
mkdir -p dev proc sys disk tmp etc usr/{lib,bin}
ln -s usr/bin bin
ln -s usr/lib lib
ln -s usr/lib lib64
ln -s bash usr/bin/sh
install -m 0755 "$here/restore-vm-init" init
install -m 0755 "$2" usr/bin/danube-controller
files=(/usr/bin/{bash,cat,chown,date,env,id,mkdir,mount,setpriv,ssh-keygen,sync})
cp -L --parents "${files[@]}" .
ldd "${files[@]}" usr/bin/danube-controller > ../deps
if grep 'not found' ../deps; then exit 1; fi
awk '$2 == "=>" && $3 ~ /^\/usr\/lib\// {print $3}' ../deps | sort -u | xargs cp -L --parents -t .
cp /usr/lib/ld-linux-x86-64.so.2 usr/lib/
echo 'restore:x:1730:1730:restore:/tmp:/bin/false' > etc/passwd
echo 'restore:x:1730:' > etc/group
image() {
    find . -print0 | cpio --quiet --null -o -H newc --owner=0:0 > "$out/$1"
}
image cold
mkdir inputs
cp -a "$3" inputs/archive
for scenario in restore reject; do
    mkfs.ext4 -q -F -E lazy_itable_init=0,lazy_journal_init=0 "$out/$scenario.raw" 64M
    if [[ $scenario = restore ]]; then pin=$4; else pin=$5; fi
    install -m 0600 "$pin" inputs/history
    image "$scenario"
done
