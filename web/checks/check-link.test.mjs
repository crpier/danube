import { test } from "node:test"
import assert from "node:assert/strict"
import { linkedCheck, matchesLink } from "../src/validation-values.ts"

test("GitHub links select only an exact already-authorized result", () => {
  const subject = {
    registration: "pr-42-" + "a".repeat(64),
    activation: "b".repeat(64),
    commit: "c".repeat(40),
  }
  const hash = `#check/${subject.registration}/${subject.activation}/${subject.commit}`
  const link = linkedCheck(hash)
  assert.deepEqual(link, subject)
  assert.ok(matchesLink(link, subject))
  for (const key of Object.keys(subject)) assert.ok(!matchesLink(link, { ...subject, [key]: "wrong" }))
  for (const bad of [
    hash + "?retry=true",
    hash + "/logs",
    hash + "\n",
    hash.slice(0, -1),
    hash.replace("pr-42", "../admin"),
    hash.replace(subject.commit, "0".repeat(40)),
    "#viewer=" + subject.activation,
  ]) {
    assert.equal(linkedCheck(bad), undefined)
  }
})
