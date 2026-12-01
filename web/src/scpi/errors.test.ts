import { describe, expect, it } from "vitest";
import { bytes } from "../test/bytes";
import { isErrorEntry, parseErrorEntry, ScpiError } from "./errors";

describe("parseErrorEntry", () => {
  it.each([
    ['0,"No error"', { code: 0, message: "No error" }],
    ['-113,"Undefined header"', { code: -113, message: "Undefined header" }],
    ['-200,"Execution error;No signal"', { code: -200, message: "Execution error;No signal" }],
    ['+5,"quoted ""x"""', { code: 5, message: 'quoted "x"' }],
    ['-1,""', { code: -1, message: "" }],
  ])("reads %s", (field, entry) => {
    expect(parseErrorEntry(bytes(field))).toEqual(entry);
  });

  it.each([
    ["a number", "1.5"],
    ["a preamble", "1E+06,10000,1,0,5000,0"],
    ["no code", ',"x"'],
    ["a fractional code", '1.5,"x"'],
    ["an unquoted message", "0,No error"],
    ["a lone quote inside the message", '0,"a"b"'],
    ["text after the message", '0,"No error";1'],
    ["an empty field", ""],
  ])("rejects %s", (_, field) => {
    expect(parseErrorEntry(bytes(field))).toBeNull();
  });

  it("reads an entry of up to 1024 bytes and no longer one", () => {
    const entry = (length: number) => bytes(`-1,"${"x".repeat(length - 5)}"`);
    expect(parseErrorEntry(entry(1024))?.message).toHaveLength(1019);
    expect(parseErrorEntry(entry(1025))).toBeNull();
  });
});

describe("ScpiError", () => {
  it("names the first error and counts the rest", () => {
    const error = new ScpiError(
      [
        { code: -221, message: "Settings conflict" },
        { code: -230, message: "Data corrupt or stale" },
      ],
      null,
    );
    expect(error.message).toBe('-221,"Settings conflict" (and 1 more)');
    expect(error.name).toBe("ScpiError");
  });

  it("names a single error alone and keeps the reply", () => {
    const reply = bytes("1");
    const error = new ScpiError([{ code: -113, message: "Undefined header" }], reply);
    expect(error.message).toBe('-113,"Undefined header"');
    expect(error.reply).toBe(reply);
  });
});

describe("isErrorEntry", () => {
  it("tells an entry from values, replies and arrays", () => {
    expect(isErrorEntry({ code: -222, message: "Data out of range" })).toBe(true);
    for (const value of [[], ["GLIT", 2], Uint8Array.of(1), "1", 0, false, null, undefined]) {
      expect(isErrorEntry(value)).toBe(false);
    }
  });
});
