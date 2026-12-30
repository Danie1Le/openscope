/** The part of `document` LiveDisplay watches, which a test hides and shows by hand (#131). */
export class FakePage extends EventTarget {
  hidden = false;

  /** Hides or shows the page and reports it, as a browser does when the user switches tabs. */
  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}
