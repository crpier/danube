// A public GitHub poll, isolated from the network. The subject objects are
// already in the disposable repository; emulate only the remote ref update
// and the controller's independent HTTPS observation, as in github-rate.mjs.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { generateKeyPairSync } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const repo = { id: 465, full_name: "example/project" }
const api = `https://api.github.com/repos/${repo.full_name}`

export function githubPoll({ cwd, env, registration, activation, pull }) {
  const home = env.HOME
  const transport = join(home, "fetch")
  const provider = join(home, "curl")
  const requests = join(home, "requests")
  const remote = pull ? `refs/pull/${pull.number}/head` : "refs/heads/main"
  const path = pull ? `pulls/${pull.number}` : "git/ref/heads/main"
  const mirror = `refs/danube/github/${activation}`
  writeFileSync(transport, `#!/usr/bin/bash
set -eu
args=("$@")
if [[ " $* " == *" fetch "* ]]; then
  [[ "$GIT_ALLOW_PROTOCOL" == https ]]
  [[ "\${args[-2]}" == "https://github.com/${repo.full_name}.git" ]]
  [[ "\${args[-1]}" == "+${remote}:${mirror}" ]]
  exec -a "$0" /usr/bin/yes "$1" update-ref ${mirror} "$(cat ${home}/head)"
fi
exec -a "$0" /usr/bin/yes "$@"
`, { mode: 0o700 })
  writeFileSync(provider, `#!/usr/bin/bash
set -eu
[[ "\${!#}" == "https://api.github.com/repositories/${repo.id}/${path}" ]]
echo confirmed >> ${requests}
cat ${home}/response
`, { mode: 0o700 })
  // ssh-keygen resolves the local uid while checking worker signatures.
  const passwd = join(home, "passwd")
  writeFileSync(passwd, `test:x:${process.getuid()}:${process.getgid()}:Test:${home}:/bin/false\n`)
  const root = env.DANUBE_BACKEND
  const mounts = ["/usr", root, env.DANUBE_WASMTIME_LIB]
  const sandbox = [
    "--unshare-all", "--die-with-parent", "--tmpfs", "/tmp",
    ...mounts.flatMap((p) => ["--ro-bind", p, p]),
    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib", "/lib64", "--symlink", "usr/bin", "/bin",
    "--ro-bind", passwd, "/etc/passwd", "--proc", "/proc", "--dev", "/dev", "--bind", home, home,
    "--ro-bind", provider, "/usr/bin/curl", "--ro-bind", "/usr/bin/git", "/usr/bin/yes",
    "--ro-bind", transport, "/usr/bin/git", "--chdir", cwd,
    "--", join(root, "danube"), "poll", registration,
  ]
  const call = (...args) => JSON.parse(execFileSync("/usr/bin/bwrap", [...sandbox, ...args], {
    cwd, env, encoding: "utf8",
  }))
  return (sha) => {
    if (!sha) return call()
    const response = pull ? {
      number: pull.number, state: "open", url: `${api}/pulls/${pull.number}`,
      base: { ref: "main", sha: pull.base, repo }, head: { ref: "feature", sha, repo },
    } : {
      ref: remote, url: `${api}/git/${remote}`, object: { type: "commit", sha, url: `${api}/git/commits/${sha}` },
    }
    writeFileSync(join(home, "head"), sha)
    writeFileSync(join(home, "response"), `${JSON.stringify(response)}\n200`)
    writeFileSync(requests, "")
    const tracked = pull ? null : call("--track", activation)
    const result = call("--fetch", activation)
    const observation = tracked ?? call("--track", activation)
    assert.equal(observation.run, result.receipt.run)
    assert.deepEqual(call("--track", activation), observation)
    assert.match(readFileSync(requests, "utf8"), /^(confirmed\n)+$/)
    return result
  }
}

// Exercise the real discovery and private fetch paths with the offline
// GitHub App responder. No HTTP client or network in this namespace.
export function discoveredPull({ cwd, env, registration, activation, pull, first }) {
  const home = env.HOME
  const input = join(home, "input")
  const out = join(home, "out")
  mkdirSync(input)
  mkdirSync(out)
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 })
  writeFileSync(join(input, "public.pem"), pair.publicKey.export({ format: "pem", type: "spki" }))
  const install = (id) => writeFileSync(join(env.DANUBE_STATE, `github-app-${id}.pem`),
    pair.privateKey.export({ format: "pem", type: "pkcs1" }), { mode: 0o600 })
  install(activation)
  const provider = join(home, "curl")
  const transport = join(home, "fetch")
  writeFileSync(provider, '#!/usr/bin/bash\nexec /node /provider.mjs "$@"\n', { mode: 0o700 })
  writeFileSync(transport, `#!/usr/bin/bash
set -eu
args=("$@")
if [[ " $* " == *" fetch "* && "\${args[-2]}" == "https://github.com/example/project.git" ]]; then
  [[ "\${args[-1]}" == "+refs/pull/42/head:refs/danube/verified" && "$GIT_ALLOW_PROTOCOL" == https ]]
  args[-2]=file:///usr/share/doc
  export GIT_ALLOW_PROTOCOL=file
fi
exec -a "$0" /usr/bin/yes "\${args[@]}"
`, { mode: 0o700 })
  const mounts = ["/usr", env.DANUBE_BACKEND, env.DANUBE_WASMTIME_LIB, "/etc/resolv.conf", "/etc/ssl/certs/ca-certificates.crt"]
  const sandbox = [
    "--unshare-all", "--die-with-parent", "--tmpfs", "/tmp",
    ...mounts.flatMap((p) => ["--ro-bind", p, p]),
    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib", "/lib64", "--symlink", "usr/bin", "/bin",
    "--ro-bind", join(home, "passwd"), "/etc/passwd", "--proc", "/proc", "--dev", "/dev", "--bind", home, home,
    "--ro-bind", input, "/input", "--bind", out, "/out", "--ro-bind", process.execPath, "/node",
    "--ro-bind", join(import.meta.dirname, "github-app.mjs"), "/provider.mjs",
    "--ro-bind", provider, "/usr/bin/curl", "--ro-bind", cwd, "/usr/share/doc", "--ro-bind", "/usr/bin/git", "/usr/bin/yes",
    "--ro-bind", transport, "/usr/bin/git", "--chdir", cwd, "--", join(env.DANUBE_BACKEND, "danube"),
  ]
  const call = (mode, ...args) => {
    writeFileSync(join(input, "mode"), mode)
    writeFileSync(join(out, "requests"), "")
    return JSON.parse(execFileSync("/usr/bin/bwrap", [...sandbox, ...args], { cwd, env, encoding: "utf8" }))
  }
  const discover = (sha) => {
    execFileSync("/usr/bin/git", ["update-ref", "refs/pull/42/head", sha], { cwd, env })
    writeFileSync(join(input, "pr"), JSON.stringify({
      number: pull.number, state: "open", url: `${api}/pulls/${pull.number}`,
      base: { ref: "main", sha: pull.base, repo }, head: { ref: "feature", sha, repo },
    }))
    const targets = call("cycle-check", "pulls", registration, activation, "--same-repository")
    assert.equal(targets.length, 1) // mock also lists a fork and a deleted head
    assert.deepEqual(targets[0].pull, { ...pull, head: sha })
    return targets[0]
  }
  const target = discover(first)
  install(target.activation)
  const read = (sha) => {
    if (!sha) return call("pull-ok", "poll", target.registration)
    const current = discover(sha)
    assert.equal(current.activation, target.activation)
    assert.equal(current.registration, target.registration)
    return call("pull-ok", "poll", target.registration, "--fetch", target.activation, "--expect", sha)
  }
  return { target, read }
}
