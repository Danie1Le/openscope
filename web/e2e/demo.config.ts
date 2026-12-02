import { defineConfig } from "@playwright/test";
import base, { PREVIEW_SERVER } from "./playwright.config";

/** The demo page's smoke test (#103): the demo build, served by `vite preview`, with no engine. */
export default defineConfig({
  ...base,
  testMatch: "demo.spec.ts",
  testIgnore: [],
  projects: [
    { name: "phone", use: { viewport: { width: 375, height: 812 } } },
    { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
  ],
  webServer: { ...PREVIEW_SERVER, env: { VITE_DEMO: "1" } },
});
