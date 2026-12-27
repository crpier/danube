import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Compute the expected file-set receipt independently of the worker.
export function wheelInput(files) {
  const helper = Buffer.from('raise RuntimeError("helper must not run")\n')
  const members = ["__init__.py", "empty.py", "helper.py"]
  const extras = [Buffer.alloc(0), helper]
  return {
    flag: files ? "--wheel-files" : "--wheel",
    grant: files ? "guest-wheel-files.json" : "guest-wheel.json",
    service: files ? "wheel_files" : "wheel",
    members: files ? members : undefined,
    task: files
      ? `ci.wheel_package("build","Package modules",ci.imported_files("probe",${JSON.stringify(members)}))`
      : 'ci.wheel_build("build","Package module",ci.imported("probe"))',
    capture(id, inputs, command) {
      const declaration = files ? `artifact_files:${JSON.stringify(members)},` : ""
      const output = files
        ? `${command} > "$DANUBE_ARTIFACT/__init__.py"
           : > "$DANUBE_ARTIFACT/empty.py"
           printf '%s' '${helper}' > "$DANUBE_ARTIFACT/helper.py"`
        : `${command} > "$DANUBE_ARTIFACT"`
      return `ci.Task { id:"${id}",label:"Capture",files:${JSON.stringify(inputs)},artifact:"module",
          ${declaration} script:r#"${output}"# }`
    },
    bytes(module) {
      if (!files) return Buffer.from(module)
      const parts = [Buffer.from("danube-files-v1\n")]
      for (const [i, data] of [Buffer.from(module), ...extras].entries()) {
        const digest = createHash("sha256").update(data).digest("hex")
        parts.push(Buffer.from(`${members[i]}:${data.length}:${digest}\n`), data)
      }
      return Buffer.concat(parts)
    },
    stage(project) {
      if (files) extras.forEach((data, i) => writeFileSync(join(project, "src/app", members[i + 1]), data))
    },
  }
}

export function installWheel({ home, state, worker, env, guest, source, files = false }) {
  const bundle = join(home, "wheel-profile")
  const run = (bin, args, input) =>
    execFileSync(bin, args, { cwd: home, env, encoding: "utf8", stdio: "pipe", input, timeout: 60000 })
  if (source) {
    mkdirSync(bundle, { mode: 0o700 })
    for (const part of ["kernel", "initrd"]) copyFileSync(join(source, part), join(bundle, part))
  } else {
    execFileSync("/usr/bin/bash", [join(env.DANUBE_BACKEND, "native/guest.sh")], {
      cwd: home,
      env: {
        ...env,
        DANUBE_NATIVE_DIR: process.env.DANUBE_NATIVE_DIR,
        [files ? "GUEST_WHEEL_FILES" : "GUEST_WHEEL"]: join(import.meta.dirname, "guest-wheel.toml"),
        OUT: bundle,
      },
    })
  }
  const at = (delta) =>
    new Date(Math.floor(Date.now() / 1000 + delta) * 1000).toISOString().replace(".000Z", "Z")
  const key = (name) => run("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", name])
  key("publisher")
  guest("init", worker, join(home, "publisher.pub"))
  key(join(worker, "observer"))
  copyFileSync(join(worker, "observer.pub"), join(state, "guest-observer.pub"))
  copyFileSync(join(home, "publisher.pub"), join(state, "guest-publisher.pub"))
  const sign = (...flags) => {
    const manifest = run(join(env.DANUBE_BACKEND, "danube"), [
      "guest",
      "manifest",
      bundle,
      "1",
      at(-60),
      at(3600),
      ...flags,
    ])
    const signature = run(
      "/usr/bin/ssh-keygen",
      ["-q", "-Y", "sign", "-n", "danube-guest-bundle-v1", "-f", "publisher"],
      manifest,
    )
    for (const file of [join(state, "guest-profile.json"), join(bundle, "manifest.json")]) {
      writeFileSync(file, manifest)
      writeFileSync(file + ".sig", signature)
    }
    return JSON.parse(manifest)
  }
  sign()
  assert.throws(() => guest("install", worker, "0", bundle), /qualification failed/)
  sign(files ? "--wheel" : "--wheel-files")
  assert.throws(() => guest("install", worker, "0", bundle), /qualification failed/)
  const profile = sign(wheelInput(files).flag)
  const uv = join(process.env.DANUBE_NATIVE_DIR, "python/usr/local/bin/uv")
  assert.equal(
    profile[wheelInput(files).service],
    createHash("sha256").update(readFileSync(uv)).digest("hex"),
  )
  guest("install", worker, "0", bundle)
  return profile
}
