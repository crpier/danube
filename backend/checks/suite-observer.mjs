import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { newPublicKey } from "./login-keys.mjs"

const digest = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex")

// Simulated QA owner. A change to the deployment permanently breaks
// continuity for this session, even if the original bytes are restored.
export function suiteObserver(home, cli) {
  const key = join(home, "target-observer")
  const observer = newPublicKey(key)
  const other = join(home, "other-observer")
  const otherKey = newPublicKey(other)
  let assigned, generation, continuous
  const replace = (next) => {
    generation = next
    continuous = false
  }
  const signature = (packet, signingKey = key, domain = "danube-suite-target-v1") => {
    const signed = execFileSync(
      "/usr/bin/ssh-keygen",
      ["-q", "-Y", "sign", "-n", domain, "-f", signingKey],
      {
        input: packet,
      },
    )
    const path = join(home, digest(signed) + ".sig")
    writeFileSync(path, signed)
    return path
  }
  function sign(record, action, originalFailure) {
    const { suite, session } = record
    assert.equal(suite.observer, observer)
    assert.equal(digest(suite), session)
    const packet = cli(["suite", "request", suite.target, session, action]).stdout
    const expected = action === "retry" ? { action, suite } : { action, session, suite }
    if (action === "claim") {
      assert.equal(assigned, undefined)
      assigned = session
      generation = suite.generation
      continuous = true
    } else if (action === "retry") {
      assert.equal(assigned, session)
      assert.equal(generation, suite.generation)
      assert.ok(continuous, "target changed during suite")
      assert.ok(record.pending && suite.retry)
      const { history, ordinal } = JSON.parse(cli(["suite", "tests", suite.target]).stdout).items[
        record.results.length
      ]
      const { job, recipe, current } = JSON.parse(cli(["tests", record.run, "accept"]).stdout)
      assert.deepEqual(history, current)
      assert.equal(history.attempts.length, 1)
      const [first] = history.attempts
      assert.equal(first.passed, false)
      assert.equal(first.coverage, "complete")
      const { window } = JSON.parse(cli(["diagnose", record.run, job]).stdout)
      assert.equal(window.attempt, first.attempt)
      assert.equal(originalFailure.choice, null)
      assert.equal(originalFailure.attempt, first.attempt)
      assert.equal(originalFailure.decision, window.decision)
      assert.equal(originalFailure.deadline, window.deadline)
      assert.equal(originalFailure.report.code, 0)
      assert.deepEqual(originalFailure.report.tests.cases, first.cases)
      assert.deepEqual(
        first.cases.map(({ name, result }) => [name, result]),
        [
          ["prefix", "failed"],
          [`shard-${ordinal}`, "passed"],
        ],
      )
      Object.assign(expected, {
        shard: { session, ordinal, count: suite.count, target: suite.target, generation },
        run: record.run,
        source: history.source,
        job,
        recipe,
        attempt: first.attempt,
        decision: window.decision,
        deadline: window.deadline,
        failure: digest(originalFailure),
      })
    } else {
      const { claim = "", results, run = "" } = record
      expected.completion = digest({ claim, results, run })
      if (action === "confirm") {
        assert.equal(assigned, session)
        assert.equal(generation, suite.generation)
        assert.ok(continuous, "target changed during suite")
        assert.equal(results.length, suite.count)
      } else {
        assert.equal(action, "discard")
        assert.ok(!assigned || assigned === session)
      }
      assigned = undefined
    }
    assert.equal(packet, JSON.stringify(expected) + "\n")
    return ["suite", "attest", suite.target, session, action, signature(packet)]
  }
  return { flags: ["--observer-key", `${key}.pub`], observer, otherKey, other, sign, signature, replace }
}
