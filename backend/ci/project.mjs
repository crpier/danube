// Run only inside a disposable binary job, before invoking Blood. The full
// workspace and lock are still captured inputs, and native checks both intact.
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"

assert.ok(process.env.DANUBE_ARTIFACT && process.env.DANUBE_REPORT, "Expected a disposable CI job")
const read = path => readFileSync(path, "utf8")
const target = process.argv[2]
assert.ok(["controller", "local", "report", "evaluator"].includes(target))
const workspace = read("workspace.blood")
const members = JSON.parse(workspace.match(/members: (\[[^\n]+\])/)[1])
const lock = read("package.lock")
const records = [...lock.matchAll(/^    LockedDep \{\n      name: "([\w.]+)"\n[\s\S]*?^    \}\n/gm)]
const render = entries => `Lock {\n  deps: [\n${entries.map(m => m[0]).join("")}  ]\n}\n`
assert.equal(lock, render(records), "Unexpected lock format")
const locked = new Map(records.map(([record, name]) => [name, record]))
assert.equal(locked.size, records.length)

// Only the trees in the reviewed task are present. Follow local Dep edges
// and keep locked external dependencies transitively, in their original order.
const local = new Map()
for (const path of members) {
  assert.match(path, /^[a-z]+(?:\/[a-z]+)*$/)
  const file = `${path}/package.blood`
  if (!existsSync(file)) continue
  const text = read(file)
  const name = text.match(/^Package\s*\{\s*name:\s*"(\w+)"/)[1]
  assert.ok(!local.has(name) && !locked.has(name))
  local.set(name, { path, text })
}
const used = new Set([target])
for (const name of used) {
  if (locked.has(name)) {
    const deps = locked.get(name).match(/^      deps: (\[.*\])$/m)
    if (deps) for (const dep of JSON.parse(deps[1])) used.add(dep)
  } else {
    assert.ok(local.has(name), `Missing project input: ${name}`)
    const { text } = local.get(name)
    for (const [, dep] of text.matchAll(/\bDep\s*\{\s*name:\s*"([\w.]+)"/g)) used.add(dep)
  }
}
for (const name of local.keys()) assert.ok(used.has(name), `Unneeded project input: ${name}`)
const selected = [...local.values()].map(item => item.path)
const projected = workspace.replace(/members: \[.*\]/, `members: ${JSON.stringify(selected)}`)
  .replace(/^        Grant \{ via: \["([\w.]+)".*\n/gm, (line, root) => used.has(root) ? line : "")
writeFileSync("workspace.blood", projected)
writeFileSync("package.lock", render(records.filter(([, name]) => used.has(name))))
