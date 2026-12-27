#!/bin/sh
# One invocation per task. The shell's exit status and the mandatory report
# must agree; an interrupted invocation cannot supply a passing case.
set -eu
set -o pipefail
job=$1
finish() {
    result=failed
    if [ "$1" = 0 ]; then result=passed; fi
    printf '[{"name":"%s","result":"%s"}]\n' "$job" "$result" > "$DANUBE_REPORT"
}
trap 'finish $?' EXIT
case "$job" in
    native|danube|danube-controller|danube-evaluate|danube-report)
        cd backend
        mkdir -p "$HOME/.cache/blood"
        ln -s /usr/blood/std-store/k2-std "$HOME/.cache/blood/k2-std"
        if [ "$job" = native ]; then
            blood check --all-errors
            blood lint
            blood test --engine native --dev | tee "$DANUBE_ARTIFACT"
        else
            blood build --dev -o /tmp/binary "$2.main"
            gzip -c /tmp/binary > "$DANUBE_ARTIFACT"
        fi ;;
    frontend|browser)
        cd web
        cmp package.json /usr/web/package.json
        cp -R /usr/web/node_modules .
        if [ "$job" = frontend ]; then
            node node_modules/typescript/bin/tsc --noEmit
            for mode in production controller development-local inspection; do
                node node_modules/vite/bin/vite.js build --mode "$mode"
            done
            node checks/package.mjs
            node --test checks/*.test.mjs
            tar -czf "$DANUBE_ARTIFACT" dist
        else
            tar -xzf ../web.tar.gz
            node checks/browser.mjs | tee "$DANUBE_ARTIFACT"
        fi ;;
    package)
        test -s native.log && test -s browser.log || exit 1
        tar -xzf web.tar.gz -C web
        ln -s /usr/web/node_modules web/node_modules
        cd backend
        for name in danube danube-controller danube-report danube-evaluate; do
            gzip -dc "../$name.gz" > "$name"
            chmod 755 "$name"
        done
        cp ci/README.md README.md
        make snapshot-bundle OUT=/tmp/kit WITH_WORKSPACE=1 WITH_INSPECTION=1
        tar -czf "$DANUBE_ARTIFACT" -C /tmp/kit . ;;
    verify)
        mkdir -m 700 kit
        tar -xzf candidate.tar.gz -C kit
        (cd kit && sha256sum --strict --quiet -c SHA256SUMS)
        node backend/ci/smoke.mjs
        cp candidate.tar.gz "$DANUBE_ARTIFACT" ;;
    *) exit 2 ;;
esac
