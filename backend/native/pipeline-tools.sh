#!/usr/bin/env bash
# Offline, local packaging only. Copy the compiler and evaluator inputs
# individually. No package cache, project files or worker installation.
set -euo pipefail
export LC_ALL=C
unset TAR_OPTIONS
umask 022
blood=${DANUBE_BLOOD_DIR:?}
rust=${DANUBE_RUST_LIB:?}
wasmtime=${DANUBE_WASMTIME_LIB:?}
[[ $blood = /* && $rust = /* && $wasmtime = /* && ${OUT:?} = /* ]] ||
  { echo 'Set absolute paths for pipeline tools' >&2; exit 2; }

stage=$(mktemp -d "$OUT/.tools-XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cd "$stage"
bin=rustlib/x86_64-unknown-linux-gnu/bin
llvm=libLLVM.so.23.1-rust-1.100.1-stable
mkdir -p blood "rust/$bin/gcc-ld" wasmtime licenses/{blood,rust}
install -m 0755 "$blood/blood" blood/
cp -R -P "$blood/std-store" blood/
install -m 0755 "$rust/$bin/gcc-ld/wasm-ld" "rust/$bin/gcc-ld/"
install -m 0755 "$rust/$bin/rust-lld" "rust/$bin/"
install -m 0644 "$rust/$llvm" rust/
install -m 0644 "$wasmtime/libwasmtime.so" wasmtime/
sha256sum --strict --quiet -c - <<EOF
94a976eface5c6d2aa6e47ecc67791e0efbd041c6cc01b56c430428855e3d654  blood/blood
678fc1dca63d6f3dc7ecead9e00f355aa2f408e1a30f8ca6c1262b05de207c6e  rust/$bin/gcc-ld/wasm-ld
120244daa0405182e67b8057e49b553695f9f44f9aff09e885d82c305e32ff61  rust/$bin/rust-lld
7d5cd9f79fcf598d034c8aaac6814505aa2b8c55040871f63a0b6c93584f6ea4  rust/$llvm
96045a782800c9ac6e3cfcd1fc7892961e16adde90919922d99c7a6a2c0f6520  wasmtime/libwasmtime.so
EOF
store=$(tar -C blood --format=gnu --sort=name --mtime=@0 --owner=0 --group=0 \
  --numeric-owner --mode=u+rwX,go+rX,go-w -cf - std-store | sha256sum)
[[ $store = '8253a06695c09ea08863528334ec588c7488daf31fae67a76950f108be62ecf5  -' ]] ||
  { echo 'Blood standard library mismatch' >&2; exit 1; }
install -m 0644 "$blood"/{LICENSE,THIRD-PARTY-NOTICES.md,UNICODE-LICENSE.txt} licenses/blood/
docs=$rust/../share/doc/rust
install -m 0644 "$docs/COPYRIGHT.html" "$docs"/licenses/{Apache-2.0,LLVM-exception,MIT}.txt licenses/rust/
install -m 0644 "$wasmtime/../LICENSE" licenses/wasmtime
mv -T "$stage" "$OUT/tools"
