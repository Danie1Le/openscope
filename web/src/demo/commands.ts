/**
 * The SCPI commands the Simulated engine answers (ADR 0005): those the display and the demo page
 * send, with the engine's headers, ranges and replies (docs/scpi-reference.md, Commands). Any other
 * header is undefined (-113), `*OPC?` and the setting queries included, which nothing in the demo
 * sends.
 */
import type { ChannelNumber } from "../scope/frame";
import { errorReply } from "../scpi/errors";
import { command, type Command, type Outcome } from "./commandTree";
import type { Capture, SimulatedEngine } from "./engine";
import { boolean, channel, decimal, keyword, optional, type Rule } from "./parameters";
import type { Session } from "./session";
import {
  DATA_CORRUPT_OR_STALE,
  DATA_OUT_OF_RANGE,
  float32Block,
  preambleReply,
  SETTINGS_CONFLICT,
} from "./replies";

/** The `SOURce<n>:FUNCtion` keywords, as the Generator's functions. */
const FUNCTIONS = keyword({
  SINusoid: "SIN",
  SQUare: "SQU",
  TRIangle: "TRI",
  RAMP: "RAMP",
  DC: "DC",
  NOISe: "NOIS",
} as const);

/** The widest magnitude any fault kind takes (FSTep's, in Hz), and so the conversion's range. */
const WIDEST_FAULT_MAGNITUDE = 1e9;
/** The largest glitch magnitude, in volts. */
const GLITCH_LIMIT = 100;

/**
 * `SOURce<n>:FAULt GLITch[,<magnitude>[,<duration>]]`, with the engine's limits and defaults: up
 * to 100 V, 2 V by default, over 1 to 1048576 samples, 1 by default. As on the engine, the
 * magnitude converts against the widest limit of any fault kind and the glitch's own limit is
 * checked once every parameter has converted, so a later parameter's -104 or -131 wins over the
 * magnitude's -222. shortcut: GLITch only, the one fault the demo injects (DROPout and FSTep
 * report -224), and no limit of 64 faults (-221).
 */
const FAULT_PARAMETERS = [
  keyword({ GLITch: "GLIT" }),
  optional(decimal(-WIDEST_FAULT_MAGNITUDE, WIDEST_FAULT_MAGNITUDE), 2),
  optional(decimal(1, 1_048_576), 1),
] as const;

/** `engine`'s commands. `now` is the wall clock `SYST:CLOC?` reads, in ms since the Unix epoch. */
export function simulatedCommands(engine: SimulatedEngine, now: () => number): Command[] {
  /** A command without parameters; `channel` is the one its header names. */
  const bare = (header: string, run: (session: Session, channel: ChannelNumber) => Outcome) =>
    command({
      header,
      parameters: [],
      run: (session, suffixes) => run(session, channelOf(suffixes)),
    });
  /** A command of one parameter, which `set` applies. */
  const setter = <T>(
    header: string,
    rule: Rule<T>,
    set: (value: T, channel: ChannelNumber, session: Session) => void,
  ) =>
    command({
      header,
      parameters: [rule],
      run: (session, suffixes, [value]) => {
        set(value, channelOf(suffixes), session);
      },
    });
  /** The source channel's samples in the latest capture, as `reply` writes them. */
  const fromCapture =
    (reply: (capture: Capture, samples: Float32Array) => Outcome) => (session: Session) => {
      const capture = engine.latestCapture();
      if (capture === null) return DATA_CORRUPT_OR_STALE;
      const samples = capture.samples.get(session.waveformSource);
      return samples === undefined ? SETTINGS_CONFLICT : reply(capture, samples);
    };

  return [
    bare("SYSTem:ERRor?", (session) => errorReply(session.nextError())),
    // Whole microseconds, truncated, as the engine's std::chrono::duration_cast.
    bare("SYSTem:CLOCk?", () => String(Math.floor(now() * 1000))),
    bare("RUN", () => {
      engine.run();
    }),
    bare("STOP", () => {
      engine.stop();
    }),
    bare("SINGle", () => {
      engine.single();
    }),
    setter("CHANnel<1-4>:DISPlay", boolean, (on, n) => {
      engine.setEnabled(n, on);
    }),
    bare("CHANnel<1-4>:DISPlay?", (_, n) => (engine.isEnabled(n) ? "1" : "0")),
    // shortcut: REAL only, the one format the display reads, so WAV:DATA? always writes it.
    setter("WAVeform:FORMat", keyword({ REAL: "REAL" }), () => undefined),
    setter("WAVeform:SOURce", channel, (source, _, session) => {
      session.waveformSource = source;
    }),
    bare(
      "WAVeform:PREamble?",
      fromCapture((capture) => preambleReply(capture.preamble)),
    ),
    bare(
      "WAVeform:DATA?",
      fromCapture((_, samples) => float32Block(samples)),
    ),
    setter("SOURce<1-4>:FUNCtion", FUNCTIONS, (shape, n) => {
      engine.setGenerator(n, { function: shape });
    }),
    setter("SOURce<1-4>:FREQuency", decimal(1e-3, 1e9), (frequency, n) => {
      engine.setGenerator(n, { frequency });
    }),
    setter("SOURce<1-4>:AMPLitude", decimal(0, 100), (amplitude, n) => {
      engine.setGenerator(n, { amplitude });
    }),
    setter("SOURce<1-4>:OFFSet", decimal(-50, 50), (offset, n) => {
      engine.setGenerator(n, { offset });
    }),
    setter("SOURce<1-4>:NOISe", decimal(0, 50), (noise, n) => {
      engine.setGenerator(n, { noise });
    }),
    command({
      header: "SOURce<1-4>:FAULt",
      parameters: FAULT_PARAMETERS,
      run: (_, suffixes, [, magnitude, duration]) => {
        if (Math.abs(magnitude) > GLITCH_LIMIT) return DATA_OUT_OF_RANGE;
        // A fraction of a sample rounds half away from zero, as on the engine.
        engine.injectGlitch(channelOf(suffixes), magnitude, Math.round(duration));
        return undefined;
      },
    }),
    setter("TRIGger:SOURce", channel, (source) => {
      engine.setTrigger({ source });
    }),
    setter("TRIGger:LEVel", decimal(-100, 100), (level) => {
      engine.setTrigger({ level });
    }),
  ];
}

/** The channel a `CHANnel<1-4>` or `SOURce<1-4>` header names; only such headers read it. */
function channelOf(suffixes: readonly number[]): ChannelNumber {
  return suffixes[0] as ChannelNumber;
}
