import { describe, expect, it } from "vitest";
import {
  DEFAULT_GENERATOR,
  Generator,
  type GeneratorFunction,
  type GeneratorSettings,
} from "./generator";

/** A Generator with `change` from the *RST settings applied at sample index 0. */
function configured(change: Partial<GeneratorSettings>): Generator {
  const generator = new Generator();
  generator.configure(change, 0);
  return generator;
}

/** The Generator's samples at `indexes`. */
function samplesAt(generator: Generator, indexes: readonly number[]): number[] {
  return indexes.map((index) => generator.sample(index));
}

/** Checks each of `values` against the same place in `expected`, to `digits` decimal places. */
function expectClose(values: readonly number[], expected: readonly number[], digits = 12): void {
  expect(values).toHaveLength(expected.length);
  values.forEach((value, at) => {
    expect(value).toBeCloseTo(expected[at] ?? NaN, digits);
  });
}

describe("Generator", () => {
  // At the *RST settings a cycle is 1000 samples (1 kHz at 1 MS/s) and A, half of 2 V
  // peak to peak, is 1 V: index 250 is a quarter cycle.
  it("starts at its *RST settings: a 1 kHz, 2 V peak-to-peak sine", () => {
    expect(DEFAULT_GENERATOR).toEqual({
      function: "SIN",
      frequency: 1000,
      amplitude: 2,
      offset: 0,
    });
    const values = samplesAt(new Generator(), [0, 125, 250, 500, 750, 1000]);
    expectClose(values, [0, Math.SQRT1_2, 1, 0, -1, 0]);
  });

  // 4 V peak to peak (A = 2 V) on a 1 V offset; a 1 kHz cycle is 1000 samples.
  const PHASES = [0, 125, 250, 499, 500, 625, 750, 999, 1000];
  it.each<[GeneratorFunction, number[]]>([
    [
      "SIN",
      [
        1,
        1 + 2 * Math.SQRT1_2,
        3,
        1 + 2 * Math.sin(Math.PI * 0.998),
        1,
        -0.414213562373095,
        -1,
        1 - 2 * Math.sin(Math.PI * 0.002),
        1,
      ],
    ],
    ["SQU", [3, 3, 3, 3, -1, -1, -1, -1, 3]],
    ["TRI", [1, 2, 3, 1.008, 1, 0, -1, 0.992, 1]],
    ["RAMP", [-1, -0.5, 0, 0.996, 1, 1.5, 2, 2.996, -1]],
    ["DC", [1, 1, 1, 1, 1, 1, 1, 1, 1]],
  ])("makes the %s shape at known phases", (func, expected) => {
    const generator = configured({ function: func, amplitude: 4, offset: 1 });
    expectClose(samplesAt(generator, PHASES), expected);
  });

  it("keeps the phase continuous across a frequency change", () => {
    const generator = new Generator();
    // A quarter cycle at 1 kHz reaches the peak at index 250; from there 2 kHz takes 125
    // samples a quarter cycle. Restarting the phase at 0 would put 375 at +1 (a quarter cycle),
    // and dropping the anchor (375 x 0.002 = 0.75 cycles) would put it at -1.
    generator.configure({ frequency: 2000 }, 250);
    expectClose(samplesAt(generator, [250, 375, 500, 625]), [1, 0, -1, 0]);
  });

  // generator.cpp folds the frequency with fmod (phase.hpp) so whole cycles cannot eat the
  // precision of the phase far along the sample clock.
  it("reads a frequency above the sample rate like its remainder, far along the clock", () => {
    const far = 1e10;
    const above = configured({ function: "RAMP", frequency: 1.001e6 });
    const below = configured({ function: "RAMP", frequency: 1000 });
    // Exact: the folded rate is the same double, where unfolded 1.001e10 cycles carry ~2e-6 error.
    expect(above.sample(far + 250)).toBe(below.sample(far + 250));
    expect(above.sample(far + 250)).toBeCloseTo(-0.5, 9);
  });

  // generator.cpp wraps with `phase < 1.0 ? phase : 0.0` (phase.hpp): a tiny negative number of
  // cycles rounds up to exactly 1, which would read as the end of the ramp, not its start.
  it("wraps a tiny negative number of cycles to phase 0", () => {
    const generator = configured({ function: "RAMP", frequency: -1e-14 });
    expect(generator.sample(1)).toBe(-1);
  });
});
