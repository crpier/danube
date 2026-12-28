#!/bin/sh
# One invocation per task. The shell's exit status and the mandatory report
# must agree; an interrupted invocation cannot supply a passing case.
set -eu
set -o pipefail
job=$1
# Stream the canonical tar straight to the compressor. Do not retain mtimes,
# extraction order or local uid/gid in reusable build products.
archive() {
    tar --format=gnu --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - "$@" | gzip -1c > "$DANUBE_ARTIFACT"
}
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
        # Use the same LLVM shipped with the pinned Clang without spawning
        # a compiler for each IR shard. Preserve the evaluator build path.
        if [ "$job" != danube-evaluate ]; then
            export BLOOD_LLVM_DLL=/usr/lib/libLLVM.so.23.1 BLOOD_LIBLLVM=/usr/lib/libLLVM.so.23.1
            test -r "$BLOOD_LLVM_DLL"
            export BLOOD_DEV_CC=libllvm BLOOD_TEST_CC=libllvm
        fi
        if [ "$job" = native ]; then
            blood check --all-errors
            blood lint
            blood test --engine native --dev | tee "$DANUBE_ARTIFACT"
        else
            node ci/project.mjs "$2"
            blood build --dev -o /tmp/binary "$2.main"
            gzip -1c < /tmp/binary > "$DANUBE_ARTIFACT"
        fi ;;
    frontend|browser)
        cd web
        cmp package.json /usr/web/package.json
        cp -R /usr/web/node_modules .
        if [ "$job" = frontend ]; then
            node node_modules/typescript/bin/tsc --noEmit
            # Each mode has a distinct output directory. Wait for every
            # process, including on failure, before verifying any output.
            pids=""
            for mode in production controller development-local inspection; do
                node node_modules/vite/bin/vite.js build --mode "$mode" &
                pids="$pids $!"
            done
            failed=0
            for pid in $pids; do wait "$pid" || failed=1; done
            test "$failed" = 0
            node checks/package.mjs
            node --test checks/*.test.mjs
            archive dist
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
        archive -C /tmp/kit . ;;
    verify)
        mkdir -m 700 kit
        tar -xzf candidate.tar.gz -C kit
        (cd kit && sha256sum --strict --quiet -c SHA256SUMS)
        node backend/ci/smoke.mjs
        cp candidate.tar.gz "$DANUBE_ARTIFACT" ;;
    *) exit 2 ;;
esac
