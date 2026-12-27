import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pinHistory } from "./history-pin.mjs"

// Run between SIGKILL and the next listener. A plain status read starts a
// fresh controller and must verify outstanding work before serving it.
export function queuedRetry({ state, cli, run, revision, signatureKey, secrets = [] }) {
  const db = new DatabaseSync(join(state, "danube.db"))
  try {
    const { command } = db
      .prepare("SELECT command FROM transitions WHERE run=? AND revision=?")
      .get(run, revision)
    const cmd = JSON.parse(command)
    const records = ["transitions", "access_events", "check_logins"].map((table) =>
      JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()),
    )
    for (const secret of secrets) {
      assert.match(secret, /^[0-9a-f]{64}$/)
      assert.ok(records.every((record) => !record.includes(secret)))
    }
    const purpose = cmd.endorsement.session ? "danube-browser-retry-v2" : "danube-validation-retry-v2"
    cmd.endorsement.signature = execFileSync(
      "/usr/bin/ssh-keygen",
      ["-q", "-Y", "sign", "-n", purpose, "-f", signatureKey],
      {
        input: "different decision\n",
        encoding: "utf8",
      },
    )
    const put = db.prepare("UPDATE transitions SET command=? WHERE run=? AND revision=?")
    try {
      put.run(JSON.stringify(cmd), run, revision)
      cli(["status", run], 2)
    } finally {
      put.run(command, run, revision)
    }
  } finally {
    db.close()
  }
  assert.equal(JSON.parse(cli(["status", run])).revision, revision)
}

export function restoreRetries({ home, state, controller, env }) {
  const archive = join(home, "retry-archive")
  const restored = join(home, "retry-restored")
  mkdirSync(restored, { mode: 0o700 })
  const offline =
    (cwd) =>
    (...args) =>
      execFileSync(controller, args, {
        cwd,
        env: { ...env, DANUBE_STATE: cwd },
        encoding: "utf8",
        timeout: 30000,
      })
  const prior = pinHistory(home, "retry-before", offline(state))
  const digest = offline(state)("backup", archive).trim()
  const receipt = JSON.parse(offline(restored)("restore", archive, digest, "--history", ...prior.args))
  assert.equal(receipt.history, prior.args[1])
  const next = pinHistory(home, "retry-after", offline(restored), prior.args)
  for (const field of ["commands", "job_access", "sign_ins", "session_ends"]) {
    assert.deepEqual(next.data[field], prior.data[field])
  }
  console.log(
    "Passed: signed retry history, independent OpenSSH verification, withdrawal, pinned restore and re-audit",
  )
}

// Independently reconstruct the OpenSSH input with only durable records.
// Neither the original challenge nor the browser's scope is available.
export function retryHistory({ db, home, installation, publicKey, login, audit, cli, linked }) {
  const rows = db
    .prepare(
      "SELECT run,revision,request_key,command FROM transitions WHERE request_key LIKE 'retry-signed-%'",
    )
    .all()
  assert.equal(rows.length, linked ? 2 : 1)
  const allowed = join(home, "retry-allowed")
  const path = join(home, "retained.sig")
  writeFileSync(allowed, `ada ssh-ed25519 ${publicKey}\n`)
  for (const row of rows) {
    const cmd = JSON.parse(row.command)
    const first = db.prepare("SELECT command FROM transitions WHERE run=? AND revision=1").get(row.run)
    const { registration, activation, subject } = JSON.parse(first.command).graph.checkout
    const { endorsement: proof, delegation: id } = cmd
    assert.equal(row.request_key, `retry-signed-${id}`)
    const events = db
      .prepare("SELECT body FROM access_events WHERE grant_id=? ORDER BY seq")
      .all(id)
      .map((e) => JSON.parse(e.body))
    const permission = events[0].permission
    const browser = events[2].retry_method === "browser"
    assert.equal(browser, Boolean(proof.session))
    assert.ok(!row.command.includes('"challenge"'))
    assert.doesNotMatch(JSON.stringify(events), /"signature"|"challenge"|"session"/)
    const packet = { installation, port: proof.port, permission }
    if (browser) {
      const { body } = db.prepare("SELECT body FROM check_logins WHERE id=?").get(proof.session)
      const signed = JSON.parse(body)
      assert.equal(signed.port, proof.port)
      packet.session = proof.session
      packet.login = signed.session.login
    }
    const purpose = browser ? "danube-browser-retry-v2" : "danube-validation-retry-v2"
    const input = JSON.stringify(packet) + "\n"
    writeFileSync(path, proof.signature)
    execFileSync(
      "/usr/bin/ssh-keygen",
      ["-q", "-Y", "verify", "-f", allowed, "-I", "ada", "-n", purpose, "-s", path],
      { input, stdio: "pipe" },
    )
    const original = structuredClone(cmd)
    const change = (modify) => {
      const changed = structuredClone(original)
      modify(changed)
      const write = db.prepare("UPDATE transitions SET command=?,request_key=? WHERE run=? AND revision=?")
      try {
        write.run(JSON.stringify(changed), changed.key, row.run, row.revision)
        audit(1)
        cli(["verdict", registration, activation, subject], 2)
      } finally {
        write.run(row.command, row.request_key, row.run, row.revision)
      }
    }
    const wrongKey = execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", purpose, "-f", login], {
      input,
      encoding: "utf8",
    })
    change((c) => (c.endorsement.signature = wrongKey))
    change((c) => (c.endorsement.port = proof.port === 1 ? 2 : 1))
    change((c) => {
      delete c.endorsement
      c.key = `retry-grant-${id}`
    })
    if (browser) {
      change((c) => (c.endorsement.session = "f".repeat(64)))
      change((c) => delete c.endorsement.session)
    }
    audit()
  }
}
