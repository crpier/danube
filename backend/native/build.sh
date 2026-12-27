#!/usr/bin/env bash
# Provision a fresh development worker. All source edits are in temporary
# checkouts. The installed worker uses Blood executables; no build tools
# or registry credentials are passed into an attempt.
set -euo pipefail
umask 022
[[ $OUT = /* && ! -e $OUT && ! -L $OUT && $OUT =~ ^/[a-zA-Z0-9._/-]+$ ]] ||
  { echo 'Set OUT to a new absolute directory with simple path components' >&2; exit 2; }
[[ $(uname -sm) = 'Linux x86_64' && $EUID != 0 ]] || exit 2
here=$(cd "$(dirname "$0")" && pwd)
blood=${BLOOD:-blood}
version=$(sed -n 's/^ *toolchain: "\([0-9.]*\)"$/\1/p' "$here/../workspace.blood")
crane=${CRANE:-crane}
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
# Both upstream builds run outside the pinned Danube workspace.
export BLOOD_TOOLCHAIN=local BLOOD_TOOLCHAIN_AUTO=0
[[ -n $version && $(cd "$work" && "$blood" --version) == "blood $version "* ]] ||
  { echo "Use Blood $version for the native worker" >&2; exit 2; }

fetch() {
  local name=$1 commit=$2 checkout="$work/$1"
  git init -q "$checkout"
  git -C "$checkout" fetch --quiet --depth=1 "https://github.com/anomalyco/$name.git" "$commit"
  git -C "$checkout" checkout -q --detach "$commit"
  [[ $(git -C "$checkout" rev-parse HEAD) = "$commit" ]]
}

fetch casket ab444a57ded3265a553c52e5222f91f27db15c7e
# This profile gives the job a non-root identity in its user namespace,
# preserves MS_NOEXEC on writable binds and drops the capability bounding
# set (PR_CAPBSET_DROP) before exec. The job checks all three at runtime.
sed -i \
  -e 's/"0 ${uid} 1/"65534 ${uid} 1/' \
  -e 's/"0 ${gid} 1/"65534 ${gid} 1/' \
  -e 's/if writable { 4134u64 }/if writable { 4142u64 }/' \
  -e '/if Native.prctl(38/i\
    for i in 0..64 {\
        let rc = Native.prctl(24,i,0u64,0u64,0u64)\
        if rc != 0 \&\& i < 41 { return 40u8 }\
    }' "$work/casket/lib/linux.blood"
echo "a160decc4643f96fc4f376943fd176bdb0e03a99ffa310098e5b00edddabcfd9  $work/casket/lib/linux.blood" | sha256sum --check
(cd "$work/casket" && "$blood" build cli.main -o "$work/launcher")

fetch bpack a4d2b79290c24c6a9cd91a9be79a07276f36d039
node "$here/bpack.mjs" "$work/bpack" "$work/native"
(cd "$work/native" && "$blood" build assembly.main -o "$work/pack")
python3 "$work/bpack/apps/assembly/verify.py" "$work/pack"

export_tools() {
  local name=$1 manifest=$2 checksum=$3
  "$crane" export --platform=linux/amd64 "$manifest" "$work/$name.tar"
  echo "$checksum  $work/$name.tar" | sha256sum --check
  mkdir "$work/$name"
  tar --no-same-owner -xf "$work/$name.tar" -C "$work/$name" bin etc lib sbin usr
}
export_tools alpine alpine@sha256:5291449c3df73caf6ed85e649dec1b9e818b39a5d8c871e97afc13e9cd5e8fa8 \
  3ccf966e63ef46207511c356609aaae8567b5dc7a977820857da5e7b3b7bd167
if [[ ${PYTHON_UV:-0} = 1 ]]; then
  export_tools python ghcr.io/astral-sh/uv@sha256:c66427ff558d8ed32ff9de6f3a550408355fe51a7de7d0f3c2a332da4d68f03c \
    c25506a5040b6ec031f19909cc7ee382e59d017a55d62b58fcc1eb142b7bb7d7
fi

mkdir -m 0700 -- "$OUT"
mkdir -m 0700 -- "$OUT/attempts" "$OUT/scratch"
mv "$work/alpine" "$OUT/"
if [[ -d $work/python ]]; then mv "$work/python" "$OUT/"; fi
install -m 0755 "$work/launcher" "$OUT/casket"
install -m 0755 "$work/pack" "$OUT/bpack"
install -m 0644 "$work/native/LICENSE" "$OUT/bpack.LICENSE"
for binary in casket bpack; do
  sha256sum "$OUT/$binary" | cut -d' ' -f1 > "$OUT/$binary.sha256"
done
sha256sum /proc/sys/kernel/random/uuid | cut -d' ' -f1 > "$OUT/identity"
