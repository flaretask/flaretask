import fs from "node:fs"
import path from "node:path"
import assert from "node:assert/strict"
import { unzipSync, strFromU8 } from "fflate"
import ts from "typescript"
import { slugs } from "./theme.mjs"

const files = fs
  .readdirSync("dist", { recursive: true })
  .map((p) => p.replaceAll("\\", "/"))
  .filter((f) => fs.statSync(path.join("dist", f)).isFile())
const pages = files.filter((f) => f.endsWith(".html"))
assert.equal(pages.length, (slugs.length + 4) * 2 + 2)
const read = (f) => fs.readFileSync("dist/" + f, "utf8")
const create = "npm create flaretask@latest my-jobs"
const quickstart = [create, "cd my-jobs", "npm run dev"].join("\n")
const onboarding = ["overview", "quickstart", "deploy", "customize", "connect"]
assert.deepEqual(slugs.slice(0, onboarding.length), onboarding)
assert.ok(slugs.indexOf("concepts") > slugs.indexOf("http"))
assert.ok(read("llms.txt").includes(create))
for (const lang of ["", "zh/"]) {
  const home = read(lang ? "zh.html" : "index.html")
  for (const slug of ["flaretask", "flaretask/releases", "flaretask/discussions", "examples"]) {
    assert.ok(home.includes('href="https://github.com/flaretask/' + slug + '"'), "Missing GitHub link: " + slug)
  }
  assert.ok(home.includes('href="#playground"'))
  assert.ok(home.includes('id="limits"'))
  assert.ok(home.includes('class="plain-steps managed-steps"'))
  assert.ok(home.includes("<code>" + create + "</code>"))
  assert.ok(home.includes('href="https://www.npmjs.com/package/create-flaretask"'))
  assert.ok(home.includes('href="mailto:hi@flaretask.dev"'))
  assert.ok(home.includes('href="/flaretask-starter.zip" download'))
  const onePage = read(lang + "guide.html")
  assert.ok(onePage.includes('id="g-local"') && onePage.includes('id="g-limits"'))
  assert.ok(onePage.includes("data-code-tabs"))
  const examples = read(lang + "examples.html")
  assert.ok(examples.includes('href="https://github.com/flaretask/examples"'))
  for (const html of [home, examples]) {
    const section = html.match(/<section id="playground"[\s\S]*?<\/section>/)?.[0]
    assert.ok(section, "Missing live playground")
    assert.deepEqual([...section.matchAll(/ data-task="([^"]+)"/g)].map(m => m[1]),
      ["report.summary", "daily.digest", "catalog.sync"])
    assert.match(section, /id="task-rows"/)
    assert.match(section, /name="delay" value="5" checked/)
    assert.match(section, /data-status="ready"/)
    assert.doesNotMatch(section, /simulation|simulate|模拟运行|run_s\d+_[a-z0-9]+/i)
  }
}
const client = read("site.js")
assert.ok(client.includes("/api/playground/runs"))
assert.doesNotMatch(client, /\b(?:localStorage|sessionStorage|TASK_PLATFORM_API_KEY|CLOUDFLARE_API_TOKEN)\b|run_s\d+_[a-z0-9]{12,}/)
const headers = read("_headers")
assert.match(headers, /^\/\*\r?\n  Cache-Control: [^\n]*\bno-transform\b/m)
for (const ext of ["css", "js", "json", "md"]) {
  assert.ok(headers.includes("/*." + ext + "\n  ! Cache-Control\n  Cache-Control: public, max-age=0, must-revalidate\n"))
}
// Reject sandbox identifiers, account IDs, literal credentials and workstation paths.
const privateData =
  /(?:tp|ft)[-_](?:cloud[-_]test|local[-_]dev|test[-_]\d+)|(?:[a-z0-9-]+\.){2}workers\.dev|\b[a-f0-9]{32}\b|\b[A-Z]:[\\/](?:Devs|Users|Projects)|\/(?:Users|home)\/[a-z0-9_.-]+\/|\b(?:cloud|dev)[-_]agent[-_]tok|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:CLOUDFLARE_API_TOKEN|TASK_PLATFORM_API_KEY)\s*=\s*["'][a-z0-9_-]{12,}/i
let links = 0
function checkLink(from, url) {
  if (url.startsWith("https://") || url === "mailto:hi@flaretask.dev") return
  const u = new URL(url, "https://test.invalid/" + from)
  assert.equal(u.origin, "https://test.invalid")
  const p = decodeURIComponent(u.pathname.slice(1)) || "index"
  const file = files.includes(p) ? p : p + ".html"
  assert.ok(files.includes(file), from + " → " + url + " missing")
  if (u.hash)
    assert.ok(
      read(file).includes('id="' + decodeURIComponent(u.hash.slice(1)) + '"'),
      from + " → " + url + " fragment missing",
    )
  links++
}
for (const file of pages) {
  const html = read(file),
    zh = file.startsWith("zh/") || file === "zh.html"
  assert.ok(html.includes('<html lang="' + (zh ? "zh-CN" : "en") + '">'))
  assert.equal((html.match(/<h1[ >]/g) || []).length, 1, file)
  assert.ok(!html.includes("undefined</"), file)
  const ids = Array.from(html.matchAll(/ id="([^"]+)"/g), (m) => m[1])
  assert.equal(new Set(ids).size, ids.length, file + " duplicate ID")
  for (const m of html.matchAll(/ (?:href|src)="([^"]+)"/g)) checkLink(file, m[1])
}
for (const lang of ["en", "zh"]) {
  const docs = lang === "zh" ? "zh/docs/" : "docs/"
  const guide = read(docs + "quickstart.md")
  for (const file of ["quickstart.md", "overview.md"]) {
    const first = read(docs + file).match(/```sh\n([\s\S]+?)\n```/)
    assert.equal(first?.[1], quickstart, docs + file + " must lead with the npm quickstart")
  }
  assert.ok(read(docs + "cli.md").includes("npm install --save-dev @flaretask/cli"))
  assert.ok(read(docs + "connect.md").includes("npm install @flaretask/sdk"))
  assert.ok(read(docs + "overview.md").includes("./trigger-dev.md"))
  for (const term of ["npm run demo", "npm run tour", "npm run deploy -- --dry-run"])
    assert.ok(read(docs + "cli.md").includes(term), docs + "cli missing " + term)
  assert.match(guide, /npm install\s+npm run dev/)
  for (const term of ["2.50", "Ctrl+C", "/flaretask-starter.zip", "./deploy.md"])
    assert.ok(guide.includes(term), docs + "quickstart missing " + term)
  const deploy = read(docs + "deploy.md")
  const commands = [...deploy.matchAll(/```sh\n([\s\S]*?)\n```/g)].map(m => m[1])
  assert.deepEqual(commands, ["npm run deploy", "npm run trigger", "npm run dashboard"])
  for (const term of ["Workers", "21 × 2 = 42", "Your tasks are live", "2.50", "./deployment.md"])
    assert.ok(deploy.includes(term), docs + "deploy missing " + term)
  assert.doesNotMatch(guide + deploy, /TASK_PLATFORM_|CLOUDFLARE_API_TOKEN|git clone|scripts\/cloud\.mjs/)
  for (const slug of onboarding) {
    const markdown = read(docs + slug + ".md")
    const code = src => [...src.matchAll(/```[\s\S]*?```/g)].map(m => m[0])
    assert.deepEqual(code(markdown), code(read("docs/" + slug + ".md")), "Bilingual examples must match")
  }
  assert.match(read(docs + "trigger-dev.md"), /Trigger\.dev/)
  const data = JSON.parse(read("search-" + lang + ".json"))
  assert.ok(data.some(item => item.url.includes("/docs/quickstart") && item.text.includes(create)))
  assert.ok(data.some(item => item.url.includes("/docs/deploy#") && item.text.includes("npm run deploy")))
  assert.equal(data.filter((x) => !x.heading).length, slugs.length)
  for (const item of data) checkLink("index.html", item.url)
}
for (const f of files.filter((f) => /\.(json|xml|js|css|html|txt|md)$/.test(f)))
  assert.ok(!privateData.test(read(f)), f + " contains private data")
for (const link of read("llms.txt").matchAll(/\]\(([^)]+)\)/g))
  checkLink("llms.txt", new URL(link[1], "https://test.invalid").pathname)
const archive = unzipSync(fs.readFileSync("dist/flaretask-starter.zip"))
function starter(file) {
  const bytes = archive["flaretask-starter/" + file]
  assert.ok(bytes, "Missing starter file " + file)
  return strFromU8(bytes)
}
for (const [f, data] of Object.entries(archive)) {
  assert.ok(f.startsWith("flaretask-starter/") && !f.includes("..") && !f.includes("\\") && !f.includes("node_modules/"))
  const text = strFromU8(data)
  assert.ok(!privateData.test(text), f + " contains private data")
  if (/^flaretask-starter\/packages\/(cli|sdk|protocol)\/dist\/.*\.(js|d\.ts)$/.test(f)) {
    for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
      if (!fileName.startsWith(".")) continue
      const resolved = path.posix.join(path.posix.dirname(f), fileName)
      assert.ok(archive[resolved], f + " imports missing " + resolved)
    }
  }
}
const project = JSON.parse(starter("package.json"))
assert.equal(starter(".nvmrc").trim(), "24")
assert.equal(project.engines.node, ">=22.19.0")
assert.equal(project.devDependencies["@flaretask/local"], "file:packages/local")
for (const name of ["dev", "demo", "tour", "reset"]) {
  assert.equal(project.scripts[name], "node packages/local/dist/index.mjs " + name)
}
assert.equal(starter("ZOD-LICENSE"), fs.readFileSync("../../node_modules/zod/LICENSE", "utf8"))
assert.equal(starter("LICENSE"), fs.readFileSync("../../LICENSE", "utf8"))
assert.match(starter("workers/report.ts"), /report\.summary/)
assert.match(starter("workers/report.ts"), /return \{ count: rows\.length, mean:/)
assert.match(starter("trigger.ts"), /rows: \[2, 3\]/)
for (const name of ["deploy", "dashboard", "cloud"]) assert.equal(project.scripts[name], "flaretask " + name)
assert.equal(project.scripts.trigger, "tsx trigger.ts")
for (const name of ["cloud-deploy.mjs", "cloud-login.mjs", "cloud-provider.mjs", "cloud.mjs", "worker.mjs", "supervisor.mjs", "template.json", "tour.sha256"])
  starter("packages/cli/dist/cloud/" + name)
assert.ok(JSON.parse(starter("packages/cli/package.json")).dependencies.wrangler)
assert.match(starter("workers/tour.ts"), /tour\.review/)
assert.match(starter("packages/sdk/dist/index.js"), /workflow\.js/)
starter("packages/sdk/dist/workflow.d.ts")
for (const name of ["index", "worker", "supervisor"]) starter("packages/local/dist/" + name + ".mjs")
for (const name of fs.readdirSync("../control-plane/migrations").filter((f) => /^\d+_.*\.sql$/.test(f))) {
  const migration = fs.readFileSync("../control-plane/migrations/" + name, "utf8")
  assert.equal(starter("packages/local/dist/" + name), migration)
  assert.equal(starter("packages/cli/dist/cloud/migrations/" + name), migration)
}
assert.ok(!archive["flaretask-starter/packages/cli/dist/secrets-sync.js"])
assert.equal(JSON.parse(read("../wrangler.jsonc")).name, "flaretask-website")
console.log(
  pages.length - 2,
  "pages + 404,",
  links,
  "local links and assets,",
  Object.keys(archive).length,
  "starter entries checked",
)
