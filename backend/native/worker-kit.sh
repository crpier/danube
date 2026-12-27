#!/usr/bin/env bash
# Private, offline staging from a reviewed local build. Never copy a
# worker directory: it contains an installation identity and job data.
set -euo pipefail
export LC_ALL=C
unset TAR_OPTIONS
umask 077
root=${DANUBE_NATIVE_DIR:?}
[[ $root = /* && ${OUT:?} = /* ]] || exit 2
stage=$(mktemp -d "$OUT/.worker-XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cd "$stage"
install -m 0600 "$root"/{casket,bpack,bpack.LICENSE} .
archive() {
  local runtime=$1 digest=$2
  shift 2
  [[ -d $root/$runtime && ! -L $root/$runtime ]] || { echo "Missing $runtime runtime" >&2; exit 2; }
  tar -C "$root/$runtime" --format=gnu --sort=name --mtime=@0 --owner=0 --group=0 \
    --numeric-owner -cf "$runtime.tar" bin etc lib sbin usr "$@"
  printf '%s  %s.tar\n' "$digest" "$runtime" | sha256sum --strict --quiet -c -
}
sha256sum --strict --quiet -c - <<'EOF'
67592d487f99fef770cd1680149e362ad8cb8c6eaf3479a0da33c9ef19d86437  casket
14162fb0c6363ddd25c57e3c229ca04a5df12a079ec3e8554fdb265aa1fc3a4e  bpack
b1fe69afe2f6fe0884efc8936dab69bbdf3a319b3828a965ee1304fbd6a60021  bpack.LICENSE
EOF
archive alpine 51eee47e53372a2d795e034c60b0e31ff115ad470459b5e168e60fb91e9b5a5e
case ${WITH_WORKER:-1} in
  1) ;;
  python) archive python 72662696ab3d6017a94fead2480cec5cbb031ae20d31e916503667ce60004593 ;;
  blood-locked) archive blood-0.0.23 28d18ca63c2fb13679b5db1c5ef7dfa361282d3a767d0e3dbd2bf7d305e058b1 lib64 ;;
  blood-static) archive blood-static-0.0.23 b6d9ef4f73f5e068a9c8de7eae506df1a258a3b2788754e314b0408d7add4ccc lib64 ;;
  workspace) archive workspace-0.0.23 82fd393519955f029895df9abc89a28877aed9ec3d444436b5e375eef92ea61e lib64 ;;
  *) exit 2 ;;
esac
mv -T "$stage" "$OUT/worker"
