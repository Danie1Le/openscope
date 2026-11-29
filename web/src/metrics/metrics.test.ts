import { describe, expect, it } from "vitest";
import { FrameRate, RollingStats } from "./metrics";

describe("RollingStats", () => {
  it("summarises nothing as null", () => {
    expect(new RollingStats(10).summary()).toBeNull();
  });

  it("gives one value as every statistic", () => {
    const stats = new RollingStats(10);
    stats.add(7);
    expect(stats.summary()).toEqual({ p50: 7, p95: 7, max: 7 });
  });

  it("takes nearest-rank percentiles, whatever order the values came in", () => {
    const stats = new RollingStats(100);
    // 1 to 20, shuffled: the 50th percentile is the 10th value, the 95th the 19th.
    for (const value of [13, 2, 20, 7, 1, 18, 9, 4, 16, 11, 3, 19, 6, 15, 8, 12, 5, 17, 10, 14]) {
      stats.add(value);
    }
    expect(stats.summary()).toEqual({ p50: 10, p95: 19, max: 20 });
  });

  it("forgets the oldest values beyond its window", () => {
    const stats = new RollingStats(3);
    for (const value of [100, 1, 2, 3]) stats.add(value);
    expect(stats.summary()).toEqual({ p50: 2, p95: 3, max: 3 });
  });

  it("keeps negative values (a clock offset error can make a delay read below zero)", () => {
    const stats = new RollingStats(3);
    stats.add(-2);
    stats.add(-1);
    expect(stats.summary()).toEqual({ p50: -2, p95: -1, max: -1 });
  });
});

describe("FrameRate", () => {
  it("is 0 before two frames", () => {
    const rate = new FrameRate();
    expect(rate.perSecond(0)).toBe(0);
    rate.frameAt(0);
    expect(rate.perSecond(0)).toBe(0);
  });

  it("counts frames per second from their timestamps", () => {
    const rate = new FrameRate();
    for (let frame = 0; frame <= 30; frame += 1) rate.frameAt(1000 + frame * (1000 / 60));
    expect(rate.perSecond(1500)).toBeCloseTo(60, 6);
  });

  it("measures over the last second only", () => {
    const rate = new FrameRate();
    for (let time = 0; time <= 2000; time += 100) rate.frameAt(time); // 10 per second
    for (let time = 2020; time <= 3000; time += 20) rate.frameAt(time); // then 50 per second
    expect(rate.perSecond(3000)).toBeCloseTo(50, 6);
  });

  it("leaves out a frame exactly a second old", () => {
    const rate = new FrameRate();
    for (const time of [0, 800, 1000]) rate.frameAt(time);
    expect(rate.perSecond(1000)).toBe(5);
  });

  it.each([
    [1000, 1],
    [2000, 0.5],
    [1250, 0.8],
  ])("reads frames %i ms apart, one or none a second, as %d per second", (interval, expected) => {
    const rate = new FrameRate();
    for (let frame = 0; frame < 5; frame += 1) rate.frameAt(frame * interval);
    const last = 4 * interval;
    expect(rate.perSecond(last)).toBeCloseTo(expected, 6);
    expect(rate.perSecond(last + interval / 2)).toBeCloseTo(expected, 6);
  });

  it("reads a pause between two bursts as the rate of the pause, until it stalls", () => {
    const rate = new FrameRate();
    for (const time of [0, 16, 3016]) rate.frameAt(time);
    expect(rate.perSecond(3016)).toBeCloseTo(1000 / 3000, 6);
  });

  it("falls to 0 once no frame has been drawn for 5 s", () => {
    const rate = new FrameRate();
    for (const time of [0, 16, 32]) rate.frameAt(time);
    expect(rate.perSecond(5031)).toBeGreaterThan(0);
    expect(rate.perSecond(5032)).toBe(0);
  });
});
