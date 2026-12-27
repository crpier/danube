// Interrupt real writes to an isolated migration WAL. Never open the
// interrupted installation with another SQLite implementation before the
// controller has recovered it. A process fault does not model power loss.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = mkdtempSync(join(tmpdir(), "danube-upgrade-"))
const seed = join(home, "seed")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  DANUBE_BACKEND: root,
  DANUBE_STATE: seed,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"))
  env[name] = process.env[name]
}
function call(binary, args, expected = 0) {
  const cwd = binary === bin ? home : env.DANUBE_STATE
  const p = spawnSync(binary, args, { cwd, env, timeout: 60000, encoding: "utf8" })
  if (p.error) throw p.error
  assert.equal(p.status, expected, `${args[0]}: ${p.signal ?? p.stderr}`)
  return p
}
try {
  mkdirSync(join(home, "danube/pipelines"), { recursive: true })
  writeFileSync(
    join(home, "danube/pipelines/check.blood"),
    `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"test", label:"Test", retry:ci.manual_retry(300), script:"echo original; exit 9" }
    plan.stages.push(ci.Stage { label:"Check", tasks:[task] })
}`,
  )
  const start = call(bin, ["check", "--retain"], 3)
  const run = /^Run: ([0-9a-f-]+)/m.exec(start.stderr)[1]
  const status = () => JSON.parse(call(bin, ["status", run]).stdout)
  const before = status()
  assert.equal(before.jobs[0].state, "awaiting_retry")
  const { attempt, decision } = before.jobs[0].failure
  const inbox = () => JSON.parse(call(bin, ["inbox", "--all"]).stdout)
  const pending = inbox()
  assert.equal(pending.items[0].purpose, "retry")
  // Model the additive dev-2 upgrade with a current retained snapshot.
  const db = new DatabaseSync(join(seed, "danube.db"))
  const history = "SELECT * FROM transitions ORDER BY revision"
  const transitions = db.prepare(history).all()
  const page = db.prepare("PRAGMA page_size").get().page_size
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
  for (const { name } of tables) {
    if (["installation", "transitions", "runs"].includes(name) || name.startsWith("sqlite_")) continue
    assert.match(name, /^[a-z_]+$/)
    db.exec(`DROP TABLE ${name}`)
  }
  db.exec("UPDATE installation SET format='danube-dev-2'; PRAGMA wal_checkpoint(TRUNCATE)")
  db.close()
  const elapsed = []
  // Keep the limit above the 32 KiB shared memory index.
  for (const frames of [9, 14, 20]) {
    const cwd = join(home, `cut-${frames}`)
    cpSync(seed, cwd, { recursive: true })
    env.DANUBE_STATE = cwd
    const dbPath = join(cwd, "danube.db")
    // Include a partial next frame, beyond WAL header and complete frames.
    const limit = 32 + frames * (page + 24) + 71
    const killed = spawnSync(
      "/usr/bin/prlimit",
      ["--core=0", `--fsize=${limit}`, "--", controller, "upgrade"],
      {
        cwd,
        env,
        timeout: 10000,
        encoding: "utf8",
      },
    )
    if (killed.error) throw killed.error
    assert.equal(killed.signal, "SIGXFSZ", killed.stderr)
    const wal = readFileSync(`${dbPath}-wal`)
    assert.equal(wal.length, limit)
    assert.equal(wal.readUInt32BE(8), page)
    // The second word of a full frame is nonzero only at commit.
    for (let i = 0; i < frames; i++) {
      const offset = 32 + i * (page + 24)
      assert.ok(wal.readUInt32BE(offset) > 0)
      assert.equal(wal.readUInt32BE(offset + 4), 0)
    }
    const t = performance.now()
    call(controller, ["upgrade"])
    const ms = Math.ceil(performance.now() - t)
    const recovered = new DatabaseSync(dbPath, { readOnly: true })
    assert.equal(recovered.prepare("PRAGMA integrity_check").get().integrity_check, "ok")
    assert.deepEqual(recovered.prepare("PRAGMA foreign_key_check").all(), [])
    assert.deepEqual(recovered.prepare(history).all(), transitions)
    assert.equal(recovered.prepare("SELECT format FROM installation").get().format, "danube-dev-20")
    recovered.close()
    assert.deepEqual(status(), before)
    assert.deepEqual(inbox(), pending)
    const retry = ["retry", run, "test", attempt, String(decision)]
    const receipt = call(bin, retry).stdout
    assert.equal(call(bin, retry).stdout, receipt)
    call(bin, ["finish", ...retry.slice(1)], 2)
    call(bin, ["resume", run], 1)
    const done = status()
    assert.equal(done.conclusion, "failed")
    assert.equal(done.jobs[0].failure.attempt, attempt)
    assert.notEqual(done.jobs[0].attempt, attempt)
    for (const id of [attempt, done.jobs[0].attempt])
      assert.equal(call(bin, ["logs", id]).stdout, "original\n")
    assert.equal(call(bin, retry).stdout, receipt)
    assert.deepEqual(status(), done)
    call(controller, ["audit"])
    elapsed.push({ frames, limit, ms, replacement: done.jobs[0].attempt })
  }
  console.log(JSON.stringify({ exercise: "interrupted-upgrade", run, attempt, elapsed }))
} finally {
  rmSync(home, { recursive: true, force: true })
}
