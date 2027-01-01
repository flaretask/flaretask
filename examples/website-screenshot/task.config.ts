import { defineConfig } from "@flaretask/sdk";

export default defineConfig({
  dirs: ["./workers"],
  build: { external: ["playwright-core"] },
});
