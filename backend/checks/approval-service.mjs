import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"

// Import delivery needs no worker enrollment or compiler.
export function importService(home, state, consumer, all, expected, refusal) {
  const [_, name, activation, commit] = all
  const env = { HOME: home, PATH: "/usr/bin", DANUBE_STATE: state, DANUBE_PORT: "auto" }
  return approvalService(
    "import",
    name,
    consumer,
    env,
    {
      DANUBE_IMPORT_ACTIVATION: activation,
      DANUBE_IMPORT_COMMIT: commit,
      DANUBE_IMPORT_EXPECT: expected,
    },
    refusal,
  )
}

export function approvalService(kind, name, cwd, env, values, refusal, status = refusal ? 2 : 0) {
  const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
  const unit = readFileSync(join(root, `units/danube-${kind}@.service`), "utf8").replaceAll("%i", name)
  const field = (key) =>
    unit
      .split("\n")
      .find((line) => line.startsWith(`${key}=`))
      .slice(key.length + 1)
  assert.equal(field("EnvironmentFile"), `%h/.config/danube/${kind}-${name}.env`)
  assert.equal(field("Restart"), "on-failure")
  if (["adopt", "team-adopt", "delegate"].includes(kind))
    assert.equal(field("RestartPreventExitStatus"), "2")
  if (kind === "delegate") assert.equal(field("RestartSec"), "180s")
  assert.equal(field("StartLimitBurst"), "30")
  assert.equal(field("WorkingDirectory"), `%h/.local/share/danube/git/${name}`)
  const [bin, ...args] = field("ExecStart")
    .split(" ")
    .map((arg) => {
      if (!arg.startsWith("${")) return arg
      const key = arg.slice(2, -1)
      assert.ok(Object.hasOwn(values, key), key)
      return values[key]
    })
  assert.equal(bin, "%h/.local/opt/danube/danube")
  const executable = join(root, "danube")
  const opts = { cwd, encoding: "utf8", timeout: 60000 }
  const proc =
    process.env.DANUBE_SYSTEMD === "1"
      ? spawnSync(
          "systemd-run",
          [
            "--user",
            "--pipe",
            "--collect",
            "--quiet",
            "--property=NoNewPrivileges=yes",
            "--property=UMask=0077",
            "--property=LimitCORE=0",
            `--working-directory=${cwd}`,
            "/usr/bin/env",
            "-i",
            ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
            executable,
            ...args,
          ],
          opts,
        )
      : spawnSync(executable, args, { ...opts, env })
  if (proc.error) throw proc.error
  assert.equal(proc.status, status, proc.stderr)
  if (refusal) {
    assert.match(proc.stderr, refusal)
    assert.equal(proc.stdout, "")
  } else return JSON.parse(proc.stdout)
}
