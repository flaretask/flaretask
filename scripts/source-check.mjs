import { execFileSync } from "node:child_process"
import { readFileSync, mkdirSync, writeFileSync, lstatSync } from "node:fs"
import path from "node:path"
import { zipSync } from "fflate"
import { root } from "./clean-room.mjs"

const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" })
const files = git("ls-files", "-co", "--exclude-standard", "-z").split("\0").filter(Boolean).sort()
const allowedImages = new Set([
  "docs/architecture-v0.2-reference.png",
  "docs/assets/dashboard.png",
  "docs/assets/github-avatar-1024.png",
  "docs/assets/github-social-preview-1280x640.png",
  "examples/website-screenshot/trail-guide.png",
])
const blocked = /(^|\/)(?:\.local-data|\.flaretask|\.wrangler|node_modules|\.env(?:\..*)?|\.dev\.vars.*|\.npmrc|\.netrc|\.ssh|\.aws|test-reports|CLOUDFLARE_TEST_RESOURCES\.md|wrangler\.cloud-test\.jsonc|.*\.(?:pem|key|p12|pfx|jks|kdbx|sqlite3?|db|log|tgz|zip))($|\/)/i
const privateText = /\b[a-f0-9]{32}\b|\b(?:tp-test-\d+|ft-(?:sched|wf)-test-[a-f0-9]{10})\b|(?:[a-z0-9-]+\.){2}workers\.dev|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:CLOUDFLARE_API_TOKEN|TASK_PLATFORM_API_KEY)\s*=\s*["'][a-z0-9_-]{20,}|[A-Z]:[\\/](?:Devs|Users)[\\/]/i
const archive = {}
const invalid = []
for (const file of files) {
  const source = path.join(root, file)
  if (blocked.test(file) || !lstatSync(source).isFile()) { invalid.push(file); continue }
  const bytes = readFileSync(source)
  if (allowedImages.has(file)) {
    if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) invalid.push(file)
  } else if (file.endsWith(".png") || bytes.includes(0) || privateText.test(bytes.toString("utf8"))) {
    invalid.push(file)
  }
  archive["flaretask/" + file] = bytes
}
if (invalid.length) throw new Error("Review private files or deployment identifiers before release: " + invalid.join(", "))
for (const file of ["README.md", "LICENSE", "SECURITY.md", "package-lock.json", "apps/control-plane/wrangler.jsonc"]) {
  if (!files.includes(file)) throw new Error("Missing " + file)
}
const pkg = JSON.parse(archive["flaretask/package.json"])
if (pkg.license !== "MIT" || !pkg.private) throw new Error("Check license and workspace publication boundary.")
console.log("Scanned " + files.length + " public candidate files. No known private patterns.")
if (process.argv.includes("--pack")) {
  const dest = path.join(root, "dist/FlareTask-source-" + pkg.version + ".zip")
  mkdirSync(path.dirname(dest), { recursive: true })
  writeFileSync(dest, zipSync(archive, { level: 9, mtime: new Date(2000, 0, 1) }))
  console.log("Created " + dest)
}
