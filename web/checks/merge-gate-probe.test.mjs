// Disposable PR only. This intentional failure must never land on main.
import test from "node:test"
import assert from "node:assert/strict"

test("Danube merge gate rejects a failed check", () => {
  assert.fail("Intentional red head for GitHub merge-gate qualification")
})
