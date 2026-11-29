/**
 * One display frame (GLOSSARY.md): the SCPI line that reads it from the engine, and reading its
 * reply.
 */
import { ProtocolError } from "../scpi/errors";
import { blockPayload, float32Values, splitReply, text } from "../scpi/reply";

/** A channel's number, as `CHANnel<n>` takes it. */
export type ChannelNumber = 1 | 2 | 3 | 4;
/** Every channel, CH1 first: the order of channel states everywhere in the display. */
export const CHANNELS: readonly ChannelNumber[] = [1, 2, 3, 4];

/** The query of the engine's wall clock: whole microseconds since the Unix epoch (#90). */
export const READ_CLOCK = "SYST:CLOC?";

/** The `WAV:PRE?` reply: how the latest capture of a channel was taken. */
export interface Preamble {
  /** Samples per second. */
  readonly sampleRate: number;
  /** Samples in the capture: the values `WAV:DATA?` returns (the `points` field). */
  readonly recordLength: number;
  /** Volts per vertical division. */
  readonly scale: number;
  /** Volts at the centre of the input range (offset plus or minus four divisions). */
  readonly offset: number;
  /** The time-zero sample, counting from 0. */
  readonly timeZero: number;
  /** Whether Auto mode took the capture without a trigger event. */
  readonly untriggered: boolean;
}

/** One enabled channel of the latest capture, as `WAV:DATA?` read it. */
export interface Waveform {
  readonly channel: ChannelNumber;
  readonly preamble: Preamble;
  /** In volts, one per sample index of the capture, oldest first. */
  readonly samples: Float32Array;
}

/** What one frame line read: what the display draws once, and measures the delay of. */
export interface Frame {
  /** The engine's wall clock when it began the line, in milliseconds since the Unix epoch. */
  readonly engineTime: number;
  /** Whether each channel, CH1 first, is enabled now. */
  readonly enabled: readonly boolean[];
  /** The channels read, in the order the line asked for them. */
  readonly waveforms: readonly Waveform[];
}

/** The fields before the waveforms: the clock stamp and the four channel states. */
const HEAD_FIELDS = 1 + CHANNELS.length;

/**
 * The line that reads one frame: the engine's clock stamp, every channel's state, then the
 * preamble and data of each of `channels`. One line, so the stamp is taken with the data it is
 * measured against. While Running, each query reads the latest capture as it runs, so two
 * channels may come from two captures (docs/scpi-reference.md, Consistency model).
 */
export function frameLine(channels: readonly ChannelNumber[]): string {
  const states = CHANNELS.map((channel) => `:CHAN${String(channel)}:DISP?`);
  const reads = channels.map((channel) => `SOUR CHAN${String(channel)};PRE?;DATA?`);
  const waveforms = reads.length === 0 ? [] : [`:WAV:FORM REAL;${reads.join(";")}`];
  return [READ_CLOCK, ...states, ...waveforms].join(";");
}

/** Reads the reply to `frameLine(channels)`. Throws ProtocolError when it is not one. */
export function parseFrame(reply: Uint8Array, channels: readonly ChannelNumber[]): Frame {
  const fields = splitReply(reply);
  if (fields.length !== HEAD_FIELDS + 2 * channels.length) {
    throw new ProtocolError(
      `a frame of ${String(channels.length)} channels with ${String(fields.length)} fields`,
    );
  }
  const waveforms = channels.map((channel, index) => {
    const at = HEAD_FIELDS + 2 * index;
    const preamble = parsePreamble(text(field(fields, at)));
    const samples = float32Values(blockPayload(field(fields, at + 1)));
    if (samples.length !== preamble.recordLength) {
      throw new ProtocolError(
        `CH${String(channel)} sent ${String(samples.length)} samples; its record length is ${String(preamble.recordLength)}`,
      );
    }
    return { channel, preamble, samples };
  });
  return {
    engineTime: parseClock(text(field(fields, 0))),
    enabled: channelStates(fields),
    waveforms,
  };
}

/**
 * The channel states in a frame's reply, even one an error stopped after them (a channel
 * enabled since the latest capture replies `-221`); null when the reply stopped before them.
 */
export function readChannelStates(reply: Uint8Array): boolean[] | null {
  try {
    return channelStates(splitReply(reply));
  } catch {
    return null;
  }
}

/** The `WAV:PRE?` reply `reply`, read. */
export function parsePreamble(reply: string): Preamble {
  const fields = reply.split(",");
  if (fields.length !== 6) throw new ProtocolError(`a preamble of ${String(fields.length)} fields`);
  const [sampleRate = 0, recordLength = 0, scale = 0, offset = 0, timeZero = 0, untriggered = 0] =
    fields.map(decimal);
  // The time-zero sample lies in the record, so a record has at least one point.
  if (
    !(sampleRate > 0 && scale > 0) ||
    !Number.isInteger(recordLength) ||
    !Number.isInteger(timeZero) ||
    timeZero < 0 ||
    timeZero >= recordLength ||
    (untriggered !== 0 && untriggered !== 1)
  ) {
    throw new ProtocolError(`not a preamble: ${JSON.stringify(reply)}`);
  }
  return { sampleRate, recordLength, scale, offset, timeZero, untriggered: untriggered === 1 };
}

/** `SYST:CLOC?`'s reply, whole microseconds since the Unix epoch, in milliseconds. */
export function parseClock(reply: string): number {
  const microseconds = /^\d+$/.test(reply) ? Number(reply) : NaN;
  if (!Number.isSafeInteger(microseconds)) {
    throw new ProtocolError(`not a clock reading: ${JSON.stringify(reply)}`);
  }
  return microseconds / 1000;
}

function channelStates(fields: readonly Uint8Array[]): boolean[] {
  return CHANNELS.map((channel) => {
    const state = text(field(fields, channel));
    if (state !== "0" && state !== "1") {
      throw new ProtocolError(`CH${String(channel)} state ${JSON.stringify(state)}`);
    }
    return state === "1";
  });
}

function field(fields: readonly Uint8Array[], index: number): Uint8Array {
  const found = fields[index];
  if (found === undefined) throw new ProtocolError(`a reply of ${String(fields.length)} fields`);
  return found;
}

const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:E[+-]?\d+)?$/i;

/** A decimal number as the engine writes it (`1E+06`, `0.001`), finite. */
function decimal(text: string): number {
  const value = DECIMAL.test(text) ? Number(text) : NaN;
  if (!Number.isFinite(value)) throw new ProtocolError(`not a number: ${JSON.stringify(text)}`);
  return value;
}
