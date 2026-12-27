import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"

// Keep real ENOSPC faults inside a private mount namespace. Nothing on
// the host is writable from there, including the controller binary.
const size = 4 * 1024 * 1024
if (import.meta.filename !== "/storage.mjs") {
  const child = spawnSync(
    "/usr/bin/bwrap",
    [
      "--unshare-all",
      "--unshare-user",
      "--disable-userns",
      "--assert-userns-disabled",
      "--die-with-parent",
      "--ro-bind",
      "/usr",
      "/usr",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/lib",
      "/lib64",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--ro-bind",
      process.execPath,
      "/node",
      "--ro-bind",
      join(process.env.DANUBE_TEST_BUNDLE ?? join(import.meta.dirname, ".."), "danube-controller"),
      "/controller",
      "--ro-bind",
      import.meta.filename,
      "/storage.mjs",
      "--size",
      String(size),
      "--tmpfs",
      "/scratch",
      "--chdir",
      "/scratch",
      "/node",
      "/storage.mjs",
    ],
    { env: { PATH: "/usr/bin" }, stdio: "inherit", timeout: 45000 },
  )
  if (child.error) throw child.error
  process.exit(child.status ?? 1)
}

const fs = statfsSync("/scratch")
assert.equal(fs.type, 0x01021994)
assert.equal(fs.blocks * fs.bsize, size)
assert.equal(process.cwd(), "/scratch")
const cwd = "/scratch/state"
mkdirSync(cwd, { mode: 0o700 })
const run = (...args) => spawnSync("/controller", args, { cwd, encoding: "utf8", timeout: 5000 })
const bootstrap = run("bootstrap")
assert.equal(bootstrap.status, 0, bootstrap.stderr)
const free = () => statfsSync("/scratch").bavail * fs.bsize
const fill = (leave) => {
  const n = free() - leave
  assert.ok(n > 0 && n <= size)
  writeFileSync("/scratch/pressure", Buffer.alloc(n, 1), { flag: "wx" })
  assert.equal(free(), leave)
}
const release = () => rmSync("/scratch/pressure")
let server, base, headers
async function start() {
  server = spawn("/controller", ["serve"], { cwd, stdio: ["ignore", "pipe", "inherit"] })
  ;[base] = await once(createInterface({ input: server.stdout }), "line", {
    signal: AbortSignal.timeout(5000),
  })
  const { worker } = JSON.parse(readFileSync(join(cwd, ".connection.json")))
  headers = { authorization: `Bearer ${worker}`, "content-type": "application/json" }
}
async function kill() {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit")
    server.kill("SIGKILL")
    await exited
  }
}
async function request(path, body, expected = 200) {
  const response = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  })
  const raw = await response.text()
  assert.equal(response.status, expected, path)
  if (response.ok) return JSON.parse(raw)
}
const send = (command, code = 201) => request("/commands", command, code)
try {
  await start()
  for (const [index, leave] of [0, fs.bsize, fs.bsize * 2].entries()) {
    const begin = { kind: "start", key: `begin-${index}`, source: "check" }
    const receipt = await send(begin)
    const run = receipt.run
    const assign = { kind: "assign", key: `claim-${index}`, run, job: "api", revision: 1 }
    const before = await request(`/runs/${run}/work`)
    assert.equal(before.revision, 1)
    fill(leave)
    assert.throws(() => writeFileSync("/scratch/probe", Buffer.alloc(leave + 1)), { code: "ENOSPC" })
    rmSync("/scratch/probe")
    assert.equal(free(), leave)
    await send(assign, 503)
    release()
    assert.deepEqual(await request(`/runs/${run}/work`), before)
    const issue = { kind: "issue", scope: { client: "status", run, job: "api", seconds: 60 } }
    const list = () => request("/access", { kind: "list" })
    const history = () => request("/access", { kind: "history", run, before: 0 })
    if (index === 0) {
      // Force an append to the current WAL. After a restart a complete
      // checkpoint can release enough pages for a new generation.
      fill(0)
      await request("/access", issue, 503)
      release()
      assert.deepEqual(await list(), { grants: [] })
      assert.equal((await history()).history.events.length, 0)
    }
    await kill()
    await start()
    assert.deepEqual(await request(`/runs/${run}/work`), before)
    if (index === 0) {
      assert.equal((await history()).history.events.length, 0)
      const wal = join(cwd, "danube.db-wal")
      const old = readFileSync(wal)
      fill(0)
      const grant = await request("/access", issue)
      const fresh = readFileSync(wal)
      assert.ok(fresh.length < old.length)
      assert.notEqual(fresh.readUInt32BE(12), old.readUInt32BE(12))
      release()
      const read = () => fetch(base + "/job", { headers: { authorization: `Bearer ${grant.secret}` } })
      fill(0)
      const unavailable = await read()
      release()
      assert.equal(unavailable.status, 503)
      assert.equal(await unavailable.text(), "Service Unavailable\n")
      assert.equal((await history()).history.events.length, 1)
      assert.equal((await (await read()).json()).job, "api")
      fill(0)
      await request("/access", { kind: "revoke", id: grant.grants[0].id }, 503)
      release()
      assert.equal((await read()).status, 401)
      assert.deepEqual(await list(), { grants: [] })
      assert.deepEqual(
        (await history()).history.events.map((e) => e.action),
        ["status", "issue"],
      )
      await kill()
      await start()
      const saved = (await history()).history.events
      assert.deepEqual(
        saved.map((e) => e.action),
        ["status", "issue"],
      )
      assert.ok(saved.every((event) => event.permission.id === grant.grants[0].id))
      assert.deepEqual(await list(), { grants: [] })
    }
    assert.deepEqual(await send(begin, 200), receipt)
    const assigned = await send(assign)
    assert.equal(assigned.revision, 2)
    assert.ok(assigned.attempt)
    assert.deepEqual(await send(assign, 200), assigned)
    const complete = {
      kind: "complete",
      run,
      key: `done-${index}`,
      job: "api",
      attempt: assigned.attempt,
      outcome: "succeeded",
    }
    fill(leave)
    await send(complete, 503)
    release()
    // A second transaction on the same connection must neither inherit
    // discarded frames nor lose the last acknowledged assignment.
    assert.deepEqual(await send(assign, 200), assigned)
    assert.equal((await request(`/runs/${run}/work`)).revision, 2)
    const finished = await send(complete)
    await kill()
    await start()
    assert.deepEqual(await send(complete, 200), finished)
    assert.equal(finished.revision, 3)
    await send({ kind: "cancel", key: `stop-${index}`, run })
  }
  await kill()
  const archive = "/scratch/backup"
  fill(0)
  const refused = run("backup", archive)
  assert.equal(refused.status, 1, refused.stderr)
  assert.equal(refused.stdout, "")
  release()
  const saved = run("backup", `${archive}-ok`)
  assert.equal(saved.status, 0, saved.stderr)
  assert.match(saved.stdout.trim(), /^[a-f0-9]{64}$/)
  const db = new DatabaseSync(join(cwd, "danube.db"))
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok")
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [])
  assert.equal(db.prepare("SELECT count(*) n FROM transitions").get().n, 12)
  assert.equal(db.prepare("SELECT count(*) n FROM runs WHERE active=0 AND revision=4").get().n, 3)
  db.exec("DROP TABLE access_head; DROP TABLE custody_heads")
  db.exec(
    "DROP TABLE session_end_head; DROP TABLE session_ends; DROP TABLE login_head; DROP TABLE check_logins; DROP TABLE github_checks; DROP TABLE github_pushes; DROP TABLE guest_probes; DROP TABLE report_policy; DROP TABLE share_grants; DROP TABLE share_policy; DROP TABLE reservations; DROP TABLE fleet; DROP TABLE recovery; DROP TABLE access_events; DROP TABLE notices; DROP TABLE notice_route; DROP TABLE custody; DROP TABLE inbox; DROP TABLE occurrences; DROP TABLE deliveries; UPDATE installation SET format='danube-dev-2'",
  )
  db.close()
  fill(fs.bsize)
  const upgrade = run("upgrade")
  assert.equal(upgrade.status, 1, upgrade.stderr)
  release()
  const old = new DatabaseSync(join(cwd, "danube.db"))
  assert.equal(old.prepare("SELECT format FROM installation").get().format, "danube-dev-2")
  assert.equal(old.prepare("SELECT count(*) n FROM sqlite_master WHERE name='deliveries'").get().n, 0)
  old.close()
  assert.equal(run("upgrade").status, 0)
  const restore = (dir) => {
    mkdirSync(dir, { mode: 0o700 })
    return spawnSync("/controller", ["restore", `${archive}-ok`, saved.stdout.trim()], {
      cwd: dir,
      encoding: "utf8",
      timeout: 5000,
    })
  }
  fill(fs.bsize * 2)
  const partial = restore("/scratch/partial")
  assert.equal(partial.status, 1, partial.stderr)
  release()
  assert.ok(existsSync("/scratch/partial/.restoring"))
  const blocked = spawnSync("/controller", ["bootstrap"], {
    cwd: "/scratch/partial",
    encoding: "utf8",
    timeout: 5000,
  })
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /incomplete/)
  const fresh = restore("/scratch/fresh")
  assert.equal(fresh.status, 0, fresh.stderr)
  const restored = new DatabaseSync("/scratch/fresh/danube.db", { readOnly: true })
  assert.equal(restored.prepare("SELECT count(*) n FROM transitions").get().n, 12)
  assert.equal(restored.prepare("PRAGMA integrity_check").get().integrity_check, "ok")
  restored.close()
  console.log(
    "Passed: real ENOSPC with zero, one and two pages free, assignment and completion retries, restart, upgrade rollback, backup and fenced restore",
  )
} finally {
  await kill()
}
