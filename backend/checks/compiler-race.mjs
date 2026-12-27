import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdtempSync, watch } from "node:fs"
import { join } from "node:path"

// Stop the CLI after it has resolved its predecessor and Git commit.
// Scratch creation precedes isolated compilation. No production test hooks.
export async function interleaveCompilation({ cwd, env }, args, action, error) {
  const scratch = mkdtempSync(join(env.HOME, "scratch-"))
  const changes = watch(scratch)
  const ready = once(changes, "change", { signal: AbortSignal.timeout(15000) })
  const child = spawn(join(env.DANUBE_BACKEND, "danube"), args, {
    cwd,
    timeout: 60000,
    env: { ...env, TMPDIR: scratch },
  })
  const done = once(child, "close")
  let out = "",
    err = ""
  child.stdout.on("data", (chunk) => (out += chunk))
  child.stderr.on("data", (chunk) => (err += chunk))
  try {
    const [event, file] = await ready
    assert.equal(event, "rename")
    assert.match(file, /^danube-compile-/)
    assert.ok(child.kill("SIGSTOP"))
    assert.ok(existsSync(join(scratch, file)))
    action()
    assert.ok(child.kill(error ? "SIGCONT" : "SIGKILL"))
    const exit = await done
    assert.deepEqual(exit, error ? [2, null] : [null, "SIGKILL"], err || out)
    assert.equal(out, "")
    if (error) assert.match(err, error)
  } finally {
    changes.close()
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL")
      await done
    }
  }
}
