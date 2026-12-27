import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  watch,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"

// A private recovery host view. Only the destination is writable. No
// checkout, live state, worker, operator home or private key is mounted.
function isolatedController(server, cwd, mounts) {
  return (args, inputs = true, failure) => {
    const p = spawnSync(
      "/usr/bin/bwrap",
      [
        "--unshare-all",
        "--unshare-user",
        "--disable-userns",
        "--assert-userns-disabled",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--ro-bind",
        "/usr/lib",
        "/usr/lib",
        "--symlink",
        "usr/lib",
        "/lib",
        "--symlink",
        "usr/lib",
        "/lib64",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/tmp",
        "--ro-bind",
        server,
        "/controller",
        ...(inputs ? mounts.flatMap(([source, path]) => ["--ro-bind", source, path]) : []),
        "--bind",
        cwd,
        "/state",
        "--chdir",
        "/state",
        "/controller",
        ...args,
      ],
      { env: { PATH: "/usr/bin", HOME: "/tmp" }, encoding: "utf8", timeout: 30000 },
    )
    if (p.error) throw p.error
    if (failure) {
      assert.equal(p.status, 1, p.stderr)
      assert.match(p.stderr, failure)
      assert.equal(p.stdout, "")
      return
    }
    assert.equal(p.status, 0, p.stderr)
    return JSON.parse(p.stdout)
  }
}

export function rehearseLogins({ server, home, archive, digest, archived, latest }) {
  const passwd = join(home, "recovery-passwd")
  writeFileSync(passwd, `recovery:x:${process.getuid()}:${process.getgid()}::/tmp:/bin/false\n`)
  for (const pin of [latest, archived]) {
    const cwd = mkdtempSync(join(home, "login-rehearsal-"))
    const run = isolatedController(server, cwd, [
      [archive, "/archive"],
      [pin.args[0], "/history"],
      [passwd, "/etc/passwd"],
      ["/usr/bin/ssh-keygen", "/usr/bin/ssh-keygen"],
    ])
    const args = [
      "rehearse-restore",
      "/archive",
      digest,
      "--max-age",
      "600",
      "--history",
      "/history",
      pin.args[1],
    ]
    const report = run(args, true, pin === latest ? /prior roster observation missing/ : undefined)
    assert.equal(readFileSync(join(cwd, ".restoring"), "utf8"), digest)
    run(["serve"], false, /incomplete restore/)
    if (pin === latest) continue
    const { state, archive: copy, elapsed_ms, reopen_ms } = report
    assert.equal(report.fenced, true)
    assert.equal(state.runs, pin.data.runs)
    assert.equal(state.recovery.history, pin.args[1])
    assert.equal(state.recovery.manifest, digest)
    assert.ok(elapsed_ms >= reopen_ms + state.recovery.elapsed_ms)
    const head = JSON.parse(readFileSync(join(cwd, "roster.json")))
    assert.equal(head.generation, state.recovery.generation)
    assert.equal(head.revision, pin.data.roster)
    assert.match(head.suspension, /^[a-f0-9]{64}$/)
    console.log(JSON.stringify({ exercise: "rehearse-logins", archive: copy, elapsed_ms, reopen_ms }))
    return state.recovery.generation
  }
}

// Reopen without the archive or custodian mounted.
function isolatedRecovery(server, dir, item, cwd) {
  const pinned = item.flags[2]
  const flags = ["--witness-head", "/ledger", pinned, "--max-age", "3600"]
  const run = isolatedController(server, cwd, [
    [dir, "/ledger"],
    [item.dir, "/archive"],
  ])
  const inspection = run(["inspect-backup", "/archive", ...flags])
  assert.deepEqual(readdirSync(cwd), [])
  const start = performance.now()
  const restored = run(["restore", "/archive", ...flags])
  const elapsed = Math.ceil(performance.now() - start)
  assert.equal(restored.witness_head, pinned)
  assert.equal(restored.manifest, inspection.manifest)
  assert.deepEqual(restored.capture, inspection.capture)
  assert.equal(restored.history, JSON.parse(readFileSync(item.flags[1])).history)
  assert.equal(restored.max_age_seconds, 3600)
  assert.ok(restored.elapsed_ms <= elapsed)
  assert.equal(existsSync(join(cwd, ".restoring")), false)
  assert.equal(existsSync(join(cwd, ".connection.json")), false)
  assert.equal(JSON.parse(readFileSync(join(cwd, "registrations/verify"))).paused, true)
  const audited = run(["audit"], false)
  const total = Math.ceil(performance.now() - start)
  assert.deepEqual(audited.recovery, restored)
  console.log(
    JSON.stringify({
      exercise: "witness-head",
      manifest: restored.manifest,
      receipt: pinned,
      age_seconds: inspection.age_seconds,
      bytes: inspection.bytes,
      parts: inspection.parts,
      verified_ms: restored.elapsed_ms,
      restore_ms: elapsed,
      restore_and_audit_ms: total,
    }),
  )
  return restored
}

// Each check runs a real restore into a different private directory.
// The custodian retains the receipts, with no access to the original DB.
export async function witnessChecks({ home, state, server, env, run, keepReceipt, first, second }) {
  const dir = join(home, "witness")
  mkdirSync(dir, { mode: 0o700 })
  const temp = () => mkdtempSync(join(home, "restore-test-"))
  const read = (item) => JSON.parse(readFileSync(item.flags[1]))
  const id = (item) => item.flags[2]
  const args = (item, prior) => [
    "restore",
    item.dir,
    ...item.flags,
    "--max-age",
    "3600",
    "--witness",
    dir,
    prior,
  ]
  const head = () => JSON.parse(run(server, ["witness", dir], home))
  const pinned = (item, digest = id(item)) => ["--witness-head", dir, digest]
  const useHead = (item, digest) => ["restore", item.dir, ...pinned(item, digest)]
  const runtime = (item, flags = pinned(item), max = "3600") => [
    "upgrade",
    "--check-runtime",
    "--min-free",
    "1",
    "--window",
    "30",
    "--backup",
    item.dir,
    ...flags,
    "--max-age",
    max,
  ]
  const rejectHead = (item, pattern) => {
    const path = join(home, "refused-continuation")
    for (const command of [["audit", ...pinned(item)], ["backup", path, ...pinned(item)], runtime(item)]) {
      assert.match(run(server, command, state, 1), pattern)
      assert.ok(!existsSync(path))
    }
  }
  const retain = (item, prior) => JSON.parse(run(server, args(item, prior), temp()))
  const refuse = (item, prior, pattern) => {
    const cwd = temp()
    assert.match(run(server, args(item, prior), cwd, 1), pattern)
    return cwd
  }
  const check = (item, n, parent) => {
    const { manifest, history } = read(item)
    assert.deepEqual(head(), { sequence: n, receipt: id(item), parent, manifest, history })
    assert.equal(readdirSync(dir).length, n)
    assert.deepEqual(readFileSync(join(dir, `${n}-${id(item)}`)), readFileSync(item.flags[1]))
  }
  const changed = (name, item, fields) => ({
    dir: item.dir,
    flags: keepReceipt(name, JSON.stringify({ ...read(item), ...fields }) + "\n"),
  })
  assert.match(run(server, ["witness", dir], home, 1), /Missing witness record/)
  refuse(second, "new", /initial witness/)
  assert.deepEqual(readdirSync(dir), [])
  const rehearse = (command, item) => {
    const cwd = temp()
    const start = performance.now()
    const report = JSON.parse(run(server, command.with(0, "rehearse-restore"), cwd))
    const elapsed = Math.ceil(performance.now() - start)
    const { state: health, archive, elapsed_ms, reopen_ms } = report
    const receipt = health.recovery
    assert.equal(report.format, "danube-restore-rehearsal-v1")
    assert.equal(report.fenced, true)
    assert.equal(health.active, 0)
    assert.equal(health.runs, 1)
    assert.equal(receipt.history, read(item).history)
    assert.equal(receipt.manifest, read(item).manifest)
    assert.equal(archive.manifest, receipt.manifest)
    assert.deepEqual(archive.capture, receipt.capture)
    assert.ok(archive.age_seconds >= 0 && archive.age_seconds <= receipt.max_age_seconds)
    assert.ok(Number.isInteger(reopen_ms) && reopen_ms >= 0)
    assert.ok(elapsed_ms >= receipt.elapsed_ms + reopen_ms && elapsed_ms <= elapsed)
    assert.equal(readFileSync(join(cwd, ".restoring"), "utf8"), receipt.manifest)
    assert.equal(JSON.parse(readFileSync(join(cwd, "registrations/verify"))).paused, true)
    for (const flags of [["serve"], ["audit"], ["upgrade", "--plan"], command]) {
      assert.match(run(server, flags, cwd, 1), /incomplete restore/)
    }
    assert.ok(!existsSync(join(cwd, ".connection.json")))
    console.log(JSON.stringify({ exercise: "rehearse-restore", archive, elapsed_ms, reopen_ms }))
    return report
  }
  const one = rehearse(args(first, "new"), first).state.recovery
  assert.notEqual(retain(first, "new").generation, one.generation)
  check(first, 1, "")
  // The working state now contains a pause. A history continuation is
  // valid, but this older archive cannot guard a change of binaries.
  assert.equal(run(server, ["audit", ...pinned(first)], state), read(second).record)
  assert.match(run(server, runtime(first), state, 1), /Backup differs from current state/)
  refuse(second, "new", /Stale witness/)
  refuse(changed("detached", second, { parent: "1".repeat(64) }), id(first), /Stale witness/)
  refuse(changed("bad-prior", second, { previous: "1".repeat(64) }), id(first), /history digest mismatch/)
  const legacy = JSON.parse(read(second).record)
  assert.deepEqual(legacy.releases.suites, [])
  delete legacy.releases.suites
  const record = JSON.stringify(legacy) + "\n"
  const history = createHash("sha256").update(record).digest("hex")
  refuse(changed("downgrade", second, { record, history }), id(first), /lost acceptance history/)
  const early = changed("mismatched", second, { record: read(first).record, history: read(first).history })
  assert.ok(existsSync(join(refuse(early, id(first), /differs from archived history/), ".restoring")))
  // Even with a canonical chain, the selected receipt must match the
  // archived history exactly. The second archive contains an extra pause.
  const mismatched = join(dir, `2-${id(early)}`)
  writeFileSync(mismatched, readFileSync(early.flags[1]), { mode: 0o600 })
  const target = temp()
  assert.match(run(server, useHead(early), target, 1), /differs from archived history/)
  assert.ok(existsSync(join(target, ".restoring")))
  assert.match(run(server, runtime(early), state, 1), /differs from current history/)
  assert.match(run(server, runtime(early, early.flags), state, 1), /differs from current history/)
  rmSync(mismatched)
  check(first, 1, "")
  retain(second, id(first))
  check(second, 2, id(first))
  rejectHead(first, /Witness head differs/)
  assert.equal(run(server, ["audit", ...pinned(second)], state), read(second).record)
  for (const flags of [pinned(second), second.flags]) {
    const { guard } = JSON.parse(run(server, runtime(second, flags), state))
    assert.equal(guard.backup.manifest, read(second).manifest)
    assert.equal(guard.history, read(second).history)
    assert.equal(guard.witness_head, flags === second.flags ? undefined : id(second))
    assert.equal(guard.receipt, flags === second.flags ? id(second) : undefined)
    assert.match(run(server, runtime(second, flags, "30"), state, 1), /too old for maintenance window/)
    for (const command of [
      runtime(second, flags).with(1, "--plan"),
      runtime(second, flags).toSpliced(1, 1),
      runtime(second, flags).slice(0, -2),
      runtime(second, [...flags, ...first.flags]),
    ])
      assert.match(run(server, command, state, 2), /Usage:/)
  }
  assert.match(
    run(server, ["backup", join(dir, "nested"), ...pinned(second)], state, 1),
    /outside the witness/,
  )
  check(second, 2, id(first))
  for (const [item, digest, error] of [
    [first, id(first), /Witness head differs/],
    [first, id(second), /Manifest digest mismatch/],
    [second, read(second).history, /Witness head differs/],
  ]) {
    const target = temp()
    assert.match(run(server, useHead(item, digest), target, 1), error)
    assert.ok(!existsSync(join(target, ".restoring")))
    assert.ok(!existsSync(join(target, "danube.db")))
  }
  const blocked = spawnSync("/usr/bin/flock", ["-x", dir, server, ...useHead(second)], {
    cwd: temp(),
    env,
    encoding: "utf8",
    timeout: 10000,
  })
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /Witness directory in use/)
  assert.equal(blocked.stdout, "")
  const clean = temp()
  const result = isolatedRecovery(server, dir, second, clean)
  assert.notEqual(result.generation, JSON.parse(run(server, useHead(second), temp())).generation)
  check(second, 2, id(first))
  const db = new DatabaseSync(join(clean, "danube.db"))
  db.prepare("UPDATE recovery SET body=?").run(JSON.stringify({ ...result, witness_head: id(first) }))
  db.close()
  assert.match(run(server, ["audit"], clean, 1), /Database error/)
  refuse(first, "new", /Stale witness/)
  // The new archive and receipt agree and the linkage names the correct
  // parent, but the prior observation contains a pause lost from the copy.
  const rollback = changed("rollback", first, { parent: id(second), previous: read(second).history })
  const failed = refuse(rollback, id(second), /pause or resume missing/)
  assert.ok(existsSync(join(failed, ".restoring")))
  check(second, 2, id(first))
  // Two real captures with identical history still have distinct parents
  // on the next handover. Only one sibling can be retained.
  const next = (name) => {
    const path = join(home, name)
    const bytes = run(server, ["backup", path, ...pinned(second)], state)
    const receipt = JSON.parse(bytes)
    assert.equal(receipt.previous, read(second).history)
    assert.equal(receipt.parent, id(second))
    return { dir: path, flags: keepReceipt(name, bytes) }
  }
  const siblings = [next("sibling-a"), next("sibling-b")]
  assert.notEqual(id(siblings[0]), id(siblings[1]))
  assert.equal(read(siblings[0]).history, read(siblings[1]).history)
  const results = await Promise.all(
    siblings.map(async (item) => {
      const child = spawn(server, args(item, id(second)), { cwd: temp(), env })
      let text = ""
      child.stderr.on("data", (chunk) => (text += chunk))
      child.stdout.resume()
      const [code] = await once(child, "close")
      if (code !== 0) assert.match(text, /Stale witness|Witness directory in use/)
      return code
    }),
  )
  assert.deepEqual([...results].sort(), [0, 1])
  const winner = siblings[results.indexOf(0)]
  check(winner, 3, id(second))
  rejectHead(siblings[results.indexOf(1)], /Witness head differs/)
  retain(winner, id(second))
  check(winner, 3, id(second))
  refuse(siblings[results.indexOf(1)], id(second), /Stale witness/)
  const root = join(dir, `1-${id(first)}`)
  const bytes = readFileSync(root)
  writeFileSync(root, "changed")
  rejectHead(winner, /receipt digest mismatch/)
  assert.match(run(server, ["witness", dir], home, 1), /receipt digest mismatch/)
  assert.match(run(server, useHead(winner), temp(), 1), /receipt digest mismatch/)
  const retry = refuse(winner, id(second), /receipt digest mismatch/)
  assert.ok(!existsSync(join(retry, ".restoring")))
  assert.ok(!existsSync(join(retry, "danube.db")))
  rmSync(root)
  assert.match(run(server, ["witness", dir], home, 1), /Invalid witness sequence/)
  symlinkSync(first.flags[1], root)
  assert.match(run(server, ["witness", dir], home, 1), /Unsafe witness file/)
  rmSync(root)
  linkSync(first.flags[1], root)
  assert.match(run(server, ["witness", dir], home, 1), /Unsafe witness file/)
  rmSync(root)
  writeFileSync(root, bytes, { mode: 0o600 })
  check(winner, 3, id(second))

  // Fill the early-resume budget with distinct synthetic store objects.
  // Preserve the actual run, receipt history and paused registration.
  const capacity = 64 * 1024 * 1024
  const parts = JSON.parse(readFileSync(join(winner.dir, "manifest.json"))).parts
  let remaining = capacity - parts.reduce((sum, p) => sum + p.bytes, 0)
  const added = []
  while (remaining > 0) {
    const data = Buffer.alloc(Math.min(remaining, 1048576), added.length)
    const digest = createHash("sha256").update(data).digest("hex")
    writeFileSync(join(state, "objects", digest), data, { mode: 0o600, flag: "wx" })
    added.push(digest)
    remaining -= data.length
  }
  const large = { dir: join(home, "full"), flags: [] }
  const copying = spawn(server, ["backup", large.dir, "--early-resume", ...pinned(winner)], {
    cwd: state,
    env,
  })
  const finished = once(copying, "close")
  let output = ""
  copying.stdout.on("data", (chunk) => (output += chunk))
  try {
    const [ready] = await once(createInterface({ input: copying.stderr }), "line", {
      signal: AbortSignal.timeout(30000),
    })
    assert.equal(ready, "Snapshot captured; installation may resume. Backup incomplete.")
    assert.ok(copying.kill("SIGSTOP"))
    assert.equal(output, "")
    assert.ok(!existsSync(join(large.dir, "manifest.json")))
    // Both installation locks were released, the shared witness lock was not.
    assert.equal(run(server, ["audit", ...pinned(winner)], state), read(winner).record)
    refuse(winner, id(second), /Witness directory in use/)
    assert.ok(copying.kill("SIGCONT"))
    assert.deepEqual(await finished, [0, null])
    large.flags = keepReceipt("full", output)
  } finally {
    if (copying.exitCode === null && copying.signalCode === null) {
      copying.kill("SIGKILL")
      await finished
    }
    for (const digest of added) rmSync(join(state, "objects", digest))
  }
  const full = JSON.parse(readFileSync(join(large.dir, "manifest.json")))
  assert.equal(
    full.parts.reduce((sum, p) => sum + p.bytes, 0),
    capacity,
  )
  async function duringCopy(command, action) {
    const interrupted = temp()
    const changes = watch(interrupted)
    const copying = new Promise((resolve) => {
      changes.on("change", (_, file) => {
        if (file === "objects") resolve()
      })
    })
    const child = spawn(server, command, { cwd: interrupted, env, timeout: 30000 })
    const done = once(child, "close")
    let output = "",
      error = ""
    child.stdout.on("data", (chunk) => (output += chunk))
    child.stderr.on("data", (chunk) => (error += chunk))
    try {
      await Promise.race([copying, done])
      assert.ok(child.kill("SIGSTOP"), error)
      assert.ok(existsSync(join(interrupted, ".restoring")))
      await action(child, done)
      assert.equal(output, "")
      assert.match(run(server, ["audit"], interrupted, 1), /incomplete restore/)
      return error
    } finally {
      changes.close()
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL")
        await done
      }
    }
  }
  // The head and immediate predecessor still match. Damage further back
  // must block both starting a recovery and publishing after verification.
  const append = args(large, id(winner))
  writeFileSync(root, "changed")
  const refused = refuse(large, id(winner), /receipt digest mismatch/)
  assert.ok(!existsSync(join(refused, ".restoring")))
  assert.ok(!existsSync(join(refused, "danube.db")))
  writeFileSync(root, bytes)
  const error = await duringCopy(append, async (child, done) => {
    writeFileSync(root, "changed")
    assert.ok(child.kill("SIGCONT"))
    assert.deepEqual(await done, [1, null])
  })
  assert.match(error, /receipt digest mismatch/)
  writeFileSync(root, bytes)
  check(winner, 3, id(second))
  retain(large, id(winner))
  check(large, 4, id(winner))
  await duringCopy(useHead(large), async (child, done) => {
    check(large, 4, id(winner))
    refuse(large, id(winner), /Witness directory in use/)
    assert.ok(child.kill("SIGKILL"))
    assert.deepEqual(await done, [null, "SIGKILL"])
  })
  const complete = temp()
  const drill = rehearse(useHead(large), large)
  assert.equal(drill.state.recovery.witness_head, id(large))
  assert.equal(drill.archive.bytes, capacity)
  assert.equal(drill.archive.parts, full.parts.length)
  isolatedRecovery(server, dir, large, complete)
  for (const digest of added) {
    const data = readFileSync(join(complete, "objects", digest))
    assert.equal(createHash("sha256").update(data).digest("hex"), digest)
  }
  check(large, 4, id(winner))
  console.log(
    "Passed: independent receipt custody, exact replay, witnessed pause, competing successors, damaged history and isolated 64 MiB recovery after SIGKILL",
  )
}
