import { buildStarter } from "../../apps/website/starter.mjs"
import { fileURLToPath } from "node:url"
await buildStarter(fileURLToPath(new URL("./dist/starter.zip", import.meta.url)))
