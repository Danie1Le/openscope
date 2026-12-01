/**
 * The Simulated engine's Generators (GLOSSARY.md): a second implementation of the engine's rules
 * in src/openscope/generator.cpp (ADR 0005). A Generator's output is a function of its seed, the
 * settings it was given and the sample indexes they took effect at, and the sample index
 * (ADR 0003), so the same seed and calls give the same samples on every run.
 */

/** The shape a Generator produces, as the `SOURce<n>:FUNCtion` keyword's short form. */
export type GeneratorFunction = "SIN" | "SQU" | "TRI" | "RAMP" | "DC" | "NOIS";

/** What a Generator is set to produce (`SOURce<n>:...`). */
export interface GeneratorSettings {
  readonly function: GeneratorFunction;
  /** Cycles per second of the periodic functions. */
  readonly frequency: number;
  /** Volts peak to peak: the signal swings from offset - amplitude/2 to offset + amplitude/2. */
  readonly amplitude: number;
  /** Volts added to the whole signal. */
  readonly offset: number;
  /** RMS volts of Gaussian noise added to the signal. */
  readonly noise: number;
}

/** The `*RST` settings. */
export const DEFAULT_GENERATOR: GeneratorSettings = {
  function: "SIN",
  frequency: 1000,
  amplitude: 2,
  offset: 0,
  noise: 0,
};

/** A `GLITch` Fault: a short spike added to a Generator's signal (`SOURce<n>:FAULt`). */
export interface Glitch {
  /** The first sample index it covers. */
  readonly start: number;
  /** Sample indexes it covers. */
  readonly duration: number;
  /** Volts added to each sample it covers. */
  readonly magnitude: number;
}

/** Samples per second on the Simulated engine's sample clock, the `*RST` `ACQ:SRAT`. */
export const SAMPLE_RATE = 1e6;

/** The simulated signal producer feeding one channel. */
export class Generator {
  /**
   * Keys of three independent random streams drawn from the seed, so the NOISe function and the
   * added noise never share values.
   */
  readonly #noiseKey: number;
  readonly #radiusKey: number;
  readonly #angleKey: number;
  #settings: GeneratorSettings = DEFAULT_GENERATOR;
  /** The phase is #anchorPhase cycles at #anchorIndex and advances #cyclesPerSample a sample. */
  #anchorIndex = 0;
  #anchorPhase = 0;
  #cyclesPerSample = cyclesPerSample(DEFAULT_GENERATOR.frequency);
  /** The glitches injected and not yet forgotten, in injection order. */
  #glitches: Glitch[] = [];

  /** A Generator at the `*RST` settings with phase zero at sample index 0. */
  constructor(seed: number) {
    const key = (stream: number) => mix(mix(seed) + stream);
    this.#noiseKey = key(1);
    this.#radiusKey = key(2);
    this.#angleKey = key(3);
  }

  /**
   * Applies `settings` from sample index `at` on. The phase at `at` stays what it was, so a
   * change of frequency never puts a jump in the waveform.
   */
  configure(settings: GeneratorSettings, at: number): void {
    this.#anchorPhase = this.#phaseAt(at);
    this.#anchorIndex = at;
    this.#settings = settings;
    this.#cyclesPerSample = cyclesPerSample(settings.frequency);
  }

  /**
   * Adds `glitch` to the signal, first forgetting the glitches that ended before
   * `keepFrom`: the earliest sample index the caller may still ask for.
   */
  inject(glitch: Glitch, keepFrom: number): void {
    this.#glitches = this.#glitches.filter((old) => old.start + old.duration > keepFrom);
    this.#glitches.push(glitch);
  }

  /** What it produces from the last configure call on. */
  get settings(): GeneratorSettings {
    return this.#settings;
  }

  /** The sample at `index`, in volts, before the channel clips it. */
  sample(index: number): number {
    const settings = this.#settings;
    const peak = settings.amplitude / 2;
    let volts = settings.offset;
    if (settings.function === "NOIS") {
      volts += peak * (2 * uniform(this.#noiseKey, index) - 1);
    } else {
      volts += peak * shape(settings.function, this.#phaseAt(index));
    }
    if (settings.noise > 0)
      volts += settings.noise * gaussian(this.#radiusKey, this.#angleKey, index);
    for (const glitch of this.#glitches) {
      if (index >= glitch.start && index < glitch.start + glitch.duration)
        volts += glitch.magnitude;
    }
    return volts;
  }

  #phaseAt(index: number): number {
    return wrapPhase(this.#anchorPhase + (index - this.#anchorIndex) * this.#cyclesPerSample);
  }
}

/** MurmurHash3's 32-bit finaliser: a bijection that spreads every input bit over the output. */
function mix(value: number): number {
  let x = value;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

/**
 * A uniform value in [0, 1) that depends only on the stream's key and the sample index: a
 * counter-based generator, so any sample can be made without making the ones before it.
 */
function uniform(key: number, index: number): number {
  return mix(mix(key + Math.floor(index / 2 ** 32)) + (index >>> 0)) / 2 ** 32;
}

/** A standard normal value for `index` from two streams (Box-Muller). */
function gaussian(radiusKey: number, angleKey: number, index: number): number {
  const radius = 1 - uniform(radiusKey, index); // In (0, 1]: the log is finite.
  const angle = uniform(angleKey, index);
  return Math.sqrt(-2 * Math.log(radius)) * Math.cos(2 * Math.PI * angle);
}

/** Cycles per sample at `frequency`, without the whole cycles that never change the phase. */
function cyclesPerSample(frequency: number): number {
  return (frequency % SAMPLE_RATE) / SAMPLE_RATE;
}

/** `cycles` wrapped into a phase in [0, 1). */
function wrapPhase(cycles: number): number {
  const phase = cycles - Math.floor(cycles);
  return phase < 1 ? phase : 0; // A tiny negative `cycles` rounds up to exactly 1.
}

/** One cycle of `func` at `phase` in [0, 1), scaled to [-1, 1] (docs/scpi-reference.md). */
function shape(func: GeneratorFunction, phase: number): number {
  switch (func) {
    case "SIN":
      return Math.sin(2 * Math.PI * phase);
    case "SQU":
      return phase < 0.5 ? 1 : -1;
    case "TRI":
      if (phase < 0.25) return 4 * phase;
      return phase < 0.75 ? 2 - 4 * phase : 4 * phase - 4;
    case "RAMP":
      return 2 * phase - 1;
    default:
      return 0;
  }
}
