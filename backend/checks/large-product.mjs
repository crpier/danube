import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

// Use identical bytes on both SSH transports. A linked witness also carries
// the largest diagnostic, with each control character escaped in JSON.
export function largeProduct(cwd, diagnostic = false, bytes = 1048576) {
  const data = Buffer.alloc(bytes)
  data[0] = 255
  data[data.length - 1] = 1
  const digest = createHash("sha256").update(data).digest("hex")
  const stdout = String.raw`awk 'BEGIN { for (i=1;i<=1024;i++) printf "%063d\n",i }' | tr '0-9' '\003'`
  const stderr = diagnostic
    ? String.raw`awk 'BEGIN { for (i=1;i<=1056;i++) printf "%063d\n",i }' | tr '0-9' '\002' >&2`
    : ""
  const source = String.raw`    let producer = ci.Task { id:"build",label:"Build",artifact:"data",stdout:ci.log_only(),
        script:r#"${stdout}
        ${stderr}
        { printf '\377'; head -c ${data.length - 2} /dev/zero; printf '\001'; } > "$DANUBE_ARTIFACT""# }
    plan.stages.push(ci.Stage { label:"Build",tasks:[producer.clone()] })`
  function pipeline(imported, repeat = false) {
    const ref = imported ? 'ci.imported("source")' : "ci.artifact(producer)"
    const mounts = [`ci.materialize(${ref},"dist/result.bin")`]
    if (repeat) mounts.push(`ci.materialize(${ref},"dist/copy.bin")`)
    writeFileSync(
      join(cwd, "danube/pipelines/large.blood"),
      `namespace pipeline
pub fn run(mut plan: ci.Plan) needs { ci.Results } fails { ci.ReadError } {
${imported ? "" : source}
    plan.stages.push(ci.Stage { label:"Verify",tasks:[ci.Task {
        id:"verify",label:"Verify",mounts:[${mounts.join(",")}],
        script:r#"test "$(sha256sum dist/result.bin | cut -d ' ' -f 1)" = "${digest}" || exit 1
${repeat ? `test "$(sha256sum dist/copy.bin | cut -d ' ' -f 1)" = "${digest}" || exit 1` : ""}
printf verified"#
    }] })
}`,
    )
  }
  pipeline(false)
  return { data, digest, useImport: (repeat = false) => pipeline(true, repeat) }
}
