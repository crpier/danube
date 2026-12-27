import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, renameSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

// Reuse the two independently enrolled workers and the real HTTP writer.
export async function protect({
  root,
  home,
  state,
  env,
  generation,
  light,
  heavy,
  lib,
  app,
  across,
  select,
  grant,
  queue,
  start,
  stop,
  entryOf,
  json,
  cli,
  pool,
}) {
  const enroll = (worker, revision, weight) => {
    select(worker)
    const args = [
      ...grant(worker, revision, 7).with(-2, "large"),
      "--weight",
      String(weight),
      "--project",
      "store",
      "6",
    ]
    for (const n of ["0", "01", "86401"]) cli([...args, "--protect-after", n], 2)
    if (worker === heavy) {
      assert.match(cli(args, 2).stderr, /conflict/)
      assert.match(cli([...args, "--protect-after", "2"], 2).stderr, /conflict/)
    }
    json(...args, "--protect-after", "1")
  }
  json("workers", "withdraw", generation, "23", heavy.pin)
  enroll(light, 24, 2)
  enroll(heavy, 25, 4)
  assert.equal(pool("large").protect_after, 1)
  const large = queue(heavy, "Large")
  const replacement = queue(heavy, "Second large")
  const small = queue(light, "Small")
  const next = queue(light, "Second")
  const later = queue(light, "Third")
  let submit = await start()
  const claim = (item) => submit({ ...item, turn: entryOf(item).turn })
  const initial = { ...small, turn: entryOf(small).turn }
  assert.equal((await submit(initial)).status, 201)
  assert.equal((await claim(next)).status, 201)
  const first = entryOf(large).oldest
  assert.equal(entryOf(large).state, "pool_limit")
  const until = async (check) => {
    const limit = Date.now() + 15000
    do {
      if (check()) return
      await delay(50)
    } while (Date.now() < limit)
    assert.fail("Timed out waiting for the worker queue")
  }
  await until(() => entryOf(large).waiting)
  const wait = entryOf(large).waiting
  assert.deepEqual(wait.first, first)
  assert.equal(wait.units, 4)
  assert.equal(wait.run, large.run)
  assert.equal(entryOf(later).state, "capacity")
  const startDriver = () => {
    select(heavy)
    return spawn(join(root, "danube"), ["supervise"], { cwd: home, env, stdio: "ignore" })
  }
  const kill = async (driver) => {
    if (driver.exitCode !== null || driver.signalCode) return
    const closed = once(driver, "exit")
    driver.kill("SIGKILL")
    await closed
  }
  let driver = startDriver()
  try {
    const held = () => entryOf(large)?.protected_for?.run === large.run
    await until(held)
    assert.equal(entryOf(replacement).protected_for.run, large.run)
    const admin = (...args) => json("worker-admin", env.DANUBE_ENROLLMENT, ...args)
    const current = admin("status")
    admin("drain", current.id, String(current.revision))
    await until(() => !held())
    admin("enable", current.id, String(current.revision + 1))
    await until(held)
    driver.kill("SIGSTOP")
    assert.equal((await submit(initial)).status, 200)
    cli(["pause", heavy.name, heavy.activation])
    assert.equal(entryOf(large).protected_for, undefined)
    cli(["unpause", heavy.name, heavy.activation])
    assert.equal(entryOf(large).protected_for, undefined)
    driver.kill("SIGCONT")
    await until(held)
    const source = join(state, "objects", json("status", large.run).source)
    assert.ok(existsSync(source))
    renameSync(source, `${source}.away`)
    try {
      assert.equal(entryOf(large).state, "source_blocked")
      assert.equal(entryOf(large).protected_for, undefined)
    } finally {
      renameSync(`${source}.away`, source)
    }
    await until(held)
    await kill(driver)
    assert.equal(entryOf(large).protected_for, undefined)
    json("workers", "withdraw", generation, "26", heavy.pin)
    assert.equal(entryOf(large).state, "worker_blocked")
    assert.equal(entryOf(large).waiting, undefined)
    enroll(heavy, 27, 4)
    await stop()
    assert.deepEqual(entryOf(large).waiting, { ...wait, period: wait.period + 1, revision: 28 })
    submit = await start()
    driver = startDriver()
    await until(held)
    driver.kill("SIGSTOP")
    // A stopped process holds its kernel lock but cannot renew its offer.
    await until(() => !held())
    driver.kill("SIGCONT")
    await until(held)
    cli(["cancel", large.run])
    assert.ok(!held())
    await until(() => entryOf(replacement).protected_for?.run === replacement.run)
    driver.kill("SIGSTOP")
    select(light)
    cli(["cancel", small.run])
    cli(["workers", "reconcile", small.run])
    assert.equal(pool("large").remaining, 5)
    assert.equal(entryOf(replacement).state, "ready")
    assert.equal(entryOf(later).state, "pool_limit")
    assert.equal(entryOf(later).protected_for.run, replacement.run)
    assert.equal((await claim(later)).status, 409)
    assert.equal(json("status", later.run).revision, 1)
    driver.kill("SIGCONT")
    await until(() => json("status", replacement.run).conclusion === "succeeded")
    await until(() => !existsSync(join(state, "locks", `current-${heavy.pin}`)))
    assert.equal(entryOf(later).state, "ready")
    assert.equal((await claim(later)).status, 201)
    for (const item of [next, later]) {
      cli(["cancel", item.run])
      cli(["workers", "reconcile", item.run])
    }
    assert.equal(pool("large").reserved, 0)
    await kill(driver)

    // The competing pool does not opt in. Its own project and pool
    // budgets permit a start, but the shared fleet project needs the units.
    json("workers", "withdraw", generation, "28", light.pin)
    json("workers", "withdraw", generation, "29", heavy.pin)
    select(lib)
    json(...across(lib, 30, "tests", "2", "3"))
    select(app)
    json(...across(app, 31, "package", "3", "4"), "--protect-after", "1")
    const packageJob = queue(app, "Packaging")
    const testJob = queue(lib, "Unit tests")
    const otherJob = queue(lib, "More tests")
    assert.equal((await claim(testJob)).status, 201)
    assert.equal(entryOf(packageJob).pool_issue.scope, "fleet_project")
    driver = startDriver()
    await until(() => entryOf(packageJob).protected_for?.run === packageJob.run)
    driver.kill("SIGSTOP")
    select(lib)
    cli(["cancel", testJob.run])
    cli(["workers", "reconcile", testJob.run])
    assert.equal(pool("package").reserved, 0)
    assert.equal(pool("tests").reserved, 0)
    assert.equal(entryOf(otherJob).protected_for.run, packageJob.run)
    assert.equal(entryOf(otherJob).pool_issue, undefined)
    const request = { ...otherJob, turn: entryOf(otherJob).turn }
    assert.equal((await submit(request)).status, 409)
    json("workers", "withdraw", generation, "32", app.pin)
    assert.equal(entryOf(packageJob).state, "worker_blocked")
    assert.equal((await submit(request)).status, 201)
    await kill(driver)
    cli(["cancel", packageJob.run])
    cli(["cancel", otherJob.run])
    cli(["workers", "reconcile", otherJob.run])
    assert.equal(pool("tests").reserved, 0)
  } finally {
    await kill(driver)
    await stop()
  }
  console.log(
    "Passed: weighted protection across pools, pause, drain, source loss, restart, stalled supervisor, cancellation, retirement and withdrawal",
  )
}
