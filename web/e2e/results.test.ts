import { describe, expect, it } from "vitest";
import { DELAYS_KEPT, type DisplayMetrics } from "../src/display/liveDisplay";
import {
  allChannelsOn,
  CHANNEL_SWITCHES,
  frozenGlitchAt,
  glitchSamples,
  keepMeasuring,
  periodCounts,
  replyOrError,
  SETTINGS_QUERY,
} from "./results";

/** Page metrics with the counts given and the rest as after a handshake. */
function metrics(frames: number, errorFrames = 0): DisplayMetrics {
  return {
    frames,
    errorFrames,
    framesPerSecond: 60,
    delayMs: { p50: 1, p95: 2, max: 3 },
    clockOffsetMs: 0,
    roundTripMs: 0.2,
  };
}

describe("the channel settings", () => {
  it("turns on every channel but CH1, which *RST turns on", () => {
    expect(CHANNEL_SWITCHES).toEqual(["CH2", "CH3", "CH4"]);
  });

  it("reads back the sample rate, the record length and every channel's state", () => {
    expect(SETTINGS_QUERY).toBe(
      "ACQ:SRAT?;POIN?;:CHAN1:DISP?;:CHAN2:DISP?;:CHAN3:DISP?;:CHAN4:DISP?",
    );
  });

  it.each([
    ["1E+06;10000;1;1;1;1", true],
    ["1E+06;10000;1;1;1;0", false],
    ["1E+06;10000;1;1;1", false],
    ["1E+06;10000;1;1;1;1;1", false],
    ["error: connect ECONNREFUSED", false],
  ])("reads %j as every channel on: %s", (reply, expected) => {
    expect(allChannelsOn(reply)).toBe(expected);
  });
});

describe("periodCounts", () => {
  it("counts frames and error frames from the period's start, not from the connect", () => {
    expect(periodCounts(metrics(40, 2), metrics(1840, 5))).toMatchObject({
      frames: 1800,
      errorFrames: 3,
    });
  });

  it("takes the delays the page kept, all inside the period when it drew more", () => {
    expect(periodCounts(metrics(40), metrics(1840))).toMatchObject({
      delayFrames: DELAYS_KEPT,
      delayFramesBeforePeriod: 0,
    });
  });

  it("says how many kept delays come from before the period when it drew fewer", () => {
    expect(periodCounts(metrics(40), metrics(940))).toMatchObject({
      frames: 900,
      delayFrames: 940,
      delayFramesBeforePeriod: 40,
    });
  });
});

describe("keepMeasuring", () => {
  const period = { minMs: 30_000, capMs: 120_000 };

  it("measures for at least the minimum, whatever has been drawn", () => {
    expect(keepMeasuring(0, 29_999, period)).toBe(true);
  });

  it("stops at the minimum once every kept delay is from inside the period", () => {
    expect(keepMeasuring(0, 30_000, period)).toBe(false);
  });

  it("measures on past the minimum while kept delays come from before the period", () => {
    // A 30 fps display draws 900 frames in 30 s: 100 of the 1000 kept are older.
    expect(keepMeasuring(100, 30_000, period)).toBe(true);
    expect(keepMeasuring(1, 119_999, period)).toBe(true);
  });

  it("stops at the cap even if kept delays still come from before the period", () => {
    expect(keepMeasuring(100, 120_000, period)).toBe(false);
  });
});

describe("glitchSamples", () => {
  it("gives the samples after the channel's state", () => {
    expect(glitchSamples("1;0.5,-1.25,2")).toEqual([0.5, -1.25, 2]);
  });

  it("gives none when the latest capture lacks the channel, which leaves only the state", () => {
    expect(glitchSamples("0")).toEqual([]);
    expect(glitchSamples("1")).toEqual([]);
  });
});

describe("frozenGlitchAt", () => {
  it("gives where both reads found the spike", () => {
    expect(frozenGlitchAt(412, 412)).toBe(412);
  });

  it("fails on two reads that both found none, a capture that was never frozen", () => {
    expect(() => frozenGlitchAt(null, null)).toThrow("first read found no glitch");
  });

  it("fails when only the first read found the spike", () => {
    expect(() => frozenGlitchAt(412, null)).toThrow("second read found no glitch");
  });

  it("fails when the spike moved between the reads", () => {
    expect(() => frozenGlitchAt(412, 500)).toThrow("glitch at 412, then at 500");
  });
});

describe("replyOrError", () => {
  it("gives the reply", async () => {
    await expect(replyOrError(Promise.resolve("1E+06"))).resolves.toBe("1E+06");
  });

  it("gives an engine that does not answer as an error to record, not a throw", async () => {
    await expect(replyOrError(Promise.reject(new Error("connect ECONNREFUSED")))).resolves.toBe(
      "error: connect ECONNREFUSED",
    );
  });
});
