/**
 * The live display against the real engine (#91): it connects over WebSocket, draws frames of
 * all four channels, and reports the frame rate and end-to-end delay it measured, which this test
 * writes to a JSON file for the CI job summary and docs/benchmarks.md.
 */
import { writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import type { DisplayMetrics } from "../src/display/liveDisplay";
import { type Engine, query, startEngine } from "./engine";

/** The origin `npm run preview` serves (vite.config.ts), which the engine must allow. */
const PAGE_ORIGIN = "http://127.0.0.1:4173";
/** How long the measurement runs, once the display has reconnected with every channel on. */
const WINDOW_MS = 30_000;
/** The most the wall clock may move against the monotonic clock in the window, in ms. */
const MAX_CLOCK_STEP_MS = 5;
/** The engine's `*RST` acquisition settings, which the test keeps and reads back to record. */
const SETTINGS_QUERY = "ACQ:SRAT?;POIN?;:CHAN1:DISP?;:CHAN2:DISP?;:CHAN3:DISP?;:CHAN4:DISP?";

test.setTimeout(WINDOW_MS + 90_000);

let engine: Engine;

test.beforeAll(async () => {
  const path = process.env.OPENSCOPE_ENGINE_PATH;
  if (path === undefined) throw new Error("set OPENSCOPE_ENGINE_PATH to the engine binary");
  engine = await startEngine(path, ["--port", "0", "--ws-port", "0", "--ws-origin", PAGE_ORIGIN]);
});

test.afterAll(async () => {
  expect(await engine.stop()).toBe(0);
});

function metrics(page: Page): Promise<DisplayMetrics> {
  return page.evaluate(() => {
    const read = window.__openscopeMetrics;
    if (read === undefined) throw new Error("the page exposes no metrics");
    return read;
  });
}

test("draws live frames of four channels and measures frame rate and delay", async ({
  page,
  browser,
}) => {
  const connection = page.getByTestId("connection");
  await page.goto(`/?engine=ws://127.0.0.1:${String(engine.wsPort)}`);
  await expect(connection).toHaveText("connected", { timeout: 15_000 });
  await expect.poll(async () => (await metrics(page)).frames).toBeGreaterThan(0);

  // Every channel on, through the page's own switches (CH1 is on at *RST).
  for (const name of ["CH2", "CH3", "CH4"]) {
    const toggle = page.getByLabel(name, { exact: true });
    await toggle.click();
    await expect(toggle).toBeChecked();
  }
  // Reconnect so the statistics cover the window alone, with a capture that holds every channel.
  await page.getByRole("button", { name: "Reconnect" }).click();
  await expect(connection).toHaveText("connected", { timeout: 15_000 });
  await expect.poll(async () => (await metrics(page)).frames).toBeGreaterThan(0);

  const start = await metrics(page);
  const started = { monotonic: performance.now(), wall: Date.now() };
  await page.waitForTimeout(WINDOW_MS);
  const end = await metrics(page);
  const windowSeconds = (performance.now() - started.monotonic) / 1000;
  const clockStepMs = Date.now() - started.wall - windowSeconds * 1000;
  const settings = await query(engine.tcpPort, SETTINGS_QUERY);
  const frames = end.frames - start.frames;

  // Written before the checks, so a failed run still shows what it measured.
  const results = {
    chromium: browser.version(),
    viewport: page.viewportSize(),
    windowSeconds,
    clockStepMs,
    acquisitionQuery: SETTINGS_QUERY,
    acquisitionReply: settings,
    frames,
    averageFramesPerSecond: frames / windowSeconds,
    finalFramesPerSecond: end.framesPerSecond,
    // The page keeps the delays of the newest 1000 frames since it connected.
    delayFrames: Math.min(end.frames, 1000),
    delayMs: end.delayMs,
    errorFrames: end.errorFrames,
    clockOffsetMs: end.clockOffsetMs,
    roundTripMs: end.roundTripMs,
    engineLive: engine.events.filter((event) => event.event === "live").at(-1) ?? null,
  };
  writeFileSync(
    process.env.E2E_RESULTS_PATH ?? "e2e-results.json",
    JSON.stringify(results, null, 2) + "\n",
  );

  // The engine stamps with the wall clock and the page counts on from it with its monotonic clock,
  // aligned once at connect; a wall-clock step or slew during the window (NTP, a VM resync) would
  // land whole in every delay. The engine shares this host's wall clock, so check it here.
  expect(
    Math.abs(clockStepMs),
    "the wall clock moved against the monotonic clock: delays not valid",
  ).toBeLessThan(MAX_CLOCK_STEP_MS);

  // Sanity bounds only: these are measurements, not performance targets.
  expect(frames).toBeGreaterThan(0);
  expect(end.framesPerSecond).toBeGreaterThan(0);
  expect(end.delayMs).not.toBeNull();
  for (const value of Object.values(end.delayMs ?? {})) {
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
  expect(Number.isFinite(end.clockOffsetMs)).toBe(true);
  expect(settings).toMatch(/;1;1;1;1$/); // All four channels were on.
});
