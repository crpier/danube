#!/usr/bin/env bash
# Offline development image for projects combining Blood, Node and Chromium.
# Like blood.sh this pins a specific Linux x86-64 toolchain, not a distro name.
set -euo pipefail
export LC_ALL=C
unset TAR_OPTIONS
umask 022
root=${DANUBE_NATIVE_DIR:?}
web=$(cd "$(dirname "$0")/../../web" && pwd)
dest=$root/workspace-0.0.23
[[ $EUID -ne 0 && $root = /* && ! -e $dest && ! -L $dest ]]
stage=$(mktemp -d "$root/.workspace-XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cd "$stage"
cp -a "$root"/blood-native-0.0.23/{bin,etc,lib,sbin,usr,lib64} .
mkdir -p usr/web usr/lib/chromium/locales usr/share/fonts etc/fonts
# Node is glibc-linked; do not let the Alpine ldd script select musl addons.
rm usr/bin/ldd
install -m755 /usr/lib/librt.so.1 usr/lib/
cp "$web"/package{,-lock}.json usr/web/
(cd usr/web && npm ci --offline --no-audit --no-fund --ignore-scripts)
# Do not include an npm cache, browser profile, setuid helper or user fonts.
programs=(node make tar install find xargs sha256sum sort cp)
for name in "${programs[@]}"; do
  rm -f "usr/bin/$name"
  install -m755 "/usr/bin/$name" usr/bin/
done
chrome=/usr/lib/chromium
install -m755 "$chrome"/{chromium,chrome_crashpad_handler} usr/lib/chromium/
install -m644 "$chrome"/{chrome_100_percent.pak,chrome_200_percent.pak,icudtl.dat,resources.pak,v8_context_snapshot.bin,libEGL.so,libGLESv2.so} usr/lib/chromium/
install -m644 "$chrome/locales/en-US.pak" usr/lib/chromium/locales/
cp -R /usr/share/fonts/liberation usr/share/fonts/
printf '%s\n' '<fontconfig><dir>/usr/share/fonts</dir><cachedir>/tmp/fonts</cachedir></fontconfig>' >etc/fonts/fonts.conf
# ldd is only used on trusted system binaries, never on project outputs.
ldd "${programs[@]/#//usr/bin/}" "$chrome"/{chromium,chrome_crashpad_handler,libEGL.so,libGLESv2.so} >libraries
! grep -q 'not found' libraries || exit 1
awk '$2=="=>" && $3~/^\// {print $3}' libraries | sort -u | while read -r library; do
  name=${library##*/}
  if [[ ! -e lib/$name && ! -L usr/lib/$name && ! -e usr/lib/$name ]]; then
    install -m755 "$library" "usr/lib/$name"
  fi
done
rm libraries
digest=$(tar --format=gnu --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  -cf - bin etc lib sbin usr lib64 | sha256sum | cut -d' ' -f1)
echo "$digest"
[[ $digest = 82fd393519955f029895df9abc89a28877aed9ec3d444436b5e375eef92ea61e ]] || { echo 'Workspace image mismatch' >&2; exit 1; }
mv -T "$stage" "$dest"
