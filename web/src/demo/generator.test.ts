import { describe, expect, it } from "vitest";
import {
  DEFAULT_GENERATOR,
  Generator,
  type GeneratorFunction,
  type GeneratorSettings,
} from "./generator";

/** A Generator of `seed` with `change` from the *RST settings applied at sample index 0. */
function configured(change: Partial<GeneratorSettings>, seed = 1): Generator {
  const generator = new Generator(seed);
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
      noise: 0,
    });
    const values = samplesAt(new Generator(1), [0, 125, 250, 500, 750, 1000]);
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
    const generator = new Generator(1);
    // A quarter cycle at 1 kHz reaches the peak at index 250; from there 2 kHz takes 125
    // samples a quarter cycle. Restarting the phase at 0 would put 375 at +1 (a quarter cycle),
    // and dropping the anchor (375 x 0.002 = 0.75 cycles) would put it at -1.
    generator.configure({ frequency: 2000 }, 250);
    expectClose(samplesAt(generator, [250, 375, 500, 625]), [1, 0, -1, 0]);
  });

  it("makes NOISe uniform from -A to +A on the offset, independent from sample to sample", () => {
    const values = samplesAt(configured({ function: "NOIS", offset: 1 }, 7), indexes(20_000));
    expect(Math.min(...values)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...values)).toBeLessThan(2);
    expect(mean(values)).toBeCloseTo(1, 1);
    // Uniform over 2 V has an RMS of 1/sqrt(3) about its mean.
    expect(rms(values.map((value) => value - 1))).toBeCloseTo(1 / Math.sqrt(3), 2);
    expect(correlation(values.slice(1), values.slice(0, -1))).toBeLessThan(0.02);
  });

  it("adds Gaussian noise of the set RMS, the same from the same seed", () => {
    const take = (seed: number) =>
      samplesAt(configured({ function: "DC", noise: 0.5 }, seed), indexes(10_000));
    const values = take(3);
    expect(rms(values)).toBeCloseTo(0.5, 2);
    expect(mean(values)).toBeCloseTo(0, 1);
    // About 4.6% of a normal distribution lies beyond two standard deviations.
    const beyond = values.filter((value) => Math.abs(value) > 1).length / values.length;
    expect(beyond).toBeGreaterThan(0.035);
    expect(beyond).toBeLessThan(0.057);
    expect(take(3)).toEqual(values);
    expect(take(4)).not.toEqual(values);
  });

  it("adds a glitch's magnitude over its duration, after the function, offset and noise", () => {
    const settings = { offset: 0.25, noise: 0.1 };
    const clean = configured(settings, 5);
    const glitched = configured(settings, 5);
    glitched.inject({ start: 100, duration: 20, magnitude: 1.5 }, 0);
    glitched.inject({ start: 110, duration: 1, magnitude: -0.5 }, 0);
    const added = [99, 100, 109, 110, 111, 119, 120].map(
      (index) => glitched.sample(index) - clean.sample(index),
    );
    expectClose(added, [0, 1.5, 1.5, 1, 1.5, 1.5, 0]);
  });

  it("forgets the glitches that ended before the index it is told to keep from", () => {
    const generator = new Generator(1);
    generator.inject({ start: 100, duration: 20, magnitude: 1.5 }, 0);
    generator.inject({ start: 300, duration: 1, magnitude: 1 }, 119);
    expect(generator.sample(119)).toBeCloseTo(Math.sin(2 * Math.PI * 0.119) + 1.5, 12);
    generator.inject({ start: 400, duration: 1, magnitude: 1 }, 120);
    expect(generator.sample(119)).toBeCloseTo(Math.sin(2 * Math.PI * 0.119), 12);
    expect(generator.sample(300)).toBeCloseTo(Math.sin(2 * Math.PI * 0.3) + 1, 12);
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

function indexes(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index);
}

function mean(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function rms(values: readonly number[]): number {
  return Math.sqrt(mean(values.map((value) => value * value)));
}

/** The correlation of two equally long runs of values. */
function correlation(a: readonly number[], b: readonly number[]): number {
  const [meanA, meanB] = [mean(a), mean(b)];
  const products = a.map((value, at) => (value - meanA) * ((b[at] ?? NaN) - meanB));
  return mean(products) / (rms(a.map((v) => v - meanA)) * rms(b.map((v) => v - meanB)));
}
