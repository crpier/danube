// Temporary loopback sshd, isolated from the account's normal SSH keys
// and configuration. The caller owns a private directory under the real
// account home so sshd StrictModes can verify the authorized key path.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { userInfo } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

export async function sshWorker({ bin, runtime, supervisor, home, dir, worker, log }) {
  assert.notEqual(process.getuid(), 0)
  for (const path of [bin, home, runtime, supervisor, dir]) assert.match(path, /^\/[a-zA-Z0-9_./-]+$/)
  const user = userInfo().username
  const host = join(home, "host")
  const key = join(dir, "identity")
  for (const path of [host, key])
    execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path])
  const authorize = (name) =>
    writeFileSync(
      join(home, "allowed"),
      `restrict,command="${bin} worker ${runtime} ${supervisor}" ${readFileSync(`${name}.pub`, "utf8")}`,
      { mode: 0o600 },
    )
  const pin = (name) =>
    writeFileSync(
      join(dir, "known_hosts"),
      `danube-worker ${readFileSync(`${name}.pub`, "utf8").split(" ").slice(0, 2).join(" ")}\n`,
    )
  authorize(key)
  pin(host)
  const listener = createServer()
  listener.listen(0, "127.0.0.1")
  await once(listener, "listening")
  const { port } = listener.address()
  listener.close()
  await once(listener, "close")
  const endpoint = (id) =>
    writeFileSync(join(dir, "endpoint.json"), JSON.stringify({ host: "127.0.0.1", port, user, worker: id }))
  endpoint(worker)
  writeFileSync(
    join(home, "sshd_config"),
    `ListenAddress 127.0.0.1
Port ${port}
HostKey ${host}
PidFile ${home}/pid
AuthorizedKeysFile ${home}/allowed
AllowUsers ${user}
UsePAM no
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
PermitUserRC no
PermitTTY no
DisableForwarding yes
PermitRootLogin no
LogLevel INFO
`,
  )
  const sshd = spawn("/usr/bin/sshd", ["-D", "-e", "-f", join(home, "sshd_config")], {
    cwd: home,
    env: { PATH: "/usr/bin" },
    stdio: ["ignore", "ignore", "pipe"],
  })
  const stop = async () => {
    if (sshd.exitCode !== null || sshd.signalCode || !sshd.pid) return
    const done = once(sshd, "exit")
    sshd.kill()
    await done
  }
  try {
    sshd.stderr.on("data", log)
    const ready = createInterface({ input: sshd.stderr })
    const [line] = await once(ready, "line", { signal: AbortSignal.timeout(5000) })
    assert.match(line, /Server listening on 127.0.0.1/)
    return { stop, pin, endpoint, authorize, key, host }
  } catch (error) {
    await stop()
    throw error
  }
}
