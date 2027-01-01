import { defineConfig } from "@flaretask/sdk";

export default defineConfig({
  project: "proj_cloud_demo",
  dirs: ["./src"],
  build: { external: ["zod"] },
});
