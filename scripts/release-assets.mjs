// Assemble the four reviewed downloads for a GitHub preview. Never publish to npm.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { unzipSync, zipSync } from "fflate"
import { root } from "./clean-room.mjs"
import { checkWorkspaces, verifyBundle } from "./npm-release.mjs"

const { version } = checkWorkspaces()
const dist = path.join(root, "dist")
const dir = path.join(dist, "npm", version)
const read = file => readFileSync(path.join(dist, file))
const entry = (archive, key) => {
  const files = unzipSync(archive, { filter: file => file.name === key })
  assert.ok(files[key], "Archive is missing " + key)
  return Buffer.from(files[key])
}

const { packages } = verifyBundle(dir, version)
const bundle = Object.fromEntries(["release.json", ...packages.map(row => row.filename)]
  .map(file => [file, readFileSync(path.join(dir, file))]))
const source = "FlareTask-source-" + version + ".zip"
const website = "FlareTask-website.zip"
const starter = "flaretask-starter.zip"
const candidates = "FlareTask-packages-" + version + ".zip"
const sourceZip = read(source)
assert.ok(entry(sourceZip, "flaretask/package.json").equals(readFileSync(path.join(root, "package.json"))),
  "Rebuild the source archive before assembling a preview")
const websiteZip = read(website)
const starterZip = readFileSync(path.join(root, "apps/website/dist", starter))
assert.ok(entry(websiteZip, "dist/" + starter).equals(starterZip) &&
  starterZip.equals(readFileSync(path.join(root, "packages/create-flaretask/dist/starter.zip"))),
  "Rebuild the starter, generator and website together")

writeFileSync(path.join(dist, starter), starterZip)
writeFileSync(path.join(dist, candidates), zipSync(bundle, { level: 0, mtime: new Date(2000, 0, 1) }))
const sums = [starter, source, candidates, website].map(file =>
  createHash("sha256").update(read(file)).digest("hex") + "  " + file + "\n").join("")
writeFileSync(path.join(dist, "SHA256SUMS.txt"), sums)
console.log(sums)
