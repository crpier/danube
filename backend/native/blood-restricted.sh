#!/usr/bin/env bash
# Install on a stopped worker. Never modify the compiler-only runtime.
set -euo pipefail
export LC_ALL=C
unset TAR_OPTIONS
umask 022
root=${DANUBE_NATIVE_DIR:?}
here=$(cd "$(dirname "$0")" && pwd)
dest=$root/blood-restricted-0.0.23
[[ $EUID -ne 0 && $root = /* && ! -e $dest && ! -L $dest ]]
stage=$(mktemp -d "$root/.restricted-XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cp -a "$root"/blood-native-0.0.23/{bin,etc,lib,sbin,usr,lib64} "$stage/"
install -m 0644 "$here/blood-restricted-run" "$stage/runner"
cd "$stage"
digest=$(tar --format=gnu --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  -cf - bin etc lib sbin usr lib64 runner | sha256sum | cut -d' ' -f1)
echo "$digest"
[[ $digest = 263f06212cdb8543670198841873457c6410d01c2785ca6fe9ec79d8b4293ce4 ]] || { echo 'Restricted runtime mismatch' >&2; exit 1; }
mv -T "$stage" "$dest"
