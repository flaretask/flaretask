import { existsSync } from "node:fs";
import { schemaTask } from "@flaretask/sdk";
import { chromium } from "playwright-core";
import { z } from "zod";
import { renderPage } from "./template.js";

const viewport = { width: 1280, height: 800 };
const name = "trail-guide.png";

function browserPath() {
  const executable = [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    chromium.executablePath(),
  ].find(path => existsSync(path));
  if (!executable) throw new Error("Install Chromium on the trusted screenshot runner. See the example README.");
  return executable;
}

export const screenshot = schemaTask({
  id: "website.screenshot",
  pool: "self-hosted:screenshots",
  runtime: "node22-browser",
  timeoutSec: 45,
  retry: { maxAttempts: 1 },
  schema: z.object({
    title: z.string().trim().min(1).max(40).default("The quiet side of the trail."),
    theme: z.enum(["forest", "dusk"]).default("forest"),
  }).strict(),
  async run({ title, theme }, ctx) {
    ctx.signal.throwIfAborted();
    const browser = await chromium.launch({
      executablePath: browserPath(),
      chromiumSandbox: true,
      headless: true,
      timeout: 15_000,
      args: ["--disable-background-networking", "--disable-sync", "--no-first-run"],
    });
    const close = () => browser.close().catch(() => {});
    ctx.signal.addEventListener("abort", close, { once: true });
    try {
      ctx.signal.throwIfAborted();
      const context = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        acceptDownloads: false,
        javaScriptEnabled: false,
        offline: true,
        serviceWorkers: "block",
      });
      await context.route("**/*", route => route.abort("blockedbyclient"));
      const page = await context.newPage();
      await page.setContent(renderPage(title, theme), { waitUntil: "load", timeout: 8_000 });
      const png = await page.screenshot({ type: "png", timeout: 8_000 });
      ctx.signal.throwIfAborted();
      const artifact = await ctx.artifacts.upload(name, png, { contentType: "image/png" });
      ctx.logger.info("Screenshot uploaded", { name, theme, sizeBytes: artifact.sizeBytes });
      return { name, ...viewport, sizeBytes: artifact.sizeBytes, sha256: artifact.sha256 };
    } finally {
      ctx.signal.removeEventListener("abort", close);
      await close();
    }
  },
});
