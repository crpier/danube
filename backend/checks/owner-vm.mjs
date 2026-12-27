import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, readFileSync } from "node:fs"
import { release } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

// Keep hosts alive across membership changes, handovers or QA shards.
// No disk, network device, controller credentials or shared filesystem.
export async function projectOwners(home, bin, mode = "shares") {
  const reviews = mode === "reviews"
  const catalog = mode === "catalog"
  const provenance = mode === "provenance"
  assert.ok(catalog || reviews || provenance || mode === "shares")
  const dir = mkdtempSync(join(home, "owners-"))
  const base = process.env.DANUBE_VM_PREFIX ?? "/usr"
  assert.ok(base.startsWith("/"))
  execFileSync("bash", [join(import.meta.dirname, "owner-vm.sh"), dir, bin], {
    timeout: 30000,
    env: { PATH: "/usr/bin" },
  })
  const guests = []
  async function stop() {
    for (const { vm, closed } of guests) {
      vm.kill("SIGKILL")
      await closed
    }
  }
  const keys = new Map()
  const hosts = new Map()
  const boots = new Set([readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()])
  async function start(team, sponsor, signer) {
    const vm = spawn(
      join(base, "bin/qemu-system-x86_64"),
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
        join(base, "share/qemu"),
        "-machine",
        "q35,accel=kvm",
        "-cpu",
        "host",
        "-m",
        "512",
        "-kernel",
        `/usr/lib/modules/${release()}/vmlinuz`,
        "-initrd",
        "initrd",
        "-append",
        "console=ttyS0 quiet panic=-1",
      ],
      {
        cwd: dir,
        env: { PATH: "/usr/bin", LD_LIBRARY_PATH: join(base, "lib") },
        timeout: catalog || provenance ? 600000 : 240000,
        killSignal: "SIGKILL",
      },
    )
    await once(vm, "spawn")
    guests.push({ vm, closed: once(vm, "close") })
    vm.stderr.pipe(process.stderr, { end: false })
    const lines = createInterface({ input: vm.stdout })[Symbol.asyncIterator]()
    async function expect(prefix) {
      const timer = setTimeout(() => vm.kill("SIGKILL"), provenance ? 60000 : 15000)
      try {
        for (;;) {
          const { value, done } = await lines.next()
          assert.ok(!done, `Missing ${team} ${prefix}`)
          if (value.startsWith(prefix)) return value.slice(prefix.length)
          assert.doesNotMatch(value, /Failed at line|Kernel panic/)
        }
      } finally {
        clearTimeout(timer)
      }
    }
    const boot = await expect("Boot: ")
    assert.match(boot, /^[0-9a-f-]{36}$/)
    assert.ok(!boots.has(boot))
    boots.add(boot)
    vm.stdin.write(team + "\n")
    if (catalog) vm.stdin.write(`${(Date.now() / 1000).toFixed(3)}\n`)
    for (const [id, uid] of [
      [sponsor, "1731"],
      [signer, "1732"],
    ]) {
      const [account, type, key] = (await expect("Public: ")).split(" ")
      assert.equal(account, uid)
      assert.equal(type, "ssh-ed25519")
      assert.match(key, /^[a-zA-Z0-9+/]{68}$/)
      keys.set(id, key)
      if (provenance) {
        assert.equal(await expect("Ready: "), team)
        const signed = []
        async function sign(dir, preview) {
          const { digest, context } = JSON.parse(preview)
          const { candidate, activation, commit, component } = context
          assert.equal(key, context.key)
          vm.stdin.write(`${candidate} ${component.alias} ${activation} ${commit}\n`)
          for (const name of ["candidate.json", "statement.json", "artifact.bin"]) {
            assert.equal(await expect("File: "), name)
            const data = readFileSync(join(dir, name))
            assert.ok(data.length <= 524288)
            vm.stdin.write(`${data.length}\n`)
            const encoded = data.toString("base64")
            assert.equal(await expect("Remaining: "), String(encoded.length))
            for (let offset = 0; offset < encoded.length; offset += 1024) {
              const end = Math.min(offset + 1024, encoded.length)
              vm.stdin.write(encoded.slice(offset, end) + "\n")
              assert.equal(await expect("Remaining: "), String(encoded.length - end))
            }
          }
          assert.equal(await expect("Preview: "), createHash("sha256").update(preview).digest("hex"))
          vm.stdin.write("0".repeat(64) + "\n")
          assert.equal(await expect("Signature: "), "refused")
          vm.stdin.write(digest + "\n")
          const signature = Buffer.from(await expect("Signature: "), "base64").toString()
          assert.match(signature, /^-----BEGIN SSH SIGNATURE-----/)
          signed.push({ alias: component.alias, statement: context.statement_sha256 })
          return signature
        }
        return { boot, key, signed, sign, stop }
      }
      if (catalog) {
        assert.equal(await expect("Ready: "), team)
        const request = async (q, status = "ok") => {
          const line = JSON.stringify(q) + "\n"
          assert.ok(Buffer.byteLength(line) <= 98304)
          vm.stdin.write(line)
          const result = JSON.parse(await expect("QA: "))
          assert.equal(result.status, status, `${q.action}: ${JSON.stringify(result)}`)
          if (status === "refused") assert.ok(!result.signature)
          return result
        }
        return { boot, key, request, stop }
      }
    }
    function encode(input) {
      const data = Buffer.from(typeof input === "string" ? input : JSON.stringify(input))
      assert.ok(data.length <= 16384)
      return (
        data
          .toString("base64")
          .match(/.{1,768}/g)
          .join("\n") + "\n.\n"
      )
    }
    async function send(site, packet, grant, digest = "plan") {
      assert.match(site, /^[a-f0-9]{64}$/)
      const command = `${(Date.now() / 1000).toFixed(3)} ${grant ? "share" : "membership"} ${site} ${digest}\n`
      vm.stdin.write(command + (grant ? encode(grant) : "") + encode(packet))
      const result = await expect("Reply: ")
      return result === "refused" ? null : JSON.parse(result)
    }
    async function review(revision, person, record, ballot, digest = "plan") {
      assert.match(revision, /^[a-f0-9]{64}$/)
      const kind = person === sponsor ? "review" : "replacement"
      const command = `${(Date.now() / 1000).toFixed(3)} ${kind} ${revision} ${digest}\n`
      vm.stdin.write(command + encode(record) + encode(ballot))
      const result = await expect("Review: ")
      return result === "refused" ? null : Buffer.from(result, "base64").toString()
    }
    hosts.set(team, { boot, send, review, sponsor, signer, shares: 0, memberships: 0 })
  }
  try {
    if (provenance) return await start("provenance", "robot")
    if (catalog) return await start("catalog", "owner")
    if (reviews) {
      for (const team of ["api", "web"]) await start(team, `${team}-owner`, `${team}-backup`)
    } else {
      await start("builders", "producer", "exporter")
      await start("apps", "consumer", "importer")
    }
    assert.equal(new Set(keys.values()).size, 4)
  } catch (error) {
    await stop()
    throw error
  }
  if (reviews) {
    const signed = []
    async function sign(revision, person, slot, record, ballot) {
      const host = hosts.get(slot)
      const preview = JSON.parse(await host.review(revision, person, record, ballot))
      assert.deepEqual(preview.policy, JSON.parse(record).policy)
      assert.deepEqual(preview.ballot, JSON.parse(ballot))
      assert.match(preview.digest, /^[a-f0-9]{64}$/)
      const changed = ballot.replace('"north"', '"south"')
      assert.notEqual(changed, ballot)
      assert.equal(await host.review(revision, person, record, changed, preview.digest), null)
      const signature = await host.review(revision, person, record, ballot, preview.digest)
      assert.match(signature, /^-----BEGIN SSH SIGNATURE-----/)
      signed.push({ person, slot, boot: host.boot, revision })
      return signature
    }
    return { keys, sign, signed, stop }
  }
  async function sign(site, packet, team, grant) {
    const host = hosts.get(team)
    const other = hosts.get(team === "builders" ? "apps" : "builders")
    const id = grant ? host.signer : host.sponsor
    if (grant) {
      assert.deepEqual(packet.grant, { ...grant, organization: { name: "north" } })
      assert.equal(packet.exporter.key, keys.get("exporter"))
      assert.equal(packet.importer.key, keys.get("importer"))
    } else {
      assert.deepEqual(
        packet.grants.map((g) => g.person.name),
        [host.signer],
      )
      assert.equal(packet.grants[0].key, keys.get(host.signer))
      assert.deepEqual(packet.grants[0].teams, [team])
    }
    const plan = await host.send(site, packet, grant)
    assert.deepEqual(plan?.request, packet)
    if (grant) {
      assert.equal(plan.checked_grant, true)
      assert.equal(plan.side, team === "builders" ? "export" : "import")
      const changed = structuredClone(grant)
      changed.input.attempt = "another"
      assert.equal(await host.send(site, packet, changed, plan.digest), null)
      // The opposite owner has its own digest even for the same packet.
      assert.equal(await other.send(site, packet, grant, plan.digest), null)
      host.shares++
    } else {
      host.memberships++
    }
    const result = await host.send(site, packet, grant, plan.digest)
    assert.equal(result?.person.name, id)
    assert.match(result.signature, /^-----BEGIN SSH SIGNATURE-----/)
    return result
  }
  function evidence() {
    const owners = Array.from(hosts, ([team, { boot, shares, memberships }]) => ({
      team,
      boot,
      shares,
      memberships,
    }))
    assert.deepEqual(
      owners.map((o) => [o.shares, o.memberships]),
      [
        [5, 1],
        [5, 2],
      ],
    )
    console.log(JSON.stringify({ exercise: "project-owners", owners }))
  }
  return { keys, sign, evidence, stop }
}
