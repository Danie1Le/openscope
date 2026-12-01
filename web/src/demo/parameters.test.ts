import { describe, expect, it } from "vitest";
import {
  boolean,
  channel,
  convert,
  decimal,
  keyword,
  matchMnemonic,
  mnemonic,
  OUT_OF_RANGE,
  optional,
} from "./parameters";
import {
  DATA_OUT_OF_RANGE,
  DATA_TYPE_ERROR,
  ILLEGAL_PARAMETER_VALUE,
  INVALID_SUFFIX,
  MISSING_PARAMETER,
  PARAMETER_NOT_ALLOWED,
} from "./replies";

describe("matchMnemonic", () => {
  const channelPattern = mnemonic("CHANnel<1-4>");
  it.each([
    ["CHAN", 1],
    ["chan2", 2],
    ["Channel3", 3],
    ["CHANNEL4", 4],
    ["CHAN04", 4],
    ["CHAN5", OUT_OF_RANGE],
    ["CHAN0", OUT_OF_RANGE],
    ["CHANN", null],
    ["CHA", null],
    ["CHANNELS", null],
    ["2", null],
    ["", null],
  ])("matches %s to CHANnel<1-4> as %s", (typed, suffix) => {
    expect(matchMnemonic(channelPattern, typed)).toBe(suffix);
  });

  it.each([
    ["SYST", 0],
    ["system", 0],
    ["SYSTE", null],
    ["SYST2", null],
    ["SYSTEMS", null],
  ])("matches %s to SYSTem, which takes no suffix, as %s", (typed, suffix) => {
    expect(matchMnemonic(mnemonic("SYSTem"), typed)).toBe(suffix);
  });

  it("matches an all-capitals pattern in its one form only", () => {
    expect(matchMnemonic(mnemonic("RAMP"), "ramp")).toBe(0);
    expect(matchMnemonic(mnemonic("RAMP"), "RAM")).toBeNull();
  });

  it("refuses a malformed pattern", () => {
    expect(() => mnemonic("channel")).toThrow(RangeError);
    expect(() => mnemonic("CHANnel<1-x>")).toThrow(RangeError);
  });
});

describe("decimal", () => {
  const volts = decimal(-50, 50);
  it.each([
    ["5", 5],
    ["+5", 5],
    ["-2.5", -2.5],
    ["5.", 5],
    [".5", 0.5],
    ["25E-1", 2.5],
    ["0.25e+1", 2.5],
    ["-50", -50],
    ["50", 50],
  ])("reads %s as %s", (text, value) => {
    expect(volts(text)).toBe(value);
  });

  it.each([
    ["above the range", "50.001", DATA_OUT_OF_RANGE],
    ["below the range", "-50.001", DATA_OUT_OF_RANGE],
    ["beyond a double", "1E999", DATA_OUT_OF_RANGE],
    ["a unit", "1V", INVALID_SUFFIX],
    ["a unit after a space", "1 V", INVALID_SUFFIX],
    ["a unit after a tab", "1\tV", INVALID_SUFFIX],
    ["a unit after a NUL", "1\0V", INVALID_SUFFIX],
    ["an E without digits", "1E", INVALID_SUFFIX],
    ["a keyword", "MIN", DATA_TYPE_ERROR],
    ["a non-decimal number", "#H1F", DATA_TYPE_ERROR],
    ["nothing sent", undefined, MISSING_PARAMETER],
  ])("reports %s", (_, text, error) => {
    expect(volts(text)).toBe(error);
  });
});

describe("boolean", () => {
  it.each([
    ["ON", true],
    ["on", true],
    ["OFF", false],
    ["Off", false],
    ["1", true],
    ["0", false],
    ["0.4", false],
    ["0.5", true],
    ["-0.4", false],
    ["-0.5", true], // Rounded half away from zero.
    ["-1", true],
  ])("reads %s as %s", (text, value) => {
    expect(boolean(text)).toBe(value);
  });

  it.each([
    ["another keyword", "MAYBE", ILLEGAL_PARAMETER_VALUE],
    ["a suffix on ON", "ON1", ILLEGAL_PARAMETER_VALUE],
    ["a number with a unit", "1V", INVALID_SUFFIX],
    ["a number beyond a double", "1E999", DATA_OUT_OF_RANGE],
    ["a string", '"ON"', DATA_TYPE_ERROR],
    ["nothing sent", undefined, MISSING_PARAMETER],
  ])("reports %s", (_, text, error) => {
    expect(boolean(text)).toBe(error);
  });
});

describe("keyword", () => {
  const shape = keyword({ SINusoid: "SIN", RAMP: "RAMP" });
  it.each([
    ["SIN", "SIN"],
    ["sinusoid", "SIN"],
    ["Ramp", "RAMP"],
  ])("reads %s as %s", (text, value) => {
    expect(shape(text)).toBe(value);
  });

  it.each([
    ["a third form", "SINUS", ILLEGAL_PARAMETER_VALUE],
    ["a suffix", "SIN2", ILLEGAL_PARAMETER_VALUE],
    ["a number", "5", DATA_TYPE_ERROR],
    ["nothing sent", undefined, MISSING_PARAMETER],
  ])("reports %s", (_, text, error) => {
    expect(shape(text)).toBe(error);
  });
});

describe("channel", () => {
  it.each([
    ["CHAN2", 2],
    ["CHANnel", 1],
    ["channel4", 4],
  ])("reads %s as channel %s", (text, value) => {
    expect(channel(text)).toBe(value);
  });

  it.each([
    ["a suffix over 4", "CHAN5", ILLEGAL_PARAMETER_VALUE],
    ["a suffix of 0", "CHAN0", ILLEGAL_PARAMETER_VALUE],
    ["another keyword", "CH1", ILLEGAL_PARAMETER_VALUE],
    ["a number", "1", DATA_TYPE_ERROR],
    ["nothing sent", undefined, MISSING_PARAMETER],
  ])("reports %s", (_, text, error) => {
    expect(channel(text)).toBe(error);
  });
});

describe("convert", () => {
  const fault = [
    keyword({ GLITch: "GLIT" }),
    optional(decimal(-100, 100), 2),
    optional(decimal(1, 9), 1),
  ] as const;

  it("converts every parameter sent, and the optional ones not sent to their defaults", () => {
    expect(convert(["GLIT", "1.5", "4"], fault)).toEqual(["GLIT", 1.5, 4]);
    expect(convert(["glitch", "-3"], fault)).toEqual(["GLIT", -3, 1]);
    expect(convert(["GLIT"], fault)).toEqual(["GLIT", 2, 1]);
    expect(convert([], [])).toEqual([]);
  });

  it("checks the count before the values", () => {
    expect(convert(["NOPE", "1", "1", "1"], fault)).toBe(PARAMETER_NOT_ALLOWED);
    expect(convert(["5"], [])).toBe(PARAMETER_NOT_ALLOWED);
    expect(convert(["NOPE"], [keyword({ ON: 1 }), decimal(0, 1)])).toBe(MISSING_PARAMETER);
    expect(convert([], fault)).toBe(MISSING_PARAMETER);
  });

  it("reports the first value in error", () => {
    expect(convert(["NOPE", "500"], fault)).toBe(ILLEGAL_PARAMETER_VALUE);
    expect(convert(["GLIT", "500", "NOPE"], fault)).toBe(DATA_OUT_OF_RANGE);
    expect(convert(["GLIT", "1", "10"], fault)).toBe(DATA_OUT_OF_RANGE);
  });
});
