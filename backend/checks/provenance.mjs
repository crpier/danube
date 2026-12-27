import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  linkSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")

// The signer receives exported files and independent pins. It cannot
// resolve an installation or open controller state with this environment.
function offlineSigner(home, candidate, component, validation, dir, packet, key, guest) {
  const file = join(dir, "statement.json")
  const artifactPath = join(dir, "artifact.bin")
  const bin = join(process.env.DANUBE_TEST_BUNDLE ?? resolve(import.meta.dirname, ".."), "danube")
  const service = join(home, "service")
  const other = join(home, "reviewer-ana")
  const { activation, commit } = validation.subject
  const base = ["provenance", "sign", candidate, component.alias, activation, commit, dir, `${service}.pub`]
  const call = (args, reason) => {
    const result = spawnSync(bin, args, {
      cwd: home,
      env: { PATH: "/usr/bin", HOME: "/nonexistent", DANUBE_PORT: "auto", DANUBE_STATE: "/nonexistent" },
      encoding: "utf8",
      timeout: 10000,
    })
    assert.equal(result.status, reason ? 2 : 0, result.stderr)
    if (reason) {
      assert.equal(result.stdout, "")
      assert.match(result.stderr, reason)
    }
    return result.stdout
  }
  const preview = [...base, "--plan"]
  const reviewed = call(preview)
  const { digest, context, statement } = JSON.parse(reviewed)
  assert.deepEqual(context, {
    candidate,
    component,
    activation,
    commit,
    key,
    statement_sha256: hash(packet),
    level: "unqualified",
  })
  assert.equal(digest, hash(`danube-reviewed-local-provenance-v1\n${JSON.stringify(context)}\n`))
  assert.deepEqual(statement, JSON.parse(packet))
  const confirm = [...base, "--expect", digest, "--key", service]
  const invalid = /canonical local statement/
  call(preview.with(2, "e".repeat(64)), /pinned selection/)
  call(preview.with(3, "unknown"), /Unknown component/)
  call(preview.with(4, "0".repeat(64)), invalid)
  call(preview.with(5, "e".repeat(commit.length)), invalid)
  call(preview.with(6, `${dir}/.`), /canonical private/)
  call(preview.with(7, service), /public key/)
  call(confirm.with(-1, other), /matching service/)
  call(confirm.with(7, `${other}.pub`), /differs from preview/)
  call(confirm.with(9, "0".repeat(64)), /differs from preview/)
  const original = readFileSync(artifactPath)
  const changed = Buffer.from(original)
  changed[0] ^= 1
  writeFileSync(artifactPath, changed)
  call(confirm, invalid)
  rmSync(artifactPath)
  symlinkSync(join(home, `${component.alias}.bin`), artifactPath)
  call(confirm, /private artifact/)
  rmSync(artifactPath)
  writeFileSync(artifactPath, original, { mode: 0o600 })
  const link = join(dir, "alias")
  linkSync(file, link)
  call(confirm, /bounded private/)
  rmSync(link)
  chmodSync(file, 0o644)
  call(confirm, /bounded private/)
  chmodSync(file, 0o600)
  const change = (raw, reason) => {
    writeFileSync(file, raw)
    call(confirm, reason)
  }
  change(packet.trimEnd(), invalid)
  change(" ".repeat(384 * 1024 + 1), /bounded private/)
  change(packet.replace("cooperative-local", "hosted"), invalid)
  change(packet.replace('"predicate":', '"extra":1,"predicate":'), invalid)
  change(packet.replace(component.attempt, "other"), invalid)
  change(packet.replace(component.source, "d".repeat(64)), invalid)
  change(
    packet.replace(statement.predicate.runDetails.byproducts[0].digest.sha256, "e".repeat(64)),
    /differs from preview/,
  )
  writeFileSync(file, packet)
  return guest ? guest.sign(dir, reviewed) : call(confirm)
}

// Two different registrations may deliver identical bytes. Each statement
// must still name the correct component, Git observation and attempt.
export async function provenance(home, cli, candidate, guest) {
  const json = (...args) => JSON.parse(cli(args).stdout)
  const { revision, record } = json("roster", "show")
  const key = record.roster.members.find((m) => m.id === "robot").key
  const sources = json("candidate", "sources", candidate)
  const raw = cli(["candidate", "show", candidate]).stdout
  const { components } = JSON.parse(raw)
  const proofs = []
  for (const component of components) {
    const { alias, run, attempt, job, slot, artifact } = component
    const { validation } = sources.find((p) => p.alias === alias)
    const args = ["provenance", "statement", candidate, alias]
    const packet = cli(args).stdout
    assert.equal(cli(args).stdout, packet)
    assert.ok(packet.endsWith("\n"))
    assert.ok(!packet.includes(home))
    assert.ok(!packet.includes("DANUBE_ARTIFACT"))
    const statement = JSON.parse(packet)
    assert.equal(statement._type, "https://in-toto.io/Statement/v1")
    assert.equal(statement.predicateType, "https://slsa.dev/provenance/v1")
    assert.deepEqual(statement.subject, [{ name: `${alias}.bin`, digest: { sha256: artifact.digest } }])
    const { buildDefinition, runDetails } = statement.predicate
    assert.equal(buildDefinition.buildType, "urn:danube:build:local-git:v1")
    assert.equal(runDetails.builder.id, "urn:danube:builder:cooperative-local:v1")
    assert.equal(runDetails.metadata.invocationId, `urn:danube:attempt:${run}:${attempt}`)
    assert.ok(Date.parse(runDetails.metadata.startedOn) <= Date.parse(runDetails.metadata.finishedOn))
    assert.match(runDetails.byproducts[0].digest.sha256, /^[a-f0-9]{64}$/)
    const { externalParameters: params, resolvedDependencies } = buildDefinition
    assert.deepEqual(params, {
      registration: alias,
      repository: hash(`danube-repository-v1:${join(home, alias, ".git")}`),
      activation: validation.subject.activation,
      ref: "refs/heads/main",
      commit: validation.subject.commit,
      definition: validation.definition,
      provider: params.repository,
      pipeline: "danube/pipelines/package.blood",
      job,
      slot,
    })
    const deps = Object.fromEntries(resolvedDependencies.map((d) => [d.name, d.digest.sha256]))
    assert.equal(deps.snapshot, validation.source)
    const snapshot = JSON.parse(readFileSync(join(home, "state", "objects", validation.source)))
    assert.equal(deps.module, snapshot.module)
    assert.equal(deps.evaluator, snapshot.evaluator.executable)
    assert.equal(deps.wasmtime, snapshot.evaluator.wasmtime)
    assert.equal(deps.entry, snapshot.definition)
    assert.equal(deps["image-config"], snapshot.image)
    assert.match(deps.recipe, /^[a-f0-9]{64}$/)
    for (const { name, text } of snapshot.files) {
      const origin = name === "src/message.txt" || name.startsWith("assets/") ? "input" : "fixed"
      assert.equal(deps[`${origin}/${name}`], hash(text))
    }
    if (alias === "web" && process.argv.includes("--project")) {
      assert.equal(snapshot.files.length, 1024)
      assert.ok(packet.length > 256 * 1024 && packet.length <= 384 * 1024)
      console.log({
        alias,
        inputs: snapshot.files.length,
        statementBytes: packet.length,
        digest: hash(packet),
      })
    }
    const artifactPath = join(home, `${alias}.bin`)
    cli(["artifact", run, job, "--out", `${alias}.bin`, "--sha256", artifact.digest])
    const name = `evidence-${alias}`
    const dir = join(home, name)
    const send = ["provenance", "export", candidate, alias, "--out-dir", name]
    assert.match(cli(send.with(-1, "bad/path"), 2).stderr, /visible directory/)
    assert.match(cli(send, 2, join(home, "state")).stderr, /outside Danube state/)
    assert.equal(cli(send).stdout, "")
    assert.equal(lstatSync(dir).mode & 0o777, 0o700)
    assert.deepEqual(readdirSync(dir).sort(), ["artifact.bin", "candidate.json", "statement.json"])
    for (const leaf of readdirSync(dir)) {
      const stat = lstatSync(join(dir, leaf))
      assert.ok(stat.isFile() && stat.nlink === 1)
      assert.equal(stat.mode & 0o777, 0o600)
    }
    assert.match(cli(send, 2).stderr, /expected a new directory/)
    assert.ok(!readdirSync(home).some((n) => n.startsWith(".danube-export-")))
    assert.equal(readFileSync(join(dir, "candidate.json"), "utf8"), raw)
    assert.equal(readFileSync(join(dir, "statement.json"), "utf8"), packet)
    assert.deepEqual(readFileSync(join(dir, "artifact.bin")), readFileSync(artifactPath))
    const file = join(home, `${alias}.intoto.json`)
    const sign = (
      name,
      raw,
      namespace = "danube-local-provenance-v1",
      signer = guest ? "reviewer-ben" : "service",
    ) => {
      writeFileSync(name, raw)
      execFileSync("/usr/bin/ssh-keygen", [
        "-q",
        "-Y",
        "sign",
        "-n",
        namespace,
        "-f",
        join(home, signer),
        name,
      ])
      return `${name}.sig`
    }
    const signature = await offlineSigner(home, candidate, component, validation, dir, packet, key, guest)
    const sig = `${file}.sig`
    if (guest) writeFileSync(file, packet)
    else assert.equal(signature, readFileSync(sign(file, packet), "utf8"))
    writeFileSync(sig, signature)
    const verify = ["provenance", "verify", candidate, alias, revision, "robot", file, sig, artifactPath]
    const proof = json(...verify)
    assert.deepEqual(json(...verify, "--minimum", "unqualified"), proof)
    for (const minimum of ["l2", "l3"]) {
      const refusal = cli([...verify, "--minimum", minimum], 2)
      assert.equal(refusal.stdout, "")
      assert.match(
        refusal.stderr,
        new RegExp(`${runDetails.builder.id} is unqualified; target requires "${minimum}"`),
      )
    }
    assert.match(cli([...verify, "--minimum", "unknown"], 2).stderr, /Expected minimum/)
    assert.deepEqual(proof, {
      alias,
      signer: "robot",
      key,
      digest: hash(packet),
      signature: readFileSync(sig, "utf8"),
    })
    proofs.push(proof)
    const refuse = (index, arg, reason) => {
      const changed = verify.with(index, arg)
      assert.match(cli(changed, 2).stderr, reason)
    }
    refuse(4, "0".repeat(64), /Roster suspended or changed/)
    refuse(5, "ana", /active signing service/)
    refuse(7, sign(`${file}.domain`, packet, "danube-review-v1"), /signature/)
    refuse(7, sign(`${file}.wrong`, packet, undefined, "reviewer-ana"), /signature/)
    refuse(8, file, /artifact differs/)
    if (alias === "web") refuse(7, join(home, "api.intoto.json.sig"), /signature/)
    for (const mutate of [
      (p) => {
        delete p.buildDefinition.externalParameters.ref
      },
      (p) => {
        p.runDetails.builder.id = "urn:danube:builder:other"
      },
      (p) => {
        p.buildDefinition.externalParameters.extra = true
      },
    ]) {
      const changed = structuredClone(statement)
      mutate(changed.predicate)
      const other = `${file}.${hash(JSON.stringify(changed))}`
      const signed = sign(other, JSON.stringify(changed) + "\n")
      assert.match(cli(verify.with(6, other).with(7, signed), 2).stderr, /differs from original build/)
    }
  }
  return proofs
}
