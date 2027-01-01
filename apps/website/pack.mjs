import fs from "node:fs"
import path from "node:path"
import { strToU8, zipSync } from "fflate"

// The bundle script runs the build allowlist and publication checks first.
const { name, compatibility_date, workers_dev, assets } = JSON.parse(
  fs.readFileSync("wrangler.jsonc", "utf8"),
)
const config = { name, compatibility_date, workers_dev, assets }
const files = {
  "wrangler.jsonc": strToU8(JSON.stringify(config, null, 2) + "\n"),
  "README.txt": strToU8(
    [
      "FlareTask website",
      "",
      "Extract the entire archive. Use Node.js 22.19.0 or later. We recommend Node.js 24.",
      "Check the Worker name in wrangler.jsonc before deploying.",
      "",
      "1. Verify the bundle with npx wrangler@4 deploy --dry-run",
      "2. Check the target account with npx wrangler@4 whoami",
      "3. Publish the website with npx wrangler@4 deploy",
      "",
      "The live task panel needs a separate /api/playground/* route. See https://github.com/flaretask/flaretask/tree/main/apps/playground",
      "Only dist/ is public. This archive does not deploy the task service or Dashboard.",
      "",
    ].join("\n"),
  ),
}
for (const file of fs.readdirSync("dist", { recursive: true })) {
  const source = path.join("dist", file)
  const stat = fs.lstatSync(source)
  if (stat.isDirectory()) continue
  if (!stat.isFile()) throw Error("Unexpected asset type in " + source)
  files[source.replaceAll("\\", "/")] = fs.readFileSync(source)
}
const archive = "../../dist/FlareTask-website.zip"
fs.mkdirSync(path.dirname(archive), { recursive: true })
fs.writeFileSync(archive, zipSync(files, { level: 9 }))
console.log("Created " + path.resolve(archive))
