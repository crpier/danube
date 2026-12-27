// These isolated current-build fixtures have no sign-ins. Model the
// additive dev-17 migration in place, then continue with the same sender.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export function upgradeEffects(controller, cwd, expected, damage, repair) {
  const file = join(cwd, "danube.db")
  const edit = (operation) => {
    const db = new DatabaseSync(file)
    try {
      return operation(db)
    } finally {
      db.close()
    }
  }
  const receipts = () =>
    edit((db) => ({
      checks: db.prepare("SELECT * FROM github_checks ORDER BY rowid").all(),
      notices: db.prepare("SELECT * FROM notices ORDER BY seq").all(),
      route: db.prepare("SELECT * FROM notice_route").get(),
    }))
  const run = (args, code) => {
    const result = spawnSync(controller, ["upgrade", ...args], {
      cwd,
      env: { HOME: cwd, PATH: "/usr/bin" },
      encoding: "utf8",
      timeout: 10000,
    })
    if (result.error) throw result.error
    assert.equal(result.status, code, result.stderr)
    return code === 0 ? result.stdout : result.stderr
  }
  edit((db) => {
    assert.equal(db.prepare("SELECT count(*) n FROM check_logins").get().n, 0)
    db.exec("DROP TABLE access_head; DROP TABLE custody_heads")
    db.exec(
      "DROP TABLE session_end_head; DROP TABLE session_ends; DROP TABLE login_head; DROP TABLE check_logins; UPDATE installation SET format='danube-dev-17'",
    )
  })
  const original = receipts()
  const preview = JSON.parse(run(["--plan"], 0))
  assert.deepEqual(preview.notifications, expected.notifications)
  assert.deepEqual(preview.github_checks, expected.github_checks)
  assert.deepEqual(preview.registry, expected.registry)
  assert.deepEqual(preview.products, expected.products)
  assert.deepEqual(receipts(), original)
  edit(damage)
  for (const flags of [["--plan"], []]) {
    const refusal = run(flags, 1)
    if (expected.refusal) assert.match(refusal, expected.refusal)
    edit((db) => {
      assert.equal(db.prepare("SELECT format FROM installation").get().format, "danube-dev-17")
      assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='login_head'").get().n, 0)
    })
  }
  edit(repair)
  run([], 0)
  assert.deepEqual(receipts(), original)
}
