// Run only inside a fresh namespace with the exact candidate archive.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { createInterface } from "node:readline"

const kit = resolve("kit")
const state = resolve("state")
mkdirSync(state, { mode: 0o700 })
const controller = `${kit}/danube-controller`
const options = {
  cwd: state,
  env: {
    HOME: "/tmp", PATH: "/usr/bin:/bin", LD_LIBRARY_PATH: "/lib:/usr/lib",
    DANUBE_BACKEND: kit, DANUBE_STATE: state, DANUBE_EVALUATOR: `${kit}/danube-evaluate`,
    DANUBE_WASMTIME_LIB: "/usr/lib",
  },
}
const doctor = () => JSON.parse(execFileSync(`${kit}/danube`, ["doctor"], options))
execFileSync(controller, ["bootstrap"], options)
const initial = doctor()
assert.equal(initial.transport, "stdio")
assert.equal(initial.controller.runs, 0)
options.env.DANUBE_PORT = "auto"
for (let start = 1; start <= 2; start++) {
  const server = spawn(controller, ["serve", `${kit}/web`], { ...options, stdio: ["ignore", "pipe", "inherit"] })
  const stopped = once(server, "exit")
  try {
    const [url] = await once(createInterface({ input: server.stdout }), "line", { signal: AbortSignal.timeout(10000) })
    const live = doctor()
    assert.equal(live.transport, "loopback")
    assert.deepEqual(live.controller, initial.controller)
    assert.equal((await fetch(`${url}/health`)).status, 401)
    for (const name of ["index.html", "danube.svg", "assets/index.js", "assets/index.css"]) {
      const response = await fetch(new URL(name === "index.html" ? "/" : `/${name}`, url))
      assert.equal(response.status, 200)
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), readFileSync(`${kit}/web/${name}`))
    }
    console.log(`Start ${start}: CLI, controller, authorization and packaged viewer verified`)
  } finally {
    server.kill("SIGKILL")
    await stopped
  }
}
execFileSync(controller, ["audit"], options)
