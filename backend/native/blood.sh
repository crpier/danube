#!/usr/bin/env bash
# Offline development profile. Install only into a stopped, private worker.
set -euo pipefail
unset TAR_OPTIONS
umask 022
root=${DANUBE_NATIVE_DIR:?}
compiler=${DANUBE_BLOOD_DIR:?}
here=$(cd "$(dirname "$0")" && pwd)
cache=${BLOOD_PKG_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/blood/v1/pkgs}
if [[ $# == 0 ]]; then
  dest=$root/blood-0.0.23
  expected=28d18ca63c2fb13679b5db1c5ef7dfa361282d3a767d0e3dbd2bf7d305e058b1
elif [[ $# == 1 && $1 == --compiler-only ]]; then
  dest=$root/blood
  expected=ccf564fbfa956c8eb26c9e60c7d78b6bfe99ce1ab5f46c7f61604a8842cf0168
elif [[ $# == 1 && $1 == --native ]]; then
  dest=$root/blood-native-0.0.23
  expected=f52240dfaea0eb16b3b4dbf5e254737b5c7680cd860bedaeeca0a689a0930e8b
elif [[ $# == 1 && $1 == --static ]]; then
  dest=$root/blood-static-0.0.23
  expected=b6d9ef4f73f5e068a9c8de7eae506df1a258a3b2788754e314b0408d7add4ccc
else
  echo 'Usage: bash native/blood.sh [--compiler-only | --native | --static]' >&2
  exit 2
fi
[[ $root = /* && $compiler = /* && -d $root/alpine && ! -e $dest && ! -L $dest ]]
stage=$(mktemp -d "$root/.blood-XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cp -a "$root/alpine/." "$stage/"
mkdir "$stage/lib64" "$stage/usr/blood"
install -m 755 /usr/lib/ld-linux-x86-64.so.2 "$stage/lib64/"
install -m 755 /usr/lib/{libc.so.6,libdl.so.2,libpthread.so.0,libm.so.6} "$stage/lib/"
install -m 755 "$compiler/blood" "$stage/usr/blood/"
cp -a "$compiler/std-store" "$stage/usr/blood/"
if [[ ${1:-} != --compiler-only ]]; then
  pkgs=$stage/usr/blood/pkgs
  mkdir -m 700 "$pkgs"
  # Copy only public, locked package sources and their existing Blood proofs.
  # Never mount a developer's package cache or include compiler state.
  mapfile -t hashes < <(sed -nE 's/^ *hash: "blake3:([a-f0-9]{64})"$/\1/p' "$here/../package.lock")
  [[ ${#hashes[@]} = 10 ]]
  for hash in "${hashes[@]}"; do
    [[ -d $cache/$hash && ! -L $cache/$hash ]]
    cp -a "$cache/$hash" "$pkgs/"
  done
  while read -r receipt; do
    [[ $receipt =~ ^\.(git|ws|tag)-[a-f0-9]{64}$ && -f $cache/$receipt && ! -L $cache/$receipt ]]
    install -m 0644 "$cache/$receipt" "$pkgs/"
  done < "$here/blood-receipts.txt"
fi
if [[ ${1:-} == --native || ${1:-} == --static ]]; then
  # Include only the reviewed compiler/linker closure. Do not mount the
  # worker's host toolchain or expose its headers and package manager.
  install -m 755 /usr/bin/{clang,ld} "$stage/usr/bin/"
  lib=$stage/usr/lib
  gcc=gcc/x86_64-pc-linux-gnu/16
  mkdir -p "$lib/$gcc" "$stage/usr/include"
  install -m 644 /usr/lib/$gcc/{crtbegin.o,crtbeginS.o,crtend.o,crtendS.o,libgcc.a,libgcc_s.so} "$lib/$gcc/"
  install -m 644 /usr/lib/{Scrt1.o,crt1.o,crti.o,crtn.o,libc_nonshared.a,libpthread.a,libdl.a,libc.so,libm.so,librt.a} "$lib/"
  if [[ $1 == --static ]]; then
    install -m 644 /usr/lib/$gcc/{crtbeginT.o,libgcc_eh.a} "$lib/$gcc/"
    install -m 644 /usr/lib/{libc.a,libm.a,libm-2.44.a,libmvec.a} "$lib/"
  fi
  install -m 755 /usr/lib/{libclang-cpp.so.23.1,libLLVM.so.23.1,libstdc++.so.6,libgcc_s.so.1,libffi.so.8,libedit.so.0} \
    /usr/lib/{libz.so.1,libzstd.so.1,libxml2.so.16,libncursesw.so.6,libicuuc.so.78,libicudata.so.78} \
    /usr/lib/{libbfd-2.47.so,libctf.so.0,libjansson.so.4,libsframe.so.3,libmvec.so.1,libsodium.so.26} "$lib/"
  ln -s libsodium.so.26 "$lib/libsodium.so"
  install -m 755 "${DANUBE_WASMTIME_LIB:?}/libwasmtime.so" "$lib/"
  ln -s /lib64/ld-linux-x86-64.so.2 "$lib/"
  ln -s /lib/libc.so.6 "$lib/"
  ln -s /lib/libm.so.6 "$lib/"
fi
ln -s ../blood/blood "$stage/usr/bin/blood"
cd "$stage"
digest=$(LC_ALL=C tar --format=gnu --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  -cf - bin etc lib sbin usr lib64 | sha256sum | cut -d' ' -f1)
echo "$digest"
[[ $digest = "$expected" ]] || { echo "Expected worker runtime $expected" >&2; exit 1; }
mv -T "$stage" "$dest"
