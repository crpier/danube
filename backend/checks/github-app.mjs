// Network-free preflight with a disposable RSA key. The only replacement
// is curl in this private mount namespace. Verify what it would receive.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { generateKeyPairSync, verify } from "node:crypto"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const mockToken = "ghs_123_eyJ.mock-token.abc_def"
const repository = { id: 465, full_name: "example/project", private: true }
const prefix = "https://api.github.com/"
if (import.meta.filename === "/provider.mjs") {
  const args = process.argv.slice(2)
  const url = args.at(-1)
  const mode = readFileSync("/input/mode", "utf8")
  const cycle = mode.startsWith("cycle-")
  const turn = cycle && readFileSync("/out/requests", "utf8").split("installation/token\n").length - 1
  const gate = mode.startsWith("cycle-gate-")
  let checks =
    (mode === "cycle-report" && turn === 1) || mode.startsWith("publish-")
      ? "write"
      : mode.startsWith("inspect-")
        ? "read"
        : undefined
  const header = readFileSync(0, "utf8")
  assert.ok(header.startsWith("Authorization: Bearer ") && header.endsWith("\n"))
  const token = header.slice("Authorization: Bearer ".length, -1)
  assert.equal(args[0], "-q")
  assert.ok(args.includes("@-") && !args.includes("--location"))
  assert.ok(!JSON.stringify([args, process.env]).includes(token))
  assert.equal(process.env.DANUBE_PORT, undefined)
  const emit = (value, code = 200) =>
    process.stdout.write(`${value === null ? "" : JSON.stringify(value)}\n${code}`)
  assert.ok(url.startsWith(prefix))
  const path = url.slice(prefix.length)
  appendFileSync("/out/requests", path + "\n")
  if (gate && path === "app/installations/456/access_tokens") {
    // Discovery, isolated fetch and check reconciliation use separate grants.
    checks = JSON.parse(args[args.indexOf("--json") + 1]).permissions.checks
    assert.ok(!checks || (turn > 0 && ["read", "write"].includes(checks)) || (mode === "cycle-gate-read" && checks === "read"))
    writeFileSync("/out/grant", checks ?? "")
  } else if (gate && token === mockToken) {
    checks = readFileSync("/out/grant", "utf8")
  }
  const interruptObservation = () => {
    const { bin, state, activation, registration = "review" } = JSON.parse(readFileSync("/input/pause"))
    for (const action of ["pause", "unpause"]) {
      const result = spawnSync(bin, [action, registration, activation], {
        env: { PATH: "/usr/bin", DANUBE_STATE: state, DANUBE_BACKEND: dirname(bin), HOME: "/tmp" },
      })
      if (result.status !== 0) writeFileSync("/out/pause-error", result.stderr)
      assert.equal(result.status, 0)
    }
  }
  const listing = path.startsWith("app/hook/deliveries?")
  if (
    listing ||
    path === "repos/example/project/installation" ||
    path === "app/installations/456/access_tokens"
  ) {
    const [head, body, signature] = token.split(".")
    const decode = (text) => JSON.parse(Buffer.from(text, "base64url"))
    assert.deepEqual(decode(head), { alg: "RS256", typ: "JWT" })
    assert.ok(
      verify(
        "sha256",
        Buffer.from(`${head}.${body}`),
        readFileSync("/input/public.pem"),
        Buffer.from(signature, "base64url"),
      ),
    )
    const { iss, iat, exp } = decode(body)
    assert.equal(iss, "123")
    assert.equal(exp - iat, 360)
    assert.ok(Math.abs(Date.now() / 1000 - iat - 60) < 20)
    const format = args[args.indexOf("--write-out") + 1]
    const limits =
      "%{onerror}\n%header{x-ratelimit-remaining}\n%header{x-ratelimit-reset}\n%header{retry-after}"
    if (listing) {
      assert.equal(format, `\nLink: %header{link}\n%{http_code}${limits}`)
      assert.ok(!args.includes("--json") && !args.includes("--request"))
      const { attempts, link, status } = JSON.parse(readFileSync("/input/listing"))
      if (mode === "listing-interrupted") interruptObservation()
      if (status >= 400) {
        process.exitCode = 22
        process.stdout.write(`\nLink: ${link}\n${status}\n3\n\n${status === 429 ? "120" : ""}`)
      } else process.stdout.write(`${JSON.stringify(attempts)}\nLink: ${link}\n${status}`)
    } else if (mode === "listing-primary") {
      assert.equal(path, "repos/example/project/installation")
      assert.equal(format, `\n%{http_code}${limits}`)
      process.exitCode = 22
      process.stdout.write(`\n403\n0\n${readFileSync("/input/reset", "utf8")}\n`)
    } else if (path.startsWith("repos/")) {
      emit(
        { id: mode === "different-installation" ? 457 : 456, app_id: mode === "different-app" ? 124 : 123 },
        mode === "redirect" ? 301 : 200,
      )
    } else {
      // Only API reads need Pull requests read. Tracking reads the
      // provider both before and after the isolated Git transfer.
      const revocations = readFileSync("/out/requests", "utf8").split("installation/token\n").length - 1
      const pull =
        (cycle && checks !== "read" && (turn !== 1 || checks === "write")) ||
        mode.startsWith("publish-pull-") ||
        mode.startsWith("refresh-pull-") ||
        (mode.startsWith("track-pull-") && revocations !== 1) ||
        (mode.startsWith("pull-") && revocations > 0)
      assert.deepEqual(JSON.parse(args[args.indexOf("--json") + 1]), {
        repository_ids: [465],
        permissions: {
          contents: "read",
          ...(checks && { checks }),
          ...(pull && { pull_requests: "read" }),
        },
      })
      const permissions = { contents: mode === "write" ? "write" : "read", metadata: "read" }
      if (checks) permissions.checks = checks
      if (pull) permissions.pull_requests = mode.endsWith("-broad") ? "write" : "read"
      if (mode === "inspect-write") permissions.checks = "write"
      if (mode === "publish-extra") permissions.issues = "write"
      if (mode === "extra") permissions.checks = "write"
      const expires_at = new Date(Date.now() + (mode === "expired" ? -300 : 3599) * 1000).toISOString()
      emit({ token: mockToken, expires_at, permissions }, mode === "ambiguous" ? 502 : 201)
    }
  } else {
    assert.ok(token === mockToken)
    if (path === "installation/repositories?per_page=2") {
      const visible = { ...repository }
      if (mode === "renamed") visible.full_name = "example/new"
      if (mode === "wrong-id") visible.id = 466
      emit(
        { total_count: mode === "multiple" ? 2 : 1, repositories: [visible] },
        mode === "unavailable" ? 503 : 200,
      )
    } else if (gate && path.startsWith("repos/example/project/commits/")) {
      assert.ok(checks)
      const { head } = JSON.parse(readFileSync("/input/pr"))
      assert.equal(
        path,
        `repos/example/project/commits/${head.sha}/check-runs?app_id=123&check_name=Danube%20CI&filter=all&per_page=2`,
      )
      const item = existsSync("/out/gate") && JSON.parse(readFileSync("/out/gate"))
      const check_runs = []
      if (item.head_sha === head.sha && mode !== "cycle-gate-empty") {
        if (mode === "cycle-gate-other") item.external_id = "0".repeat(64)
        check_runs.push(item)
        if (mode === "cycle-gate-duplicate")
          check_runs.push({ ...item, id: 999, url: `${prefix}repos/example/project/check-runs/999` })
      }
      appendFileSync("/out/listings", `${mode} ${checks}\n`)
      emit({ total_count: check_runs.length, check_runs })
    } else if (gate && path.startsWith("repos/example/project/check-runs")) {
      const endpoint = "repos/example/project/check-runs"
      const create = path === endpoint
      appendFileSync("/out/writes", create ? "POST\n" : `PATCH ${path.split("/").at(-1)}\n`)
      assert.equal(checks, "write")
      const method = args.includes("--request") ? args[args.indexOf("--request") + 1] : "POST"
      assert.equal(method, create ? "POST" : "PATCH")
      const body = JSON.parse(args[args.indexOf("--json") + 1])
      const previous = existsSync("/out/gate") && JSON.parse(readFileSync("/out/gate"))
      const id = create ? (previous ? previous.id + 1 : 792) : previous.id
      const item = create
        ? { conclusion: null, id, app: { id: 123 }, url: `${prefix}${endpoint}/${id}` }
        : previous
      for (const field of ["id", "app", "url"]) assert.ok(!(field in body))
      if (body.status !== "completed") assert.ok(!("conclusion" in body))
      if (!create) {
        assert.equal(path, `${endpoint}/${id}`)
        assert.ok(!("head_sha" in body))
      }
      Object.assign(item, body)
      writeFileSync("/out/gate", JSON.stringify(item))
      emit(item, mode === "cycle-gate-lost" ? 502 : create ? 201 : 200)
    } else if (path.startsWith("repos/example/project/commits/")) {
      assert.ok(checks)
      const { name, head_sha } = JSON.parse(readFileSync("/input/expected"))
      if (mode === "inspect-empty" && /check_name=Danube-[0-9a-f]{64}&/.test(path)) { emit({total_count:0,check_runs:[]}); process.exit(0) }
      assert.equal(
        path,
        `repos/example/project/commits/${head_sha}/check-runs?app_id=123&check_name=${encodeURIComponent(name)}&filter=all&per_page=2`,
      )
      const check_runs = []
      if (mode === "publish-existing") {
        emit({ total_count: 1, check_runs: [] })
      } else {
        if (checks === "read" && mode !== "inspect-empty") {
          const item = JSON.parse(readFileSync(`/out/check-${name}-${head_sha}`))
          if (mode === "inspect-id") item.id++
          if (mode === "inspect-app") item.app.id++
          if (mode === "inspect-sha") item.head_sha = "f".repeat(40)
          if (mode === "inspect-other") item.external_id = "0".repeat(64)
          if (mode === "inspect-name") item.name = "other"
          if (mode === "inspect-result") item.conclusion = "failure"
          if (mode === "inspect-pending") item.status = "in_progress"
          check_runs.push(item)
          if (mode === "inspect-duplicate") check_runs.push(item)
        }
        emit({ total_count: check_runs.length, check_runs })
      }
    } else if (path === "repos/example/project/check-runs") {
      assert.equal(checks, "write")
      const body = JSON.parse(args[args.indexOf("--json") + 1])
      assert.deepEqual(body, JSON.parse(readFileSync("/input/expected")))
      const id = mode.startsWith("publish-queue-")
        ? 793
        : mode.startsWith("publish-pull-")
          ? 792
          : { success: 789, failure: 790, cancelled: 791 }[body.conclusion]
      const item = {
        ...body,
        id,
        app: { id: 123 },
        url: `https://api.github.com/repos/example/project/check-runs/${id}`,
      }
      appendFileSync("/out/posts", body.external_id + "\n")
      writeFileSync(`/out/check-${body.name}-${body.head_sha}`, JSON.stringify(item), { flag: "wx" })
      emit(item, mode.endsWith("-lost") ? 502 : 201)
    } else if (path === "repositories/465/pulls?state=open&sort=created&direction=asc&per_page=10&page=1") {
      assert.ok(cycle && !checks)
      const pr = JSON.parse(readFileSync("/input/pr"))
      const fork = structuredClone(pr)
      fork.number = 43
      fork.url = fork.url.replace("42", "43")
      fork.head.repo.id++
      const deleted = structuredClone(fork)
      deleted.number = 44
      deleted.url = deleted.url.replace("43", "44")
      deleted.head.repo = null
      emit(mode === "cycle-duplicate" ? [pr, pr] : [fork, pr, deleted])
    } else if (path === "repositories/465/pulls/42") {
      assert.equal(args[args.indexOf("--max-filesize") + 1], "262144")
      const pr = JSON.parse(readFileSync("/input/pr"))
      if (mode.endsWith("-base")) pr.base.sha = "e".repeat(40)
      if (mode.endsWith("-invalid")) pr.base.sha = "0".repeat(40)
      if (mode.endsWith("-closed")) pr.state = "closed"
      if (mode.endsWith("-fork")) pr.head.repo.id++
      if (mode.endsWith("-head")) pr.head.sha = "d".repeat(40)
      if (mode.endsWith("-retarget")) pr.base.ref = "elsewhere"
      emit({ ...pr, body: "x".repeat(70000) })
    } else if (path === "repositories/465/git/ref/tags/versions/v1") {
      assert.ok(!checks && mode.startsWith("tag-"))
      const owner = mode === "tag-repository" ? "moved" : "example"
      const base = `https://api.github.com/repos/${owner}/project/git`
      const ref = mode === "tag-ref" ? "refs/tags/v1" : "refs/tags/versions/v1"
      const sha = mode === "tag-object" ? "b".repeat(40) : readFileSync("/input/tag", "utf8")
      const type = mode === "tag-kind" ? "commit" : "tag"
      emit(
        { ref, url: `${base}/${ref}`, object: { sha, type, url: `${base}/${type}s/${sha}` } },
        mode === "tag-missing" ? 404 : 200,
      )
    } else if (path.startsWith("repositories/465/git/ref/heads/")) {
      const base = "https://api.github.com/repos/example/project/git"
      const ref = path.slice("repositories/465/git/ref/heads/".length)
      let sha = readFileSync("/input/head", "utf8")
      if (mode === "track-moved" && readFileSync("/out/requests", "utf8").split(path).length === 3) {
        sha = "a".repeat(40)
      }
      if (mode.includes("queue-")) {
        const groups = JSON.parse(readFileSync("/input/groups"))
        const target = ref === "main"
        sha = target ? groups[0].base_sha : groups.find((g) => g.head_ref === `refs/heads/${ref}`).head_sha
        if (mode.endsWith(target ? "-base" : "-head")) sha = "a".repeat(40)
      } else assert.equal(ref, "main")
      emit(
        {
          ref: `refs/heads/${ref}`,
          url: `${base}/refs/heads/${ref}`,
          object: { sha, type: "commit", url: `${base}/commits/${sha}` },
        },
        ref !== "main" && mode.endsWith("-missing") ? 404 : 200,
      )
    } else {
      assert.equal(path, "installation/token")
      assert.equal(args[args.indexOf("--request") + 1], "DELETE")
      if (mode === "refresh-pull-interrupted" || mode === "tag-interrupted") interruptObservation()
      if (mode === "tag-newer") {
        const { url, body, delivery, signature } = JSON.parse(readFileSync("/out/racing-tag"))
        assert.equal(new URL(url).hostname, "127.0.0.1")
        const response = await fetch(url, {
          method: "POST",
          body,
          headers: {
            "content-type": "application/json",
            "x-github-event": "push",
            "x-github-delivery": delivery,
            "x-hub-signature-256": `sha256=${signature}`,
          },
        })
        assert.equal(response.status, 202)
        await response.body?.cancel()
      }
      const lost = mode === "tag-revoke" && readFileSync("/out/requests", "utf8").includes("git/ref/tags/")
      emit(
        null,
        lost || mode === "lost" || mode === "publish-revoke" || mode === "refresh-pull-revoke" ? 503 : 204,
      )
    }
  }
} else {
  const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
  const home = mkdtempSync(join(tmpdir(), "danube-app-"))
  const out = join(home, "out")
  const key = join(home, "app.pem")
  const record = join(out, "requests")
  try {
    mkdirSync(out)
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 })
    writeFileSync(key, pair.privateKey.export({ format: "pem", type: "pkcs1" }), { mode: 0o600 })
    writeFileSync(join(home, "public.pem"), pair.publicKey.export({ format: "pem", type: "spki" }))
    symlinkSync("app.pem", join(home, "link"))
    writeFileSync(join(home, "curl"), '#!/usr/bin/bash\nexec /node /provider.mjs "$@"\n', { mode: 0o700 })
    const request = ["github-app", "123", "456", "465", "example/project", "--key", "/input/app.pem"]
    const sequence = [
      "repos/example/project/installation",
      "app/installations/456/access_tokens",
      "installation/repositories?per_page=2",
      "installation/token",
    ]
    function run(mode, expected, paths, args = request) {
      writeFileSync(join(home, "mode"), mode)
      writeFileSync(record, "")
      const child = spawnSync(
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
          "--proc",
          "/proc",
          "--dev",
          "/dev",
          "--tmpfs",
          "/tmp",
          "--ro-bind",
          process.execPath,
          "/node",
          "--ro-bind",
          import.meta.filename,
          "/provider.mjs",
          "--ro-bind",
          home,
          "/input",
          "--bind",
          out,
          "/out",
          "--ro-bind",
          join(home, "curl"),
          "/usr/bin/curl",
          "--ro-bind",
          join(root, "danube"),
          "/danube",
          "--chdir",
          "/",
          "--",
          "/danube",
          ...args,
        ],
        { env: { PATH: "/usr/bin", DANUBE_PORT: "invalid" }, encoding: "utf8", timeout: 20000 },
      )
      if (child.error) throw child.error
      const text = child.stdout + child.stderr
      assert.ok(!text.includes(mockToken) && !text.includes("eyJ") && !text.includes("PRIVATE KEY"))
      assert.equal(child.status, expected ? 2 : 0, `${mode}: ${text}`)
      assert.deepEqual(readFileSync(record, "utf8").split("\n").filter(Boolean), paths, mode)
      if (expected) {
        assert.equal(child.stdout, "")
        assert.match(child.stderr, expected)
      } else {
        assert.deepEqual(JSON.parse(child.stdout), {
          app: 123,
          installation: 456,
          repository: { id: 465, name: "example/project" },
          private_repository: true,
          contents: "read",
          revoked: true,
        })
      }
    }
    run("ok", null, sequence)
    run("bad-app", /Usage/, [], request.with(1, "0123"))
    run("bad-repo", /Usage/, [], request.with(4, "example/project?other"))
    run("link", /private RSA key/, [], request.with(-1, "/input/link"))
    chmodSync(key, 0o644)
    run("public", /private RSA key/, [])
    chmodSync(key, 0o600)
    for (const mode of ["different-app", "different-installation", "redirect"])
      run(mode, /mismatch|unavailable/, sequence.slice(0, 1))
    run("ambiguous", /may remain active/, sequence.slice(0, 2))
    for (const mode of ["extra", "write", "expired"])
      run(mode, /token revoked/, [sequence[0], sequence[1], sequence[3]])
    for (const mode of ["renamed", "wrong-id", "multiple", "unavailable"])
      run(mode, /token revoked/, sequence)
    run("lost", /revocation unconfirmed/, sequence)
    console.log(
      "Passed: offline GitHub App preflight, real RSA signatures, exact installation and repository, minimal scope, expiry and revocation",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}
