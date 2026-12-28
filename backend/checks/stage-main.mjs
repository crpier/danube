// Exercise the operator handoff with an isolated mirror and synthetic replies.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "../..")
const home = mkdtempSync(join(tmpdir(), "danube-stage-"))
const mirror = join(home, "mirror")
const inbox = join(home, "inbox")
const env = { HOME: home, PATH: "/usr/bin", GIT_CONFIG_NOSYSTEM: "1", DANUBE_BACKEND: home }
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
const git = (...args) => execFileSync("git", args, { cwd: mirror, env, encoding: "utf8" }).trim()
try {
  mkdirSync(mirror, { mode: 0o700 })
  mkdirSync(inbox, { mode: 0o700 })
  git("init", "-q", "-b", "main")
  const fixed = "backend/Makefile"
  for (const path of [fixed, "web/package-lock.json", "danube/pipelines/danube.blood"]) {
    mkdirSync(dirname(join(mirror, path)), { recursive: true })
    copyFileSync(join(root, path), join(mirror, path))
    git("add", path)
  }
  git("-c", "user.name=Tests", "-c", "user.email=tests@example.test", "commit", "-qm", "fixture")
  const commit = git("rev-parse", "HEAD")
  const activation = sha("self")
  git("update-ref", `refs/danube/github/${activation}`, commit)
  const after = {
    activation,
    branch: "main",
    pipeline: "danube",
    definition: commit,
    image: sha("image"),
    cron: "",
    github: { id: 1513179002, name: "crpier/danube", connection: { app: 123, installation: 456 } },
    files: [{ path: fixed, fixed: true, digest: sha(readFileSync(join(mirror, fixed))) }],
  }
  const verdict = {
    subject: { registration: "self", activation, commit },
    state: "succeeded",
    definition: commit,
    source: sha("source"),
    run: "original",
  }
  const artifact = { digest: sha("verified"), bytes: 8 }
  const jobs = [
    "native",
    "frontend",
    "danube",
    "danube-controller",
    "danube-evaluate",
    "danube-report",
    "browser",
    "package",
    "verify",
  ].map((id) => ({
    id,
    outcome: "succeeded",
    attempt: `attempt-${id}`,
    tests: { coverage: "complete", cases: [{ name: id, result: "passed" }] },
    ...(["package", "verify"].includes(id) && { artifact }),
  }))
  const status = {
    run: verdict.run,
    source: verdict.source,
    conclusion: "succeeded",
    retained: true,
    image: after.image,
    jobs,
  }
  const data = { after, coverage: { archived: false, verdict }, status }
  writeFileSync(
    join(home, "danube"),
    `#!/bin/bash
set -eu
case $1 in
  registration) jq '{after}' "$HOME/data" ;;
  pushes) if [[ -e $HOME/moved ]]; then exit 3; fi; jq '{coverage}' "$HOME/data" ;;
  status) jq '.status' "$HOME/data" ;;
  artifact) [[ $2 == original && $3 == verify && $4 == --out && $6 == --sha256 && $7 == ${artifact.digest} ]]
    printf '%s' "$CONTENT" > "$5"
    if [[ $MOVE == 1 ]]; then touch "$HOME/moved"; fi ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  )
  function stage(expected, change = () => {}, CONTENT = "verified", MOVE = "0") {
    const fixture = structuredClone(data)
    change(fixture)
    writeFileSync(join(home, "data"), JSON.stringify(fixture))
    const r = spawnSync(join(root, "danube/stage-main"), [activation, inbox], {
      cwd: mirror,
      env: { ...env, CONTENT, MOVE },
      encoding: "utf8",
      timeout: 10000,
    })
    if (r.error) throw r.error
    assert.equal(r.status === 0, expected, r.stderr)
    return r.stdout.trim()
  }
  stage(false, (x) => (x.after.github.pull_request = { number: 1, base: commit }))
  stage(false, (x) => (x.coverage.archived = true))
  stage(false, (x) => (x.coverage.verdict.subject.commit = "a".repeat(40)))
  stage(false, (x) => (x.status.run = "retry"))
  stage(false, (x) => (x.status.jobs[8].reused_attempt = "old-verify"))
  stage(false, (x) => (x.status.jobs[8].attempt = null))
  stage(false, (x) => (x.status.jobs[0].tests.coverage = "incomplete"))
  stage(false, (x) => (x.status.jobs[7].artifact = { digest: sha("other"), bytes: 5 }))
  stage(false, (x) => (x.after.files[0].digest = sha("unreviewed")))
  stage(false, undefined, "tampered")
  stage(false, undefined, "verified", "1")
  rmSync(join(home, "moved"))
  assert.deepEqual(readdirSync(inbox), [".lock"])
  const staged = stage(true)
  assert.equal(stage(true), staged)
  assert.equal(stage(true, (x) => Object.assign(x.status.jobs[7], { attempt: null, reused_attempt: "old-package" })), staged)
  assert.deepEqual(JSON.parse(readFileSync(join(staged, "receipt.json"))), { verdict, artifact })
  writeFileSync(join(staged, "danube-linux-x64.tar.gz"), "tampered")
  stage(false)
  console.log("Main-only handoff: eligibility, freshness, immutable artifact and replay checks passed")
} finally {
  rmSync(home, { recursive: true, force: true })
}
