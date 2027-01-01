#!/usr/bin/env node
import "./require-node.mjs"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline/promises"
import { parseArgs } from "node:util"
import { unzipSync } from "fflate"

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    yes: { type: "boolean", short: "y" }, "no-install": { type: "boolean" },
    template: { type: "string" }, help: { type: "boolean", short: "h" },
  } })
  if (values.help) return console.log("create-flaretask [directory] [--template tour|basic] [--yes] [--no-install]")
  if (positionals.length > 1) throw new Error("Provide one new directory. Use --help for options.")
  let [name] = positionals
  let template = values.template
  console.log("FlareTask  /  Start a local TypeScript project")
  if (process.stdin.isTTY && !values.yes && (!name || !template)) {
    const io = createInterface({ input: process.stdin, output: process.stdout })
    try {
      name ||= (await io.question("New project directory (my-flaretask): ")).trim()
      template ||= (await io.question("Template: tour (jobs and workflows) or basic (one task) [tour]: ")).trim()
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
  for (const [file, data] of entries) {
    let body = data
    if (template === "basic") {
      if (file === "workers/tour.ts") continue
      if (file === "package.json") {
        const pkg = JSON.parse(Buffer.from(data).toString())
        delete pkg.scripts.tour
        body = JSON.stringify(pkg, null, 2) + "\n"
      }
      if (file === "README.md") body = Buffer.from(data).toString().replace(/^\| npm run tour .*\n/gm, "")
        .replace(" and the tasks from workers/tour.ts", "").replace(/Remove workers\/tour\.ts[^.]+\./g, "")
        .replace(/npm run tour [^。]+。/g, "")
    }
    const target = path.join(dest, file)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, body, { flag: "wx" })
  }
  if (!values["no-install"]) {
    console.log("Installing dependencies in " + dest)
    const npm = process.env.npm_execpath
    const direct = npm && /npm-cli\.js$/i.test(npm)
    const child = spawn(direct ? process.execPath : "npm", [...(direct ? [npm] : []), "install", "--no-fund", "--no-audit"], {
      cwd: dest, stdio: "inherit", shell: !direct && process.platform === "win32", windowsHide: true,
    })
    const [code] = await once(child, "close")
    if (code !== 0) throw new Error("Files are ready in " + dest + ". Fix npm connectivity and run npm install there.")
  }
  console.log("\nYour first run\n  cd " + JSON.stringify(name) +
    (values["no-install"] ? "\n  npm install" : "") + "\n  npm run dev")
  console.log("Look for the Dashboard link and a mean of 2.50. Change the rows in trigger.ts to [4, 8].")
  if (template === "tour") console.log("After stopping dev, try npm run tour for parallel jobs, retries and approval.")
}
main().catch(error => { console.error("FlareTask: " + error.message); process.exitCode = 1 })
