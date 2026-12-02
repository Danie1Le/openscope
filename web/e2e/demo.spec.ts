/**
 * Smoke test of the demo page (#103, ADR 0005): the demo build, served by `vite preview`, runs the
 * Simulated engine in the browser with no engine and no network connection. demo.config.ts runs
 * it at phone and desktop widths.
 */
import { expect, type Page, test } from "@playwright/test";
import { DEFAULT_ENGINE_URL } from "../src/scpi/socket";
import { CHANNEL_COLORS } from "../src/scope/draw";
import { CHANNELS } from "../src/scope/frame";

/** Time for the display to draw several frames: a capture takes 10 ms, a frame line ~4 ms. */
const SETTLE_MS = 300;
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

/** Whether the screen stays the same over SETTLE_MS while frames keep being drawn. */
async function frozen(page: Page): Promise<boolean> {
  const before = await screen(page);
  await page.waitForTimeout(SETTLE_MS);
  return before === (await screen(page));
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
  expect(await frozen(page), "Running: each frame is a new capture").toBe(false);

  // The catch's two lines and its capture take ~20 ms of the wait.
  await page.getByRole("button", { name: "Catch a glitch" }).click();
  await page.waitForTimeout(SETTLE_MS);
  expect(await frozen(page), "Catch a glitch freezes its capture").toBe(true);

  await page.getByRole("button", { name: "Run", exact: true }).click();
  expect(await frozen(page), "Run goes live again").toBe(false);

  // Stopped, so only the setup's RUN on connecting makes it live again.
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(connection).toHaveText("disconnected");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(connection).toHaveText("connected");
  await page.waitForTimeout(SETTLE_MS); // Past the first new frame, which replaces the old one.
  expect(await frozen(page), "live again after reconnecting").toBe(false);

  expect(elsewhere, "requests beyond the page's own assets").toEqual([]);
});

test("says it is a demo and where the real results are, and fits the screen", async ({ page }) => {
  await page.goto("/?engine=ws://127.0.0.1:5026");
  await expect(page.getByTestId("connection")).toHaveText("connected");

  const banner = page.getByRole("note");
  await expect(banner).toHaveText(
    "Demo mode: simulated signals running in your browser. The real system is a C++20 " +
      "oscilloscope engine serving SCPI over TCP and WebSocket. See the video and the measured " +
      "results.",
  );
  await expect(banner).toBeInViewport();
  await expect(banner.getByRole("link", { name: "video" })).toHaveAttribute(
    "href",
    "https://github.com/Danie1Le/openscope/blob/main/docs/media/openscope-web.mp4",
  );
  await expect(banner.getByRole("link", { name: "measured results" })).toHaveAttribute(
    "href",
    "https://github.com/Danie1Le/openscope/blob/main/docs/benchmarks.md#live-web-display-91",
  );
  await expect(banner.getByRole("button")).toHaveCount(0); // Nothing dismisses it.
  await expect(
    page.getByText(
      "Press Catch a glitch to freeze a capture with a spike on CH2, then Run to go live again.",
      { exact: true },
    ),
  ).toBeVisible();

  // Its timings are not measurements (ADR 0005). The overlay would show within 250 ms.
  await page.waitForTimeout(SETTLE_MS);
  await expect(page.getByTestId("metrics")).toHaveCount(0);
  const engine = page.getByLabel("Engine");
  await expect(engine).toHaveValue("demo: simulated engine");
  await expect(engine).not.toBeEditable();

  const { scrollWidth, clientWidth } = await page.evaluate(() => {
    const { scrollWidth, clientWidth } = document.documentElement;
    return { scrollWidth, clientWidth };
  });
  expect(scrollWidth, "no horizontal scroll").toBeLessThanOrEqual(clientWidth);
});
