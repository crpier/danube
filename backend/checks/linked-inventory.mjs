import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import * as native from "./native.mjs"
import { workerVM } from "./worker-vm.mjs"

if (import.meta.main) {
  execFileSync(process.execPath, [join(import.meta.dirname, "linked.mjs"), "--inventory"], {
    stdio: "inherit",
  })
}

export async function linkedInventory({
  state,
  cwd,
  cli,
  bin,
  driver,
  generation,
  pin,
  image,
  controller,
  verifier,
  remember,
}) {
  const json = (...args) => JSON.parse(cli(args))
  json("workers", "invite", generation, "0", pin, image)
  json("workers", "allow", generation, "1", pin, image)
  const pipeline = (name, body) =>
    writeFileSync(
      join(cwd, `danube/pipelines/${name}.blood`),
      `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    plan.stages.push(ci.Stage { label:"Build",tasks:[${body}] })
}`,
    )
  const sweep = ["older", "previous", "discard"]
  const withVM = process.env.DANUBE_TEST_WORKER_VM === "1"
  pipeline(
    "seeds",
    ["keep", "remove", ...sweep, ...(withVM ? ["remote"] : [])]
      .map(
        (id) =>
          `ci.Task { id:"${id}",label:"${id}",artifact:"payload",script:r#"echo ${id} > "$DANUBE_ARTIFACT""# }`,
      )
      .join(","),
  )
  for (const [name, seconds] of [
    ["leased", 14],
    ["sustained", 46],
    ["parallel", 56],
  ]) {
    pipeline(
      name,
      `ci.Task { id:"long",label:"Use input",mounts:[ci.materialize(ci.imported("seed"),"seed")],
      artifact:"copy",script:r#"sleep ${seconds}; cp seed "$DANUBE_ARTIFACT""# }`,
    )
  }
  const source = json("check", "--pipeline", "seeds", "--enqueue").run
  remember(source)
  cli(["supervise", "--once"])
  const seeds = new Map(json("status", source).jobs.map((j) => [j.id, j.artifact.digest]))
  const keep = seeds.get("keep")
  const remove = seeds.get("remove")
  const expire = (job, digest) => ["expire-artifact", source, job, digest, "0", "cleanup"]
  const preview = ["prune-artifact", remove]
  assert.match(cli([...preview, "--wait", "5"], 2), /Set DANUBE_PORT/)
  const held = () => json("workers", "budget", pin).held
  const api = spawn(controller, ["serve"], {
    cwd: state,
    env: verifier,
    stdio: ["ignore", "pipe", "inherit"],
  })
  const stop = async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exit = once(child, "exit")
    child.kill("SIGKILL")
    await exit
  }
  const flock = (args, code = 0) => {
    const p = spawnSync("/usr/bin/flock", args, { timeout: 11000, encoding: "utf8" })
    assert.equal(p.status, code, p.stderr)
  }
  let vm, peer
  const startPeer = async () => {
    const dir = join(driver.HOME, "peer")
    mkdirSync(dir, { mode: 0o700 })
    vm = await workerVM({ bin, dir, build: true, log: () => {} })
    const env = { ...driver, DANUBE_LINK_DIR: undefined, DANUBE_WORKER_DIR: dir }
    const read = (...args) => JSON.parse(cli(args, 0, env))
    const info = read("doctor", "--worker").worker
    assert.notEqual(info.pin, pin)
    read("workers", "allow", generation, "2", info.pin, info.image)
    const digest = seeds.get("remote")
    const { run } = read(
      "check",
      "--pipeline",
      "parallel",
      "--import",
      "seed",
      source,
      "remote",
      digest,
      "--enqueue",
    )
    peer = spawn(bin, ["supervise", "--once"], { cwd, env, stdio: ["ignore", "ignore", "inherit"] })
    const exit = once(peer, "exit", { signal: AbortSignal.timeout(75000) })
    const slots = () => json("workers", "budget", info.pin).held
    const container = await native.wait(async () => {
      assert.equal(peer.exitCode, null)
      return vm.running()
    })
    const active = slots()
    assert.equal(active.length, 1)
    assert.equal(active[0].run, run)
    const attempt = active[0].attempt
    return {
      async check() {
        assert.equal(await vm.running(), container)
        assert.deepEqual(slots(), active)
      },
      async finish() {
        assert.equal((await exit)[0], 0)
        const status = read("status", run)
        assert.equal(status.conclusion, "succeeded")
        assert.equal(status.jobs[0].attempt, attempt)
        assert.equal(status.jobs[0].artifact.digest, digest)
        assert.deepEqual(slots(), [])
        const retired = await vm.retired(new Map([[attempt, run]]), "")
        assert.deepEqual(retired, new Set([container]))
        return { boot: vm.boot, run, attempt, container, digest }
      },
    }
  }
  try {
    await once(createInterface({ input: api.stdout }), "line", { signal: AbortSignal.timeout(10000) })
    driver.DANUBE_PORT = "auto"
    for (const mode of ["sustained", "single", "stall"]) {
      const stall = mode === "stall"
      const { run } = json(
        "check",
        "--pipeline",
        mode === "sustained" ? mode : "leased",
        "--import",
        "seed",
        source,
        "keep",
        keep,
        "--enqueue",
      )
      remember(run)
      const parallel = withVM && mode === "sustained" ? await startPeer() : undefined
      const supervisor = spawn(bin, ["supervise", "--once"], {
        cwd,
        env: { ...driver, DANUBE_LINK_INVENTORY: "renewed" },
        stdio: ["ignore", "ignore", "pipe"],
      })
      const exit = once(supervisor, "exit", { signal: AbortSignal.timeout(75000) })
      let log = ""
      supervisor.stderr.on("data", (chunk) => (log += chunk))
      try {
        const id = await native.wait(() => {
          assert.equal(supervisor.exitCode, null, log)
          return native.byRun(run).find(native.started)
        })
        const lease = () =>
          JSON.parse(readFileSync(join(process.env.DANUBE_NATIVE_DIR, "attempts", id, "lease"))).grant
        assert.equal(lease().step, 0)
        assert.match(cli(["prune-artifact", keep], 2), /Cannot prune/)
        if (mode === "sustained") {
          // Ordinary CLI requests, without pausing the driver or consulting
          // the lease to schedule them. Spread actions beyond one polling sleep.
          const attempt = lease().launch.attempt
          const steps = []
          const operation = async (args) => {
            await delay(350)
            const result = json(...args, "--wait", "9")
            assert.equal(native.state(id), "running")
            assert.equal(held()[0].attempt, attempt)
            await parallel?.check()
            steps.push(lease().step)
            return result
          }
          assert.match(cli([...preview, "--wait", "1"], 2), /Inventory wait expired/)
          assert.match(cli([...expire("keep", keep), "--wait", "9"], 2), /Cannot expire/)
          if (parallel) {
            assert.match(cli([...expire("remote", seeds.get("remote")), "--wait", "9"], 2), /Cannot expire/)
          }
          for (const job of sweep) {
            const digest = seeds.get(job)
            const prune = ["prune-artifact", digest]
            assert.equal((await operation(expire(job, digest))).expired, true)
            const plan = await operation(prune)
            assert.equal(plan.live, 0)
            assert.equal(plan.present, true)
            assert.equal((await operation([...prune, "--expect", plan.generation])).present, false)
            assert.ok(!existsSync(join(state, "objects/artifacts", digest)))
          }
          assert.equal(new Set(steps).size, 9)
          assert.equal((await exit)[0], 0, log)
          const status = json("status", run)
          const [job] = status.jobs
          assert.equal(status.conclusion, "succeeded")
          assert.equal(job.attempt, attempt)
          assert.equal(job.lease.expired, false)
          assert.ok(job.lease.renewals >= steps.at(-1))
          assert.equal(job.artifact.digest, keep)
          assert.deepEqual(held(), [])
          const remote = await parallel?.finish()
          console.log(
            JSON.stringify({
              exercise: "sustained-inventory",
              run,
              attempt,
              steps,
              lease: job.lease,
              remote,
            }),
          )
          continue
        }
        // Stop in the first unlocked polling sleep with the journal still
        // locked. No changes to the worker or controller clock.
        flock(["-x", "-w", "9", state, "/usr/bin/kill", "-STOP", String(supervisor.pid)])
        const grant = lease()
        assert.equal(grant.step, 1)
        assert.equal(grant.launch.run, run)
        const attempt = grant.launch.attempt
        const journal = join(state, "locks", `cleanup-${attempt}`)
        flock(["-n", "-x", join(state, "locks"), "/usr/bin/true"], 1)
        flock(["-n", "-s", journal, "/usr/bin/true"], 1)
        const before = held()
        assert.equal(before.length, 1)
        assert.equal(before[0].attempt, attempt)
        if (!stall) {
          const raw = readFileSync(journal, "utf8")
          try {
            writeFileSync(journal, raw.replace(pin, "0".repeat(64)))
            assert.match(cli(preview, 2), /Cannot prune/)
          } finally {
            writeFileSync(journal, raw)
          }
          assert.match(cli(expire("keep", keep), 2), /Cannot expire/)
          assert.equal(json(...expire("remove", remove)).expired, true)
          const plan = json(...preview)
          assert.equal(plan.live, 0)
          assert.equal(json(...preview, "--expect", plan.generation).present, false)
          assert.ok(!existsSync(join(state, "objects/artifacts", remove)))
          assert.equal(native.state(id), "running")
        } else {
          // Model a maintenance stall past the acknowledged deadline.
          // The remote watchdog remains in charge and releases no slot.
          await native.wait(() => native.state(id) === "exited")
          assert.equal(native.result(id).execution.expired, true)
          assert.equal(json("status", run).revision, 3)
        }
        assert.deepEqual(held(), before)
        supervisor.kill("SIGCONT")
        assert.equal((await exit)[0], 0, log)
        const status = json("status", run)
        const [job] = status.jobs
        assert.equal(job.attempt, attempt)
        assert.equal(job.lease.expired, stall)
        assert.equal(status.conclusion, stall ? "failed" : "succeeded")
        if (stall) {
          assert.equal(job.lease.renewals, 1)
          assert.equal(job.artifact, undefined)
        } else {
          assert.ok(job.lease.renewals >= 2)
          assert.equal(job.artifact.digest, keep)
        }
        assert.deepEqual(held(), [])
        console.log(
          JSON.stringify({ exercise: "linked-lease-inventory", run, attempt, stall, lease: job.lease }),
        )
      } finally {
        await stop(supervisor)
      }
    }
  } finally {
    delete driver.DANUBE_PORT
    if (peer) await stop(peer)
    await vm?.stop()
    await stop(api)
  }
  execFileSync(controller, ["audit"], { cwd: state, env: verifier })
}
