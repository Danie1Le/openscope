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

/** Frames drawn per second, from the `requestAnimationFrame` timestamps of the frames drawn. */
export class FrameRate {
  #times: number[] = [];

  /** Records a frame drawn in the animation frame stamped `time` (milliseconds). */
  frameAt(time: number): void {
    this.#times.push(time);
    this.#forget(time);
  }

  /** Frames per second over the frames drawn in the second before `now`; 0 under two frames. */
  perSecond(now: number): number {
    this.#forget(now);
    const first = this.#times[0];
    const last = this.#times.at(-1);
    if (first === undefined || last === undefined || last === first) return 0;
    return ((this.#times.length - 1) * 1000) / (last - first);
  }

  #forget(now: number): void {
    this.#times = this.#times.filter((time) => time > now - RATE_SPAN_MS);
  }
}
