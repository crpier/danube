import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, readFileSync } from "node:fs"
import { release } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

// Each run gets a new kernel and root. Only one private ext4 test disk
// survives between boots. No network, host mounts, keys or source checkout.
export async function restoreVM({ home, server, archive, digest, archived, latest, activation }) {
  const dir = mkdtempSync(join(home, "vm-"))
  const prefix = process.env.DANUBE_VM_PREFIX ?? "/usr"
  assert.ok(prefix.startsWith("/"))
  const kernel = `/usr/lib/modules/${release()}/vmlinuz`
  const boots = new Set([readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()])
  execFileSync(
    "bash",
    [join(import.meta.dirname, "restore-vm.sh"), dir, server, archive, archived.args[0], latest.args[0]],
    {
      env: { PATH: "/usr/bin" },
      timeout: 30000,
    },
  )
  async function launch(disk, action, hash, pin = "") {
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
        "-nic",
        "none",
        "-L",
        join(prefix, "share/qemu"),
        "-machine",
        "q35,accel=kvm",
        "-cpu",
        "host",
        "-smp",
        "2",
        "-m",
        "512",
        "-kernel",
        kernel,
        "-initrd",
        pin ? disk : "cold",
        "-append",
        "console=ttyS0 quiet panic=-1",
        "-drive",
        `file=${disk}.raw,format=raw,if=virtio,cache=none`,
      ],
      {
        cwd: dir,
        env: { PATH: "/usr/bin", LD_LIBRARY_PATH: join(prefix, "lib") },
        timeout: 30000,
        killSignal: "SIGKILL",
      },
    )
    await once(vm, "spawn")
    const closed = once(vm, "close")
    vm.stderr.pipe(process.stderr, { end: false })
    let boot, start, divergence
    const records = []
    try {
      for await (const line of createInterface({ input: vm.stdout })) {
        if (line.startsWith("Boot: ")) {
          const [, id, uid] = line.split(" ")
          assert.match(id, /^[0-9a-f-]{36}$/)
          assert.ok(!boots.has(id))
          boots.add(id)
          boot = id
          assert.equal(uid, "1730")
          vm.stdin.write(`${(Date.now() / 1000).toFixed(3)} ${action} ${hash} ${pin}\n`)
        } else if (line === "Ready") {
          start = performance.now()
        } else if (line === `Completed: ${action}`) {
          assert.ok(boot && start)
          return { boot, records, divergence, ms: Math.ceil(performance.now() - start) }
        } else if (line.startsWith("{")) {
          records.push(line)
        } else if (line.startsWith("History divergence: ")) {
          divergence = line
        } else if (line.startsWith("Failed at line")) {
          throw new Error(`${action}: ${line}`)
        } else if (!line.includes(hash)) {
          process.stderr.write(`${line}\n`)
        }
      }
      throw new Error(`Guest ended before ${action} completed`)
    } finally {
      vm.kill("SIGKILL")
      await closed
    }
  }
  // Independent recovery sites: one has only the capture-time history;
  // the other has witnessed a subsequent change and must stay shut.
  const restored = await launch("restore", "restore", digest, archived.args[1])
  assert.equal(restored.records.length, 2)
  const [inspection, receipt] = restored.records.map((line) => JSON.parse(line))
  assert.equal(inspection.manifest, digest)
  assert.ok(inspection.age_seconds >= 0 && inspection.age_seconds <= 600)
  assert.equal(receipt.manifest, digest)
  assert.equal(receipt.history, archived.args[1])
  assert.equal(receipt.through_run, archived.data.runs)
  assert.deepEqual(receipt.capture, inspection.capture)
  const expected = createHash("sha256")
    .update(restored.records[1] + "\n")
    .digest("hex")
  const cold = await launch("restore", "audit", expected)
  assert.equal(cold.records.length, activation ? 4 : 2)
  const [state, history, roster, registration] = cold.records.map((line) => JSON.parse(line))
  assert.deepEqual(state.recovery, receipt)
  assert.equal(state.runs, archived.data.runs)
  assert.equal(state.active, 0)
  for (const name of ["commands", "receipts", "sign_ins", "session_ends", "job_access"]) {
    assert.deepEqual(history[name], archived.data[name])
  }
  if (activation) {
    assert.equal(roster.generation, receipt.generation)
    assert.equal(roster.revision, archived.data.roster)
    assert.match(roster.suspension, /^[a-f0-9]{64}$/)
    assert.equal(registration.activation, activation)
    assert.equal(registration.paused, true)
  } else {
    const { steps } = archived.data.notices
    assert.equal(steps.filter((s) => s.state === "unknown").length, 2)
    assert.equal(steps.filter((s) => s.state === "pending").length, 26)
    assert.deepEqual(history.notices, {
      ...archived.data.notices,
      steps: steps.map((s) => (s.state === "pending" ? { ...s, state: "suppressed" } : s)),
    })
  }
  const refused = await launch("reject", "reject", digest, latest.args[1])
  assert.equal(refused.records.length, 1)
  assert.match(
    refused.divergence,
    activation ? /prior roster observation missing/ : /notifications or inbox acknowledgments/,
  )
  assert.equal(JSON.parse(refused.records[0]).manifest, digest)
  const fenced = await launch("reject", "fenced", digest)
  assert.deepEqual(fenced.records, [])
  console.log(
    JSON.stringify({
      exercise: "restore-vm",
      scenario: activation ? "revocation" : "notifications",
      digest,
      expected,
      bytes: inspection.bytes,
      age_seconds: inspection.age_seconds,
      restore_ms: restored.ms,
      audit_ms: cold.ms,
      boots: [restored.boot, cold.boot, refused.boot, fenced.boot],
    }),
  )
}
