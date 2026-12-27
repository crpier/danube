# Stage the already built development binaries and the local viewer.
# Use an explicit inventory: never copy a state directory or a checkout.
.PHONY: bundle snapshot-bundle native guest-bundle
.DEFAULT_GOAL := bundle
export OUT
viewer := ../web/dist/local
inspection := ../web/dist/inspection
fonts := ../web/node_modules/@fontsource-variable
assets := index.css index.js inter-latin-wght-normal.woff2 jetbrains-mono-latin-wght-normal.woff2

native:
	bash native/build.sh

guest-bundle:
	"$${BLOOD:-blood}" build vmprobe.main -o ./danube-vm-probe
	"$${BLOOD:-blood}" build guestdb.main -o ./danube-guest-db
	bash native/guest.sh

bundle snapshot-bundle:
	@case "$${WITH_WORKSPACE:-0}" in 0|1) ;; *) echo 'Expected WITH_WORKSPACE=0 or 1' >&2; exit 2 ;; esac
	@test -n "$$OUT" && test "$${OUT#/}" != "$$OUT" || { echo 'Set OUT to a new absolute directory' >&2; exit 2; }
	@case "$${WITH_TOOLS:-0}" in 0|1) ;; *) echo 'Expected WITH_TOOLS=0 or 1' >&2; exit 2 ;; esac
	@case "$${WITH_INSPECTION:-0}" in 0|1|activity) ;; *) echo 'Expected WITH_INSPECTION=0, 1 or activity' >&2; exit 2 ;; esac
	@case "$${WITH_WORKER:-0}" in 0|1|python|blood-locked|blood-static|workspace) ;; *) echo 'Expected WITH_WORKER=0, 1, python, blood-locked, blood-static or workspace' >&2; exit 2 ;; esac
	@case "$${WITH_GUEST:-0}" in \
		0) ;; \
		1) test -x danube-vm-probe && test -f danube-vm-probe && test ! -L danube-vm-probe || \
			{ echo 'Build the trusted VM probe first' >&2; exit 2; } ;; \
		*) echo 'Expected WITH_GUEST=0 or 1' >&2; exit 2 ;; \
	esac
ifeq ($(filter snapshot-bundle,$(MAKECMDGOALS)),snapshot-bundle)
	@test "$@" = snapshot-bundle && test ! -e ../.git
else
	@missing=$$(git ls-files --others -- 'sdk/*.blood' 'flow/*.blood' 'compiler/*.blood' 'compiler/*.template') || exit 2; \
		test -z "$$missing" || { printf 'Untracked compiler inputs; review before packaging:\n%s\n' "$$missing" >&2; exit 2; }
endif
	mkdir -m 0700 -- "$$OUT"
	if test "$${WITH_TOOLS:-0}" = 1; then bash native/pipeline-tools.sh; fi
	if test "$${WITH_WORKER:-0}" != 0; then bash native/worker-kit.sh; fi
	install -m 0755 -t "$$OUT" danube danube-controller danube-report danube-evaluate
	install -m 0755 -t "$$OUT" ci/pull-cycle
	if test "$${WITH_GUEST:-0}" = 1; then install -m 0755 -t "$$OUT" danube-vm-probe; fi
	install -m 0644 -t "$$OUT" package.lock README.md
	install -Dm0644 checks/repository/version "$$OUT/example/version"
	install -Dm0644 checks/repository/danube/pipelines/check.blood "$$OUT/example/danube/pipelines/check.blood"
	if test "$${WITH_WORKER:-0}" = blood-static; then \
		cd checks/stock && for file in app/package.blood app/main.blood danube/pipelines/check.blood; do \
			install -Dm0644 "$$file" "$$OUT/stock/$$file" || exit 2; \
		done; \
	fi
	if test "$${WITH_WORKER:-0}" = python; then \
		cd checks/wheel && for file in name.txt pyproject.toml src/river/__init__.py src/river/py.typed \
			tests/greeting.py tests/fixture.txt danube/pipelines/verify.blood danube/pipelines/offline.blood; do \
			install -Dm0644 "$$file" "$$OUT/wheel/$$file" || exit 2; \
		done; \
	fi
	mkdir -- "$$OUT/web" "$$OUT/web/assets" "$$OUT/units" "$$OUT/licenses" "$$OUT/ingress"
	if test "$${WITH_WORKSPACE:-0}" = 1; then \
		(cd ../web && node --input-type=module -e 'import {verify} from "./checks/package.mjs"; await verify()') && \
		mkdir -p "$$OUT/workspace/assets" && \
		install -m 0644 -t "$$OUT/workspace" ../web/dist/controller/index.html ../web/dist/controller/danube.svg && \
		install -m 0644 -t "$$OUT/workspace/assets" ../web/dist/controller/assets/* && \
		install -m 0644 -t "$$OUT/ingress" ingress/workspace.sh ingress/workspace.nginx.conf && \
		install -m 0644 -t "$$OUT/units" units/danube-workspace.service units/workspace.conf || exit 2; \
	fi
	install -m 0644 -t "$$OUT/ingress" ingress/checks.nginx.conf ingress/github.nginx.conf
	install -m 0644 -t "$$OUT/units" units/danube-controller.service units/danube-supervisor.service units/danube-notify.service \
		units/danube-notify@.service units/danube-git@.service units/danube-track@.service units/danube-schedule@.service \
		units/danube-import@.service units/danube-adopt@.service units/danube-team-adopt@.service units/danube-product@.service \
		units/danube-follow@.service units/danube-delegate@.service units/danube-github@.service units/danube-github-check@.service units/danube-pulls@.service
	install -m 0644 -t "$$OUT/web" $(viewer)/index.html $(viewer)/danube.svg
	install -m 0644 -t "$$OUT/web/assets" $(addprefix $(viewer)/assets/,$(assets) im-fell-dw-pica-latin-400-italic.woff2)
	install -m 0644 -t "$$OUT/licenses" ../web/src/fonts/IM-Fell-DW-Pica-LICENSE.txt
	if test "$${WITH_INSPECTION:-0}" != 0; then \
		mkdir -- "$$OUT/inspection" "$$OUT/inspection/assets" && \
		install -m 0644 -t "$$OUT/ingress" ingress/inspection.nginx.conf && \
		install -m 0644 -t "$$OUT/inspection" $(inspection)/index.html $(inspection)/danube.svg && \
		install -m 0644 -t "$$OUT/inspection/assets" $(addprefix $(inspection)/assets/,$(assets)); \
	fi
	if test "$${WITH_INSPECTION:-0}" = activity; then \
		sed -i 's|<head>|<head><meta name="danube-activity" content="enabled">|' "$$OUT/inspection/index.html" && \
		sed -i 's/job-events)/job-events|activity-events)/' "$$OUT/ingress/inspection.nginx.conf" && \
		grep -q 'name="danube-activity"' "$$OUT/inspection/index.html" && \
		grep -q 'job-events|activity-events)' "$$OUT/ingress/inspection.nginx.conf"; \
	fi
	install -m 0644 $(fonts)/inter/LICENSE "$$OUT/licenses/inter"
	install -m 0644 $(fonts)/jetbrains-mono/LICENSE "$$OUT/licenses/jetbrains-mono"
	if test "$@" = snapshot-bundle; then \
		find sdk flow compiler -type f -print0 | LC_ALL=C sort -z > "$$OUT/.sources" && \
		test "$$(sha256sum < "$$OUT/.sources")" = 'fffb6fc49389ddea4b34cc310ef59c6ca96121e9773cb63a6f61b89c6dc30541  -' || exit 2; \
	else git ls-files --error-unmatch -z -- sdk flow compiler > "$$OUT/.sources"; fi
	xargs -0 -a "$$OUT/.sources" cp --parents -t "$$OUT" --
	rm -- "$$OUT/.sources"
	cd "$$OUT" && find . -type f ! -name SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS
	cd "$$OUT" && sha256sum --strict --quiet -c SHA256SUMS
