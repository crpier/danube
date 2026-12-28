# Blood 0.0.23: incremental builds across disposable jobs

**Keep exact job reuse. Do not import compiler state into self-CI.** A private
copy of Blood's object cache saved compilation work after a small edit, but
not the main check. The useful controller cache exceeded the artifact budget,
and a previous build's native objects would be new executable inputs, not
just a performance hint.

## Offline experiment

With the backend sources from `f6d91410` and this projection helper,
build an unedited donor, then build each variant below from a
fresh copy of the same edited sources. Use the binary task trees in
`pipelines/danube.blood`, project the workspace and lock with
`backend/ci/project.mjs` in the disposable copy, and use the libLLVM settings
and `k2-std` link from `backend/ci/run.sh`. Run serially from the projected
backend with `blood build --dev -o /tmp/binary PACKAGE.main --self-profile`.

The local probe used Linux x86-64, LLVM 23.1 and separate network-isolated
Bubblewrap runs with fixed guest paths, read-only host tools, pinned Blood
and offline packages, and private HOME, workspace and temporary files. This
was not a worker image benchmark. Before each seeded build, copy only the
listed donor entries under `$HOME/.cache/blood` into the new private cache;
never copy `plan.key`, link writable state or run the binaries. Compare each
output with the edited cold binary using `cmp`, not the donor. Times are
single Blood profile samples excluding staging and transfer; compare hit
counts rather than treating wall differences as guaranteed savings.

For `controller`, change `Required database settings unavailable` to
`Database settings unavailable` in `controller/main.blood` only.

| Seed | Wall (s) | Check (s) | Emit hits / misses | Objects compiled |
| --- | ---: | ---: | ---: | ---: |
| None | 22.49 | 11.31 | 0 / 294 | 294 |
| `objs` including `object_receipt` | 15.47 | 10.13 | 293 / 1 | 1 |
| `objs`, `toolchain`, `v1` | 17.79 | 9.97 | 293 / 1 | 1 |
| `objs/*.o` only | 18.69 | 11.02 | 0 / 294 | 1 |

Bare objects hit later (293 libLLVM hits), after regenerating IR. All four
checks missed and all edited outputs were byte-identical to each other,
different from the donor. For `report`, changing `return 3` to `return 4` in
`report/main.blood` gave 668 ms cold, 622 ms with `objs` (61/1 emit), 642 ms
with `toolchain` alone (0/62), and 629 ms with all three directories (61/1).
Those outputs also matched the edited cold build.

## Why not ship the seed?

1. Controller `objs` occupied 345 MiB, including 290 MiB of receipts. A tar
   stream through `gzip -1` was 81,719,496 bytes. Even just the `.o` files
   (20,248,235 compressed bytes) plus the separate donor binary (14,035,015
   compressed bytes) exceeded 32 MiB together. The [workspace limits](README.md)
   still apply. The existing binary product is not a cache transport.
2. A successful direct attempt authenticates its declared product, not an
   undeclared directory or its applicability to changed source. An object
   filename or compiler receipt is not Danube authorization. The private
   experiment establishes neither adversarial safety nor general equivalence.
3. Revisit only with a bounded, independently verifiable compiler export and
   an explicitly approved input edge. Bind producer, source closure, runtime,
   target and flags, verify custody and bytes, and record the actual input in
   replay and provenance. Measure transfer and verification as well as build
   time. Require independent cold comparisons; never turn a seeded execution
   into a direct cold baseline or silently substitute a different input.
