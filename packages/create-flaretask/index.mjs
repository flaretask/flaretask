#!/usr/bin/env node
import "./require-node.mjs"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline/promises"
import { parseArgs } from "node:util"
import { unzipSync } from "fflate"

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    yes: { type: "boolean", short: "y" }, "no-install": { type: "boolean" },
    "use-npm": { type: "boolean" }, vendored: { type: "boolean" },
    template: { type: "string" }, help: { type: "boolean", short: "h" },
  } })
  if (values.help) return console.log("create-flaretask [directory] [--template tour|basic] [--vendored] [--yes] [--no-install]")
  if (values.vendored && values["use-npm"]) throw new Error("Choose either --vendored or --use-npm, not both.")
  const useNpm = !values.vendored
  if (positionals.length > 1) throw new Error("Provide one new directory. Use --help for options.")
  let [name] = positionals
  let template = values.template
  console.log("FlareTask  /  Start a local TypeScript project")
  if (process.stdin.isTTY && !values.yes && !name) {
    const io = createInterface({ input: process.stdin, output: process.stdout })
    try {
      name ||= (await io.question("New project directory (my-flaretask): ")).trim()
    } finally { io.close() }
  }
  name ||= "my-flaretask"
  template ||= "tour"
  if (!["tour", "basic"].includes(template)) throw new Error("Choose --template tour or --template basic.")
  const dest = path.resolve(name)
  const files = unzipSync(await readFile(new URL("./dist/starter.zip", import.meta.url)))
  const entries = Object.entries(files).map(([file, bytes]) => {
    const [root, ...parts] = file.split("/")
    if (root !== "flaretask-starter" || !parts.length || parts.some(p =>
      !/^[a-zA-Z0-9._-]+$/.test(p) || p === "." || p === "..")) throw new Error("Invalid file in starter archive.")
    return [parts.join("/"), bytes]
  })
  // A fresh directory plus exclusive writes prevent overwrites, including existing symlinks.
  await mkdir(path.dirname(dest), { recursive: true })
  try { await mkdir(dest) }
  catch (error) {
    if (error.code === "EEXIST") throw new Error(dest + " already exists. Choose a new folder. No files were changed.")
    throw error
  }
  const pkgMeta = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"))
  const flaretaskRange = "^" + pkgMeta.version
  const sanitizedPkgName = path.basename(dest)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-_.]+|[-_.]+$/g, "") || "flaretask-starter"
  for (const [file, data] of entries) {
    if (useNpm && (file.startsWith("packages/") || file === "ZOD-LICENSE")) continue
    let body = data
    if (template === "basic" && file === "workers/tour.ts") continue
    if (file === "package.json") {
      const pkg = JSON.parse(Buffer.from(data).toString())
      pkg.name = sanitizedPkgName
      if (template === "basic") delete pkg.scripts.tour
      if (useNpm) {
        delete pkg.workspaces
        pkg.dependencies["@flaretask/sdk"] = flaretaskRange
        pkg.devDependencies["@flaretask/cli"] = flaretaskRange
        pkg.devDependencies["@flaretask/local"] = flaretaskRange
        delete pkg.devDependencies.miniflare
        pkg.scripts.dev = "flaretask dev"
        pkg.scripts.demo = "flaretask dev --once"
        if (pkg.scripts.tour) pkg.scripts.tour = "flaretask-local tour"
        pkg.scripts.reset = "flaretask-local reset"
      }
      body = JSON.stringify(pkg, null, 2) + "\n"
    } else if (useNpm && file === "trigger.ts") {
      body = [
        'import { runExample } from "@flaretask/cli/example"',
        'import type { summary } from "./workers/report"',
        "",
        "// Try [4, 8] and save. The average will change from 2.50 to 6.00.",
        "const input = { rows: [2, 3] }",
        "",
        'await runExample(client => client.trigger<typeof summary>("report.summary", input))',
        "",
      ].join("\n")
    } else if (template === "basic" && file === "README.md") {
      body = Buffer.from(data).toString().replace(/^\| npm run tour .*\n/gm, "")
        .replace(" and the tasks from workers/tour.ts", "").replace(/Remove workers\/tour\.ts[^.]+\./g, "")
        .replace(/npm run tour [^。]+。/g, "")
    }
    const target = path.join(dest, file)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, body, { flag: "wx" })
  }
  if (!values["no-install"]) {
    console.log("Installing dependencies in " + dest + " (first run downloads the local Cloudflare runtime and may take up to a minute)...")
    const npm = process.env.npm_execpath || (process.platform === "win32"
      ? path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js") : undefined)
    const direct = npm && /npm-cli\.js$/i.test(npm) && existsSync(npm)
    const child = spawn(direct ? process.execPath : "npm", [...(direct ? [npm] : []), "install", "--no-fund", "--no-audit"], {
      cwd: dest, stdio: "inherit", shell: !direct && process.platform === "win32", windowsHide: true,
    })
    const [code] = await once(child, "close")
    if (code !== 0) throw new Error("Files are ready in " + dest + ". Fix npm connectivity and run npm install there.")
  }
  console.log("\nYour first run\n  cd " + (process.platform === "win32" ? '"' + name + '"' : JSON.stringify(name)) +
    (values["no-install"] ? "\n  npm install" : "") + "\n  npm run dev")
  console.log("Look for the Dashboard link and a mean of 2.50. Change the rows in trigger.ts to [4, 8].")
  console.log("Ready for Cloudflare? Stop dev with Ctrl+C. Run npm run deploy -- --dry-run for a free local preview.")
}
main().catch(error => { console.error("FlareTask: " + error.message); process.exitCode = 1 })
