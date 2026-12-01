/**
 * The Simulated engine's core (GLOSSARY.md, ADR 0005): four Generators sampled on a virtual
 * 1 MS/s sample clock, the rising-edge Auto trigger, captures and run control, at the engine's
 * `*RST` settings and following its rules (docs/scpi-reference.md; src/openscope/
 * capture_assembler.cpp). It takes no SCPI: the SCPI front drives these methods.
 *
 * Nothing runs on a timer. Each call first catches the sample clock up with the injected clock,
 * so a command takes effect at the next sample index, as on the engine.
 */
import { CHANNELS, type ChannelNumber, type Preamble } from "../scope/frame";
import { Generator, type GeneratorSettings, SAMPLE_RATE } from "./generator";

/** Sample indexes per capture, the `*RST` `ACQ:POIN`. */
export const RECORD_LENGTH = 10_000;
/** The time-zero sample at the 50 % trigger position: round(0.5 x (10000 - 1)). */
export const PRE_TRIGGER = 5000;
/** Volts per division and offset of every channel, the `*RST` `CHAN<n>:SCAL` and `OFFS`. */
const SCALE = 1;
const OFFSET = 0;
/** The input range: the offset plus or minus four divisions; samples beyond it are clipped. */
const LOWEST = OFFSET - 4 * SCALE;
const HIGHEST = OFFSET + 4 * SCALE;
/** The trigger's hysteresis band, 0.1 division of the trigger channel. */
const HYSTERESIS = 0.1 * SCALE;
/** An Auto capture collects at most this many samples before it completes untriggered. */
const COLLECTED_AT_MOST = RECORD_LENGTH + PRE_TRIGGER;
/**
 * The most samples one call catches up. The wall clock may run further ahead (a page in a
 * background tab); those samples are skipped and the sample clock runs behind (GLOSSARY.md:
 * Skipped samples), so no capture has a gap.
 */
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

/** Where a completed capture lies, before it takes its samples. */
interface Completed {
  readonly firstIndex: number;
  readonly untriggered: boolean;
}

/** The trigger settings the demo sets (`TRIGger:SOURce`, `TRIGger:LEVel`). */
export interface TriggerSettings {
  readonly source: ChannelNumber;
  /** Volts. */
  readonly level: number;
}

/** The Simulated engine's seams: its seed and the clock that paces its sample clock. */
export interface SimulatedEngineOptions {
  /** Seeds the Generators' noise; the same seed gives the same samples. */
  readonly seed?: number;
  /** Milliseconds on a monotonic clock; performance.now by default. */
  readonly now?: () => number;
}

/** A stand-in for the engine, at its `*RST` state: Running, CH1 enabled, triggering on CH1 at 0 V. */
export class SimulatedEngine {
  readonly #now: () => number;
  readonly #generators: Generator[];
  readonly #enabled: boolean[] = CHANNELS.map((channel) => channel === 1);
  #trigger: TriggerSettings = { source: 1, level: 0 };
  #runState: RunState = "Running";
  #latest: Capture | null = null;
  /** The newest capture this call completed, until it takes its samples. */
  #completed: Completed | null = null;

  /** The next sample index, and the clock reading and fraction of a sample it was released at. */
  #index = 0;
  #clockAt: number;
  #owed = 0;

  /** Where the capture in progress started collecting, or null when none is. */
  #collectingFrom: number | null = null;
  /** Its first sample index, once a trigger event has placed it. */
  #placedAt: number | null = null;
  /** True once the trigger channel has passed the band below the level since the last event. */
  #armed = false;

  constructor({ seed = 1, now = () => performance.now() }: SimulatedEngineOptions = {}) {
    this.#now = now;
    this.#clockAt = now();
    // One seed per Generator, derived as the engine derives them (instrument.cpp).
    this.#generators = CHANNELS.map(
      (channel) => new Generator(seed * CHANNELS.length + channel - 1),
    );
  }

  /** The run state, after catching up. */
  runState(): RunState {
    this.#catchUp();
    return this.#runState;
  }

  /** The latest capture, after catching up; null before the first completes. */
  latestCapture(): Capture | null {
    this.#catchUp();
    return this.#latest;
  }

  /** Whether `channel` is enabled (`CHANnel<n>:DISPlay?`). */
  isEnabled(channel: ChannelNumber): boolean {
    return this.#enabled[channel - 1] ?? false;
  }

  /** Enables or disables `channel` (`CHANnel<n>:DISPlay`). Drops the capture in progress. */
  setEnabled(channel: ChannelNumber, enabled: boolean): void {
    this.#settingChanged();
    this.#enabled[channel - 1] = enabled;
  }

  /** Changes some of Generator `channel`'s settings (`SOURce<n>:...`) from the next sample index. */
  setGenerator(channel: ChannelNumber, change: Partial<GeneratorSettings>): void {
    this.#settingChanged();
    const generator = this.#generator(channel);
    generator.configure({ ...generator.settings, ...change }, this.#index);
  }

  /** Changes the trigger source or level. Drops the capture in progress. */
  setTrigger(change: Partial<TriggerSettings>): void {
    this.#settingChanged();
    this.#trigger = { ...this.#trigger, ...change };
  }

  /** Enters Running, keeping a capture already in progress (`RUN`). */
  run(): void {
    this.#catchUp();
    this.#runState = "Running";
  }

  /** Enters Stopped and drops the capture in progress; the latest capture stays (`STOP`). */
  stop(): void {
    this.#catchUp();
    this.#discard();
    this.#runState = "Stopped";
  }

  /** Arms one capture from the next sample index, then stops (`SINGle`). */
  single(): void {
    this.#catchUp();
    this.#discard();
    this.#runState = "Armed-single";
  }

  /**
   * Adds a glitch of `magnitude` volts over `duration` samples to Generator `channel` from the
   * next sample index (`SOURce<n>:FAULt GLITch`; the defaults are the engine's). It keeps the
   * capture in progress, which is meant to show it.
   */
  injectGlitch(channel: ChannelNumber, magnitude = 2, duration = 1): void {
    this.#catchUp();
    // No capture still to be made reaches further back than a whole Auto capture's collection.
    const keepFrom = this.#index - COLLECTED_AT_MOST;
    this.#generator(channel).inject({ start: this.#index, duration, magnitude }, keepFrom);
  }

  /** Catches up, then drops the capture in progress and restarts the trigger. */
  #settingChanged(): void {
    this.#catchUp();
    this.#discard();
  }

  #discard(): void {
    this.#collectingFrom = null;
    this.#placedAt = null;
    this.#armed = false;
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
      this.#latest = this.#take(this.#completed);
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
      this.#armed = true;
    } else if (this.#armed && volts >= Math.fround(this.#trigger.level)) {
      this.#armed = false;
      return true;
    }
    return false;
  }

  /** Completes the capture in progress as the record from `firstIndex`. */
  #complete(firstIndex: number, untriggered: boolean): void {
    this.#completed = { firstIndex, untriggered };
    this.#collectingFrom = null;
    this.#placedAt = null;
    if (this.#runState === "Armed-single") {
      this.#discard();
      this.#runState = "Stopped";
    }
  }

  /** The completed capture `completed`, with the samples of every enabled channel. */
  #take({ firstIndex, untriggered }: Completed): Capture {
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
      offset: OFFSET,
      timeZero: PRE_TRIGGER,
      untriggered,
    };
    return { firstIndex, preamble, samples };
  }

  /** Channel `channel`'s sample at `index` as a float32, held to the input range. */
  #clipped(channel: ChannelNumber, index: number): number {
    return Math.min(Math.max(Math.fround(this.#generator(channel).sample(index)), LOWEST), HIGHEST);
  }

  #generator(channel: ChannelNumber): Generator {
    const generator = this.#generators[channel - 1];
    if (generator === undefined) throw new RangeError(`no channel ${String(channel)}`);
    return generator;
  }
}
