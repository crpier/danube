#!/usr/bin/env bash
# Exercise the packaged user units, not substitute systemd-run commands.
# Pass a trusted WITH_TOOLS=1 WITH_WORKER=python bundle.
set -euo pipefail
umask 077
bundle=$(realpath -e "${1:?expected a Python bundle}")
: "${XDG_RUNTIME_DIR:?need a systemd user manager}"
command -v jq >/dev/null
home=$(mktemp -d /tmp/danube-services-XXXXXXXX)
prefix=${home##*/}
controller=$prefix-controller.service
supervisor=$prefix-supervisor.service
ctl() { systemctl --user "$@"; }
cleanup() {
  if [[ -e $home/$controller ]]; then
    ctl stop "$supervisor" "$controller" || true
    for name in "$supervisor" "$controller"; do
      link=$XDG_RUNTIME_DIR/systemd/user/$name
      if [[ $(readlink "$link") == "$home/$name" ]]; then rm -- "$link"; fi
    done
    ctl daemon-reload
  fi
  rm -rf -- "$home"
}
trap cleanup EXIT
backend=$home/.local/opt/danube
state=$home/.local/state/danube
native=$home/.local/state/danube-workers/local
enrollment=$home/.local/state/danube-worker
mkdir -p "${backend%/*}" "$state" "${native%/*}" "$enrollment" "$home/.config/danube"
cp -R "$bundle" "$backend"
(cd "$backend" && sha256sum --strict --quiet -c SHA256SUMS)
cat >"$home/.config/danube/worker.env" <<ENV
DANUBE_NATIVE_DIR=$native
DANUBE_ENROLLMENT=$enrollment
DANUBE_IMAGE=62ac3f2f48ceaee3c4216d5d73b805ec647abdc5de07afbf0f7bca0f7369a71d
ENV
client=(env -i HOME="$home" PATH="$backend:/usr/bin" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR"
        DANUBE_BACKEND="$backend" DANUBE_STATE="$state")
mapfile -t worker <"$home/.config/danube/worker.env"
cli() { "${client[@]}" "${worker[@]}" DANUBE_PORT=auto danube "$@"; }
cd "$home"
"${client[@]}" danube worker-install "$native" --runtime python
for role in controller supervisor; do
  sed -e "s|%h|$home|g;s/danube-controller.service/$controller/g" \
      -e "/^\\[Service\\]/a Environment=HOME=$home PATH=/usr/bin" \
      "$backend/units/danube-$role.service" >"$home/$prefix-$role.service"
done
ctl link --runtime "$home/$controller" "$home/$supervisor"
ctl start "$controller"
[[ $(ctl show -p ConditionResult --value "$controller") == no && ! -e $state/danube.db ]]
(cd "$state" && "${client[@]}" danube-controller bootstrap)
"${client[@]}" "${worker[@]}" danube worker-admin "$enrollment" init "$native" --slots 1 --budget build
ctl start "$supervisor"
health() {
  ctl is-active --quiet "$controller"
  ctl is-active --quiet "$supervisor"
  cli doctor --worker | jq -e '.transport == "loopback" and .worker.transport == "enrolled" and .worker.available' >/dev/null
}
health
cp -R "$backend/wheel" river
cd river
check() {
  cli check --pipeline verify --input name.txt --input pyproject.toml --input src/river/__init__.py \
    --input src/river/py.typed --input tests/greeting.py --input tests/fixture.txt --enqueue | jq -er .run
}
await_status() {
  for ((i=0; i<120; i++)); do
    status=$(cli status "$1")
    if jq -e "$2" <<<"$status" >/dev/null; then return; fi
    sleep .5
  done
  echo "Timed out: $status" >&2
  return 1
}
printf 'Delta\n' >name.txt
failed=$(check)
await_status "$failed" '.waiting != null or .jobs[1].failure.decision != null'
report=$(cli tests "$failed" suite)
attempt=$(jq -er '.current.attempts[0].attempt' <<<"$report")
decision=$(cli diagnose "$failed" suite | jq -er .window.decision)
logs=$(cli logs "$attempt")
[[ $logs == *AssertionError* ]]
previous=$(ctl show -p InvocationID --value "$supervisor")
ctl restart "$controller"
# Do not start it explicitly: PartOf should bring it back.
for ((i=0; i<60; i++)); do
  if ctl is-active --quiet "$supervisor" && [[ $(ctl show -p InvocationID --value "$supervisor") != "$previous" ]]; then break; fi
  sleep .5
done
[[ $i -lt 60 ]]
health
[[ $(cli tests "$failed" suite) == "$report" && $(cli logs "$attempt") == "$logs" ]]
printf 'Danube\n' >name.txt
cli retry "$failed" suite "$attempt" "$decision"
await_status "$failed" '.conclusion == "failed"'
cli tests "$failed" suite | jq -e '.current.attempts | length == 2 and .[0].attempt != .[1].attempt and all(.passed == false)' >/dev/null
fixed=$(check)
await_status "$fixed" '.conclusion == "succeeded"'
health
ctl stop "$controller"
mv "$state/danube.db" "$home/saved.db"
ctl start "$controller"
[[ $(ctl show -p ConditionResult --value "$controller") == no && ! -e $state/danube.db ]]
echo 'Passed: packaged systemd services, restart, retained failure, supervised retry and corrected check'
