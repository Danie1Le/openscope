import { describe, expect, it } from "vitest";
import { decimate } from "./decimate";

function columns(samples: number[], width: number) {
  const { min, max } = decimate(Float32Array.from(samples), width);
  return { min: Array.from(min), max: Array.from(max) };
}

describe("decimate", () => {
  it("keeps the minimum and maximum of the samples in each pixel column", () => {
    expect(columns([1, 5, -2, 3, 0, 0, 7, -7], 4)).toEqual({
      min: [1, -2, 0, -7],
      max: [5, 3, 0, 7],
    });
  });

  it("keeps a one-sample glitch whichever column it falls in", () => {
    const samples = new Array<number>(10_000).fill(0);
    samples[6_789] = 4;
    const { max } = columns(samples, 800);
    expect(max.filter((value) => value === 4)).toHaveLength(1);
    expect(max.indexOf(4)).toBe(Math.floor((6_789 * 800) / 10_000));
  });

  it("splits samples that do not divide evenly without losing or repeating any", () => {
    // 5 samples over 2 columns: [0, 2) and [2, 5).
    expect(columns([1, 2, 3, 4, 5], 2)).toEqual({ min: [1, 3], max: [2, 5] });
  });

  it("gives one sample per column when they are as many", () => {
    expect(columns([3, 1, 2], 3)).toEqual({ min: [3, 1, 2], max: [3, 1, 2] });
  });

  it("repeats samples over the columns when there are fewer samples than columns", () => {
    expect(columns([1, 2], 4)).toEqual({ min: [1, 1, 2, 2], max: [1, 1, 2, 2] });
    expect(columns([9], 3)).toEqual({ min: [9, 9, 9], max: [9, 9, 9] });
  });

  it("returns no columns for no samples or no width", () => {
    expect(columns([], 4)).toEqual({ min: [], max: [] });
    expect(columns([1, 2], 0)).toEqual({ min: [], max: [] });
  });
});
