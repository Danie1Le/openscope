/**
 * Smoke test of the demo page (#103, ADR 0005): the demo build, served by `vite preview`, runs the
 * Simulated engine in the browser with no engine and no network connection. demo.config.ts runs
 * it at phone and desktop widths.
 */
import { expect, type Page, test } from "@playwright/test";
import { DEFAULT_ENGINE_URL } from "../src/scpi/socket";
import { CHANNEL_COLORS, SCREEN_BACKGROUND } from "../src/scope/draw";
import { CHANNELS } from "../src/scope/frame";
import { setHidden } from "./visibility";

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

/** The banner is shown, not hidden or removed, and at the top of the page. */
async function expectBannerShown(page: Page): Promise<void> {
  const banner = page.getByRole("note");
  await expect(banner).toBeVisible();
  await page.evaluate(() => {
    window.scrollTo(0, 0);
  });
  await expect(banner).toBeInViewport();
}

/** The page is no wider than its window. */
async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const { scrollWidth, clientWidth } = await page.evaluate(() => {
    const { scrollWidth, clientWidth } = document.documentElement;
    return { scrollWidth, clientWidth };
  });
  expect(scrollWidth, "no horizontal scroll").toBeLessThanOrEqual(clientWidth);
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

  // Hidden, it reads no frame to draw (#131); shown, it is live again.
  await setHidden(page, true);
  await expectLive(page, false, "hidden: no new frame");
  await expect(connection).toHaveText("connected");
  await setHidden(page, false);
  await expectLive(page, true, "shown again: live");

  // That the frozen capture holds the glitch is pinned by catchGlitch.spec.ts.
  await page.getByRole("button", { name: "Catch a glitch" }).click();
  await expectLive(page, false, "Catch a glitch freezes its capture");
  await expectBannerShown(page);

  // With CH2 off, the button turns it on: its switch and its trace both show it (#130).
  const ch2 = page.getByLabel("CH2", { exact: true });
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await ch2.click();
  await expect(ch2).not.toBeChecked();
  await expect.poll(async () => (await tracePixels(page))[1]).toBe(0);
  await page.getByRole("button", { name: "Catch a glitch" }).click();
  await expect(ch2).toBeChecked();
  await expect.poll(async () => (await tracePixels(page))[1]).toBeGreaterThan(20);
  await expectLive(page, false, "frozen with CH2 on");

  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expectLive(page, true, "Run goes live again");
  await expectBannerShown(page);

  // Stopped, so only the setup's RUN on connecting makes it live again.
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(connection).toHaveText("disconnected");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(connection).toHaveText("connected");
  await expectLive(page, true, "live again after reconnecting");

  expect(elsewhere, "requests beyond the page's own assets").toEqual([]);
});

test("says it is a demo and where the real results are, and fits the screen", async ({ page }) => {
  await page.goto(ENGINE_LINK);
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
    "https://github.com/Danie1Le/openscope/blob/main/docs/benchmarks.md",
  );
  await expect(banner.getByRole("button")).toHaveCount(0); // Nothing dismisses it.
  const hint = page.getByText(
    "Press Catch a glitch to freeze a capture with a spike on CH2, then Run to go live again.",
    { exact: true },
  );
  await expect(hint).toBeVisible();
  // Under the hint, where to build and run the engine the demo simulates (#140).
  const realEngine = page.getByRole("link", { name: "Run the real engine", exact: true });
  await expect(realEngine).toBeInViewport({ ratio: 1 }); // With no scrolling.
  await expect(realEngine).toHaveAttribute(
    "href",
    "https://github.com/Danie1Le/openscope/blob/main/README.md#build-and-test",
  );
  const [hintBox, linkBox] = [await hint.boundingBox(), await realEngine.boundingBox()];
  expect(linkBox?.y).toBeGreaterThanOrEqual((hintBox?.y ?? NaN) + (hintBox?.height ?? NaN));

  // Its timings are not measurements (ADR 0005). The overlay would show within 250 ms.
  await page.waitForTimeout(SETTLE_MS);
  await expect(page.getByTestId("metrics")).toHaveCount(0);
  const engine = page.getByLabel("Engine");
  await expect(engine).toHaveValue("demo: simulated engine");
  await expect(engine).not.toBeEditable();

  await expectNoSidewaysScroll(page);

  // Still shown after the page is used: scrolled to the bottom and back (the phone scrolls).
  await page.evaluate(() => {
    window.scrollTo(0, document.body.scrollHeight);
  });
  await expect(banner).toBeVisible();
  await expectBannerShown(page);

  // A phone held sideways: the screen keeps a readable size and the page scrolls down instead.
  await page.setViewportSize({ width: 667, height: 375 });
  await expect
    .poll(async () => (await page.getByTestId("screen").boundingBox())?.width)
    .toBeGreaterThanOrEqual(320);
  await expectNoSidewaysScroll(page);
});

test("names the screen as an image and has a page icon", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("img", { name: "Oscilloscope screen", exact: true })).toBeVisible();

  // Without a linked icon the browser asks for /favicon.ico, a 404 on every load (#134).
  const icon = await page.locator('link[rel="icon"]').evaluate(async (link: HTMLLinkElement) => {
    const image = new Image();
    image.src = link.href;
    await image.decode();
    return (await fetch(link.href)).text();
  });
  // In the display's own colours: CH1's trace on the screen.
  expect(icon).toContain(CHANNEL_COLORS[1]);
  expect(icon).toContain(SCREEN_BACKGROUND);
});
