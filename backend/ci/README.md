# Danube Linux development bundle

Verify `sha256sum --strict -c SHA256SUMS` from this directory. This is a
CI candidate, not an authorized deployment. It includes the CLI, controller,
evaluator, reporter, compiler sources, local viewer, signed workspace,
inspection client, units and ingress templates. It does not include credentials,
installation state, worker images or the external compiler/linker toolchain.
For host prerequisites, enrollment and upgrade instructions, use the backend
README at the source revision of the producing run. Do not bootstrap an
existing installation. This build targets Linux x86-64.
