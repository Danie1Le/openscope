/**
 * "Catch a glitch" on the Simulated engine in a real browser (#103). Fake timers cannot show it:
 * there the browser's 4 ms clamp on nested timers, which every Simulated-engine line pays, and
 * the frame lines running between the Single and the glitch line cost nothing. Needs no engine:
 * the page is the display's own modules, bundled here.
 */
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { build } from "vite";

/** Singles caught; each must freeze a capture holding the spike. */
const CATCHES = 20;

/** catchGlitchPage.ts bundled as one script. */
async function pageScript(): Promise<string> {
  const entry = fileURLToPath(new URL("catchGlitchPage.ts", import.meta.url));
  const built = await build({
    configFile: false,
    logLevel: "warn",
    build: { write: false, lib: { entry, formats: ["iife"], name: "catchGlitchPage" } },
  });
  const [chunk] = [built].flat().flatMap((result) => ("output" in result ? result.output : []));
  if (chunk?.type !== "chunk") throw new Error("the page did not bundle into one script");
  return chunk.code;
}

test("every Single it catches on the Simulated engine freezes a capture holding the glitch", async ({
  page,
}) => {
  await page.setContent("<!doctype html><title>Catch a glitch</title>");
  await page.addScriptTag({ content: await pageScript() });
  const found = await page.evaluate((count) => {
    if (window.catchGlitches === undefined) throw new Error("the page did not load");
    return window.catchGlitches(count);
  }, CATCHES);
  expect(found).toHaveLength(CATCHES);
  expect(found.filter((at) => at === null)).toEqual([]);
});
