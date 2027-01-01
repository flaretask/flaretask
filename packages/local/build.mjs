import { build } from "esbuild"
import { fileURLToPath } from "node:url"
import { copyFile, mkdir, readdir } from "node:fs/promises"
import path from "node:path"

const root = fileURLToPath(new URL("../../", import.meta.url))
const dist = path.join(root, "packages/local/dist")
await mkdir(dist, { recursive: true })
const compile = (entry, output, options = {}) => build({
  absWorkingDir: root, entryPoints: [entry], outfile: path.join(dist, output),
  format: "esm", bundle: true, target: "node22", platform: "node",
  legalComments: "inline", ...options,
})
await Promise.all([
  compile("apps/control-plane/src/index.ts", "worker.mjs", {
    target: "es2022", platform: "neutral", mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser"],
  }),
  compile("apps/runtime-supervisor/src/index.ts", "supervisor.mjs", {
    banner: { js: 'import {createRequire} from "node:module"; const require = createRequire(import.meta.url)' },
  }),
  compile("packages/local/src/index.mjs", "index.mjs", {
    external: ["miniflare", "./supervisor.mjs"],
  }),
])
await copyFile(path.join(root, "node_modules/zod/LICENSE"), path.join(dist, "ZOD-LICENSE"))
const migrations = path.join(root, "apps/control-plane/migrations")
for (const file of await readdir(migrations)) {
  if (/^\d+_.*\.sql$/.test(file)) await copyFile(path.join(migrations, file), path.join(dist, file))
}
