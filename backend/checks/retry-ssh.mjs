import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { newPublicKey } from "./login-keys.mjs"

// Use a third forced command. The reader and the worker cannot submit
// a signed retry over their own transports.
export function remoteRetry({ ssh, directory, installation, home, bin, json, key, login, scope, inspect }) {
  const dir = join(home, "retry-client")
  mkdirSync(dir, { mode: 0o700 })
  const identity = join(dir, "identity")
  const transport = newPublicKey(identity)
  const original = readFileSync(ssh.allowed, "utf8")
  const bind = (person = "ada", org = "north", id = installation.id) => {
    const command = `${bin} retry-serve ${directory.dir} ${person} ${org} ${id}`
    writeFileSync(ssh.allowed, `${original}restrict,command="${command}" ssh-ed25519 ${transport}\n`)
  }
  const endpoint = (id = installation.id) => {
    writeFileSync(
      join(dir, "endpoint.json"),
      JSON.stringify({ host: "127.0.0.1", port: ssh.port, user: ssh.user, installation: { id } }),
    )
  }
  endpoint()
  bind()
  writeFileSync(join(dir, "known_hosts"), `danube-retry ssh-ed25519 ${ssh.hostKey}\n`)
  const file = join(dir, "retry.json")
  const invoke = (args, denied) => {
    const p = spawnSync(bin, ["access", "retry", file, "--ssh", dir, ...args], {
      cwd: dir,
      env: { HOME: "/nonexistent", DANUBE_STATE: "/nonexistent", DANUBE_PORT: "auto", PATH: "/usr/bin" },
      encoding: "utf8",
      timeout: 30000,
    })
    if (p.error) throw p.error
    assert.equal(p.status, denied ? 2 : 0, p.stderr)
    if (denied) {
      assert.equal(p.stdout, "")
      assert.match(p.stderr, denied)
      return
    }
    assert.doesNotMatch(p.stdout, /"challenge"|"secret"|"signature"/)
    return JSON.parse(p.stdout)
  }
  const issue = (args) => {
    const invite = json("access", "invite", ...args)
    writeFileSync(file, JSON.stringify(invite) + "\n")
    return invite
  }
  const run = (digest, signer, denied) => invoke(["--expect", digest, "--key", signer], denied)
  const read = issue(inspect)
  invoke(["--plan"], /retry invitation/)
  json("access", "revoke", read.permission.id)
  issue(scope)
  run(invoke(["--plan"]).digest, login, /Remote retry/)
  const invite = issue(scope)
  const plan = invoke(["--plan"])
  assert.deepEqual(plan.permission, invite.permission)
  assert.deepEqual(plan.installation, installation)
  assert.match(plan.digest, /^[a-f0-9]{64}$/)
  const retry = (denied) => run(plan.digest, key, denied)
  run("f".repeat(64), key, /changed/)
  run(plan.digest, identity, /separate SSH/)
  const other = "e".repeat(64)
  endpoint(other)
  retry(/changed/)
  endpoint()
  for (const args of [["bob"], ["ada", "south"], ["ada", "north", other]]) {
    bind(...args)
    retry(/Remote retry/)
  }
  bind()
  return {
    id: invite.permission.id,
    retry,
    revoke() {
      json("access", "revoke", invite.permission.id)
      retry(/Remote retry/)
      console.log("Passed: separate signed SSH retry, exact receipt replay and revocation")
    },
  }
}
