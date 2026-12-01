/**
 * The Simulated engine's core (GLOSSARY.md, ADR 0005), following docs/scpi-reference.md and
 * src/openscope/capture_assembler.cpp. No timer runs: each call first catches the virtual sample
 * clock up with the injected clock, so a command takes effect at the next sample index.
 */
import { wallClock } from "../scpi/socket";
import { DIVISIONS_Y } from "../scope/draw";
import { CHANNELS, type ChannelNumber, type Preamble } from "../scope/frame";
import { Generator, type GeneratorSettings, SAMPLE_RATE } from "./generator";

/** Sample indexes per capture, the `*RST` `ACQ:POIN`. */
const RECORD_LENGTH = 10_000;
/** The time-zero sample at the 50 % trigger position: round(0.5 x (10000 - 1)). */
const PRE_TRIGGER = 5000;
/** Every channel's `*RST` vertical scale in volts per division (its offset is 0 V). */
const SCALE = 1;
/** The input range is the offset plus or minus four divisions; samples beyond it are clipped. */
const RANGE_LIMIT = (DIVISIONS_Y / 2) * SCALE;
/** The trigger's hysteresis band, 0.1 division of the trigger channel. */
const HYSTERESIS = 0.1 * SCALE;
/** A capture in Auto mode collects at most this many samples before it completes untriggered. */
const COLLECTED_AT_MOST = RECORD_LENGTH + PRE_TRIGGER;
/** The most samples one call catches up; any more (a background tab) are Skipped samples. */
export const MOST_SAMPLES_PER_CALL = 100_000;

/** What the instrument does with captures (GLOSSARY.md). */
export type RunState = "Running" | "Stopped" | "Armed-single";

/** One triggered record of every enabled channel (GLOSSARY.md: Capture). */
export interface Capture {
  /** The sample index of its first sample. */
  readonly firstIndex: number;
  /** What `WAV:PRE?` reports for any of its channels. */
  readonly preamble: Preamble;
  /** Each enabled channel's samples in volts, clipped, one per sample index, oldest first. */
  readonly samples: ReadonlyMap<ChannelNumber, Float32Array>;
}

/** The trigger settings the demo sets: `TRIGger:SOURce` and `TRIGger:LEVel` in volts. */
export interface TriggerSettings {
  readonly source: ChannelNumber;
  readonly level: number;
}

/** A stand-in for the engine, at its `*RST` state: Running, CH1 enabled, triggering on CH1 at 0 V. */
export class SimulatedEngine {
  readonly #now: () => number;
  readonly #generators: Generator[];
  readonly #enabled: boolean[] = CHANNELS.map((channel) => channel === 1);
  #trigger: TriggerSettings = { source: 1, level: 0 };
  #runState: RunState = "Running";
  #latest: Capture | null = null;
  /** The newest capture completed in this call, until it takes its samples. */
  #completed: (() => Capture) | null = null;

  /** The next sample index, and the clock reading and fraction of a sample it was reached at. */
  #index = 0;
  #clockAt: number;
  #owed = 0;

  /** Where the capture in progress started collecting, or null when none is. */
  #collectingFrom: number | null = null;
  /** Its first sample index, once a trigger event has placed it. */
  #placedAt: number | null = null;
  /** True once the trigger channel has passed the band below the level since the last event. */
  #pastBand = false;

  /** `seed` seeds the noise; `now` reads a monotonic clock in milliseconds. */
  constructor({ seed = 1, now = wallClock } = {}) {
    this.#now = now;
    this.#clockAt = now();
    // One seed per Generator, derived as the engine derives them (instrument.cpp).
    this.#generators = CHANNELS.map((n) => new Generator(seed * CHANNELS.length + n - 1));
  }

  /** The run state, after catching up with the clock. */
  runState(): RunState {
    this.#catchUp();
    return this.#runState;
  }

  /** Null before the first capture completes. */
  latestCapture(): Capture | null {
    this.#catchUp();
    return this.#latest;
  }

  /** `CHANnel<n>:DISPlay?`. */
  isEnabled(channel: ChannelNumber): boolean {
    return this.#enabled[channel - 1] ?? false;
  }

  /** `CHANnel<n>:DISPlay`. Like every setter, it drops the capture in progress. */
  setEnabled(channel: ChannelNumber, enabled: boolean): void {
    this.#dropCapture();
    this.#enabled[channel - 1] = enabled;
  }

  /** Changes some of Generator `channel`'s settings (`SOURce<n>:...`). */
  setGenerator(channel: ChannelNumber, change: Partial<GeneratorSettings>): void {
    this.#dropCapture();
    this.#generator(channel).configure(change, this.#index);
  }

  /** `TRIGger:SOURce` and `TRIGger:LEVel`. */
  setTrigger(change: Partial<TriggerSettings>): void {
    this.#dropCapture();
    this.#trigger = { ...this.#trigger, ...change };
  }

  /** `RUN` keeps a capture already in progress (an armed Single's). */
  run(): void {
    this.#catchUp();
    this.#runState = "Running";
  }

  /** `STOP` drops the capture in progress; the latest capture stays. */
  stop(): void {
    this.#dropCapture();
    this.#runState = "Stopped";
  }

  /** `SINGle` arms one capture from the next sample index, then stops. */
  single(): void {
    this.#dropCapture();
    this.#runState = "Armed-single";
  }

  /**
   * `SOURce<n>:FAULt GLITch` (defaults as on the engine): adds `magnitude` volts to `duration`
   * samples from the next sample index. It keeps the capture in progress, meant to show it.
   */
  injectGlitch(channel: ChannelNumber, magnitude = 2, duration = 1): void {
    this.#catchUp();
    const keepFrom = this.#collectingFrom ?? this.#index; // The earliest index still to be read.
    this.#generator(channel).inject({ start: this.#index, duration, magnitude }, keepFrom);
  }

  #dropCapture(): void {
    this.#catchUp();
    this.#discard();
  }

  /** Drops the capture in progress and restarts the trigger, unarmed. */
  #discard(): void {
    this.#collectingFrom = null;
    this.#placedAt = null;
    this.#pastBand = false;
  }

  /** Takes the samples the clock has released since the last call. */
  #catchUp(): void {
    const now = this.#now();
    const due = Math.max(0, this.#owed + (now - this.#clockAt) * (SAMPLE_RATE / 1000));
    this.#clockAt = now;
    this.#owed = due % 1;
    const end = this.#index + Math.min(Math.floor(due), MOST_SAMPLES_PER_CALL);
    while (this.#index < end) {
      this.#index = this.#runState === "Stopped" ? end : this.#collect(end);
    }
    // Only the newest capture of a call can ever be read, so only it takes its samples.
    if (this.#completed !== null) {
      this.#latest = this.#completed();
      this.#completed = null;
    }
  }

  /** Feeds the capture in progress the samples up to `end`; returns the index it got to. */
  #collect(end: number): number {
    const from = (this.#collectingFrom ??= this.#index);
    if (this.#placedAt !== null) {
      const done = Math.min(end, this.#placedAt + RECORD_LENGTH);
      for (let index = this.#index; index < done; index += 1) this.#fires(index);
      if (done === this.#placedAt + RECORD_LENGTH) this.#complete(this.#placedAt, false);
      return done;
    }
    const limit = Math.min(end, from + COLLECTED_AT_MOST);
    for (let index = this.#index; index < limit; index += 1) {
      // An event places time zero only once the pre-trigger samples have filled.
      if (this.#fires(index) && index - from >= PRE_TRIGGER) {
        this.#placedAt = index - PRE_TRIGGER;
        return index + 1;
      }
    }
    // Auto: with no event by then, the latest record length becomes an untriggered capture.
    if (limit === from + COLLECTED_AT_MOST) this.#complete(from + PRE_TRIGGER, true);
    return limit;
  }

  /** Whether the trigger channel's sample at `index` is a rising trigger event. */
  #fires(index: number): boolean {
    const volts = this.#clipped(this.#trigger.source, index);
    if (volts <= Math.fround(this.#trigger.level - HYSTERESIS)) {
      this.#pastBand = true;
    } else if (this.#pastBand && volts >= Math.fround(this.#trigger.level)) {
      this.#pastBand = false;
      return true;
    }
    return false;
  }

  /** Completes the capture in progress as the record from `firstIndex`. */
  #complete(firstIndex: number, untriggered: boolean): void {
    this.#completed = () => this.#capture(firstIndex, untriggered);
    this.#collectingFrom = null;
    this.#placedAt = null;
    if (this.#runState === "Armed-single") {
      this.#runState = "Stopped";
      this.#pastBand = false; // As the engine's discard() after a Single's capture.
    }
  }

  /** The capture from `firstIndex`, with the samples of every enabled channel. */
  #capture(firstIndex: number, untriggered: boolean): Capture {
    const samples = new Map<ChannelNumber, Float32Array>();
    for (const channel of CHANNELS.filter((n) => this.isEnabled(n))) {
      const values = new Float32Array(RECORD_LENGTH);
      for (let at = 0; at < RECORD_LENGTH; at += 1) {
        values[at] = this.#clipped(channel, firstIndex + at);
      }
      samples.set(channel, values);
    }
    const preamble = {
      sampleRate: SAMPLE_RATE,
      recordLength: RECORD_LENGTH,
      scale: SCALE,
      offset: 0,
      timeZero: PRE_TRIGGER,
      untriggered,
    };
    return { firstIndex, preamble, samples };
  }

  /** Channel `channel`'s sample at `index` as a float32, held to the input range. */
  #clipped(channel: ChannelNumber, index: number): number {
    const volts = Math.fround(this.#generator(channel).sample(index));
    return Math.min(Math.max(volts, -RANGE_LIMIT), RANGE_LIMIT);
  }

  #generator(channel: ChannelNumber): Generator {
    const generator = this.#generators[channel - 1];
    if (generator === undefined) throw new RangeError(`no channel ${String(channel)}`);
    return generator;
  }
}
