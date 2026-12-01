import { describe, expect, it } from "vitest";
import { errorReply, parseErrorEntry } from "../scpi/errors";
import { blockPayload, float32Values } from "../scpi/reply";
import { parsePreamble } from "../scope/frame";
import { bytes, float32Bytes } from "../test/bytes";
import * as replies from "./replies";
import { float32Block, formatReal, preambleReply } from "./replies";

describe("formatReal", () => {
  // What the engine's scpi::format_real (std::format "{}") writes for each value.
  it.each([
    [0, "0"],
    [1, "1"],
    [1000, "1000"],
    [12_345, "12345"],
    [123_456_789, "123456789"],
    [1e5, "1E+05"],
    [1e6, "1E+06"],
    [1.5e10, "1.5E+10"],
    [1e100, "1E+100"],
    [0.1, "0.1"],
    [0.001, "0.001"],
    [0.000_15, "0.00015"], // A tie with 1.5E-04: the fixed form wins.
    [1e-4, "1E-04"],
    [4e-4, "4E-04"],
    [2.5e-7, "2.5E-07"],
    [1.118034, "1.118034"],
    [-2.5, "-2.5"],
    [-1e6, "-1E+06"],
    // From 2^53 the engine writes the integer's exact digits (to_chars), not zero-padded shortest ones.
    [2 ** 53, "9007199254740992"],
    [2 ** 53 + 2, "9007199254740994"],
    [2 ** 64, "18446744073709551616"],
    [-(2 ** 64), "-18446744073709551616"],
    [1.2345678901234568e21, "1234567890123456774144"],
  ])("writes %s as %s", (value, text) => {
    expect(formatReal(value)).toBe(text);
  });
});

describe("preambleReply", () => {
  it("writes the six fields in the engine's order", () => {
    const preamble = {
      sampleRate: 1e6,
      recordLength: 10_000,
      scale: 1,
      offset: 0,
      timeZero: 5000,
      untriggered: false,
    };
    expect(preambleReply(preamble)).toBe("1E+06,10000,1,0,5000,0");
  });

  it("writes points and time zero as integers, scale and offset in the real form", () => {
    const preamble = {
      sampleRate: 1e6,
      recordLength: 1_000_000,
      scale: 1e-4,
      offset: -1e-5,
      timeZero: 500_000,
      untriggered: false,
    };
    expect(preambleReply(preamble)).toBe("1E+06,1000000,1E-04,-1E-05,500000,0");
  });

  it("reads back as the preamble it was made from", () => {
    const preamble = {
      sampleRate: 2.5e5,
      recordLength: 7,
      scale: 0.5,
      offset: -0.25,
      timeZero: 3,
      untriggered: true,
    };
    expect(preambleReply(preamble)).toBe("250000,7,0.5,-0.25,3,1");
    expect(parsePreamble(preambleReply(preamble))).toEqual(preamble);
  });
});

describe("float32Block", () => {
  it("writes a definite-length block of little-endian float32", () => {
    const block = float32Block(Float32Array.of(1, -2.5));
    expect(block).toEqual(bytes("#18", Uint8Array.of(0, 0, 0x80, 0x3f, 0, 0, 0x20, 0xc0)));
  });

  it("writes an empty block as #10", () => {
    expect(float32Block(new Float32Array(0))).toEqual(bytes("#10"));
  });

  it("refuses a block over 999999999 bytes, as the engine does", () => {
    const over = { length: 250_000_000 } as Float32Array; // 1,000,000,000 bytes, without allocating them
    expect(() => float32Block(over)).toThrow(RangeError);
  });

  it("counts the length's digits for a record of 10000 samples", () => {
    const values = Float32Array.from({ length: 10_000 }, (_, at) => at / 3);
    const block = float32Block(values);
    expect(block.subarray(0, 7)).toEqual(bytes("#540000"));
    expect(block.subarray(7)).toEqual(float32Bytes([...values]));
    expect(float32Values(blockPayload(block))).toEqual(values);
  });
});

describe("error entries", () => {
  // docs/scpi-reference.md, Error codes.
  it.each([
    ["NO_ERROR", '0,"No error"'],
    ["DATA_TYPE_ERROR", '-104,"Data type error"'],
    ["PARAMETER_NOT_ALLOWED", '-108,"Parameter not allowed"'],
    ["MISSING_PARAMETER", '-109,"Missing parameter"'],
    ["UNDEFINED_HEADER", '-113,"Undefined header"'],
    ["HEADER_SUFFIX_OUT_OF_RANGE", '-114,"Header suffix out of range"'],
    ["INVALID_SUFFIX", '-131,"Invalid suffix"'],
    ["SETTINGS_CONFLICT", '-221,"Settings conflict"'],
    ["DATA_OUT_OF_RANGE", '-222,"Data out of range"'],
    ["ILLEGAL_PARAMETER_VALUE", '-224,"Illegal parameter value"'],
    ["DATA_CORRUPT_OR_STALE", '-230,"Data corrupt or stale"'],
    ["QUEUE_OVERFLOW", '-350,"Queue overflow"'],
  ] as const)("%s replies %s, which the display reads back", (name, text) => {
    const entry = replies[name];
    expect(errorReply(entry)).toBe(text);
    expect(parseErrorEntry(bytes(errorReply(entry)))).toEqual(entry);
  });
});
