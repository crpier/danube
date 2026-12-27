#!/usr/bin/env bash
# Build a disposable test host. Only the test client's public key crosses
# into the image. No controller state, worker identity or host SSH config.
set -euo pipefail
export LC_ALL=C PATH=/usr/bin
unset TAR_OPTIONS
[[ $EUID -ne 0 && $(uname -sm) = 'Linux x86_64' && -c /dev/kvm ]]
here=$(dirname "$(realpath "$0")")
native=${DANUBE_NATIVE_DIR:?}
out=$1
cli=$2
mkdir "$out/root"
cd "$out/root"
umask 022
mkdir -p dev proc sys run tmp newroot etc var/empty var/log usr/{bin,lib/systemd/user,share/empty.sshd} home/runner/{native,worker}
ln -s usr/bin bin
ln -s usr/lib lib
ln -s usr/lib lib64
ln -s bash usr/bin/sh
install -m 0755 "$cli" usr/bin/danube
cp -a "$native"/{casket,casket.sha256,alpine} home/runner/native/
mkdir home/runner/native/{attempts,scratch}
chmod 0700 home/runner/{worker,native,native/attempts,native/scratch}
install -m 0755 "$here/worker-vm-init" init
install -m 0644 "$out/identity.pub" etc/allowed
cp /usr/lib/systemd/user/{app.slice,basic.target,default.target,paths.target,sockets.target,timers.target} usr/lib/systemd/user/
cp /usr/lib/os-release etc/
files=(
    /usr/bin/{bash,cat,chmod,chown,cut,date,env,id,insmod,ip,mkdir,mount,setpriv,sha256sum,sleep}
    /usr/bin/{cp,mv,rm,ssh-keygen,sshd,switch_root,sync,systemctl,systemd-run,tar}
    /usr/lib/ssh/{sshd-auth,sshd-session}
    /usr/lib/systemd/{systemd,systemd-executor}
    /usr/lib/{libseccomp.so.2,libcap.so.2,libmount.so.1,libacl.so.1,libaudit.so.1,libcrypto.so.3}
)
cp -L --parents "${files[@]}" .
ldd "${files[@]}" usr/bin/danube home/runner/native/casket > ../deps
if grep 'not found' ../deps; then exit 1; fi
awk '$2 == "=>" && $3 ~ /^\/usr\/lib\// {print $3}' ../deps | sort -u | xargs cp -L --parents -t .
cp /usr/lib/ld-linux-x86-64.so.2 usr/lib/
modprobe --show-depends virtio_net > ../modules
n=0
while read -r action path _; do
    [[ $action = builtin ]] && continue
    [[ $action = insmod && -f $path ]]
    ((++n))
    zstd -dcf "$path" > "net-$n.ko"
done < ../modules
cat > etc/passwd <<'EOF'
root:x:0:0:root:/root:/bin/bash
sshd:x:74:74:sshd:/var/empty:/bin/false
nobody:x:65534:65534:nobody:/:/bin/false
runner:x:1729:1729:runner:/home/runner:/bin/bash
EOF
cat > etc/group <<'EOF'
root:x:0:
sshd:x:74:
nobody:x:65534:
runner:x:1729:
EOF
cat > etc/sshd_config <<'EOF'
HostKey /run/host
ListenAddress 10.0.2.15
UsePAM no
PermitRootLogin no
AllowUsers runner
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthorizedKeysFile /etc/allowed
DisableForwarding yes
PermitUserRC no
PermitTTY no
ForceCommand /usr/bin/danube worker /home/runner/native /home/runner/worker
EOF
find . -print0 | cpio --quiet --null -o -H newc --owner=0:0 > "$out/initrd"
