import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { newPublicKey } from "./login-keys.mjs"

export function checkDirectory(controller, home, state, env) {
  const dir = join(home, "check-port")
  const path = join(dir, "check.port")
  const args = ["serve", "--check-directory", dir]
  const refuse = (command = args, expected = 1) => {
    const p = spawnSync(controller, command, { cwd: state, env, encoding: "utf8", timeout: 5000 })
    if (p.error) throw p.error
    assert.equal(p.status, expected, p.stderr)
    assert.equal(p.stdout, "")
  }
  refuse(["serve", "--check-directory", "relative"], 2)
  refuse()
  mkdirSync(dir, { mode: 0o700 })
  for (const mode of [0o700, 0o770, 0o755]) {
    chmodSync(dir, mode)
    refuse()
  }
  chmodSync(dir, 0o2750)
  symlinkSync(dir, `${dir}-link`)
  refuse(["serve", "--check-directory", `${dir}-link`])
  symlinkSync(join(home, "absent"), path)
  refuse()
  unlinkSync(path)
  writeFileSync(path, "00080")
  chmodSync(path, 0o640)
  refuse()
  assert.equal(readFileSync(path, "utf8"), "00080")
  writeFileSync(path, "1234")
  linkSync(path, `${path}.alias`)
  refuse()
  unlinkSync(`${path}.alias`)
  unlinkSync(path)
  return {
    args,
    dir,
    verify(port) {
      assert.deepEqual(readdirSync(dir), ["check.port"])
      assert.equal(readFileSync(path, "utf8"), String(port))
      assert.equal(statSync(path).mode & 0o777, 0o640)
      return statSync(path).ino
    },
    replace(denied) {
      const active = `${path}-active`
      renameSync(path, active)
      try {
        symlinkSync(active, path)
        denied()
        unlinkSync(path)
        linkSync(active, path)
        denied()
        unlinkSync(path)
        copyFileSync(active, path)
        chmodSync(path, 0o640)
        denied()
      } finally {
        renameSync(active, path)
      }
    },
  }
}

// Use the worker fixture's actual sshd, with an independent restricted key.
// The check route receives no worker route, operator state or HTTP secret.
export function checkTransport({ ssh, home, bin, port, installation, person = "ada" }) {
  const dir = join(home, `check-client-${person}`)
  mkdirSync(dir, { mode: 0o700 })
  const identity = join(dir, "identity")
  const key = newPublicKey(identity)
  const worker = readFileSync(ssh.allowed, "utf8")
  const bind = (id = installation.id, dest = port) => {
    const command = `${bin} check-serve ${dest} ${person} north ${id}`
    writeFileSync(ssh.allowed, `${worker}restrict,command="${command}" ssh-ed25519 ${key}\n`)
  }
  const endpoint = (id = installation.id) =>
    writeFileSync(
      join(dir, "endpoint.json"),
      JSON.stringify({
        host: "127.0.0.1",
        port: ssh.port,
        user: ssh.user,
        installation: { id },
      }),
    )
  const pin = (value) => writeFileSync(join(dir, "known_hosts"), `danube-check ssh-ed25519 ${value}\n`)
  return { dir, identity, bind, endpoint, pin }
}

export function remoteChecks({
  ssh,
  home,
  bin,
  port,
  json,
  login,
  subject,
  activation,
  run,
  attempt,
  tests,
  complete,
  installation,
  directory,
}) {
  const { dir, identity, bind, endpoint, pin } = checkTransport({ ssh, home, bin, port, installation })
  const args = [
    "checks",
    port,
    "ada",
    "checks",
    activation,
    subject,
    "--organization",
    "north",
    "--ssh",
    dir,
    "--key",
    login,
  ]
  const job = ["--job", "suite"]
  const query = (tail, code = 0, prefix = args) => {
    const p = spawnSync(bin, [...prefix, ...tail], {
      cwd: dir,
      env: { HOME: "/nonexistent", DANUBE_STATE: "/nonexistent", DANUBE_PORT: "auto", PATH: "/usr/bin" },
      encoding: "utf8",
      timeout: 30000,
      maxBuffer: 7 * 1024 * 1024,
    })
    if (p.error) throw p.error
    assert.equal(p.status, code, `${tail}: ${p.stderr}`)
    if (code === 2) {
      assert.equal(p.stdout, "")
      return p.stderr
    }
    if (tail[0] === "--sign-out-all") return assert.equal(p.stdout, "")
    assert.doesNotMatch(p.stdout, /"secret"|"scope"|"signature"/)
    return JSON.parse(p.stdout)
  }
  const read = (...tail) => query([...job, ...tail])
  const different = (i, value) => args.map((arg, index) => (i === index ? value : arg))
  endpoint()
  bind()
  pin(newPublicKey(join(home, "unknown-host")))
  assert.match(query([], 2), /Remote check/)
  pin(ssh.hostKey)
  assert.match(query([], 2, different(11, identity)), /separate SSH/)
  assert.match(query([], 2, different(11, join(home, "reviewer"))), /Remote check/)
  for (const [i, value] of [
    [1, "1"],
    [2, "other"],
    [7, "south"],
  ]) {
    assert.match(query([], 2, different(i, value)), /Remote check/)
  }
  const end = ["--sign-out-all"]
  assert.match(query(end, 2, different(7, "south")), /Remote check/)
  assert.match(query(end, 2, different(11, join(home, "reviewer"))), /Remote check/)
  assert.match(query([...end, ...job, "status"], 2), /Usage/)
  assert.match(query(["--wait", "241"], 2), /Usage/)
  assert.match(query([...job, "artifact", "bad", "--out", "app"], 2), /Usage/)
  assert.match(query([...job, "search", "sample", "--job", "other"], 2), /Usage: --job/)
  const other = "e".repeat(64)
  endpoint(other)
  assert.match(query([], 2), /Remote check/)
  // Even a consistent relay and client must match the enrollment roster.
  bind(other)
  assert.match(query([], 2), /Remote check/)
  assert.match(query(end, 2), /Remote check/)
  endpoint()
  bind()
  const before = json("sessions", "history").sign_ins
  assert.ok(before.every((s) => !s.login.installation))
  const pending = query([], 3)
  assert.equal(pending.state, "pending")
  assert.deepEqual(query(["--wait", "1"], 3), pending)
  assert.match(query([], 2, different(1, "auto")), /Remote check/)
  bind(installation.id, directory.dir)
  assert.match(query([], 2), /Remote check/)
  args[1] = "auto"
  const denied = () => assert.match(query([], 2), /Remote check/)
  const original = directory.verify(port)
  directory.replace(denied)
  const waiting = read("status")
  assert.equal(waiting.run, run)
  assert.equal(waiting.previous, attempt)
  assert.equal(waiting.state, "awaiting_retry")
  assert.deepEqual(read("tests", attempt), tests)
  const first = read("logs", attempt, "--head")
  assert.equal(first.records.length, 50)
  assert.equal(read("logs", attempt, "--after", first.next).records[0].text, "sample 50")
  assert.deepEqual(read("logs", attempt, "--all"), complete)
  const page = read("search", "sample")
  assert.equal(read("search", "sample", "--after", page.after).hits[0].text, "sample 17")
  const recent = json("sessions", "history").sign_ins.slice(0, 7)
  assert.equal(recent.length, 7)
  for (const row of recent) {
    assert.equal(row.ended.reason, "sign_out")
    assert.deepEqual(row.login.installation, installation)
  }
  return {
    signOut() {
      const active = json("sessions", "list").sessions
      assert.equal(active.length, 3)
      assert.deepEqual(query(["--sessions"]), { sessions: active })
      assert.match(query(["--sessions"], 2, different(7, "south")), /Remote check/)
      const selected = active[0].id
      assert.deepEqual(query(["--revoke-session", selected]), { sessions: [], revoked: selected })
      assert.deepEqual(query(["--sessions"]), { sessions: active.slice(1) })
      const ids = new Set(active.slice(1).map((s) => s.id))
      const history = () => json("sessions", "history").sign_ins
      const before = history()
      assert.equal(before.find((s) => s.id === selected).ended.reason, "sign_out_one")
      query(end)
      assert.deepEqual(json("sessions", "list"), { sessions: [] })
      const after = history()
      assert.deepEqual(
        after.map((s) => s.id),
        before.map((s) => s.id),
      )
      const ended = after.filter((s) => ids.has(s.id))
      assert.equal(ended.length, 2)
      for (const s of ended) {
        assert.equal(s.ended.reason, "sign_out_all")
        assert.equal(s.ended.at, ended[0].ended.at)
      }
      query(end)
      assert.deepEqual(query(["--sessions"]), { sessions: [] })
      assert.deepEqual(history(), after)
      console.log(
        "Passed: installation-bound SSH sign-out ended verdict and diagnostic sessions without a new login",
      )
    },
    stopped() {
      denied()
      assert.match(query(end, 2), /Remote check/)
    },
    restarted(next) {
      assert.notEqual(directory.verify(next), original)
      assert.equal(query([], 1).state, "failed")
      assert.equal(read("status").run, run)
      assert.deepEqual(read("tests", attempt), tests)
      assert.deepEqual(json("sessions", "list"), { sessions: [] })
      console.log("Passed: SSH port discovery across SIGKILL, unlocked copy and symlink refusal")
    },
    finished(final) {
      assert.equal(query(["--wait", "10"], 1).state, "failed")
      assert.deepEqual(read("status"), final)
      assert.deepEqual(read("tests", final.attempt), tests)
      assert.deepEqual(read("tests", attempt), tests)
      assert.deepEqual(read("logs", attempt, "--all"), complete)
      assert.deepEqual(read("logs", final.attempt, "--all"), { ...complete, attempt: final.attempt })
    },
    changed() {
      assert.match(query([...job, "logs", attempt, "--after", first.next], 2), /Remote check/)
    },
    denied() {
      assert.match(query([...job, "status"], 2), /Remote check/)
      assert.equal(query([], 1).state, "failed")
      assert.deepEqual(json("sessions", "list"), { sessions: [] })
      console.log(
        "Passed: pinned OpenSSH check reader, distinct login key, organization, installation, both attempts, verdicts and scoped continuations",
      )
    },
  }
}

export function verifyCheckHistory(db, audit) {
  const { seq, body, previous } = db.prepare("SELECT * FROM check_logins ORDER BY seq DESC LIMIT 1").get()
  const record = JSON.parse(body)
  const write = (raw) => {
    const sum = createHash("sha256")
      .update(`danube-check-history-v1:${seq}:${previous}:${raw}`)
      .digest("hex")
    db.prepare("UPDATE check_logins SET body=?,checksum=? WHERE seq=?").run(raw, sum, seq)
    db.prepare("UPDATE login_head SET checksum=?").run(sum)
  }
  record.session.login.installation.id = "b".repeat(64)
  write(JSON.stringify(record))
  audit(1)
  delete record.session.login.installation
  write(JSON.stringify(record))
  audit(1)
  write(body)
  audit()
}
