import { defineConfig, devices } from "@playwright/test";
import { PREVIEW_ORIGIN } from "../preview";

/** Builds the page and serves it with `vite preview`. */
export const PREVIEW_SERVER = {
  command: "npm run build && npm run preview",
  cwd: "..",
  url: PREVIEW_ORIGIN,
  reuseExistingServer: false,
  timeout: 120_000,
};

/**
 * The end-to-end tests of the normal page, served by `vite preview`: live.spec.ts against the real
 * engine, the others with none.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  // The demo page's smoke test needs the demo build: demo.config.ts runs it.
  testIgnore: "demo.spec.ts",
  outputDir: "../test-results",
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [["list"]],
  use: { ...devices["Desktop Chrome"], baseURL: PREVIEW_ORIGIN },
  projects: [{ name: "chromium" }],
  webServer: PREVIEW_SERVER,
});
