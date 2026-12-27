import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { release } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

// Restricted user networking: one loopback forward to the guest's forced
// command. Only the reboot fixture attaches a private ext4 test disk.
export async function workerVM({ bin, dir, log, build = false, disk = "" }) {
  const prefix = process.env.DANUBE_VM_PREFIX ?? "/usr"
  assert.ok(prefix.startsWith("/"))
  const kernel = `/usr/lib/modules/${release()}/vmlinuz`
  const env = { PATH: "/usr/bin", DANUBE_NATIVE_DIR: process.env.DANUBE_NATIVE_DIR }
  let port
  if (disk === "reopen") {
    port = JSON.parse(readFileSync(join(dir, "endpoint.json"))).port
  } else {
    if (disk) {
      assert.equal(disk, "fresh")
      execFileSync(
        "mkfs.ext4",
        ["-q", "-E", "lazy_itable_init=0,lazy_journal_init=0", join(dir, "worker.raw"), "64M"],
        { env },
      )
    }
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "identity")], { env })
    execFileSync("bash", [join(import.meta.dirname, "worker-vm.sh"), dir, bin], { env, timeout: 30000 })
    const listener = createServer()
    listener.listen(0, "127.0.0.1")
    await once(listener, "listening")
    port = listener.address().port
    listener.close()
    await once(listener, "close")
  }
  const vm = spawn(
    join(prefix, "bin/qemu-system-x86_64"),
    [
      "-nodefaults",
      "-no-user-config",
      "-no-reboot",
      "-display",
      "none",
      "-serial",
      "stdio",
      "-L",
      join(prefix, "share/qemu"),
      "-machine",
      "q35,accel=kvm",
      "-cpu",
      "host",
      "-smp",
      "2",
      "-m",
      "1024",
      "-kernel",
      kernel,
      "-initrd",
      "initrd",
      "-append",
      "console=ttyS0 quiet panic=-1",
      ...(disk ? ["-drive", "file=worker.raw,format=raw,if=virtio,cache=none"] : []),
      "-netdev",
      `user,id=host,restrict=on,ipv6=off,hostfwd=tcp:127.0.0.1:${port}-:22`,
      "-device",
      "virtio-net-pci,netdev=host,romfile=",
    ],
    { cwd: dir, env: { PATH: "/usr/bin", LD_LIBRARY_PATH: join(prefix, "lib") }, timeout: 180000 },
  )
  await once(vm, "spawn")
  const stop = async () => {
    if (!vm.pid || vm.exitCode !== null || vm.signalCode) return
    const done = once(vm, "exit")
    vm.kill("SIGKILL")
    await done
  }
  vm.stderr.on("data", log)
  vm.stdout.on("data", log)
  const lines = createInterface({ input: vm.stdout })[Symbol.asyncIterator]()
  const expect = async (prefix) => {
    const timer = setTimeout(() => vm.kill("SIGKILL"), 15000)
    try {
      for (;;) {
        const { done, value } = await lines.next()
        assert.ok(!done, `VM stopped before ${prefix}`)
        if (value.startsWith(prefix)) return value.slice(prefix.length)
      }
    } finally {
      clearTimeout(timer)
    }
  }
  try {
    await expect("UTC requested")
    vm.stdin.write(`${(Date.now() / 1000).toFixed(3)} ${build ? "build" : "default"} ${disk}\n`)
    const clock = Number(await expect("Clock: "))
    assert.ok(Math.abs(Date.now() - clock * 1000) < 100, "Guest clock out of sync")
    const [boot, uid] = (await expect("Boot: ")).split(" ")
    assert.match(boot, /^[0-9a-f-]{36}$/)
    assert.notEqual(boot, readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim())
    assert.equal(uid, "1729")
    const key = await expect("Key: ")
    assert.match(key, /^ssh-ed25519 [a-zA-Z0-9+/]{68}$/)
    const enrolled = JSON.parse(await expect("Enrollment: "))
    assert.match(enrolled.id, /^[0-9a-f]{64}$/)
    assert.equal(enrolled.slots, 1)
    assert.equal(enrolled.budget, build ? "build" : undefined)
    await expect("Server listening on 10.0.2.15 port 22")
    const endpoint = { host: "127.0.0.1", port, user: "runner", worker: enrolled.id }
    for (const [file, value] of [
      ["known_hosts", `danube-worker ${key}\n`],
      ["endpoint.json", JSON.stringify(endpoint)],
    ]) {
      if (disk === "reopen") assert.equal(readFileSync(join(dir, file), "utf8"), value)
      else writeFileSync(join(dir, file), value)
    }
    const admin = async (...args) => {
      assert.ok(disk && args.every((value) => /^[a-z0-9-]+$/.test(value)))
      vm.stdin.write(`admin:${args.join(" ")}\n`)
      const reply = await expect("Admin: ")
      return reply === "refused" ? null : JSON.parse(reply)
    }
    const running = async () => {
      vm.stdin.write("running\n")
      const container = await expect("Running: ")
      if (container === "none") return
      assert.match(container, /^[0-9a-f]{64}$/)
      return container
    }
    const client = async (container) => {
      assert.match(container, /^[0-9a-f]{64}$/)
      vm.stdin.write(`client:${container}\n`)
      return (await expect("Client: ")) === "yes"
    }
    const fault = async (action, container) => {
      assert.equal(disk, "reopen")
      assert.match(action, /^(missing|restore|result|clear|block|release)$/)
      assert.match(container, /^[0-9a-f]{64}$/)
      vm.stdin.write(`fault:${action}:${container}\n`)
      assert.equal(await expect("Fault: "), action)
    }
    const retired = async (expected, service = "fixture", status = enrolled) => {
      vm.stdin.write("inventory\n")
      assert.equal(await expect("Attempts: "), "0")
      assert.equal(await expect("Detached: "), "0")
      assert.deepEqual(JSON.parse(await expect("Status: ")), status)
      assert.equal(await expect("Records: "), String(expected.size))
      const observed = new Map()
      const containers = new Set()
      for (let i = 0; i < expected.size; i++) {
        const record = JSON.parse(await expect("Record: "))
        assert.equal(record.phase, "retired")
        assert.equal(record.start_issued, true)
        assert.equal(record.worker, enrolled.id)
        assert.equal(record.engine, enrolled.engine)
        assert.equal(record.service, service)
        observed.set(record.bound.attempt, record.bound.run)
        containers.add(record.bound.container)
      }
      assert.deepEqual(observed, expected)
      assert.equal(containers.size, expected.size)
      return containers
    }
    const skew = async (ms) => {
      vm.stdin.write(`utc:${((Date.now() + ms) / 1000).toFixed(3)}\n`)
      const observed = Number(await expect("Clock: "))
      assert.ok(Math.abs(Date.now() + ms - observed * 1000) < 100)
    }
    return { stop, retired, running, client, fault, boot, uid, worker: enrolled.id, skew, admin }
  } catch (error) {
    await stop()
    throw error
  }
}
