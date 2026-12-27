import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

// Keep observations outside state. An earlier, still authentic QA pass
// must not conceal a later withdrawal or a replacement session.
export function suiteHistory({ home, state, server, env, run }) {
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")
  const pointer = join(state, "suites/qa")
  const keep = (file, raw) => {
    const path = join(home, file)
    writeFileSync(path, raw, { mode: 0o600 })
    return [path, hash(raw)]
  }
  const observe = (prior = []) => run(["audit", "--history", ...prior], 0, true).stdout
  const save = (name, revision, prior) => {
    const raw = observe(prior)
    assert.deepEqual(JSON.parse(raw).releases.suites, [revision])
    return keep(name, raw)
  }
  const restore = (name, archive, args, code) => {
    const cwd = join(home, name)
    mkdirSync(cwd, { mode: 0o700 })
    const child = spawnSync(server, ["restore", archive, ...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 120000,
    })
    assert.equal(child.status, code, child.stderr)
    assert.equal(existsSync(join(cwd, ".restoring")), code !== 0)
    return { cwd, error: child.stderr }
  }
  const lost = (prior) => {
    run(["audit"], 0, true)
    assert.match(run(["audit", "--history", ...prior], 1, true).stderr, /History divergence: acceptance/)
  }
  function invalidate(passed) {
    const first = save("passed.json", passed.revision)
    const archive = join(home, "passed-backup")
    const raw = run(["backup", archive, "--history", ...first], 0, true).stdout
    const receipt = JSON.parse(raw)
    const retired = JSON.parse(run(["suite", "invalidate", "qa", passed.record.session]).stdout)
    const second = save("invalidated.json", retired.revision, first)
    writeFileSync(pointer, passed.revision)
    lost(second)
    writeFileSync(pointer, retired.revision)
    const rollback = restore("rollback", archive, [receipt.manifest, "--history", ...second], 1)
    assert.match(rollback.error, /History divergence: acceptance/)
    const recovered = restore("verified", archive, ["--receipt", ...keep("passed-receipt.json", raw)], 0)
    assert.equal(readFileSync(join(recovered.cwd, "suites/qa"), "utf8"), retired.revision)
    const old = JSON.parse(receipt.record)
    delete old.releases.suites
    receipt.record = JSON.stringify(old) + "\n"
    receipt.history = hash(receipt.record)
    restore("legacy", archive, ["--receipt", ...keep("legacy.json", JSON.stringify(receipt) + "\n")], 0)
    return { retired, second }
  }
  function replacement(prior, latest, earlier) {
    const pin = save("replaced.json", latest, prior)
    writeFileSync(pointer, earlier)
    lost(pin)
    rmSync(pointer)
    lost(pin)
    writeFileSync(pointer, latest)
    assert.equal(observe(pin), readFileSync(pin[0], "utf8"))
    return pin
  }
  // Fill the predecessor chain with terminal sessions that never admitted
  // a shard. Only the last opening exercises the real capacity boundary.
  function capacity(template, open) {
    const target = "limited"
    const head = join(state, "suites", target)
    const files = []
    let previous
    const options = (revision) => {
      const args = open(revision, "last", 1)
      args[2] = target
      return args
    }
    try {
      for (let i = 1; i < 1024; i++) {
        const suite = {
          target,
          generation: "initial",
          candidate: template.candidate,
          template: template.template,
          count: 1,
          opened: template.opened,
          expires: template.expires,
          nonce: `sample-${i}`,
          previous,
        }
        const session = hash(JSON.stringify(suite))
        const raw = JSON.stringify({ suite, session, state: "invalidated", results: [], pending: false })
        previous = hash(raw)
        const file = join(state, "objects", previous)
        writeFileSync(file, raw, { flag: "wx" })
        files.push(file)
      }
      writeFileSync(head, previous, { flag: "wx" })
      const last = JSON.parse(run(options(previous)).stdout)
      const close = JSON.parse(run(["suite", "invalidate", target, last.record.session]).stdout)
      assert.match(run(options(close.revision), 2).stderr, /Suite history limit reached/)
      assert.equal(readFileSync(head, "utf8"), close.revision)
      run(["audit"], 0, true)
      files.push(join(state, "objects", last.revision), join(state, "objects", close.revision))
    } finally {
      rmSync(head, { force: true })
      for (const file of files) rmSync(file)
    }
  }
  return { invalidate, replacement, capacity }
}
