import { describe, expect, it } from "vitest";
import { block, bytes, float32Bytes, PREAMBLE } from "../test/bytes";
import { ProtocolError } from "../scpi/errors";
import { frameLine, parseFrame, parsePreamble, readChannelStates } from "./frame";

describe("parsePreamble", () => {
  it("reads the six fields of WAV:PRE?", () => {
    expect(parsePreamble("1E+06,10000,0.5,-1.25,5000,1")).toEqual({
      sampleRate: 1e6,
      recordLength: 10000,
      scale: 0.5,
      offset: -1.25,
      timeZero: 5000,
      untriggered: true,
    });
  });

  it("reads the number forms the engine writes", () => {
    expect(parsePreamble("2.5E-01,1,.001,+3.,0,0")).toMatchObject({
      sampleRate: 0.25,
      scale: 0.001,
      offset: 3,
      untriggered: false,
    });
  });

  it.each([
    ["too few fields", "1E+06,10000,1,0,5000"],
    ["too many fields", "1E+06,10000,1,0,5000,0,0"],
    ["a field that is not a number", "1E+06,abc,1,0,5000,0"],
    ["an empty field", "1E+06,,1,0,5000,0"],
    ["a fractional point count", "1E+06,10.5,1,0,5000,0"],
    ["a record length of 0", "1E+06,0,1,0,0,0"],
    ["a negative time-zero sample", "1E+06,10,1,0,-1,0"],
    ["a time-zero sample past the record", "1E+06,10,1,0,10,0"],
    ["a zero scale", "1E+06,10,0,0,5,0"],
    ["a zero sample rate", "0,10,1,0,5,0"],
    ["an untriggered flag that is not 0 or 1", "1E+06,10,1,0,5,2"],
    ["hexadecimal", "0x10,10,1,0,5,0"],
    ["infinity", "Infinity,10,1,0,5,0"],
    ["a number beyond a double", "1E999,10,1,0,5,0"],
  ])("rejects %s", (_, reply) => {
    expect(() => parsePreamble(reply)).toThrow(ProtocolError);
  });
});

describe("frameLine", () => {
  it("stamps the clock, reads every channel's state, then each channel's preamble and data", () => {
    expect(frameLine([1, 3])).toBe(
      "SYST:CLOC?;:CHAN1:DISP?;:CHAN2:DISP?;:CHAN3:DISP?;:CHAN4:DISP?;" +
        ":WAV:FORM REAL;SOUR CHAN1;PRE?;DATA?;SOUR CHAN3;PRE?;DATA?",
    );
  });

  it("reads no waveform when no channel is enabled", () => {
    expect(frameLine([])).toBe("SYST:CLOC?;:CHAN1:DISP?;:CHAN2:DISP?;:CHAN3:DISP?;:CHAN4:DISP?");
  });
});

describe("parseFrame", () => {
  const reply = bytes(
    "1764400000000000;1;0;1;0;",
    PREAMBLE,
    ";",
    block(float32Bytes([0.5, -0.5, 1, -1])),
    ";1E+06,4,2,1,1,1;",
    block(float32Bytes([3, 2, 1, 0])),
  );

  it("reads the stamp, the channel states and each channel's waveform", () => {
    const frame = parseFrame(reply, [1, 3]);
    expect(frame?.engineTime).toBe(1764400000000);
    expect(frame?.enabled).toEqual([true, false, true, false]);
    expect(frame?.waveforms.map((waveform) => waveform.channel)).toEqual([1, 3]);
    expect(Array.from(frame?.waveforms[0]?.samples ?? [])).toEqual([0.5, -0.5, 1, -1]);
    expect(frame?.waveforms[1]?.preamble).toMatchObject({ scale: 2, offset: 1, untriggered: true });
  });

  it("reads a frame of no channels", () => {
    const frame = parseFrame(bytes("1764400000000000;0;0;0;0"), []);
    expect(frame?.waveforms).toEqual([]);
    expect(frame?.enabled).toEqual([false, false, false, false]);
  });

  it("gives no frame when a channel's preamble and data came from two captures", () => {
    // While Running, PRE? and DATA? may read two captures; another Session can change ACQ:POIN
    // between them (docs/scpi-reference.md, Consistency model). Skip the frame, do not fail.
    const mixed = bytes("1;1;0;0;0;", PREAMBLE, ";", block(float32Bytes([1, 2, 3, 4, 5, 6])));
    expect(parseFrame(mixed, [1])).toBeNull();
  });

  it("rejects a reply with more fields than the line asked for before reading them", () => {
    const reply = bytes("1;0;0;0;0", ";".repeat(1000));
    expect(() => parseFrame(reply, [])).toThrow("more than 5 fields");
  });

  it.each([
    ["a missing waveform", bytes("1;1;0;0;0;", PREAMBLE)],
    ["a field where a waveform belongs", bytes("1;0;0;0;0;1")],
    [
      "a field after the last waveform",
      bytes("1;1;0;0;0;", PREAMBLE, ";", block(float32Bytes([1, 2, 3, 4])), ";1"),
    ],
    ["a channel state that is not 0 or 1", bytes("1;1;0;0;ON")],
    ["text where the data block belongs", bytes("1;1;0;0;0;", PREAMBLE, ";1,2,3,4")],
  ])("rejects %s", (_, malformed) => {
    expect(() => parseFrame(malformed, [1])).toThrow(ProtocolError);
  });
});

describe("readChannelStates", () => {
  it("reads the channel states from a reply an error stopped after them", () => {
    expect(readChannelStates(bytes("1764400000000000;0;1;1;0"))).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  it("reads them from a reply an error stopped after a channel's waveform", () => {
    const reply = bytes("1;1;1;0;0;", PREAMBLE, ";", block(float32Bytes([1, 2, 3, 4])));
    expect(readChannelStates(reply)).toEqual([true, true, false, false]);
  });

  it("reads them from a whole frame", () => {
    expect(readChannelStates(bytes("1;1;0;0;1;", PREAMBLE))).toEqual([true, false, false, true]);
  });

  it.each([
    ["a reply that stopped before them", "1764400000000000;1"],
    ["a malformed state", "1;1;0;0;x"],
  ])("returns null for %s", (_, reply) => {
    expect(readChannelStates(bytes(reply))).toBeNull();
  });
});
