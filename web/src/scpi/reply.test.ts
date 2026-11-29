import { describe, expect, it } from "vitest";
import { block, bytes, float32Bytes, texts } from "../test/bytes";
import { ProtocolError } from "./errors";
import { blockPayload, float32Values, splitReply, text } from "./reply";

/** `splitReply` with room for every reply these tests split. */
function split(reply: Uint8Array): Uint8Array[] {
  return splitReply(reply, 10);
}

describe("splitReply", () => {
  it("takes as many fields as the caller allows", () => {
    expect(texts(splitReply(bytes("1;2;3"), 3))).toEqual(["1", "2", "3"]);
    expect(texts(splitReply(bytes("1"), 1))).toEqual(["1"]);
  });

  it("rejects a reply with more fields than the caller allows", () => {
    expect(() => splitReply(bytes("1;2;3;4"), 3)).toThrow(ProtocolError);
    expect(() => splitReply(bytes(";"), 1)).toThrow(ProtocolError);
  });

  it("stops at the first field too many, not after splitting the whole reply", () => {
    // 8 MiB of `;` would be 8 million fields; it must fail fast without making them.
    const reply = new Uint8Array(8 * 2 ** 20).fill(0x3b);
    const started = performance.now();
    expect(() => splitReply(reply, 5)).toThrow("more than 5 fields");
    expect(performance.now() - started).toBeLessThan(50);
  });

  it("returns a single reply as one field", () => {
    expect(texts(split(bytes("OpenScope,OS-4,1,0.1")))).toEqual(["OpenScope,OS-4,1,0.1"]);
  });

  it("splits the replies of a line's queries on ;", () => {
    expect(texts(split(bytes('1;0;0,"No error"')))).toEqual(["1", "0", '0,"No error"']);
  });

  it("returns an empty reply as one empty field", () => {
    expect(texts(split(bytes("")))).toEqual([""]);
  });

  it("keeps a ; inside a double-quoted string", () => {
    expect(texts(split(bytes('-200,"Execution error;No signal";1')))).toEqual([
      '-200,"Execution error;No signal"',
      "1",
    ]);
  });

  it("keeps a ; inside a single-quoted string, and a double quote in it", () => {
    expect(texts(split(bytes(`'a;"b';2`)))).toEqual([`'a;"b'`, "2"]);
  });

  it("reads a doubled quote as a quote inside the string", () => {
    expect(texts(split(bytes('0,"say ""a;b""";3')))).toEqual(['0,"say ""a;b"""', "3"]);
  });

  it("keeps ;, quotes, # and newlines inside a block as data", () => {
    const data = bytes(";\"'#9\n;");
    const fields = split(bytes("1;", block(data), ";2"));
    expect(fields).toHaveLength(3);
    expect(blockPayload(fields[1] ?? new Uint8Array())).toEqual(data);
    expect(texts([fields[0] ?? new Uint8Array(), fields[2] ?? new Uint8Array()])).toEqual([
      "1",
      "2",
    ]);
  });

  it("reads an empty block and a block that ends the reply", () => {
    expect(texts(split(bytes("#10;#13abc")))).toEqual(["#10", "#13abc"]);
  });

  it("reads a header with nine length digits", () => {
    expect(texts(split(bytes("#9000000002ab;x")))).toEqual(["#9000000002ab", "x"]);
  });

  it.each([
    ["a string the reply ends inside", '0,"No error'],
    ["a single-quoted string the reply ends inside", "'abc;def"],
    ["a # at the end of the reply", "1;#"],
    ["an indefinite-length block (#0)", "#0abc"],
    ["a header digit that is not a digit", "#x12"],
    ["a header digit past 9 (the byte after 9)", "#:00000000011x"],
    ["fewer length digits than the header says", "#3"],
    ["a reply that ends inside the length digits", "#312"],
    ["a length digit that is not a digit", "#21a"],
    ["a block that runs past the end of the reply", "#15abc"],
    ["a block one byte short", "#14abc"],
    ["an absurd block length", "#9999999999abc"],
  ])("rejects %s", (_, reply) => {
    expect(() => split(bytes(reply))).toThrow(ProtocolError);
  });

  it("names a header the reply ends inside as a bad header, not a short block", () => {
    expect(() => split(bytes("#312"))).toThrow("not a definite-length block header");
  });

  it("returns views of the reply, not copies", () => {
    const reply = bytes("12;34");
    const [first] = split(reply);
    expect(first?.buffer).toBe(reply.buffer);
  });
});

describe("blockPayload", () => {
  it("returns the data of a field that is one block", () => {
    expect(blockPayload(bytes("#14\x00\xff;\n"))).toEqual(bytes("\x00\xff;\n"));
  });

  it.each([
    ["text", "1.5"],
    ["an empty field", ""],
    ["bytes after the block", "#12abX"],
    ["a malformed header", "#a"],
    ["a short block", "#13ab"],
  ])("rejects %s", (_, field) => {
    expect(() => blockPayload(bytes(field))).toThrow(ProtocolError);
  });
});

describe("float32Values", () => {
  it("decodes little-endian float32 values", () => {
    expect(Array.from(float32Values(float32Bytes([0.75, -0.25, 1e30, 0])))).toEqual([
      0.75,
      -0.25,
      Math.fround(1e30),
      0,
    ]);
  });

  it("decodes the bytes of a known value", () => {
    // 1.0f is 0x3F800000: least significant byte first.
    expect(Array.from(float32Values(bytes("\x00\x00\x80\x3f")))).toEqual([1]);
  });

  it("decodes data that does not start on a 4-byte boundary", () => {
    const reply = bytes("#18", float32Bytes([2.5, -8]));
    expect(Array.from(float32Values(blockPayload(reply)))).toEqual([2.5, -8]);
  });

  it("decodes no bytes as no values", () => {
    expect(float32Values(new Uint8Array())).toHaveLength(0);
  });

  it("keeps NaN and infinities", () => {
    const values = float32Values(float32Bytes([NaN, Infinity, -Infinity]));
    expect(Array.from(values)).toEqual([NaN, Infinity, -Infinity]);
  });

  it.each([1, 2, 3, 5])("rejects %i bytes, not a multiple of 4", (length) => {
    expect(() => float32Values(new Uint8Array(length))).toThrow(ProtocolError);
  });
});

describe("text", () => {
  it("decodes an ASCII field", () => {
    expect(text(bytes("CHAN1"))).toBe("CHAN1");
  });

  it("rejects a byte outside ASCII", () => {
    expect(() => text(bytes("1\x80"))).toThrow(ProtocolError);
    expect(text(bytes("\x00\x7f"))).toBe("\x00\x7f");
  });
});
