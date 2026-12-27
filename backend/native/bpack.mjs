// Build-time adapter for Blood 0.0.23: use only the native scratch writer. Read a
// specific Git tree so the checkout and uncommitted changes stay untouched.
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const [repo, dest] = process.argv.slice(2)
const rev = "a4d2b79290c24c6a9cd91a9be79a07276f36d039"
const source = (file) =>
  execFileSync("git", ["--no-replace-objects", "show", `${rev}:${file}`], { cwd: repo, encoding: "utf8" })
mkdirSync(dest, { mode: 0o700 })
const output = (file, text) => writeFileSync(join(dest, file), text, { flag: "wx" })
output("LICENSE", source("LICENSE"))
output("workspace.blood", 'Workspace { members: ["assembly"] }\n')
mkdirSync(join(dest, "assembly"))
output(
  "assembly/package.blood",
  `Package {
    name: "assembly"
    entry: "assembly.main"
    ffi: Ffi { symbols: ["llistxattr", "lgetxattr"] }
    caps: [.Env, .Process, .Fs, .Stdio]
}
`,
)
for (const name of ["attrs", "build", "dockerfile", "files", "image", "main", "reference", "tar", "tree"]) {
  let text = source(`apps/assembly/${name}.blood`)
  if (name === "files") text = text.split("fn below(")[0]
  if (name === "build") {
    text = text
      .replace(
        "RUN uses Linux user and mount namespaces. --native limits builds to Blood scratch assembly.",
        "Danube profile: native scratch assembly only. RUN and external bases are unsupported.",
      )
      .replace(/, LinuxBuild, std\.sys\.Net.*tls\.Aes/, "")
      .replace(
        /    if job.tag == "" \|\| job.offline[^]*?    if job.destination == ""/,
        `    if job.tag == "" || job.offline || job.target != "" || job.args.len() > 0 || job.pull || job.nocache {
        fail Invalid { why: "scratch assembly only" }
    }
    let opts = recipe(job)?
    if job.destination == ""`,
      )
  }
  if (name === "main") text = text.replace(/, LinuxBuild, std\.sys\.SystemNet.*tls\.NativeAes/, "")
  text = text
    .replaceAll("std.text.parse_u64", "std.num.parse_u64")
    .replaceAll("std.text.to_bytes", "to_bytes")
  if (name === "image")
    text += `
fn to_bytes(s: str) -> Vec<u8> {
    let bytes: Vec<u8> = []
    bytes.push_bytes(std.bytes.of_str(s))
    bytes
}
`
  output(`assembly/${name}.blood`, text)
}
