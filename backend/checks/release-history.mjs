import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pinHistory } from "./history-pin.mjs"

const hash = (text) => createHash("sha256").update(text).digest("hex")

export function visibilityChecksum(history) {
  let sum = hash(`danube-visibility-v1:${history.binding}:${JSON.stringify(history.names)}`)
  for (const sample of history.samples)
    sum = hash(`danube-visibility-sample-v1:${sum}:${JSON.stringify(sample)}`)
  return sum
}

// Independently reconstruct every handoff and observation digest. Keep
// the trusted records in the fixture's parent, outside controller state.
export function releaseHistory(home, env) {
  const cwd = env.DANUBE_STATE
  const offline = (...args) =>
    execFileSync(join(env.DANUBE_BACKEND, "danube-controller"), args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: "pipe",
    })
  let latest
  function capture(name) {
    latest = pinHistory(home, `release-${name}`, offline, latest?.args)
    const records = latest.data.releases
    for (const pin of records.publications) {
      const current = JSON.parse(readFileSync(join(cwd, "publications", pin.revision)))
      assert.equal(pin.verified, current.verified_once)
      const immutable = JSON.stringify({ ...current, verified_once: false })
      let sum = hash(`danube-publication-v1:${immutable}`)
      if (pin.visibility) {
        const { history, checksum } = JSON.parse(
          readFileSync(join(cwd, "publications", `visibility-${pin.revision}`)),
        )
        assert.equal(history.binding, sum)
        assert.equal(visibilityChecksum(history), checksum)
        assert.deepEqual(pin.visibility, { samples: history.samples.length, checksum })
      }
      if (pin.samples) {
        const { history } = JSON.parse(readFileSync(join(cwd, "tag-observations", pin.revision)))
        assert.equal(history.samples.length, pin.samples)
        for (const sample of history.samples)
          sum = hash(`danube-tag-sample-v1:${sum}:${JSON.stringify(sample)}`)
      }
      assert.equal(sum, pin.checksum)
      if (pin.rollout) {
        const { rollout } = JSON.parse(readFileSync(join(cwd, "rollouts", pin.revision)))
        assert.equal(pin.rollout, hash(`danube-rollout-v1:${JSON.stringify(rollout.decision)}`))
        assert.equal(
          pin.receipt,
          rollout.receipt
            ? hash(`danube-serving-v1:${pin.rollout}:${JSON.stringify(rollout.receipt)}`)
            : undefined,
        )
      }
    }
    return latest
  }
  function rewrite(file, change, reason) {
    const original = readFileSync(file)
    try {
      if (change) {
        const data = JSON.parse(original)
        change(data)
        writeFileSync(file, JSON.stringify(data))
      } else rmSync(file)
      offline("audit")
      assert.throws(() => offline("audit", "--history", ...latest.args), reason)
    } finally {
      writeFileSync(file, original)
    }
  }
  // Capture an independently valid alternate state. Returning to the
  // original history must respect the decisions seen on that branch.
  function branch(name) {
    const prior = pinHistory(home, `branch-${name}`, offline)
    return () => offline("audit", "--history", ...prior.args)
  }
  return { capture, rewrite, branch }
}
