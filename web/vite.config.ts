import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { PREVIEW_HOST, PREVIEW_PORT } from "./preview.ts";

export default defineConfig({
  // The demo page is served from the repository's GitHub Pages path (#103); the workflow sets
  // `VITE_BASE` for that build only, so the preview and the end-to-end tests stay at "/".
  base: process.env.VITE_BASE ?? "/",
  plugins: [react()],
  // The engine allows these origins by default (`--ws-origin`, #90): keep the dev server on them.
  server: { host: "127.0.0.1", port: 5173, strictPort: true },
  preview: { host: PREVIEW_HOST, port: PREVIEW_PORT, strictPort: true },
  test: {
    include: ["src/**/*.test.ts", "e2e/**/*.test.ts"],
    coverage: {
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/test/**"],
      reporter: ["text", "json-summary"],
    },
  },
});
