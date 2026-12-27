// Exercise the staged development bundle. Test inputs stay outside
// the installation, as do the operator's pinned toolchain and worker.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { arch, release, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { checkToolchain } from "./toolchain.mjs"

const root = resolve(import.meta.dirname, "..")
const cases = {
  A01: ["source", "goals", "wheel", "shared"],
  A02: [
    "registration",
    "managed",
    "connections",
    "connected-schedule",
    "tracked-paths",
    "activation-race",
    "trials",
    "merged-trial",
    "trial-review",
    "trial-team",
    "delegated-trial",
    "fast-forward",
    "preview-history",
    "external-check",
    "manual",
    "deliveries",
    "calendar",
    "tags",
    "git-remote",
    "github",
    "merge-queue",
    "github-app",
    "github-private",
  ],
  A03: ["matrix", "expansion", "scheduling"],
  A04: ["pair", "retry", "cleanup"],
  A05: [
    "probes",
    "pools",
    "turns",
    "slots",
    "attempts",
    "worker-retry",
    "linked-build",
    "linked-artifacts",
    "linked",
  ],
  A06: [
    "file-set",
    "build-artifacts",
    "retention",
    "artifact-expiry",
    "live-prune",
    "live-prune-enrolled",
    "live-prune-ssh",
    "linked-inventory",
    "early-backup",
    "pinned-backup",
    "live-backup",
    "registered-imports",
    "managed-imports",
    "connected-imports",
    "batch-imports",
  ],
  A07: ["suites"],
  A08: [
    "recovery-guard",
    "login-enrollment",
    "grant-read",
    "access",
    "candidates",
    "check-login",
    "browser-stop",
    "github-private",
  ],
  A09: ["candidates"],
  A10: ["candidates"],
  A11: [
    "metrics",
    "poll-lane",
    "reports",
    "diagnostics",
    "stdout",
    "live-logs",
    "browser-output",
    "browser-timings",
    "services",
    "stream-pressure",
    "browser-sidebar",
    "browser-viewers",
    "browser-sustain",
    "browser-jobs",
    "browser-wide-jobs",
    "inbox",
    "notifications",
    "https-notifications",
    "mail-notifications",
    "notice-branch",
    "retry",
  ],
  A12: [
    "runtime-upgrade",
    "restart",
    "upgrade",
    "storage",
    "backup",
    "early-backup",
    "live-backup",
    "retained-activation",
    "notifications",
    "recovery-guard",
    "login-enrollment",
    "check-login",
  ],
}
const second = process.env.DANUBE_TEST_CONSUMER
const crane = process.env.DANUBE_CRANE
const previous = process.env.DANUBE_PREVIOUS_BUNDLE
if (previous) cases.A12.push("previous", "previous-wait")
const loginBundle = process.env.DANUBE_LOGIN_BUNDLE
if (loginBundle) cases.A12.push("previous-logins")
const historyBundle = process.env.DANUBE_HISTORY_BUNDLE
if (historyBundle) cases.A12.push("previous-history")
const selected =
  process.argv.length > 2
    ? process.argv.slice(2)
    : Object.keys(cases).filter((id) => (id !== "A05" || second) && (id !== "A09" || crane))
if (selected.includes("A09") && !crane?.startsWith("/")) {
  throw new Error("A09 requires DANUBE_CRANE pointing to the Crane executable for the loopback registry")
}
if (selected.includes("A05") && (!second?.startsWith("/") || second === process.env.DANUBE_NATIVE_DIR)) {
  throw new Error("A05 requires DANUBE_TEST_CONSUMER pointing to a second independent native installation")
}
if (!selected.every((id) => Object.hasOwn(cases, id)) || new Set(selected).size !== selected.length) {
  throw new Error("Specify each case at most once: " + Object.keys(cases).join(" "))
}
if (selected.includes("A01") && selected.includes("A05")) cases.A05.push("linked-wheel")
const workerVM = process.env.DANUBE_TEST_WORKER_VM === "1"
if (workerVM && !selected.some((id) => ["A04", "A05", "A06"].includes(id))) {
  throw new Error("DANUBE_TEST_WORKER_VM=1 requires A04, A05 or A06")
}
if (workerVM) cases.A05.push("worker-reboot")
const ownerVM = process.env.DANUBE_TEST_OWNER_VM === "1"
if (ownerVM && !selected.includes("A06")) throw new Error("DANUBE_TEST_OWNER_VM=1 requires A06")
const reviewVM = process.env.DANUBE_TEST_REVIEW_VM === "1"
if (reviewVM && !selected.includes("A08")) throw new Error("DANUBE_TEST_REVIEW_VM=1 requires A08")
const signerVM = process.env.DANUBE_TEST_SIGNER_VM === "1"
if (signerVM && !selected.includes("A10")) throw new Error("DANUBE_TEST_SIGNER_VM=1 requires A10")
const qaOwner = process.env.DANUBE_TEST_QA_OWNER
if (qaOwner !== undefined) {
  if (!qaOwner.startsWith("/") || !selected.includes("A07") || !lstatSync(qaOwner).isFile())
    throw new Error("DANUBE_TEST_QA_OWNER requires A07 and an absolute regular qaowner binary")
  cases.A07.push("catalog")
}
const restoreVM = process.env.DANUBE_TEST_RESTORE_VM === "1"
if (restoreVM && !selected.includes("A12")) throw new Error("DANUBE_TEST_RESTORE_VM=1 requires A12")
const browser = process.env.DANUBE_TEST_BROWSER === "1"
const nginx = process.env.DANUBE_TEST_NGINX
if (nginx !== undefined && (!nginx.startsWith("/") || (!browser && !selected.includes("A02")))) {
  throw new Error("DANUBE_TEST_NGINX requires an absolute nginx path and A02 or DANUBE_TEST_BROWSER=1")
}
if (browser) {
  if (!selected.includes("A04") && !selected.includes("A11")) {
    throw new Error("DANUBE_TEST_BROWSER=1 requires A04 or A11")
  }
  if (selected.includes("A04")) cases.A04.push("browser-pair")
}
const wheel = process.env.DANUBE_TEST_GUEST_WHEEL
const wheelFiles = process.env.DANUBE_TEST_GUEST_WHEEL_FILES
const scratch = process.env.DANUBE_TEST_GUEST_SCRATCH
const withGuest = Boolean(wheel || wheelFiles || scratch)
if (scratch !== undefined) {
  if (!scratch.startsWith("/") || !selected.includes("A05")) {
    throw new Error("DANUBE_TEST_GUEST_SCRATCH requires an absolute test bundle path and A05")
  }
  cases.A05.push("guest-input", "guest-scope")
}
if (wheel !== undefined) {
  if (!wheel.startsWith("/") || !selected.includes("A05")) {
    throw new Error("DANUBE_TEST_GUEST_WHEEL requires an absolute test bundle path and A05")
  }
  cases.A05.push("guest-wheel", "guest-wheel-linked")
}
if (wheelFiles !== undefined) {
  if (!wheelFiles.startsWith("/") || !selected.includes("A05")) {
    throw new Error("DANUBE_TEST_GUEST_WHEEL_FILES requires an absolute test bundle path and A05")
  }
  cases.A05.push("guest-wheel-files", "guest-wheel-files-linked", "guest-wheel-validation")
}
const home = mkdtempSync(join(tmpdir(), "danube-qualification-"))
const bundle = join(home, "install")
const suite = join(home, "suite")
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex")

// A long qualification can outlive several edits and rebuilds. Keep
// fixtures outside the installation, pinned for the whole invocation.
function stageSuite() {
  const paths = execFileSync("git", ["ls-files", "-z", "--", "checks"], { cwd: root, encoding: "utf8" })
  const files = paths.split("\0").filter(Boolean)
  if (qaOwner) cpSync(qaOwner, join(suite, "qaowner"))
  if (selected.includes("A05") || selected.includes("A06") || (browser && selected.includes("A04"))) {
    files.push("slow.wasm")
  }
  if (selected.includes("A04")) files.push("check.wasm")
  for (const file of files) {
    const source = join(root, file)
    if (!lstatSync(source).isFile()) throw new Error(`Expected regular test input: ${file}`)
    cpSync(source, join(suite, "backend", file))
  }
  for (const [dir, image] of [
    ["guest", wheel],
    ["modules", wheelFiles],
    ["scratch", scratch],
  ]) {
    if (!image) continue
    for (const name of ["kernel", "initrd"]) {
      const source = join(image, name)
      const stat = lstatSync(source)
      if (!stat.isFile() || !stat.size || stat.size > 33554432) throw new Error(`Invalid guest ${name}`)
      cpSync(source, join(suite, dir, name))
    }
  }
  if (selected.some((id) => ["A03", "A04", "A11", "A12"].includes(id))) {
    const web = resolve(root, "../web")
    for (const file of ["package.json", "src/contracts.ts", "src/feed.ts", "src/wire.ts"]) {
      cpSync(join(web, file), join(suite, "web", file))
    }
    cpSync(realpathSync(join(web, "node_modules/zod")), join(suite, "web/node_modules/zod"), {
      recursive: true,
    })
    if (browser) {
      for (const file of ["browser-login.mjs", "chromium.mjs"]) {
        cpSync(join(web, "checks", file), join(suite, "web/checks", file))
      }
      cpSync(
        realpathSync(join(web, "node_modules/playwright-core")),
        join(suite, "web/node_modules/playwright-core"),
        {
          recursive: true,
        },
      )
    }
  }
}

function suiteDigest() {
  const hash = createHash("sha256")
  for (const file of readdirSync(suite, { recursive: true }).sort()) {
    const path = join(suite, file)
    const stat = lstatSync(path)
    if (stat.isDirectory()) continue
    if (!stat.isFile()) throw new Error(`Unexpected test input: ${file}`)
    hash.update(`${file}\0${stat.mode & 0o111}\0${sha(path)}\n`)
  }
  return hash.digest("hex")
}

function sodiumLibrary(binary) {
  const libs = execFileSync("/usr/bin/ldd", [join(bundle, binary)], {
    env: { PATH: "/usr/bin", LC_ALL: "C" },
    encoding: "utf8",
  })
  const path = /^\s*libsodium\.so\.\d+ => (\/\S+) /m.exec(libs)?.[1]
  if (!path) throw new Error(`Missing ${binary} libsodium runtime`)
  return sha(path)
}

function verify(manifest, expected, sodium) {
  if (sha(join(bundle, "SHA256SUMS")) !== manifest) throw new Error("Bundle manifest changed")
  execFileSync("/usr/bin/sha256sum", ["--strict", "--quiet", "-c", "SHA256SUMS"], { cwd: bundle })
  if (suiteDigest() !== expected) throw new Error("Qualification inputs changed during the exercise")
  for (const binary of ["danube", "danube-controller"]) {
    if (sodiumLibrary(binary) !== sodium) throw new Error(`${binary} libsodium runtime changed`)
  }
}
try {
  stageSuite()
  const fixtures = suiteDigest()
  execFileSync("make", ["bundle", `OUT=${bundle}`, `WITH_GUEST=${withGuest ? 1 : 0}`], { cwd: root })
  const manifest = sha(join(bundle, "SHA256SUMS"))
  const sodium = sodiumLibrary("danube")
  verify(manifest, fixtures, sodium)
  const env = { PATH: "/usr/bin", HOME: home, TMPDIR: home, DANUBE_TEST_BUNDLE: bundle }
  if (browser) env.DANUBE_RENDERER = process.env.DANUBE_RENDERER ?? "auto"
  for (const name of ["DANUBE_BLOOD_DIR", "DANUBE_RUST_LIB", "DANUBE_WASMTIME_LIB", "DANUBE_NATIVE_DIR"]) {
    if (!process.env[name]?.startsWith("/")) throw new Error(`Set ${name}`)
    env[name] = process.env[name]
  }
  console.log(
    JSON.stringify({
      exercises: selected,
      kernel: release(),
      arch: arch(),
      bundle: manifest,
      fixtures,
      toolchain: checkToolchain(root, bundle, env),
      blood: sha(join(env.DANUBE_BLOOD_DIR, "blood")),
      wasmtime: sha(join(env.DANUBE_WASMTIME_LIB, "libwasmtime.so")),
      sodium,
      casket: sha(join(env.DANUBE_NATIVE_DIR, "casket")),
      ...(workerVM ? { workerKernel: sha(`/usr/lib/modules/${release()}/vmlinuz`) } : {}),
      ...(ownerVM ? { ownerKernel: sha(`/usr/lib/modules/${release()}/vmlinuz`) } : {}),
      ...(reviewVM ? { reviewKernel: sha(`/usr/lib/modules/${release()}/vmlinuz`) } : {}),
      ...(signerVM ? { signerKernel: sha(`/usr/lib/modules/${release()}/vmlinuz`) } : {}),
      ...(qaOwner
        ? { qaKernel: sha(`/usr/lib/modules/${release()}/vmlinuz`), qaOwner: sha(join(suite, "qaowner")) }
        : {}),
      ...(restoreVM ? { restoreKernel: sha(`/usr/lib/modules/${release()}/vmlinuz`) } : {}),
      ...(nginx ? { nginx: sha(nginx) } : {}),
      ...(browser
        ? {
            rendererProfile: env.DANUBE_RENDERER,
            chromium: execFileSync("/usr/bin/chromium", ["--version"], { env, encoding: "utf8" }).trim(),
          }
        : {}),
      ...(selected.includes("A05") ? { secondCasket: sha(join(second, "casket")) } : {}),
      ...(withGuest ? { probe: sha(join(bundle, "danube-vm-probe")) } : {}),
      ...(wheelFiles
        ? {
            modulesKernel: sha(join(suite, "modules/kernel")),
            modulesInitrd: sha(join(suite, "modules/initrd")),
          }
        : {}),
      ...(scratch
        ? {
            scratchKernel: sha(join(suite, "scratch/kernel")),
            scratchInitrd: sha(join(suite, "scratch/initrd")),
          }
        : {}),
      ...(wheel
        ? {
            guestKernel: sha(join(suite, "guest/kernel")),
            guestInitrd: sha(join(suite, "guest/initrd")),
          }
        : {}),
      ...(selected.includes("A09") ? { crane: sha(crane) } : {}),
    }),
  )
  // The joint candidate exercise checks reviews, attestations and, when
  // requested, publication in the same private state. Reuse that evidence.
  const completed = new Set()
  for (const id of selected) {
    for (const test of cases[id]) {
      if (completed.has(test)) continue
      const file = [
        "browser-sidebar",
        "browser-viewers",
        "browser-output",
        "browser-timings",
        "browser-stop",
        "browser-sustain",
        "browser-jobs",
        "browser-wide-jobs",
      ].includes(test)
        ? "check-login"
        : test === "previous-history"
          ? "previous-logins"
          : ["managed-imports", "connected-imports", "batch-imports"].includes(test)
            ? "registered-imports"
            : [
                  "preview-history",
                  "tracked-paths",
                  "external-check",
                  "merged-trial",
                  "trial-review",
                  "trial-team",
                  "delegated-trial",
                  "fast-forward",
                ].includes(test)
              ? "trials"
              : test.startsWith("live-prune-")
                ? "live-prune"
                : test === "mail-notifications"
                  ? "https-notifications"
                  : test
      const linkedGuest = [
        "guest-wheel-linked",
        "guest-wheel-files-linked",
        "guest-wheel-validation",
      ].includes(test)
      const script = linkedGuest
        ? "linked"
        : test === "guest-wheel-files"
          ? "guest-wheel"
          : test === "pinned-backup" || test === "live-backup"
            ? "early-backup"
            : file
      const args = [join(suite, "backend/checks", `${script}.mjs`)]
      if (test === "pinned-backup") args.push("--pin-artifacts")
      if (test === "live-backup") args.push("--live")
      if (test === "browser-sidebar") args.push("--sidebar")
      if (test === "browser-viewers") args.push("--viewers")
      if (test === "browser-output") args.push("--output")
      if (test === "browser-stop") args.push("--stop")
      if (test === "browser-timings") args.push("--timings")
      if (test === "browser-sustain") args.push("--sustain")
      if (test === "browser-jobs") args.push("--jobs")
      if (test === "browser-wide-jobs") args.push("--wide-jobs")
      if (test === "probes") args.push("--history")
      if (test === "live-prune-enrolled") args.push("--enrolled")
      if (test === "live-prune-ssh") args.push("--ssh")
      if (test === "mail-notifications") args.push("--mail")
      if (test === "previous-logins") args.push("--access")
      if (test === "previous-history") args.push("--history")
      if (test === "managed-imports") args.push("--managed")
      if (test === "connected-imports") args.push("--connected")
      if (test === "batch-imports") args.push("--batch")
      if (test === "preview-history") args.push("--previews")
      if (test === "tracked-paths") args.push("--paths", "--sha256")
      if (test === "merged-trial") args.push("--merged")
      if (test === "trial-review") args.push("--review")
      if (test === "trial-team") args.push("--team")
      if (test === "delegated-trial") args.push("--team", "--delegate", "--sha256")
      if (test === "fast-forward") args.push("--forward")
      if (test === "external-check") args.push("--external")
      if (test === "candidates" && selected.includes("A10")) args.push("--project")
      if (test === "candidates" && selected.includes("A09") && !signerVM) args.push("--bulk-image")
      if (test === "guest-input") args.push(join(home, "scratch-build"), "--scratch")
      if (test === "guest-scope") args.push(join(suite, "scratch"), join(home, "scratch-build/state"))
      if (test === "guest-wheel") args.push(join(suite, "guest"))
      if (test === "guest-wheel-linked") args.push("--guest-wheel", join(suite, "guest"))
      if (test === "guest-wheel-files") args.push("--files", join(suite, "modules"))
      if (test === "guest-wheel-files-linked") args.push("--guest-wheel-files", join(suite, "modules"))
      if (test === "guest-wheel-validation")
        args.push("--guest-wheel-files", join(suite, "modules"), "--validation")
      execFileSync(process.execPath, args, {
        cwd: home,
        env: {
          ...env,
          ...(test === "runtime-upgrade"
            ? {
                DANUBE_RUNTIME_BUNDLE: process.env.DANUBE_RUNTIME_BUNDLE,
                DANUBE_INTERMEDIATE_BUNDLE: process.env.DANUBE_INTERMEDIATE_BUNDLE,
                DANUBE_PREVIOUS_BLOOD_DIR: process.env.DANUBE_RUNTIME_BLOOD_DIR,
              }
            : {}),
          ...(test === "probes" ? { DANUBE_VM_TRANSFER: "1" } : {}),
          ...(test === "pools" || test === "guest-wheel-validation" ? { DANUBE_TEST_CONSUMER: second } : {}),
          ...(test === "guest-scope" ? { XDG_RUNTIME_DIR: `/run/user/${process.getuid()}` } : {}),
          ...(browser && test === "browser-sidebar" ? { DANUBE_TEST_BROWSER: "1" } : {}),
          ...(nginx &&
          (test === "browser-pair" ||
            (browser && test === "browser-sidebar") ||
            (selected.includes("A02") && test === "github-private"))
            ? { DANUBE_TEST_NGINX: nginx }
            : {}),
          ...(restoreVM && ["check-login", "notifications"].includes(test)
            ? { DANUBE_TEST_RESTORE_VM: "1", DANUBE_VM_PREFIX: process.env.DANUBE_VM_PREFIX }
            : {}),
          ...(workerVM && ["pair", "browser-pair", "worker-reboot", "linked-inventory"].includes(test)
            ? { DANUBE_TEST_WORKER_VM: "1", DANUBE_VM_PREFIX: process.env.DANUBE_VM_PREFIX }
            : {}),
          ...(ownerVM && test === "connected-imports"
            ? { DANUBE_TEST_OWNER_VM: "1", DANUBE_VM_PREFIX: process.env.DANUBE_VM_PREFIX }
            : {}),
          ...(reviewVM && test === "candidates"
            ? { DANUBE_TEST_REVIEW_VM: "1", DANUBE_VM_PREFIX: process.env.DANUBE_VM_PREFIX }
            : {}),
          ...(signerVM && test === "candidates"
            ? { DANUBE_TEST_SIGNER_VM: "1", DANUBE_VM_PREFIX: process.env.DANUBE_VM_PREFIX }
            : {}),
          ...(test === "catalog"
            ? { DANUBE_TEST_QA_OWNER: join(suite, "qaowner"), DANUBE_VM_PREFIX: process.env.DANUBE_VM_PREFIX }
            : {}),
          ...(test === "guest-scope" || test.startsWith("guest-wheel")
            ? { DANUBE_VM_PREFIX: process.env.DANUBE_VM_PREFIX }
            : {}),
          ...(test === "previous-history"
            ? {
                DANUBE_HISTORY_BUNDLE: historyBundle,
                DANUBE_PREVIOUS_BLOOD_DIR: process.env.DANUBE_HISTORY_BLOOD_DIR,
              }
            : {}),
          ...(test === "previous-logins"
            ? {
                DANUBE_LOGIN_BUNDLE: loginBundle,
                DANUBE_PREVIOUS_BLOOD_DIR: process.env.DANUBE_LOGIN_BLOOD_DIR,
              }
            : {}),
          ...(test === "previous" || test === "previous-wait"
            ? {
                DANUBE_PREVIOUS_BUNDLE: previous,
                DANUBE_PREVIOUS_BLOOD_DIR: process.env.DANUBE_PREVIOUS_BLOOD_DIR,
              }
            : {}),
          ...(test === "candidates" && selected.includes("A09") ? { DANUBE_CRANE: crane } : {}),
          ...(id === "A07" ? { DANUBE_LONG_SUITE: "1" } : {}),
          ...(test === "github"
            ? {
                DANUBE_PUBLIC_PULL: process.env.DANUBE_PUBLIC_PULL,
                DANUBE_PUBLIC_GITHUB: process.env.DANUBE_PUBLIC_GITHUB,
                DANUBE_PUBLIC_TAG: process.env.DANUBE_PUBLIC_TAG,
              }
            : {}),
        },
        stdio: "inherit",
      })
      completed.add(test)
    }
    verify(manifest, fixtures, sodium)
    console.log(
      `Passed: local ${id} exercises against an unchanged development bundle with a private home and no hosted credentials`,
    )
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
