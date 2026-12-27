// Inspect the dedicated test worker's actual durable inventory. Scope every
// destructive fixture to an exact ID, never the entire native directory.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

const root = process.env.DANUBE_NATIVE_DIR
const dir = (id) => {
  assert.match(id, /^[a-f0-9]{64}$/)
  return join(root, "attempts", id)
}
const hash = (value) => createHash("sha256").update(value).digest("hex")
export const request = (id) => JSON.parse(readFileSync(join(dir(id), "request")))
export const state = (id) =>
  existsSync(join(dir(id), "result"))
    ? "exited"
    : existsSync(join(dir(id), "launch"))
      ? "running"
      : "created"
export const list = (filter) =>
  readdirSync(join(root, "attempts")).filter((id) => {
    try {
      return filter(request(id))
    } catch (e) {
      if (e.code !== "ENOENT") throw e
      return false
    }
  })
export const byRun = (run) => list((s) => s.run === run)
export const byWorker = (worker) => list((s) => s.worker === worker)
export const started = (id) => existsSync(join(dir(id), "consumed")) && state(id) === "running"
// Match each cumulative preview to its first observed file timestamp.
// Open once so a concurrent atomic replacement can't mix two versions.
export function previewTimes(id) {
  const source = new Map()
  const note = () => {
    let fd
    try {
      fd = openSync(join(dir(id), "preview"), "r")
      const { mtimeMs } = fstatSync(fd)
      const raw = readFileSync(fd, "utf8")
      const { stdout } = JSON.parse(raw.slice(raw.indexOf("\n") + 1))
      const lines = stdout.split("\n").length - 1
      if (!source.has(lines)) source.set(lines, mtimeMs)
    } catch (e) {
      if (e.code !== "ENOENT") throw e
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }
  const observer = watch(dir(id), (_, file) => {
    if (file === "preview") note()
  })
  note()
  return { source, close: () => observer.close() }
}
export const result = (id) => JSON.parse(readFileSync(join(dir(id), "result"))).record
export async function wait(fn) {
  const until = Date.now() + 30000
  for (;;) {
    const value = await fn()
    if (value) return value
    assert.ok(Date.now() < until, "native worker did not reach expected state")
    await delay(25)
  }
}
export function erase(...ids) {
  for (const id of ids) {
    if (!existsSync(dir(id))) continue
    if (state(id) === "running") {
      spawnSync("systemctl", ["--user", "stop", `danube-${id}.service`], { timeout: 5000 })
    }
    rmSync(dir(id), { recursive: true })
  }
}
export function alter(id, transform) {
  const path = join(dir(id), "request")
  const bytes = readFileSync(path)
  writeFileSync(path, JSON.stringify(transform(request(id))))
  return () => writeFileSync(path, bytes)
}
// Simulate an orphaned, never launched preparation, without a corresponding
// enrollment hold. It must still consume capacity and prevent substitution.
export function orphan(worker, image, run = randomUUID(), attempt = randomUUID()) {
  const raw = JSON.stringify({
    nonce: randomUUID(),
    host: readFileSync(join(root, "identity"), "utf8").trim(),
    worker,
    image,
    run,
    assignment: {
      job: "test",
      attempt,
      name: `danube-${run}-${attempt}`,
      script: "true",
      args: [""],
      recover: false,
      source: hash(run),
      container: "",
      files: [],
      exporting: false,
    },
  })
  const id = hash(raw)
  const temp = join(root, `fixture-${id}`)
  mkdirSync(temp, { mode: 0o700 })
  writeFileSync(join(temp, "request"), raw)
  renameSync(temp, dir(id))
  return id
}
