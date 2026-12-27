import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

function pin(file) {
  const found = [...readFileSync(file, "utf8").matchAll(/^\s*toolchain: "(\d+\.\d+\.\d+)"$/gm)]
  assert.equal(found.length, 1, file)
  return found[0][1]
}

export function helperWorkspace(root, dir) {
  const version = pin(join(root, "compiler/shared.template"))
  writeFileSync(
    join(dir, "workspace.blood"),
    `Workspace {\n    members: ["flow", "sdk", "helpers"]\n    toolchain: "${version}"\n}\n`,
  )
}

// Verify the actual installed compiler outside any workspace. Otherwise
// Blood may select a different local toolchain from the developer's home.
function compilerVersion(bundle, env) {
  const version = pin(join(bundle, "compiler/workspace.template"))
  assert.equal(pin(join(bundle, "compiler/shared.template")), version)
  const compiler = execFileSync(join(env.DANUBE_BLOOD_DIR, "blood"), ["--version"], {
    cwd: env.HOME,
    env: { ...env, BLOOD_TOOLCHAIN: "local", BLOOD_TOOLCHAIN_AUTO: "0" },
    encoding: "utf8",
  })
  assert.equal(compiler.split(" ")[1], version, `Expected Blood ${version} for ${bundle}`)
  return version
}

// Earlier installations may require a different compiler to produce their
// original snapshots. Never replace the packaged templates to make them fit.
export function previousCompiler(bundle, env) {
  const dir = process.env.DANUBE_PREVIOUS_BLOOD_DIR ?? env.DANUBE_BLOOD_DIR
  assert.ok(dir?.startsWith("/"), "Expected absolute DANUBE_PREVIOUS_BLOOD_DIR")
  compilerVersion(bundle, { ...env, DANUBE_BLOOD_DIR: dir })
  return dir
}

export function checkToolchain(root, bundle, env) {
  const version = compilerVersion(bundle, env)
  assert.equal(version, pin(join(root, "workspace.blood")))
  const lock = readFileSync(join(bundle, "package.lock"), "utf8")
  assert.equal(lock, readFileSync(join(root, "package.lock"), "utf8"))
  const commits = new Set()
  let count = 0
  for (const entry of lock.split("LockedDep {").slice(1)) {
    if (!entry.includes('url: "https://github.com/anomalyco/blood.git"')) continue
    const ref = entry.match(/ref: "([^"]+)"/)?.[1]
    if (ref) {
      assert.equal(ref, `refs/tags/v${version}`)
      count++
    }
    commits.add(entry.match(/commit: "([a-f0-9]{40})"/)[1])
  }
  assert.ok(count > 0)
  assert.equal(commits.size, 1)
  return { version, commit: [...commits][0] }
}
