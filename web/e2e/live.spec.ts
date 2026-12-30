/**
 * The live display against the real engine (#91): it connects over WebSocket, draws frames of
 * every channel, and reports the frame rate and end-to-end delay it measured, which this test
 * writes to a JSON file for the CI job summary and docs/benchmarks.md. Then "Catch a glitch",
 * pressed on an engine just reset, with CH2 off and with it on, must freeze a capture that holds its
 * spike (#103, #130, #153). Last, a hidden page must stop asking for waveforms and stay connected
 * (#131).
 */
import { writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { PREVIEW_ORIGIN } from "../preview";
import type { DisplayMetrics } from "../src/display/liveDisplay";
import { glitchAt } from "../src/test/glitch";
import { type Engine, query, startEngine, STOP_PATIENCE_MS } from "./engine";
import {
  allChannelsOn,
  CHANNEL_SWITCHES,
  frozenGlitchAt,
  GLITCH_QUERY,
  glitchSamples,
  keepMeasuring,
  periodCounts,
  replyOrError,
  SETTINGS_QUERY,
} from "./results";
import { setHidden } from "./visibility";

/**
 * The measurement period, once the display has reconnected with every channel on: at least
 * `minMs`, and longer, up to `capMs`, until it holds every delay the page keeps (keepMeasuring).
 */
const PERIOD = { minMs: 30_000, capMs: 120_000 };
/** How often the test looks again once the minimum has passed. */
const POLL_MS = 1_000;
/** The most the wall clock may move against the monotonic clock in the period, in ms. */
const MAX_CLOCK_STEP_MS = 5;
/** How long the glitch's capture must stay the latest: ten 10 ms captures, were it Running. */
const FROZEN_FOR_MS = 100;

/** The presses of "Catch a glitch" that start with CH2 off, and as many again with it on. */
const PRESSES = 5;
/**
 * How many of those PRESSES may show no spike: a busy runner can delay the glitch past the capture.
 * Before #153 about 1 press in 16 with CH2 off showed it, so 4 of 5 would not pass by luck.
 */
const MAX_MISSES = 1;
/** How long one press waits for its spike, and how often it looks; the capture is final once it ends. */
const PRESS_WAIT_MS = 1_500;
const PRESS_POLL_MS = 250;

/** How long the hidden page is watched: visible, it would ask for a frame every few ms. */
const HIDDEN_FOR_MS = 500;

test.setTimeout(PERIOD.capMs + POLL_MS + 90_000);

let engine: Engine | undefined;

test.beforeAll(async () => {
  const path = process.env.OPENSCOPE_ENGINE_PATH;
  if (path === undefined) throw new Error("set OPENSCOPE_ENGINE_PATH to the engine binary");
  engine = await startEngine(path, [
    "--port",
    "0",
    "--ws-port",
    "0",
    "--ws-origin",
    PREVIEW_ORIGIN,
  ]);
});

test.afterAll(async () => {
  // Hooks do not take the file's timeout: leave room for SIGTERM, then SIGKILL.
  test.setTimeout(STOP_PATIENCE_MS + 5_000);
  if (engine === undefined) return; // beforeAll failed, and reported why.
  // A crash shows as its signal, such as { code: null, signal: "SIGSEGV" }.
  expect(await engine.stop()).toEqual({ code: 0, signal: null });
});

function metrics(page: Page): Promise<DisplayMetrics> {
  return page.evaluate(() => {
    const read = window.__openscopeMetrics;
    if (read === undefined) throw new Error("the page exposes no metrics");
    return read;
  });
}

/**
 * Resets the engine, puts CH2 on or off, and presses "Catch a glitch" once the page shows that.
 * Returns where the frozen capture holds the whole spike, or null when it shows none in time.
 */
async function catchAfterReset(page: Page, tcpPort: number, ch2On: boolean) {
  const glitch = async () => glitchAt(glitchSamples(await query(tcpPort, GLITCH_QUERY)));
  const ch2 = page.getByLabel("CH2", { exact: true });
  const state = ch2On ? "ON" : "OFF";
  expect(await query(tcpPort, `*RST;:CHAN2:DISP ${state};DISP?`)).toBe(ch2On ? "1" : "0");
  // After the reset a frame line finds no capture yet, and the page waits 100 ms before the next.
  // The press relies on landing inside that wait, with no line on the wire: that failed in #153.
  // With CH2 off, the page shows it from that frame line on. With CH2 on it may show it already,
  // so nothing here waits for the reset to be seen, and nothing checks that the press was in time.
  await expect(ch2).toBeChecked({ checked: ch2On });
  await page.getByRole("button", { name: "Catch a glitch" }).click();
  const pressed = performance.now();
  let caughtAt = await glitch();
  while (caughtAt === null && performance.now() - pressed < PRESS_WAIT_MS) {
    await page.waitForTimeout(PRESS_POLL_MS);
    caughtAt = await glitch();
  }
  await expect(ch2).toBeChecked();
  if (caughtAt !== null) {
    await page.waitForTimeout(FROZEN_FOR_MS);
    frozenGlitchAt(caughtAt, await glitch());
  }
  return caughtAt;
}

test("draws live frames of every channel and measures frame rate and delay", async ({
  page,
  browser,
}) => {
  if (engine === undefined) throw new Error("the engine did not start");
  const { tcpPort, wsPort, events } = engine;
  const connection = page.getByTestId("connection");
  await page.goto(`/?engine=ws://127.0.0.1:${String(wsPort)}`);
  await expect(connection).toHaveText("connected", { timeout: 15_000 });
  await expect.poll(async () => (await metrics(page)).frames).toBeGreaterThan(0);

  // Every channel on, through the page's own switches.
  for (const name of CHANNEL_SWITCHES) {
    const toggle = page.getByLabel(name, { exact: true });
    await toggle.click();
    await expect(toggle).toBeChecked();
  }
  // Reconnect, so the page's statistics start afresh with a capture that holds every channel.
  await page.getByRole("button", { name: "Reconnect" }).click();
  await expect(connection).toHaveText("connected", { timeout: 15_000 });
  await expect.poll(async () => (await metrics(page)).frames).toBeGreaterThan(0);

  const start = await metrics(page);
  const started = { monotonic: performance.now(), wall: Date.now() };
  const elapsedMs = () => performance.now() - started.monotonic;
  await page.waitForTimeout(PERIOD.minMs);
  let end = await metrics(page);
  while (keepMeasuring(periodCounts(start, end).delayFramesBeforePeriod, elapsedMs(), PERIOD)) {
    await page.waitForTimeout(POLL_MS);
    end = await metrics(page);
  }
  const measuredSeconds = elapsedMs() / 1000;
  const clockStepMs = Date.now() - started.wall - measuredSeconds * 1000;
  const settings = await replyOrError(query(tcpPort, SETTINGS_QUERY));
  const counts = periodCounts(start, end);

  // Written before the checks, so a failed run, even one whose engine died, shows what it measured.
  const results = {
    chromium: browser.version(),
    viewport: page.viewportSize(),
    measuredSeconds,
    clockStepMs,
    acquisitionQuery: SETTINGS_QUERY,
    acquisitionReply: settings,
    frames: counts.frames,
    averageFramesPerSecond: counts.frames / measuredSeconds,
    finalFramesPerSecond: end.framesPerSecond,
    delayFrames: counts.delayFrames,
    // Above 0 only when the period reached its cap first: the percentiles then include
    // that many frames drawn before the period began.
    delayFramesBeforePeriod: counts.delayFramesBeforePeriod,
    delayMs: end.delayMs,
    errorFrames: counts.errorFrames,
    clockOffsetMs: end.clockOffsetMs,
    roundTripMs: end.roundTripMs,
    engineLive: events.filter((event) => event.event === "live").at(-1) ?? null,
  };
  const writeResults = (extra: object) => {
    writeFileSync(
      process.env.E2E_RESULTS_PATH ?? "e2e-results.json",
      JSON.stringify({ ...results, ...extra }, null, 2) + "\n",
    );
  };
  writeResults({});

  // The engine stamps with the wall clock and the page counts on from it with its monotonic clock,
  // aligned once at connect; a wall-clock step or slew in the period (NTP, a VM resync) would land
  // whole in every delay. The engine shares this host's wall clock, so check it here.
  expect(
    Math.abs(clockStepMs),
    "the wall clock moved against the monotonic clock: delays not valid",
  ).toBeLessThan(MAX_CLOCK_STEP_MS);
  expect(allChannelsOn(settings), `every channel on, read back from the engine: ${settings}`).toBe(
    true,
  );

  // Sanity bounds only: these are measurements, not performance targets.
  expect(counts.frames).toBeGreaterThan(0);
  expect(end.framesPerSecond).toBeGreaterThan(0);
  expect(end.delayMs).not.toBeNull();
  for (const value of Object.values(end.delayMs ?? {})) {
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
  expect(Number.isFinite(end.clockOffsetMs)).toBe(true);

  // Catch a glitch (#103, ADR 0005), after the measurements so it changes none of them. Every press
  // starts from a reset, so none can pass on the CH2 state that the one before it left.
  // For each press, the sample of the capture where the spike starts, or null when it shows none.
  const spikes: Record<"ch2Off" | "ch2On", (number | null)[]> = { ch2Off: [], ch2On: [] };
  for (let press = 0; press < PRESSES; press += 1) {
    spikes.ch2Off.push(await catchAfterReset(page, tcpPort, false));
    spikes.ch2On.push(await catchAfterReset(page, tcpPort, true));
  }
  writeResults({ glitchSpikes: spikes });
  const enough = PRESSES - MAX_MISSES;
  const caught = (of: (number | null)[]) => of.filter((at) => at !== null).length;
  expect(caught(spikes.ch2Off), "spikes caught with CH2 off").toBeGreaterThanOrEqual(enough);
  expect(caught(spikes.ch2On), "spikes caught with CH2 on").toBeGreaterThanOrEqual(enough);
});

test("asks for no waveform while the page is hidden, stays connected, and is live again after", async ({
  page,
}) => {
  if (engine === undefined) throw new Error("the engine did not start");
  let asked = 0;
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      if (payload.includes("WAV:FORM REAL")) asked += 1;
    });
  });
  await page.goto(`/?engine=ws://127.0.0.1:${String(engine.wsPort)}`);
  await expect.poll(() => asked).toBeGreaterThan(10);

  await setHidden(page, true);
  await page.waitForTimeout(HIDDEN_FOR_MS); // Lines sent just before it was hidden are reported.
  const before = asked;
  await page.waitForTimeout(HIDDEN_FOR_MS);
  expect(asked).toBe(before);
  await expect(page.getByTestId("connection")).toHaveText("connected");

  const { frames } = await metrics(page);
  await setHidden(page, false);
  await expect.poll(async () => (await metrics(page)).frames).toBeGreaterThan(frames);
  await expect(page.getByTestId("connection")).toHaveText("connected");
});
