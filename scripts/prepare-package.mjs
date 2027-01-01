import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"))
if (pkg.private || pkg.license !== "MIT" || !fs.existsSync("dist")) throw new Error("Build this package first.")
fs.copyFileSync(path.join(root, "LICENSE"), "dist/LICENSE")
for (const bin of Object.values(pkg.bin ?? {})) fs.chmodSync(bin, 0o755)
