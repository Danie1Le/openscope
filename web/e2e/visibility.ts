/** Hiding the page, which headless Chromium never does by itself (#131). */
import type { Page } from "@playwright/test";

/**
 * Has `page` report itself hidden, or visible again, as it does when the user switches tabs. Only
 * the report changes: animation frames and timers still run at a visible page's rate.
 */
export function setHidden(page: Page, hidden: boolean): Promise<void> {
  return page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}
