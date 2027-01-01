import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { validatePackage } from "./npm-release.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
if (process.env.npm_command === "publish") throw new Error("Use the reviewed tarball workflow in docs/releasing.md.")
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"))
const workspace = path.relative(root, process.cwd()).split(path.sep).join("/")
validatePackage(workspace, pkg, JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version)
if (!fs.existsSync("dist") || !fs.lstatSync("dist").isDirectory()) throw new Error("Build this package first.")
const target = fs.lstatSync("dist/LICENSE", { throwIfNoEntry: false })
if (target && (!target.isFile() || target.nlink !== 1)) throw new Error("Expected a regular license file.")
fs.copyFileSync(path.join(root, "LICENSE"), "dist/LICENSE")
for (const bin of Object.values(pkg.bin ?? {})) {
  if (!/^\.\/(?:dist\/)?[\w-]+\.m?js$/.test(bin) || !fs.lstatSync(bin).isFile()) throw new Error("Invalid package executable.")
  fs.chmodSync(bin, 0o755)
}
