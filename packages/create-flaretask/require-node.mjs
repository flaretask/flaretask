// Import first in each executable. The local bundle also inlines this check.
import zlib from "node:zlib"

const [major, minor] = process.versions.node.split(".").map(Number)
const tooOld = major < 22 || (major === 22 && minor < 19)
// Early Node 23 and some custom builds lack the Zstandard API Miniflare needs.
if (tooOld || typeof zlib.createZstdDecompress !== "function") {
  const reason = tooOld ? "is too old" : "lacks Zstandard support"
  console.error(
    `FlareTask requires Node.js 22.19.0 or newer. Your Node.js v${process.versions.node} ${reason}.\n` +
    "Install Node.js 24 from https://nodejs.org/ or switch with nvm:\n" +
    "  nvm install 24\n  nvm use 24\n" +
    "Check node -v in this terminal, then retry the same command."
  )
  process.exit(1)
}
