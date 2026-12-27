// Run in a private loopback namespace, with no host database or writable
// host paths. Exercise the service protocol independently of Casket/KVM.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, writeFileSync } from "node:fs"
import { createConnection } from "node:net"
import { setTimeout as delay } from "node:timers/promises"

const nonce = "e".repeat(64)
const input = Buffer.concat([Buffer.from(nonce), Buffer.alloc(32768, 0xff)])
input[64] = 0
input[65] = 10
writeFileSync("/input", input)
const start = () => {
  const child = spawn("/guestdb", [], { stdio: ["ignore", "pipe", "pipe"] })
  const exit = once(child, "exit")
  return { child, exit }
}
async function exchange(parts) {
  const socket = createConnection(8080, "127.0.0.1")
  try {
    await once(socket, "connect")
    for (const part of parts) {
      socket.write(part)
      await delay(1)
    }
    socket.end()
    const data = []
    for await (const chunk of socket) data.push(chunk)
    return Buffer.concat(data)
  } finally {
    socket.destroy()
  }
}
const { child, exit } = start()
try {
  for (let i = 0; ; i++) {
    try {
      assert.equal((await exchange([])).toString(), "ready\n")
      break
    } catch (error) {
      if (i >= 100 || child.exitCode !== null || error.code !== "ECONNREFUSED") throw error
      await delay(5)
    }
  }
  assert.ok(existsSync("/tmp/fixture.db"))
  assert.equal((await exchange(["e".repeat(63), "d"])).toString(), "missing\n")
  assert.deepEqual(await exchange([nonce.slice(0, 7), nonce.slice(7)]), input)
  assert.deepEqual(await exit, [0, null])
  assert.deepEqual(await start().exit, [10, null])
  console.log("Passed: guest database readiness, fragmented miss and exact binary hit, stale state refusal")
} finally {
  if (child.exitCode === null) child.kill()
}
