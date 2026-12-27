// Repeat the real sender/controller crash and recovery suite in an
// isolated network. Trust this certificate only in the disposable mount.
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, "..")
const home = mkdtempSync(join(tmpdir(), "danube-https-hook-"))
try {
  const key = join(home, "receiver.key")
  const cert = join(home, "receiver.pem")
  const hosts = join(home, "hosts")
  const certificate = (name, keyPath, certPath) =>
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
        keyPath,
        "-out",
        certPath,
        "-subj",
        `/CN=${name}.example.test`,
        "-addext",
        `subjectAltName=DNS:${name}.example.test`,
      ],
      { cwd: home, stdio: "pipe" },
    )
  certificate("alerts", key, cert)
  certificate("untrusted", join(home, "untrusted.key"), join(home, "untrusted.pem"))
  writeFileSync(hosts, "127.0.0.1 alerts.example.test other.example.test untrusted.example.test\n")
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
      process.execPath,
      "/node",
      "--ro-bind",
      import.meta.dirname,
      "/checks",
      "--ro-bind",
      cert,
      "/etc/ssl/certs/ca-certificates.crt",
      "--ro-bind",
      hosts,
      "/etc/hosts",
      "--ro-bind",
      "/dev/null",
      "/etc/resolv.conf",
      "--ro-bind",
      key,
      "/receiver.key",
      "--ro-bind",
      join(home, "untrusted.key"),
      "/untrusted.key",
      "--ro-bind",
      join(home, "untrusted.pem"),
      "/untrusted.pem",
      "--chdir",
      "/tmp",
      "--",
      "/node",
      process.argv[2] === "--mail" ? "/checks/mail-notifications.mjs" : "/checks/notifications.mjs",
    ],
    {
      env: { HOME: "/tmp", PATH: "/usr/bin", DANUBE_TEST_BUNDLE: root, DANUBE_TEST_HTTPS: "1" },
      stdio: "inherit",
      timeout: 90000,
    },
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
