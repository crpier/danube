// Exercise the fixed projection on disposable copies of the real manifests.
// This neither invokes a compiler nor edits the checkout's workspace or lock.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const backend = resolve(import.meta.dirname, "..")
const lock = readFileSync(join(backend, "package.lock"), "utf8")
const shared = ["flow", "sdk", "snapshots", "planning", "signatures", "githubapp", "gittransport", "statefiles"]
const web = ["http", "html", "schedule", "tar", "tls", "tls.io"]
const cases = [
  ["local", shared, web],
  ["controller", shared, [...web, "sql", "sql.sqlite", "bsqlite"]],
  ["report", ["flow"], ["xml"]],
  ["evaluator", ["sdk", "flow"], []],
]
function exercise(target, inputs, external, error, contents = lock) {
  const dir = mkdtempSync(join(tmpdir(), "danube-project-"))
  const read = path => readFileSync(join(dir, path), "utf8")
  try {
    const paths = [target, ...inputs]
    for (const path of paths) {
      mkdirSync(join(dir, path))
      copyFileSync(join(backend, path, "package.blood"), join(dir, path, "package.blood"))
    }
    copyFileSync(join(backend, "workspace.blood"), join(dir, "workspace.blood"))
    writeFileSync(join(dir, "package.lock"), contents)
    const before = read("workspace.blood")
    const result = spawnSync(process.execPath, [join(backend, "ci/project.mjs"), target], {
      cwd: dir, encoding: "utf8", env: { DANUBE_ARTIFACT: "test", DANUBE_REPORT: "test" },
    })
    if (error) {
      assert.equal(result.status, 1)
      assert.match(result.stderr, error)
      assert.equal(read("workspace.blood"), before)
      assert.equal(read("package.lock"), contents)
      return
    }
    assert.equal(result.status, 0, result.stderr)
    const after = read("workspace.blood")
    assert.deepEqual(JSON.parse(after.match(/members: (\[.*\])/)[1]).sort(), paths.sort())
    const grants = text => text.split("\n").filter(line => line.includes("Grant {"))
    assert.deepEqual(grants(after), grants(before).filter(line => external.includes(line.split('"')[1])))
    const records = [...lock.matchAll(/^    LockedDep \{\n      name: "([\w.]+)"\n[\s\S]*?^    \}\n/gm)]
    for (const [record, name] of records) assert.equal(read("package.lock").includes(record), external.includes(name))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
for (const args of cases) exercise(...args)
exercise("local", shared.filter(path => path !== "sdk"), [], /Missing project input: ci/)
exercise("report", ["flow", "sdk"], [], /Unneeded project input: ci/)
exercise("report", ["flow"], [], /Unexpected lock format/, lock + "unexpected")
console.log("Verified four binary input closures, lock records, grants and drift rejection")
