import { createHash } from "node:crypto"
import { readFile, readdir, writeFile, lstat } from "node:fs/promises"
import assert from "node:assert/strict"
import { join } from "node:path"

export const dir = "dist/controller"
const digest = (b) => createHash("sha256").update(b).digest("hex")
const id = "[A-Za-z0-9][A-Za-z0-9._-]{0,255}"
const organization = `/orgs/${id}`
// Anchored, normalized navigation paths for the host. API and asset requests
// must never be treated as history navigations.
const routes = [
  "/",
  "/(approvals|releases|repositories|artifacts)",
  "/account/(sessions|notifications)",
  "/administration(/(audit|backups))?",
  "/server/(workers|queue|reservations|health)",
  `${organization}/(artifacts|repositories|approvals|releases)/${id}`,
  `${organization}/pipelines/${id}(/(branches|configuration))?`,
  `${organization}/access(/(people|teams|services)(/${id})?)?`,
  `${organization}/(credentials|environments)(/${id})?`,
  `${organization}/runs/${id}(/jobs/${id}/attempts/${id}(/((services/${id}/)?logs|tests)(/${id})?)?)?`,
].map((path) => `^${path}$`)
export function resolveAsset(manifest, pathname, method, html) {
  if (!["GET", "HEAD"].includes(method)) return
  const file = manifest.files.find((f) => f.url === pathname)
  if (file) return file
  if (html && manifest.routes.some((expr) => new RegExp(expr).test(pathname)))
    return manifest.files.find((f) => f.url === "/index.html")
}
const types = {
  html: "text/html; charset=utf-8",
  svg: "image/svg+xml",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  woff2: "font/woff2",
}
export async function inventory(root = dir) {
  const files = []
  const paths = (await readdir(root, { recursive: true })).sort()
  for (const name of paths) {
    if (name === "assets" || name === "manifest.json") continue
    assert.match(name, /^(index\.html|danube\.svg|assets\/[\w.-]+-[\w-]{8}\.(js|css|woff2))$/)
    const file = join(root, name)
    assert((await lstat(file)).isFile())
    const data = await readFile(file)
    const ext = name.split(".").at(-1)
    if (ext === "js") {
      const forbidden = data
        .toString()
        .match(
          /Scenario controls|Simulate passkey|Explore first setup|Explore isolated recovery|sample\/catalog|checkout\.spec\.ts|qa-copy|ctx-op|worker-2|\/scenario\/|\/examples\/clients\/|(?<![-\w])(?:Function|eval)\b(?!-)/,
        )
      if (forbidden) throw Error(`Disallowed content in ${name}: ${forbidden[0]}`)
    }
    files.push({
      url: `/${name}`,
      bytes: data.length,
      sha256: digest(data),
      type: types[ext],
      cache: name.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    })
  }
  const html = await readFile(join(root, "index.html"), "utf8")
  assert.match(html, /<script type="module" crossorigin src="\/assets\/index-/)
  for (const [, url] of html.matchAll(/(?:src|href)="([^"]+)"/g)) assert(files.some((f) => f.url === url))
  const policy = {
    format: 1,
    api: "/api/v1",
    protocol: "web-1",
    routes,
    files,
    headers: {
      "Content-Security-Policy":
        "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  }
  return { ...policy, build: digest(JSON.stringify(policy)) }
}
export async function verify(root = dir) {
  const stored = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"))
  assert.deepEqual(stored, await inventory(root))
  return stored
}
if (import.meta.main) {
  const manifest = await inventory()
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n")
  await verify()
  console.log(`Controller assets: ${manifest.files.length} files, ${manifest.build}`)
}
