/** Rolling statistics of the display's frame rate and end-to-end delay (#91). */

/** The distribution of a measurement's newest values, in its own unit. */
export interface Summary {
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

/** The newest `capacity` values of a measurement, summarised as percentiles and a maximum. */
export class RollingStats {
  readonly #values: number[] = [];

  constructor(readonly capacity: number) {}

  /** Adds `value`, forgetting the oldest once `capacity` values are kept. */
  add(value: number): void {
    this.#values.push(value);
    if (this.#values.length > this.capacity) this.#values.shift();
  }

  /** Nearest-rank 50th and 95th percentiles and the maximum, or null before any value. */
  summary(): Summary | null {
    if (this.#values.length === 0) return null;
    const sorted = this.#values.toSorted((a, b) => a - b);
    const rank = (percent: number) => sorted[Math.ceil((percent / 100) * sorted.length) - 1] ?? 0;
    return { p50: rank(50), p95: rank(95), max: sorted.at(-1) ?? 0 };
  }
}

/** The span of time the frame rate is measured over, in milliseconds. */
const RATE_SPAN_MS = 1000;
/** With no frame for this long, in milliseconds, the display has stalled: 0 frames per second. */
const STALL_MS = 5000;

/** Frames drawn per second, from the `requestAnimationFrame` timestamps of the frames drawn. */
export class FrameRate {
  /** The frames of the last second, and always the newest two. */
  #times: number[] = [];

  /** Records a frame drawn in the animation frame stamped `time` (milliseconds). */
  frameAt(time: number): void {
    this.#times.push(time);
    this.#forget(time);
  }

  /**
   * Frames per second at `now`: over the frames of the last second when it holds two or more,
   * otherwise from the interval between the newest two (at 1 frame per second or slower). 0
   * before two frames, or once none has come for STALL_MS.
   */
  perSecond(now: number): number {
    this.#forget(now);
    const first = this.#times[0];
    const newest = this.#times.at(-1);
    if (first === undefined || newest === undefined || first === newest) return 0;
    if (now - newest >= STALL_MS) return 0;
    return ((this.#times.length - 1) * 1000) / (newest - first);
  }

  #forget(now: number): void {
    const recent = this.#times.filter((time) => time > now - RATE_SPAN_MS);
    this.#times = recent.length >= 2 ? recent : this.#times.slice(-2);
  }
}
