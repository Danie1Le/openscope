/**
 * Smoke test of the demo page (#103, ADR 0005): the demo build, served by `vite preview`, runs the
 * Simulated engine in the browser with no engine and no network connection. demo.config.ts runs
 * it at phone and desktop widths.
 */
import { expect, type Page, test } from "@playwright/test";
import { DEFAULT_ENGINE_URL } from "../src/scpi/socket";
import { CHANNEL_COLORS } from "../src/scope/draw";
import { CHANNELS } from "../src/scope/frame";

/** Time between two reads of the screen: several frames, as a capture takes 10 ms. */
const SETTLE_MS = 300;
/** How long a state may take to show on a slow runner. */
const SHOWS_WITHIN_MS = 15_000;
/** A link naming the engine the normal page would connect to at once. */
const ENGINE_LINK = `/?engine=${DEFAULT_ENGINE_URL}`;

/** The screen's pixels in each channel's trace colour, CH1 first. */
function tracePixels(page: Page): Promise<number[]> {
  const colors = CHANNELS.map((channel) => CHANNEL_COLORS[channel]);
  return page.getByTestId("screen").evaluate((canvas: HTMLCanvasElement, hexes) => {
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("the screen has no 2D context");
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    const counts = hexes.map(() => 0);
    for (let pixel = 0; pixel < data.length; pixel += 4) {
      const rgb = data.subarray(pixel, pixel + 3);
      const channel = hexes.indexOf(
        `#${[...rgb].map((v) => v.toString(16).padStart(2, "0")).join("")}`,
      );
      if (channel >= 0) counts[channel] = (counts[channel] ?? 0) + 1;
    }
    return counts;
  }, colors);
}

/** The screen as drawn now. */
function screen(page: Page): Promise<string> {
  return page.getByTestId("screen").evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
}

/** Whether the screen differs between two reads SETTLE_MS apart: frames are being drawn. */
async function changing(page: Page): Promise<boolean> {
  const before = await screen(page);
  await page.waitForTimeout(SETTLE_MS);
  return before !== (await screen(page));
}

/** Waits until the screen is live (every frame a new capture) or frozen, whichever `live` asks. */
function expectLive(page: Page, live: boolean, message: string): Promise<void> {
  return expect.poll(() => changing(page), { message, timeout: SHOWS_WITHIN_MS }).toBe(live);
}

test("runs the Simulated engine in the page, with no network connection", async ({
  page,
  baseURL,
}) => {
  const elsewhere: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).origin !== baseURL) elsewhere.push(request.url());
  });
  page.on("websocket", (socket) => elsewhere.push(socket.url()));
  const connection = page.getByTestId("connection");

  // A link naming an engine changes nothing: the demo page has no real WebSocket path.
  await page.goto(ENGINE_LINK);
  await expect(connection).toHaveText("connected");
  // Every channel's trace drawn: the setup turned CH2 to CH4 on.
  await expect.poll(async () => Math.min(...(await tracePixels(page)))).toBeGreaterThan(20);
  await expectLive(page, true, "Running: each frame is a new capture");

  // That the frozen capture holds the glitch is pinned by catchGlitch.spec.ts.
  await page.getByRole("button", { name: "Catch a glitch" }).click();
  await expectLive(page, false, "Catch a glitch freezes its capture");

  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expectLive(page, true, "Run goes live again");

  // Stopped, so only the setup's RUN on connecting makes it live again.
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(connection).toHaveText("disconnected");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(connection).toHaveText("connected");
  await expectLive(page, true, "live again after reconnecting");

  expect(elsewhere, "requests beyond the page's own assets").toEqual([]);
});
