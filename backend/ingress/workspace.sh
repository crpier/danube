#!/usr/bin/env bash
# Run under the user manager after the controller publishes check.port.
# Never read or forward the installation connection file.
set -euo pipefail
umask 077
backend=${DANUBE_BACKEND:?}
port=${DANUBE_HTTPS_PORT:?}
[[ $backend =~ ^/[a-zA-Z0-9_./-]+$ && $port =~ ^[1-9][0-9]{3,4}$ && $port -le 65535 ]]
[[ $DANUBE_CHECK_ORIGIN == "https://ci.localhost:$port" ]]
[[ -f tls.crt && -f tls.key && -d $backend/workspace && -f ports/check.port ]]
exec 3<ports/check.port
if flock -n 3; then echo 'Controller announcement is stale' >&2; exit 1; fi
upstream=$(cat <&3)
exec 3<&-
[[ $upstream =~ ^[1-9][0-9]{0,4}$ && $upstream -le 65535 ]]
sed -e "s|@CONTROLLER_PORT@|$upstream|g" -e "s|@HTTPS_PORT@|$port|g" \
    -e "s|@WORKSPACE@|$backend/workspace|g" "$backend/ingress/workspace.nginx.conf" >nginx.conf
exec "${DANUBE_NGINX:-/usr/bin/nginx}" -p "$PWD/" -c nginx.conf -g 'daemon off;'
