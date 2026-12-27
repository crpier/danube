import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Fork the stopped installation with one signed branch delivery still
// pending. Each CLI invocation starts a new controller. No outside network.
export function publicRate({ root, bin, home, state, app, env, activation, tagActivation, pending }) {
  const fork = join(home, "rate-state")
  cpSync(state, fork, { recursive: true })
  const path = join(fork, "locks/github-public-limit")
  const requests = join(home, "rate-requests")
  const provider = join(home, "rate-curl")
  const transport = join(home, "rate-git")
  const observed = pending.event.subject
  // The mirror already contains the advertised object. Keep the Git
  // invocation and check its exact destination without any network.
  writeFileSync(
    transport,
    `#!/usr/bin/bash
set -eu
args=("$@")
if [[ " $* " == *" fetch "* ]]; then
  [[ "\${args[-2]}" == "https://github.com/anomalyco/casket.git" ]]
  [[ "\${args[-1]}" == "+refs/heads/dev:refs/danube/github/${activation}" ]]
  [[ "$GIT_ALLOW_PROTOCOL" == https ]]
  echo transfer >> /fixture/rate-requests
  exit 0
fi
exec -a "$0" /usr/bin/yes "$@"
`,
    { mode: 0o700 },
  )
  const base = "https://api.github.com/repos/anomalyco/casket/git"
  const fixture = JSON.stringify({
    ref: "refs/heads/dev",
    url: `${base}/refs/heads/dev`,
    object: { type: "commit", sha: observed, url: `${base}/commits/${observed}` },
  })
  function response(body, code = 22) {
    writeFileSync(
      provider,
      `#!/usr/bin/bash
set -eu
echo "\${!#}" >> /fixture/rate-requests
[[ "\${!#}" == https://api.github.com/repositories/1497017216/git/ref/heads/dev ]]
[[ "$*" == *"--fail"* && "$*" == *"%{onerror}"* && "$*" == *"%header{x-ratelimit-reset}"* ]]
printf '%s' '${body}'
exit ${code}
`,
      { mode: 0o700 },
    )
    writeFileSync(requests, "")
  }
  function call(args, code, count) {
    writeFileSync(requests, "")
    const mounts = ["/usr", root, env.DANUBE_WASMTIME_LIB]
    const child = spawnSync(
      "/usr/bin/bwrap",
      [
        "--unshare-all",
        "--die-with-parent",
        ...mounts.flatMap((p) => ["--ro-bind", p, p]),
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
        "--bind",
        home,
        home,
        "--bind",
        home,
        "/fixture",
        "--ro-bind",
        provider,
        "/usr/bin/curl",
        "--ro-bind",
        "/usr/bin/git",
        "/usr/bin/yes",
        "--ro-bind",
        transport,
        "/usr/bin/git",
        "--chdir",
        app,
        "--",
        bin,
        ...args,
      ],
      { cwd: app, env: { ...env, DANUBE_STATE: fork }, timeout: 15000, encoding: "utf8" },
    )
    if (child.error) throw child.error
    assert.equal(child.status, code, `${args[0]}: ${child.stderr}`)
    assert.equal(readFileSync(requests, "utf8").split("\n").length - 1, count, args.join(" "))
    if (code !== 2) return JSON.parse(child.stdout)
    assert.equal(child.stdout, "")
    return child.stderr
  }
  const tip = ["pushes", "public", activation, "--tip"]
  const queue = tip.slice(0, -1)
  const poll = ["poll", "public"]
  const route = ["deliver", "public", pending.event.id.delivery, activation, observed]
  const now = Math.floor(Date.now() / 1000)
  const reset = now + 900
  const wait = /Public GitHub API rate limit; retry at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/
  response(`\n403\n3\n${reset}\n`)
  assert.doesNotMatch(call(route, 2, 1), wait)
  assert.ok(!existsSync(path))
  response("\n429\n3\n\n120")
  assert.match(call(tip, 2, 1), wait)
  assert.ok(!existsSync(path))
  response(`\n403\n0\n${reset}\n`)
  assert.match(call(route, 2, 1), wait)
  const record = JSON.parse(readFileSync(path))
  assert.equal(record.until, reset + 1)
  assert.ok(record.observed >= now && record.observed < reset)
  response(`${fixture}\n200`, 0)
  for (const args of [
    route,
    poll,
    [...poll, "--fetch", activation],
    [...poll, "--track", activation],
    tip,
    ["pushes", "tagged", tagActivation, "--tip"],
    [...queue, "--next"],
  ]) {
    assert.match(call(args, 2, 0), wait)
  }
  assert.deepEqual(call(queue, 0, 0).pending, [pending])
  assert.equal(call(["verdict", "public", activation, observed], 3, 0).state, "missing")
  for (const data of ["{}", JSON.stringify({ observed: now, until: now + 100000 })]) {
    writeFileSync(path, data)
    assert.match(call(tip, 2, 0), /Invalid public GitHub rate limit/)
  }
  rmSync(path)
  symlinkSync(requests, path)
  assert.match(call(tip, 2, 0), /Invalid public GitHub rate limit/)
  rmSync(path)
  writeFileSync(path, JSON.stringify({ observed: now - 600, until: now - 1 }))
  assert.equal(call(tip, 3, 1).coverage.verdict.state, "missing")
  const track = [...poll, "--track", activation]
  const tracked = call(track, 0, 3)
  assert.equal(readFileSync(requests, "utf8").split("\n")[1], "transfer")
  assert.equal(tracked.event.tip.intake, pending.event.id.delivery)
  assert.deepEqual(call(queue, 0, 0).pending, [pending])
  assert.deepEqual(call(tip, 3, 1).coverage.tracked, tracked)
  assert.deepEqual(call(track, 0, 1), tracked)
  const explanation = ["delivery", "public", tracked.event.id.delivery, "--explain"]
  assert.equal(call(explanation, 0, 0).github_match, pending.event.id.delivery)
  const receipt = call(route, 0, 1)
  assert.equal(receipt.run, tracked.run)
  writeFileSync(path, JSON.stringify(record))
  assert.deepEqual(call(route, 0, 0), receipt)
  assert.equal(call(poll, 0, 0).receipt.run, receipt.run)
  assert.deepEqual(call(queue, 0, 0).pending, [])
  console.log("Passed: public GitHub backoff, pending delivery, restart, expiry and prior receipt recovery")
}
