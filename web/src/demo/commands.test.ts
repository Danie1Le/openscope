import { describe, expect, it } from "vitest";
import { errorReply } from "../scpi/errors";
import { blockPayload, float32Values, splitReply, text } from "../scpi/reply";
import { CHANNELS, frameLine, parseFrame } from "../scope/frame";
import { openSession } from "../test/demoSession";
import { startEngine } from "../test/testEngine";
import { CommandTree } from "./commandTree";
import { simulatedCommands } from "./commands";
import { SimulatedEngine } from "./engine";
import {
  DATA_CORRUPT_OR_STALE,
  DATA_OUT_OF_RANGE,
  DATA_TYPE_ERROR,
  ILLEGAL_PARAMETER_VALUE,
  INVALID_SUFFIX,
  SETTINGS_CONFLICT,
  UNDEFINED_HEADER,
} from "./replies";

/** At the *RST settings the first capture is placed by the sine's rise at 5000: samples 0-9999. */
const FIRST_CAPTURE = 10_000;

/**
 * A Simulated engine driven by SCPI from a Session, and a twin with the same seed driven through
 * its own API, on one fake clock: `at(index)` moves it to sample index `index` (whole
 * milliseconds keep it float-exact).
 */
function startTwins(seed = 7) {
  const { engine, clock, at, setNow } = startEngine(seed);
  const twin = new SimulatedEngine({ seed, now: clock });
  const tree = new CommandTree(simulatedCommands(engine, clock));
  return {
    engine,
    twin,
    tree,
    ...openSession(tree),
    at,
    /** Moves the clock to `ms` milliseconds, for SYST:CLOC?. */
    clockAt: setNow,
    /** Turns CH2 to CH4 on, on both twins, so captures hold all four channels. */
    allChannels() {
      this.run(":CHAN2:DISP ON;:CHAN3:DISP ON;:CHAN4:DISP ON");
      for (const channel of [2, 3, 4] as const) twin.setEnabled(channel, true);
    },
  };
}

describe("simulatedCommands", () => {
  it("replies SYST:CLOC? in whole microseconds, truncated", () => {
    const { run, clockAt } = startTwins();
    clockAt(1_764_403_200_123.75);
    expect(run("SYST:CLOC?")).toBe("1764403200123750");
    clockAt(0.0019999);
    expect(run("SYSTEM:CLOCK?")).toBe("1");
  });

  it("reads the Session's error queue with SYST:ERR?", () => {
    const { run, session } = startTwins();
    session.pushError(UNDEFINED_HEADER);
    session.pushError(SETTINGS_CONFLICT);
    session.pushError(DATA_OUT_OF_RANGE);
    expect(run("SYST:ERR?;ERR?")).toBe(
      `${errorReply(UNDEFINED_HEADER)};${errorReply(SETTINGS_CONFLICT)}`,
    );
    expect(run("SYSTEM:ERROR?")).toBe(errorReply(DATA_OUT_OF_RANGE));
    expect(run("SYST:ERR?")).toBe('0,"No error"');
  });

  it("starts in the *RST state: CH1 on, CH2 to CH4 off, Running", () => {
    const { run, engine } = startTwins();
    expect(run(":CHAN1:DISP?;:CHAN2:DISP?;:CHAN3:DISP?;:CHAN4:DISP?")).toBe("1;0;0;0");
    expect(engine.runState()).toBe("Running");
  });

  it("turns channels on and off", () => {
    const { run, errors, engine } = startTwins();
    run("CHAN1:DISP OFF;:CHAN3:DISP ON;:CHANNEL4:DISPLAY 1");
    expect(errors()).toEqual([]);
    expect(CHANNELS.map((n) => engine.isEnabled(n))).toEqual([false, false, true, true]);
    expect(run(":CHAN1:DISP?;:CHAN3:DISP?")).toBe("0;1");
  });

  it("runs, stops and arms a Single", () => {
    const { run, engine } = startTwins();
    run("STOP");
    expect(engine.runState()).toBe("Stopped");
    run("SINGLE");
    expect(engine.runState()).toBe("Armed-single");
    run("RUN");
    expect(engine.runState()).toBe("Running");
    run("SING");
    expect(engine.runState()).toBe("Armed-single");
  });

  it("answers the display's frame line with the latest capture", () => {
    const { run, bytes, errors, engine, at } = startTwins();
    at(FIRST_CAPTURE - 1000);
    run(frameLine([1]));
    expect(run(":WAV:PRE?")).toBeNull();
    expect(run(":WAV:DATA?")).toBeNull();
    expect(errors()).toEqual(Array(3).fill(errorReply(DATA_CORRUPT_OR_STALE)));
    at(FIRST_CAPTURE);
    const reply = bytes(frameLine([1])) ?? new Uint8Array();
    expect(errors()).toEqual([]);
    const fields = splitReply(reply, 7);
    expect(fields.slice(1, 6).map(text)).toEqual(["1", "0", "0", "0", "1E+06,10000,1,0,5000,0"]);
    const frame = parseFrame(reply, [1]);
    expect(frame?.waveforms[0]?.samples).toEqual(engine.latestCapture()?.samples.get(1));
    expect(frame?.waveforms[0]?.samples[5000]).toBe(0); // The sine's rise at time zero.
  });

  it("reads WAV:SOUR per Session, and -221 for a channel not in the latest capture", () => {
    const { tree, run, bytes, errors, engine, at } = startTwins();
    const other = openSession(tree);
    at(FIRST_CAPTURE);
    expect(run("WAV:SOUR CHAN2;PRE?")).toBeNull();
    expect(run("WAV:DATA?")).toBeNull();
    expect(errors()).toEqual([SETTINGS_CONFLICT, SETTINGS_CONFLICT].map(errorReply));
    run("CHAN2:DISP ON;:SOUR2:OFFS 0.5");
    at(2 * FIRST_CAPTURE + 1000);
    const data = (read = bytes) =>
      float32Values(blockPayload(read(":WAV:FORM REAL;DATA?") ?? new Uint8Array()));
    expect(data()).toEqual(engine.latestCapture()?.samples.get(2));
    expect(data(other.bytes)).toEqual(engine.latestCapture()?.samples.get(1));
    expect(data()).not.toEqual(data(other.bytes));
    run("WAV:SOUR CHANNEL");
    expect(data()).toEqual(data(other.bytes));
  });

  it.each([
    ["SINusoid", "SIN"],
    ["SQU", "SQU"],
    ["triangle", "TRI"],
    ["RAMP", "RAMP"],
    ["DC", "DC"],
    ["NOIS", "NOIS"],
  ] as const)("sets SOURn:FUNC %s as the Generator's %s", (keyword, shape) => {
    const twins = startTwins();
    twins.allChannels();
    twins.at(3000);
    twins.run(`SOUR3:FUNC ${keyword};AMPL 3;OFFS 0.5`);
    twins.twin.setGenerator(3, { function: shape, amplitude: 3, offset: 0.5 });
    twins.at(40_000);
    expect(twins.errors()).toEqual([]);
    expect(twins.engine.latestCapture()).toEqual(twins.twin.latestCapture());
  });

  it("sets each Generator setting and the trigger as the engine's API does", () => {
    const twins = startTwins();
    twins.allChannels();
    twins.at(2500);
    twins.run("SOUR2:FREQ 1500;AMPL 1.5;OFFS -0.25;NOIS 0.05;:TRIG:SOUR CHAN2;LEV 0.3");
    twins.twin.setGenerator(2, { frequency: 1500, amplitude: 1.5, offset: -0.25, noise: 0.05 });
    twins.twin.setTrigger({ source: 2, level: 0.3 });
    twins.at(30_000);
    expect(twins.errors()).toEqual([]);
    expect(twins.engine.latestCapture()).toEqual(twins.twin.latestCapture());
    expect(twins.engine.latestCapture()?.preamble.untriggered).toBe(false);
  });

  it.each([
    ["SOUR2:FAUL GLIT,1.5,20", 1.5, 20],
    ["SOUR2:FAUL glitch", 2, 1],
    ["SOUR2:FAUL GLIT,-0.75", -0.75, 1],
    ["SOUR2:FAUL GLIT,1,2.5", 1, 3],
    ["SOUR2:FAUL GLIT,1,3.4", 1, 3],
  ])("injects %s as a glitch of %s V over %s samples", (line, magnitude, duration) => {
    const twins = startTwins();
    twins.allChannels();
    twins.at(4000);
    twins.run(line);
    twins.twin.injectGlitch(2, magnitude, duration);
    twins.at(FIRST_CAPTURE);
    expect(twins.errors()).toEqual([]);
    expect(twins.engine.latestCapture()).toEqual(twins.twin.latestCapture());
  });

  it.each([
    ["SOUR1:FREQ 0.001", null],
    ["SOUR1:FREQ 1E9", null],
    ["SOUR1:FREQ 0.0009", DATA_OUT_OF_RANGE],
    ["SOUR1:FREQ 1.1E9", DATA_OUT_OF_RANGE],
    ["SOUR1:AMPL 0", null],
    ["SOUR1:AMPL 100", null],
    ["SOUR1:AMPL -0.1", DATA_OUT_OF_RANGE],
    ["SOUR1:AMPL 100.1", DATA_OUT_OF_RANGE],
    ["SOUR1:OFFS -50", null],
    ["SOUR1:OFFS 50", null],
    ["SOUR1:OFFS -50.1", DATA_OUT_OF_RANGE],
    ["SOUR1:OFFS 50.1", DATA_OUT_OF_RANGE],
    ["SOUR1:NOIS 0", null],
    ["SOUR1:NOIS 50", null],
    ["SOUR1:NOIS -0.1", DATA_OUT_OF_RANGE],
    ["SOUR1:NOIS 50.1", DATA_OUT_OF_RANGE],
    ["TRIG:LEV -100", null],
    ["TRIG:LEV 100", null],
    ["TRIG:LEV -100.1", DATA_OUT_OF_RANGE],
    ["TRIG:LEV 100.1", DATA_OUT_OF_RANGE],
    ["SOUR1:FAUL GLIT,-100,1", null],
    ["SOUR1:FAUL GLIT,100,1048576", null],
    ["SOUR1:FAUL GLIT,-100.1", DATA_OUT_OF_RANGE],
    ["SOUR1:FAUL GLIT,100.1", DATA_OUT_OF_RANGE],
    // A later parameter that does not convert wins over the magnitude's range, as on the engine.
    ["SOUR1:FAUL GLIT,150,X", DATA_TYPE_ERROR],
    ["SOUR1:FAUL GLIT,150,5kHz", INVALID_SUFFIX],
    ["SOUR1:FAUL GLIT,1,0.6", DATA_OUT_OF_RANGE],
    ["SOUR1:FAUL GLIT,1,1048576.4", DATA_OUT_OF_RANGE],
    ["SOUR1:FAUL DROP", ILLEGAL_PARAMETER_VALUE],
    ["SOUR1:FUNC PULSE", ILLEGAL_PARAMETER_VALUE],
    ["TRIG:SOUR CHAN5", ILLEGAL_PARAMETER_VALUE],
    ["WAV:FORM REAL", null],
    ["WAV:FORM ASC", ILLEGAL_PARAMETER_VALUE],
    ["*OPC?", UNDEFINED_HEADER],
    ["SYST:ERR:NEXT?", UNDEFINED_HEADER],
    ["SOUR1:FREQ?", UNDEFINED_HEADER],
    ["ACQ:POIN 100", UNDEFINED_HEADER],
  ])("answers %s with %o", (line, error) => {
    const { run, errors } = startTwins();
    run(line);
    expect(errors()).toEqual(error === null ? [] : [errorReply(error)]);
  });
});
