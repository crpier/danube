// Real Git smart HTTP over TLS, with the server and client sharing a
// loopback-only network namespace. The CA exists only for this exercise.
import assert from "node:assert/strict"
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes, X509Certificate } from "node:crypto"
import { once } from "node:events"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:https"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"

const inside = import.meta.filename === "/remote.mjs"
const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const bin = join(root, "danube")
const controller = join(root, "danube-controller")
const home = inside ? process.env.HOME : mkdtempSync(join(tmpdir(), "danube-remote-"))
const state = join(home, "state")
const defs = join(home, "defs")
const env = {
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  DANUBE_STATE: state,
  DANUBE_GIT_WRAP_KEY: join(home, "git-wrap"),
  DANUBE_GIT_HISTORY: join(home, "git-history"),
  DANUBE_TEST_BUNDLE: root,
  DANUBE_BACKEND: root,
  DANUBE_EVALUATOR: join(root, "danube-evaluate"),
}
for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
  assert.ok(process.env[name]?.startsWith("/"))
  env[name] = process.env[name]
}
const git = (cwd, ...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Tests", "-c", "user.email=tests@example.test", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim()
function commit(dir) {
  git(dir, "add", ".")
  git(dir, "commit", "-qm", "fixture")
  return git(dir, "rev-parse", "HEAD")
}
const reference = "refs/tags/release/v1"
const url = "https://git.example.test:8443/group/project.git"
const privateURL = "https://git.example.test:8443/group/private.git"
const credentialPath = (id) => join(state, `git-read-${id}.sealed`)
const selectionPath = (id) => join(state, `git-read-${id}.current`)
const basic = (token) => Buffer.from(`ci:${token}`).toString("base64")
function checkExcluded(root, tokens) {
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = join(entry.parentPath, entry.name)
    const bytes = readFileSync(file)
    for (const value of tokens) assert.ok(!bytes.includes(value), `Unexpected Git credential in ${file}`)
  }
}
const run = promisify(execFile)

async function exercise({
  format,
  source,
  mirror,
  activation,
  tag,
  reviewed,
  head,
  other,
  original,
  scheduled,
  privateID,
  wrongPin,
}) {
  const requests = []
  let transfers = 0
  let watching = false
  let intervene
  let mode = "normal"
  let token = randomBytes(32).toString("hex")
  const firstToken = token
  const server = createServer(
    { cert: readFileSync(join(home, "ca")), key: readFileSync(join(home, "key")) },
    async (req, res) => {
      assert.equal(req.headers.host, "git.example.test:8443")
      const privateRead = req.url.startsWith("/group/private.git/")
      if (privateRead) assert.ok(req.headers.authorization === `Basic ${basic(token)}`)
      else assert.ok(!req.headers.authorization)
      assert.equal(req.headers.cookie, undefined)
      requests.push(req.url)
      if (mode === "redirect") {
        res.writeHead(302, { Location: `${url}/redirect` })
        return res.end()
      }
      const [path, query = ""] = req.url.replace("/group/private.git/", "/group/project.git/").split("?")
      assert.ok(["/group/project.git/info/refs", "/group/project.git/git-upload-pack"].includes(path))
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const input = Buffer.concat(chunks)
      if (input.includes("command=fetch") || input.includes("want ")) transfers++
      if (mode === "pause") {
        mode = "normal"
        for (const action of ["pause", "unpause"]) {
          execFileSync(bin, [action, branch, activation], { cwd: home, env, stdio: "pipe" })
        }
      }
      const result = spawnSync("/usr/bin/git", ["http-backend"], {
        input,
        cwd: home,
        env: {
          ...env,
          GIT_PROJECT_ROOT: source,
          GIT_HTTP_EXPORT_ALL: "1",
          GIT_PROTOCOL: req.headers["git-protocol"] ?? "",
          PATH_INFO: path.slice("/group/project.git".length),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers["content-type"] ?? "",
          CONTENT_LENGTH: String(input.length),
          QUERY_STRING: query,
        },
      })
      assert.equal(result.status, 0, result.stderr.toString())
      const i = result.stdout.indexOf("\r\n\r\n")
      assert.ok(i > 0)
      for (const header of result.stdout.subarray(0, i).toString().split("\r\n")) {
        const [name, value] = header.split(": ")
        assert.notEqual(name, "Status", value)
        res.setHeader(name, value)
      }
      if (mode === "move" && input.includes("command=ls-refs")) {
        git(source, "update-ref", "refs/heads/main", head)
        mode = "normal"
      }
      if (intervene && input.includes("command=ls-refs")) {
        const action = intervene
        intervene = undefined
        await action()
      }
      res.end(result.stdout.subarray(i + 4))
      if (watching && input.includes("command=ls-refs")) {
        watching = false
        server.emit("observed")
      }
    },
  )
  server.listen(8443, "127.0.0.1")
  await once(server, "listening")
  const call = async (args, code = 0) => {
    requests.length = 0
    const proc = await run(bin, args, { env, cwd: mirror, timeout: 30000 }).catch((e) => e)
    for (const value of [token, basic(token)]) {
      assert.ok(!proc.stderr?.includes(value) && !proc.stdout?.includes(value))
    }
    assert.equal(proc.code ?? 0, code, `${args.join(" ")}: ${proc.stderr}`)
    if (code === 2) {
      assert.equal(proc.stdout, "")
      return proc.stderr
    }
    if (args[0] === "git-credential" && args[3] === "--remove") return assert.equal(proc.stdout, "")
    return JSON.parse(proc.stdout)
  }
  const branch = `branch-${format}`
  const release = `tag-${format}`
  const dest = `refs/danube/git/${activation}`
  const tagDest = `refs/danube/git/${tag}`
  const fetch = ["poll", branch, "--fetch", activation]
  const plain = ["poll", branch]
  const receipt = ["verdict", branch, activation, head]
  const tagged = ["poll", release, "--fetch", tag]
  const tip = ["poll", branch, "--tip", activation]
  const watch = ["poll", branch, "--watch", activation, "--interval", "5"]
  const releaseTip = ["poll", release, "--tip", tag]
  let service
  try {
    if (format === "sha256") {
      service = spawn(controller, ["serve"], { env, cwd: state, stdio: ["ignore", "pipe", "inherit"] })
      await once(createInterface({ input: service.stdout }), "line", { signal: AbortSignal.timeout(5000) })
      env.DANUBE_PORT = "auto"
    }
    const name = `private-${format}`
    const file = credentialPath(privateID)
    const selection = selectionPath(privateID)
    const revisionOf = () => createHash("sha256").update(readFileSync(file)).digest("hex")
    const read = ["poll", name, "--tip", privateID]
    const pull = ["poll", name, "--fetch", privateID]
    const expires = Math.floor(Date.now() / 1000) + 3600
    const wrap = env.DANUBE_GIT_WRAP_KEY
    const key = readFileSync(wrap, "utf8")
    const manage = ["git-credential", name, privateID]
    const historyDir = env.DANUBE_GIT_HISTORY
    const journal = join(historyDir, `git-read-${privateID}.json`)
    const readHistory = async (witness) => {
      const log = await call([...manage, "--history", ...(witness ? ["--expect", witness] : [])])
      assert.equal(log.activation, privateID)
      assert.equal(log.directory, createHash("sha256").update(historyDir).digest("hex"))
      let head = ""
      for (const row of log.entries) {
        assert.equal(row.previous, head)
        assert.ok(row.at > 0)
        head = createHash("sha256")
          .update(`danube-git-read-history-v1:${privateID}:${log.directory}:${JSON.stringify(row)}\n`)
          .digest("hex")
      }
      assert.equal(log.head, head)
      return log
    }
    const status = async (expected) => {
      assert.deepEqual(await call([...manage, "--status"]), { activation: privateID, ...expected })
      assert.equal(requests.length, 0)
    }
    const document = () =>
      JSON.stringify({ activation: privateID, url: privateURL, username: "ci", token, expires })
    function pipe(input, replace, reason, shell = false) {
      const args = [...manage, "--install", "-"]
      if (replace) args.push("--replace", replace)
      const options = { input, env, cwd: mirror, encoding: "utf8", timeout: 5000 }
      const proc = shell
        ? spawnSync("/usr/bin/bash", ["-c", 'cat | "$@"', "pipe", bin, ...args], options)
        : spawnSync(bin, args, options)
      for (const value of [key, token, basic(token)]) {
        assert.ok(!proc.stdout.includes(value) && !proc.stderr.includes(value))
      }
      assert.equal(proc.status, reason ? 2 : 0, proc.stderr)
      if (reason) {
        assert.equal(proc.stdout, "")
        return assert.match(proc.stderr, reason)
      }
      const revision = revisionOf()
      assert.equal(readFileSync(selection, "utf8"), revision)
      assert.deepEqual(JSON.parse(proc.stdout), { activation: privateID, revision })
      return revision
    }
    async function install({ patch = {}, id = privateID, replace, reason, mode = 0o600 } = {}) {
      const input = join(home, "read.json")
      writeFileSync(
        input,
        JSON.stringify({ activation: id, url: privateURL, username: "ci", token, expires, ...patch }),
        { mode, flag: "wx" },
      )
      try {
        const args = ["git-credential", id === privateID ? name : `wrong-${format}`, id, "--install", input]
        if (replace) args.push("--replace", replace)
        const result = await call(args, reason ? 2 : 0)
        if (reason) return assert.match(result, reason)
        const sealed = readFileSync(credentialPath(id))
        assert.deepEqual(result, {
          activation: id,
          revision: createHash("sha256").update(sealed).digest("hex"),
        })
        assert.ok(!sealed.includes(token) && !sealed.includes(key) && !sealed.includes(basic(token)))
        return result.revision
      } finally {
        rmSync(input)
      }
    }
    const denied = async (args = read) => {
      assert.match(await call(args, 2), /advertisement|Cannot fetch reviewed/)
      assert.equal(requests.length, 0)
    }
    await denied()
    await status({ status: "missing" })
    const inputArgs = [...manage, "--install", "-"]
    const refused = { env: { ...env, SHELL: "/usr/bin/bash" }, cwd: mirror, encoding: "utf8", timeout: 5000 }
    const redirected = spawnSync("/usr/bin/bash", ["-c", 'exec "$@" < "$HOME/ca"', "file", bin, ...inputArgs], refused)
    assert.equal(redirected.status, 2, redirected.stderr)
    assert.match(redirected.stderr, /Pipe the credential JSON/)
    const tty = spawnSync(
      "/usr/bin/script",
      ["-qec", `exec "$DANUBE_BACKEND/danube" ${inputArgs.join(" ")}`, "/dev/null"],
      refused,
    )
    assert.equal(tty.status, 2, tty.stderr)
    assert.match(tty.stdout, /Pipe the credential JSON/)
    pipe("", undefined, /Cannot seal/)
    pipe(`${document()}${document()}`, undefined, /Cannot seal/)
    pipe(document().padEnd(4097), undefined, /4096/)
    assert.equal(existsSync(file), false)
    for (const patch of [
      { activation },
      { url },
      { expires: 1 },
      { expires: expires + 86400 },
      { username: "ci:other" },
      { token: `${token}\n` },
      { extra: true },
    ]) {
      await install({ patch, reason: /Cannot seal/ })
      await denied()
    }
    await install({ mode: 0o644, reason: /Cannot seal/ })
    chmodSync(wrap, 0o644)
    await install({ reason: /Cannot seal/ })
    chmodSync(wrap, 0o600)
    for (const dir of ["", "relative", state, home]) {
      env.DANUBE_GIT_HISTORY = dir
      await install({ reason: /DANUBE_GIT_HISTORY/ })
    }
    env.DANUBE_GIT_HISTORY = historyDir
    chmodSync(historyDir, 0o750)
    await install({ reason: /DANUBE_GIT_HISTORY/ })
    chmodSync(historyDir, 0o700)
    // A pre-history envelope can only be cleared or replaced explicitly.
    const legacy = JSON.stringify({ issued: expires - 3600, wrapped: "legacy", value: "legacy" })
    writeFileSync(file, legacy, { mode: 0o600 })
    writeFileSync(selection, revisionOf(), { mode: 0o600 })
    await denied()
    await install({ reason: /Expected a new/ })
    const installed = await install({ replace: revisionOf() })
    await status({ status: "ready", revision: installed, expires })
    const firstLog = await readHistory()
    assert.equal(firstLog.entries.length, 1)
    assert.equal(firstLog.entries[0].revision, installed)
    const initialLog = readFileSync(journal)
    const copy = join(home, `history-copy-${format}`)
    mkdirSync(copy, { mode: 0o700 })
    writeFileSync(join(copy, `git-read-${privateID}.json`), initialLog, { mode: 0o600 })
    env.DANUBE_GIT_HISTORY = copy
    await denied()
    assert.match(await call([...manage, "--history", "--expect", firstLog.head], 2), /witness/)
    assert.match(await call([...manage, "--remove", installed], 2), /Invalid Git credential history/)
    await install({ replace: installed, reason: /Invalid Git credential history/ })
    env.DANUBE_GIT_HISTORY = historyDir
    await status({ status: "ready", revision: installed, expires })
    rmSync(journal)
    await denied()
    await install({ replace: installed, reason: /Missing Git credential history/ })
    assert.match(await call([...manage, "--remove", installed], 2), /Missing Git credential history/)
    writeFileSync(journal, initialLog, { mode: 0o600 })
    chmodSync(journal, 0o644)
    await denied()
    chmodSync(journal, 0o600)
    const damaged = structuredClone(firstLog)
    damaged.entries[0].at--
    writeFileSync(journal, JSON.stringify(damaged))
    await denied()
    await install({ replace: installed, reason: /Invalid Git credential history/ })
    writeFileSync(journal, initialLog)
    await call(["pause", name, privateID])
    await status({ status: "inactive", revision: installed })
    await call(["unpause", name, privateID])
    await status({ status: "ready", revision: installed, expires })
    const saved = readFileSync(file)
    await install({ reason: /Expected a new/ })
    await install({ replace: "0".repeat(64), reason: /revision changed/ })
    assert.deepEqual(readFileSync(file), saved)
    const envelope = JSON.parse(saved)
    for (const patch of [
      { issued: envelope.issued - 1 },
      { value: envelope.wrapped },
      { wrapped: Buffer.alloc(72).toString("base64") },
      { username: "ci", token, expires, url: privateURL, activation: privateID },
    ]) {
      writeFileSync(file, JSON.stringify({ ...envelope, ...patch }))
      writeFileSync(selection, revisionOf())
      await denied()
    }
    writeFileSync(file, saved)
    writeFileSync(selection, installed)
    writeFileSync(wrap, randomBytes(32).toString("hex"))
    await denied()
    await status({ status: "unavailable", revision: installed })
    writeFileSync(wrap, key)
    chmodSync(file, 0o644)
    await denied(pull)
    chmodSync(file, 0o400)
    const alias = join(home, "alias")
    linkSync(file, alias)
    await denied()
    rmSync(file)
    symlinkSync(alias, file)
    await denied()
    rmSync(file)
    rmSync(alias)
    const wrong = await install({ id: wrongPin })
    writeFileSync(file, readFileSync(credentialPath(wrongPin)), { mode: 0o600 })
    writeFileSync(selection, wrong)
    await denied()
    rmSync(file)
    await denied(["poll", `wrong-${format}`, "--tip", wrongPin])
    await denied(["poll", `wrong-${format}`, "--fetch", wrongPin])
    await call(["git-credential", `wrong-${format}`, wrongPin, "--remove", wrong])
    await install({ reason: /Expected a new/ })
    const renewed = await install({ replace: installed })
    mode = "redirect"
    assert.match(await call(pull, 2), /Cannot fetch reviewed/)
    assert.equal(requests.length, 1)
    mode = "normal"
    intervene = () => rmSync(file)
    assert.match(await call(read, 2), /advertisement/)
    assert.ok(requests.length)
    const prior = pipe(document().padEnd(4096), renewed, undefined, true)
    const withdrawn = readFileSync(file)
    assert.match(await call([...pull, "--expect", other], 2), /differs from expected/)
    delete env.DANUBE_GIT_WRAP_KEY
    await status({ status: "unavailable", revision: prior })
    await call([...manage, "--remove", prior])
    await status({ status: "missing" })
    const removed = await readHistory(firstLog.head)
    assert.equal(removed.entries.at(-1).action, "remove")
    assert.equal(removed.entries.at(-1).revision, prior)
    writeFileSync(journal, initialLog)
    assert.match(await call([...manage, "--history", "--expect", removed.head], 2), /witness/)
    writeFileSync(journal, JSON.stringify(removed))
    env.DANUBE_GIT_WRAP_KEY = wrap
    assert.equal(existsSync(selection), false)
    writeFileSync(file, withdrawn, { mode: 0o600 })
    writeFileSync(selection, prior, { mode: 0o600 })
    await status({ status: "unavailable", revision: prior })
    await denied()
    assert.match(await call(["poll", name], 2), /409/)
    assert.equal(requests.length, 0)
    await call([...manage, "--remove", prior])
    assert.match(await call(["poll", name], 2), /409/)
    assert.equal(requests.length, 0)
    const next = join(home, `next-${format}`)
    const nextKey = randomBytes(32).toString("hex")
    writeFileSync(next, nextKey, { mode: 0o600 })
    const rewrap = (id, path = next, code = 0) => call([...manage, "--rewrap", id, "--to", path], code)
    const deadline = Math.floor(Date.now() / 1000) + 2
    const short = await install({ patch: { expires: deadline } })
    await delay(Math.max(0, deadline * 1000 - Date.now() + 10))
    await status({ status: "expired", revision: short, expires: deadline })
    await denied()
    assert.match(await rewrap(short, next, 2), /Cannot rewrap/)
    const before = await install({ replace: short })
    const earlier = readFileSync(file)
    token = randomBytes(32).toString("hex")
    const rotated = pipe(`${document()}\n`, before)
    assert.notEqual(rotated, before)
    pipe(document(), before, /revision changed/)
    await status({ status: "ready", revision: rotated, expires })
    const active = readFileSync(file)
    writeFileSync(file, earlier)
    writeFileSync(selection, before)
    await denied()
    await status({ status: "unavailable", revision: before })
    assert.match(await rewrap(before, next, 2), /revision changed/)
    assert.match(await call([...manage, "--remove", before], 2), /revision changed/)
    writeFileSync(file, active)
    writeFileSync(selection, rotated)
    assert.match(await rewrap(before, next, 2), /revision changed/)
    assert.match(await rewrap(rotated, wrap, 2), /Cannot rewrap/)
    chmodSync(next, 0o644)
    assert.match(await rewrap(rotated, next, 2), /Cannot rewrap/)
    chmodSync(next, 0o400)
    assert.deepEqual(readFileSync(file), active)
    const changed = await rewrap(rotated)
    const rewrapped = JSON.parse(readFileSync(file))
    assert.deepEqual(changed, { activation: privateID, revision: revisionOf() })
    assert.notEqual(changed.revision, rotated)
    assert.equal(rewrapped.value, JSON.parse(active).value)
    assert.equal(rewrapped.issued, JSON.parse(active).issued)
    assert.notEqual(rewrapped.wrapped, JSON.parse(active).wrapped)
    await denied()
    await status({ status: "unavailable", revision: changed.revision })
    env.DANUBE_GIT_WRAP_KEY = next
    await status({ status: "ready", revision: changed.revision, expires })
    assert.equal((await call(read, 3)).coverage.verdict.state, "missing")
    if (service) {
      // The live controller still has the old key path. It must not
      // accept the CLI's successful read as its own confirmation.
      assert.match(await call(pull, 2), /409/)
      assert.equal(requests.filter((p) => p.includes("/info/refs?")).length, 1)
    }
    const back = await rewrap(changed.revision, wrap)
    env.DANUBE_GIT_WRAP_KEY = wrap
    await status({ status: "ready", revision: back.revision, expires })
    const confirmed = await readHistory(removed.head)
    assert.deepEqual(confirmed.entries.slice(-2).map((r) => r.action), ["rewrap", "rewrap"])
    intervene = () => rmSync(journal)
    assert.match(await call(read, 2), /advertisement/)
    assert.ok(requests.length)
    writeFileSync(journal, JSON.stringify(confirmed), { mode: 0o600 })
    intervene = () => rmSync(selection)
    assert.match(await call(read, 2), /advertisement/)
    assert.ok(requests.length)
    await denied()
    await status({ status: "unavailable", revision: back.revision })
    // Fail local publication after synchronizing history. The old pair
    // cannot authorize a read. Repair requires the recorded successor.
    mkdirSync(selection)
    pipe(document(), back.revision, /Cannot rotate/)
    rmSync(selection, { recursive: true })
    writeFileSync(selection, back.revision, { mode: 0o600 })
    await denied()
    const successor = (await readHistory(confirmed.head)).entries.at(-1).revision
    assert.notEqual(successor, back.revision)
    pipe(document(), back.revision, /revision changed/)
    const repaired = pipe(document(), successor)
    await status({ status: "ready", revision: repaired, expires })
    assert.match(await call([...manage, "--remove", before], 2), /revision changed/)
    const accepted = await call(pull)
    assert.equal(accepted.checkout.subject, head)
    assert.equal(requests.filter((p) => p.includes("/info/refs?")).length, 2)
    assert.equal((await call(["poll", name, "--track", privateID])).run, accepted.receipt.run)
    chmodSync(file, 0o400)
    assert.equal((await call(read, 3)).coverage.verdict.run, accepted.receipt.run)
    for (const root of [mirror, state, historyDir])
      checkExcluded(root, [key, nextKey, token, basic(token), firstToken, basic(firstToken)])
    transfers = 0
    console.log(`Passed: pinned private HTTPS ${format}, token and key rotation, independent admission and revocation`)
    assert.match(await call([...fetch, "--expect", "0".repeat(head.length)], 2), /Usage/)
    assert.equal(requests.length, 0)
    assert.match(await call([...plain, "--plan"], 2), /show-ref/)
    assert.equal(requests.length, 0)
    assert.match(await call(["poll", release, "--watch", tag], 2), /branch/)
    assert.equal(requests.length, 0)
    for (const interval of ["0", "4", "05", "3601"]) {
      assert.match(await call(watch.with(-1, interval), 2), /interval/)
      assert.equal(requests.length, 0)
    }
    const missing = (await call(tip, 3)).coverage.verdict
    assert.equal(missing.state, "missing")
    assert.equal(missing.subject.commit, head)
    assert.equal(transfers, 0)
    assert.equal(git(mirror, "for-each-ref", dest), "")
    mode = "pause"
    assert.match(await call(tip, 2), /changed during Git observation/)
    mode = "redirect"
    assert.match(await call(tip, 2), /advertisement/)
    assert.equal(requests.length, 1)
    assert.match(await call(fetch, 2), /Cannot fetch reviewed/)
    assert.equal(requests.length, 1)
    assert.equal(git(mirror, "for-each-ref", dest), "")
    mode = "normal"
    // A plausible commit in the mirror is insufficient for admission.
    git(mirror, "update-ref", dest, original)
    assert.equal((await call([...plain, "--plan"])).checkout.subject, original)
    assert.equal(requests.length, 0)
    assert.match(await call(plain, 2), /409/)
    assert.ok(requests.length)
    assert.equal((await call(["verdict", branch, activation, original], 3)).state, "missing")
    git(mirror, "symbolic-ref", dest, "refs/heads/main")
    assert.match(await call([...fetch, "--expect", other], 2), /differs from expected/)
    assert.equal(git(mirror, "rev-parse", "HEAD"), original)
    assert.equal(git(mirror, "rev-parse", dest), head)
    assert.equal((await call(receipt, 3)).state, "missing")
    // Move the branch after transfer. A fresh standalone controller must
    // recheck the remote even when the checkout and retained data agree.
    git(source, "update-ref", "refs/heads/main", other)
    assert.match(await call(plain, 2), /409/)
    git(source, "update-ref", "refs/heads/main", head)
    const result = await call([...fetch, "--expect", head])
    assert.equal(requests.filter((p) => p.endsWith("/info/refs?service=git-upload-pack")).length, 2)
    assert.equal(result.checkout.subject, head)
    assert.equal((await call(tip, 3)).coverage.verdict.run, result.receipt.run)
    assert.deepEqual(result.remote, { url, format })
    assert.ok(!result.github)
    const event = ["deliver", branch, "earlier", activation, other]
    for (const invalid of ["0".repeat(head.length), "a".repeat(head.length === 40 ? 64 : 40)]) {
      assert.match(await call(event.with(-1, invalid), 2), /branch commit/)
      assert.equal(requests.length, 0)
    }
    git(mirror, "update-ref", "-d", dest)
    mode = "redirect"
    assert.match(await call(event, 2), /Cannot fetch reviewed/)
    assert.match(await call(["delivery", branch, "earlier"], 2), /Unknown Git delivery/)
    mode = "normal"
    assert.equal((await call(event)).observed, head)
    assert.equal(requests.filter((p) => p.endsWith("/info/refs?service=git-upload-pack")).length, 2)
    assert.equal(git(mirror, "rev-parse", dest), head)
    assert.equal((await call(["deliver", branch, "actual", activation, head])).run, result.receipt.run)
    const track = ["poll", branch, "--track", activation]
    const history = ["registration", branch, "--tips", activation]
    assert.match(await call(["poll", release, "--track", tag], 2), /branch/)
    assert.deepEqual(await call(history), { items: [], before: null })
    mode = "pause"
    assert.match(await call(track, 2), /changed during Git observation/)
    const first = await call(track)
    assert.equal(first.run, result.receipt.run)
    assert.equal(first.event.tip.sequence, 1)
    assert.equal(first.event.tip.resumes, 2)
    const count = transfers
    assert.deepEqual(await call(track), first)
    assert.deepEqual((await call(tip, 3)).coverage.tracked, first)
    assert.equal(transfers, count)
    git(source, "update-ref", "refs/heads/main", other)
    assert.equal((await call(tip, 3)).coverage.tracked, undefined)
    mode = "move"
    assert.match(await call(track, 2), /differs from expected/)
    mode = "redirect"
    assert.match(await call(track, 2), /advertisement/)
    assert.deepEqual(await call(history), { items: [first], before: null })
    assert.equal(requests.length, 0)
    mode = "normal"
    const why = await call(["delivery", branch, "earlier", "--explain"])
    assert.equal(why.reference, "refs/heads/main")
    assert.equal(why.reason, "tip_moved")
    assert.equal(why.receipt.observed, head)
    assert.equal(why.result, null)
    assert.equal(requests.length, 0)
    assert.match(
      await call([...event.slice(0, 2), "group", activation, head, "--merge-group", "queue"], 2),
      /merge group/,
    )
    assert.equal(requests.length, 0)
    git(source, "tag", "-fa", "release/v1", "-m", "another", head)
    assert.match(await call(releaseTip, 2), /Git tag changed/)
    assert.match(await call(tagged, 2), /Git tag changed/)
    assert.notEqual(git(mirror, "rev-parse", tagDest), reviewed)
    assert.equal(git(mirror, "rev-parse", `${tagDest}^{commit}`), head)
    git(mirror, "update-ref", tagDest, reviewed)
    assert.match(await call(["poll", release], 2), /409/)
    git(source, "update-ref", reference, reviewed)
    const checked = await call([...tagged, "--expect", head])
    assert.equal(checked.checkout.tag.object, reviewed)
    const covered = (await call(releaseTip, 3)).coverage
    assert.equal(covered.verdict.run, checked.receipt.run)
    assert.equal(covered.tag.approved.object, reviewed)
    assert.equal(git(mirror, "rev-parse", reference), reviewed)
    assert.equal(git(mirror, "rev-parse", "HEAD"), original)
    assert.equal(readFileSync(join(mirror, ".git/FETCH_HEAD"), "utf8"), "unchanged\n")
    if (scheduled) {
      const tick = ["tick", "scheduled", scheduled]
      const file = join(state, "registrations", "scheduled")
      // Blood writes canonical RFC3339 without trailing fractional
      // zeroes. JS toISOString() always emits three fractional digits.
      const since = new Date(Date.now() - 86400000).toISOString().replace(/\.\d{3}Z$/, "Z")
      const saved = JSON.parse(readFileSync(file))
      writeFileSync(file, JSON.stringify({ ...saved, since: since.replace("Z", ".120Z") }))
      assert.match(await call(["schedule", "scheduled"], 2), /503/)
      writeFileSync(file, JSON.stringify({ ...saved, since }))
      const view = await call(["schedule", "scheduled"])
      assert.ok(view.needs_source)
      assert.equal(requests.length, 0)
      mode = "redirect"
      assert.match(await call(tick, 2), /Cannot fetch reviewed/)
      assert.equal((await call(["schedule", "scheduled"])).due, view.due)
      mode = "normal"
      const { latest } = await call(tick)
      assert.equal(latest.decision, "enqueued")
      assert.equal(requests.filter((p) => p.endsWith("/info/refs?service=git-upload-pack")).length, 2)
      assert.equal(git(mirror, "rev-parse", `refs/danube/git/${scheduled}`), head)
      assert.deepEqual((await call(tick)).latest, latest)
      assert.equal(requests.length, 0)
    }
    mode = "redirect"
    assert.equal((await call(plain)).receipt.run, result.receipt.run)
    assert.equal(requests.length, 0)
    assert.equal((await call(event)).observed, head)
    assert.equal(requests.length, 0)
    assert.equal((await call(["poll", release])).receipt.run, checked.receipt.run)
    assert.equal(requests.length, 0)
    if (scheduled) {
      // Move the branch after producing the advertisement but before
      // the pinned transfer. The displaced commit still has no check.
      git(source, "update-ref", "refs/heads/main", other)
      mode = "move"
      assert.match(await call(watch, 2), /differs from expected/)
      assert.equal((await call(receipt.with(-1, other), 3)).state, "missing")
      const before = transfers
      watching = true
      const seen = once(server, "observed", { signal: AbortSignal.timeout(10000) })
      const monitor = spawn(bin, watch, { env, cwd: mirror, stdio: ["ignore", "pipe", "inherit"] })
      const line = once(createInterface({ input: monitor.stdout }), "line", {
        signal: AbortSignal.timeout(20000),
      })
      const closed = once(monitor, "exit")
      try {
        await seen
        git(source, "commit", "--allow-empty", "-qm", "Next tip")
        const latest = git(source, "rev-parse", "HEAD")
        const updated = JSON.parse((await line)[0])
        assert.equal(updated.checkout.subject, latest)
        assert.equal(transfers, before + 1)
        assert.equal((await call(tip, 3)).coverage.verdict.run, updated.receipt.run)
        writeFileSync(join(home, "watched"), updated.receipt.run)
        await call(["pause", branch, activation])
        assert.deepEqual(await closed, [2, null])
        await call(["unpause", branch, activation])
        const current = await call(track)
        assert.equal(current.run, updated.receipt.run)
        assert.deepEqual((await call(tip, 3)).coverage.tracked, current)
        intervene = async () => {
          git(source, "update-ref", "refs/heads/main", head, latest)
          assert.equal((await call(track)).run, first.run)
          git(source, "update-ref", "refs/heads/main", latest, head)
        }
        assert.match(await call(track, 2), /history changed during Git observation/)
        const back = await call(track)
        assert.equal(back.event.tip.previous, head)
        assert.equal(back.event.tip.sequence, current.event.tip.sequence + 2)
        assert.equal(back.run, current.run)
      } finally {
        if (monitor.exitCode === null) monitor.kill("SIGKILL")
        await closed
      }
    }
    assert.ok(
      !readdirSync(join(state, "locks"), { withFileTypes: true }).some(
        (e) => e.isDirectory() && e.name.startsWith("fetch-"),
      ),
    )
    console.log(
      `Passed: isolated HTTPS ${format} branch and tag, redirect refusal, independent confirmation and offline replay`,
    )
  } finally {
    if (service && service.exitCode === null && !service.signalCode) {
      const exit = once(service, "exit")
      service.kill("SIGKILL")
      await exit
    }
    server.close()
  }
}

if (inside) {
  await exercise(JSON.parse(process.argv[2]))
} else
  try {
    mkdirSync(join(defs, "danube/pipelines"), { recursive: true })
    git(defs, "init", "-q", "-b", "main")
    writeFileSync(
      join(defs, "danube/pipelines/check.blood"),
      `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
    let task = ci.Task { id:"inspect",label:"Read version",files:["version"],script:"grep -qx approved version" }
    plan.stages.push(ci.Stage { label:"Check",tasks:[task] })
}`,
    )
    const definition = commit(defs)
    const ca = join(home, "ca")
    execFileSync(
      "/usr/bin/openssl",
      [
        "req",
        "-new",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-x509",
        "-days",
        "1",
        "-keyout",
        join(home, "key"),
        "-out",
        ca,
        "-subj",
        "/CN=git.example.test",
        "-addext",
        "subjectAltName=DNS:git.example.test",
      ],
      { cwd: home, stdio: "pipe" },
    )
    writeFileSync(join(home, "hosts"), "127.0.0.1 git.example.test\n")
    writeFileSync(env.DANUBE_GIT_WRAP_KEY, randomBytes(32).toString("hex"), { mode: 0o600 })
    mkdirSync(env.DANUBE_GIT_HISTORY, { mode: 0o700 })
    const key = new X509Certificate(readFileSync(ca)).publicKey.export({ type: "spki", format: "der" })
    const pin = `sha256//${createHash("sha256").update(key).digest("base64")}`
    const otherPin = `sha256//${Buffer.alloc(32).toString("base64")}`
    const cli = (cwd, args, err) => {
      const proc = spawnSync(bin, args, { env, cwd, timeout: 60000, encoding: "utf8" })
      assert.equal(proc.status, err ? 2 : 0, proc.stderr)
      if (err) return assert.match(proc.stderr, err)
      return JSON.parse(proc.stdout)
    }
    const checks = []
    for (const format of ["sha1", "sha256"]) {
      const mirror = join(home, `mirror-${format}`)
      const source = join(home, `source-${format}`)
      for (const dir of [mirror, source]) {
        mkdirSync(dir)
        git(dir, "init", "-q", "-b", "main", `--object-format=${format}`)
      }
      writeFileSync(join(mirror, "version"), "unreviewed\n")
      const original = commit(mirror)
      writeFileSync(join(source, "version"), "older\n")
      const other = commit(source)
      writeFileSync(join(source, "version"), "approved\n")
      const head = commit(source)
      git(source, "tag", "-a", "release/v1", "-m", "reviewed", head)
      const reviewed = git(source, "rev-parse", reference)
      git(mirror, "fetch", "--quiet", "--no-tags", source, `${reference}:${reference}`)
      writeFileSync(join(mirror, ".git/FETCH_HEAD"), "unchanged\n")
      git(mirror, "config", `url.file:///absent.insteadOf`, url)
      const flags = ["--definitions", defs, "--input", "version", "--git-url", url]
      const name = `branch-${format}`
      const args = ["activate", name, definition, "main", ...flags]
      cli(mirror, args, /--expect/)
      cli(mirror, [...args, "--github", "123", "sample/test", "--plan"], /either/)
      cli(mirror, [...args.slice(0, 4), "--git-url", url, "--plan"], /separate/)
      const install = (args, remote = { url, format }) => {
        const plan = cli(mirror, [...args, "--plan"]).after
        assert.deepEqual(plan.remote, remote)
        assert.equal(cli(mirror, [...args, "--expect", plan.activation]).activation, plan.activation)
        return plan.activation
      }
      const activation = install(args)
      const tag = install(["activate", `tag-${format}`, definition, "--tag", reference, ...flags])
      const replace = ["replace", name, activation, ...args.slice(2, -2)]
      cli(mirror, [...replace, "--plan"], /Cannot remove/)
      const proposal = cli(mirror, [...replace, "--git-url", `${url}.new`, "--plan"])
      assert.deepEqual(proposal.changes, ["remote"])
      assert.notEqual(proposal.after.activation, activation)
      assert.deepEqual(cli(mirror, ["registration", name, "--history"]).items[0].remote, { url, format })
      const data = { format, source, mirror, activation, tag, reviewed, head, other, original }
      const secured = [...args.with(1, `private-${format}`).with(-1, privateURL), "--git-basic", pin]
      cli(mirror, [...secured.with(-1, "/key"), "--plan"], /server public key/)
      cli(mirror, [...secured, "--git-basic", pin, "--plan"], /server public key/)
      data.privateID = install(secured, { url: privateURL, format, basic_pin: pin })
      data.wrongPin = install(secured.with(1, `wrong-${format}`).with(-1, otherPin), {
        url: privateURL,
        format,
        basic_pin: otherPin,
      })
      cli(mirror, ["replace", secured[1], data.privateID, ...secured.slice(2, -2), "--plan"], /Cannot remove/)
      if (format === "sha256") {
        const due = new Date(Date.now() - 300000)
        data.scheduled = install([
          ...args.with(1, "scheduled"),
          "--cron",
          `${due.getUTCMinutes()} ${due.getUTCHours()} * * *`,
        ])
      }
      execFileSync(
        "/usr/bin/bwrap",
        [
          "--unshare-all",
          "--die-with-parent",
          "--ro-bind",
          "/usr",
          "/usr",
          "--symlink",
          "usr/lib",
          "/lib",
          "--symlink",
          "usr/lib",
          "/lib64",
          "--symlink",
          "usr/bin",
          "/bin",
          "--proc",
          "/proc",
          "--dev",
          "/dev",
          "--tmpfs",
          "/tmp",
          "--ro-bind",
          root,
          root,
          "--ro-bind",
          env.DANUBE_WASMTIME_LIB,
          env.DANUBE_WASMTIME_LIB,
          "--bind",
          home,
          home,
          "--ro-bind",
          ca,
          "/etc/ssl/certs/ca-certificates.crt",
          "--ro-bind",
          join(home, "hosts"),
          "/etc/hosts",
          "--ro-bind",
          "/dev/null",
          "/etc/resolv.conf",
          "--ro-bind",
          "/usr/bin/false",
          "/usr/bin/curl",
          "--ro-bind",
          process.execPath,
          "/node",
          "--ro-bind",
          import.meta.filename,
          "/remote.mjs",
          "--chdir",
          home,
          "--",
          "/node",
          "/remote.mjs",
          JSON.stringify(data),
        ],
        { env, stdio: "inherit", timeout: 90000 },
      )
      for (const [n, id] of [
        [name, activation],
        [`tag-${format}`, tag],
        [`private-${format}`, data.privateID],
      ])
        checks.push([n, id, head])
      for (const dir of [mirror, source]) rmSync(dir, { recursive: true })
    }
    rmSync(defs, { recursive: true })
    for (const _ of checks) execFileSync(bin, ["supervise", "--once"], { env, cwd: home, stdio: "pipe" })
    execFileSync(bin, ["supervise", "--once"], { env, cwd: home, stdio: "pipe" })
    const scheduled = cli(home, ["schedule", "scheduled"]).latest.run
    execFileSync(bin, ["supervise", "--once"], { env, cwd: home, stdio: "pipe" })
    assert.equal(cli(home, ["status", readFileSync(join(home, "watched"), "utf8")]).conclusion, "succeeded")
    assert.equal(cli(home, ["status", scheduled]).conclusion, "succeeded")
    for (const check of checks) assert.equal(cli(home, ["verdict", ...check]).state, "succeeded")
    const archive = join(home, "archive")
    const digest = execFileSync(controller, ["backup", archive], {
      cwd: state,
      env,
      encoding: "utf8",
    }).trim()
    const restored = join(home, "restored")
    const credentials = checks
      .filter(([name]) => name.startsWith("private-"))
      .map(([, id]) => JSON.parse(readFileSync(credentialPath(id))))
    checkExcluded(archive, [readFileSync(env.DANUBE_GIT_WRAP_KEY), ...credentials.map((c) => c.value)])
    mkdirSync(restored, { mode: 0o700 })
    execFileSync(controller, ["restore", archive, digest], { cwd: restored, env })
    assert.ok(existsSync(join(restored, "danube.db")))
    env.DANUBE_STATE = restored
    for (const [name] of checks) assert.ok(cli(home, ["registration", name]).paused)
    const generation = cli(home, ["doctor"]).controller.recovery.generation
    const service = spawn(controller, ["serve"], {
      cwd: restored,
      env,
      stdio: ["ignore", "pipe", "inherit"],
    })
    try {
      const [base] = await once(createInterface({ input: service.stdout }), "line", {
        signal: AbortSignal.timeout(5000),
      })
      env.DANUBE_PORT = "auto"
      const { worker } = JSON.parse(readFileSync(join(restored, ".connection.json")))
      const coverage = (registration, activation, commit) =>
        fetch(`${base}/check-coverage`, {
          method: "POST",
          headers: { authorization: `Bearer ${worker}`, "content-type": "application/json" },
          body: JSON.stringify({ registration, activation, commit }),
        })
      for (const [name, activation, head] of checks) {
        cli(home, ["unpause", name, activation, "--recovery", generation])
        if (name.startsWith("private-")) {
          const dest = join(restored, `git-read-${activation}.sealed`)
          assert.ok(!existsSync(dest))
          const selection = join(restored, `git-read-${activation}.current`)
          assert.ok(!existsSync(selection))
          writeFileSync(dest, readFileSync(credentialPath(activation)), { mode: 0o600 })
          writeFileSync(selection, readFileSync(selectionPath(activation)), { mode: 0o600 })
          assert.equal(cli(home, ["git-credential", name, activation, "--status"]).status, "unavailable")
          cli(home, ["poll", name, "--tip", activation], /fresh private Git activation after restore/)
        }
        if (name.startsWith("branch-")) {
          const first = cli(home, ["registration", name, "--tips", activation]).items.at(-1)
          assert.equal(first.observed, head)
          assert.equal(
            cli(home, ["delivery", name, first.event.id.delivery, "--explain"]).result.archived,
            true,
          )
        }
        const result = await coverage(name, activation, head)
        assert.equal(result.status, 200)
        const item = await result.json()
        assert.equal(item.archived, true)
        assert.equal(item.tracked, undefined)
        assert.equal(item.generation, generation)
        assert.equal(item.verdict.state, "succeeded")
        const exact = spawnSync(bin, ["verdict", name, activation, head], {
          cwd: home,
          env,
          encoding: "utf8",
        })
        assert.equal(exact.status, 3, exact.stderr)
        assert.deepEqual(JSON.parse(exact.stdout), { archived: generation, verdict: item.verdict })
        assert.equal(item.latest, null)
        assert.equal(item.report, null)
        const wrong = await coverage(name, activation, "a".repeat(head.length === 40 ? 64 : 40))
        assert.equal(wrong.status, 409)
        await wrong.body?.cancel()
      }
    } finally {
      if (service.exitCode === null && !service.signalCode) {
        const exit = once(service, "exit")
        service.kill("SIGKILL")
        await exit
      }
    }
    console.log("Passed: remote Git checks after deleting both repositories, backup and paused restore")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
