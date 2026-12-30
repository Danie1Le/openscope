/**
 * The normal page keeps none of demo mode (#103, ADR 0005): no banner, hint or link to run the real
 * engine, and an Engine field that takes `?engine=`. Needs no engine: the page only fails to connect.
 */
import { expect, test } from "@playwright/test";

test("shows no demo notes and takes the engine from the address", async ({ page }) => {
  await page.goto("/?engine=ws://example.invalid:5026");
  const engine = page.getByLabel("Engine");
  await expect(engine).toHaveValue("ws://example.invalid:5026");
  await expect(engine).toBeEditable();
  await expect(page.getByRole("note")).toHaveCount(0);
  await expect(page.getByText("Press Catch a glitch")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Run the real engine" })).toHaveCount(0);
  await expect(page.getByTestId("metrics")).toBeVisible();
});
