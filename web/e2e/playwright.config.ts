import { defineConfig, devices } from "@playwright/test";

/** The end-to-end test: the built page, served by `vite preview`, against the real engine. */
export default defineConfig({
  testDir: ".",
  outputDir: "../test-results",
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [["list"]],
  use: { ...devices["Desktop Chrome"], baseURL: "http://127.0.0.1:4173" },
  projects: [{ name: "chromium" }],
  webServer: {
    command: "npm run build && npm run preview",
    cwd: "..",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
