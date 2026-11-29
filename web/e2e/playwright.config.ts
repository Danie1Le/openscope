import { defineConfig, devices } from "@playwright/test";
import { PREVIEW_ORIGIN } from "../preview";

/** The end-to-end test: the built page, served by `vite preview`, against the real engine. */
export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  outputDir: "../test-results",
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [["list"]],
  use: { ...devices["Desktop Chrome"], baseURL: PREVIEW_ORIGIN },
  projects: [{ name: "chromium" }],
  webServer: {
    command: "npm run build && npm run preview",
    cwd: "..",
    url: PREVIEW_ORIGIN,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
