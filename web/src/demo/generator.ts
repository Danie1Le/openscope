/**
 * The Simulated engine's Generators (GLOSSARY.md), following src/openscope/generator.cpp
 * (ADR 0005). The output depends only on the seed, the settings, the sample indexes they took
 * effect at and the sample index (ADR 0003): the same seed and calls give the same samples.
 */

/** The shape a Generator produces, as the `SOURce<n>:FUNCtion` keyword's short form. */
export type GeneratorFunction = "SIN" | "SQU" | "TRI" | "RAMP" | "DC" | "NOIS";

/** What a Generator is set to produce (`SOURce<n>:...`). */
export interface GeneratorSettings {
  /** `SOURce<n>:FUNCtion`. */
  readonly function: GeneratorFunction;
  /** Hertz; DC and NOISe ignore it. */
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

/** A `GLITch` Fault: `magnitude` volts added to `duration` samples from index `start`. */
export interface Glitch {
  readonly start: number;
  readonly duration: number;
  readonly magnitude: number;
}

/** Samples per second on the Simulated engine's sample clock, the `*RST` `ACQ:SRAT`. */
export const SAMPLE_RATE = 1e6;

/** The simulated signal producer feeding one channel. */
export class Generator {
  /** Independent random streams, so the NOISe function and the added noise share no values. */
  readonly #noiseKey: number;
  readonly #radiusKey: number;
  readonly #angleKey: number;
  #settings: GeneratorSettings = DEFAULT_GENERATOR;
  /** The phase is #anchorPhase cycles at #anchorIndex and advances #cyclesPerSample a sample. */
  #anchorIndex = 0;
  #anchorPhase = 0;
  #cyclesPerSample = cyclesPerSample(DEFAULT_GENERATOR.frequency);
  #glitches: Glitch[] = [];

  /** A Generator at the `*RST` settings with phase zero at sample index 0. */
  constructor(seed: number) {
    const key = (stream: number) => mix(mix(seed) + stream);
    this.#noiseKey = key(1);
    this.#radiusKey = key(2);
    this.#angleKey = key(3);
  }

  /**
   * Applies `change` from sample index `at` on, keeping the phase at `at` (no jump). It keeps one
   * set of settings, so indexes before `at` then read as if the change had always been there.
   */
  configure(change: Partial<GeneratorSettings>, at: number): void {
    this.#anchorPhase = this.#phaseAt(at);
    this.#anchorIndex = at;
    this.#settings = { ...this.#settings, ...change };
    this.#cyclesPerSample = cyclesPerSample(this.#settings.frequency);
  }

  /** Adds `glitch`, forgetting those that ended before `keepFrom`, the earliest index still read. */
  inject(glitch: Glitch, keepFrom: number): void {
    this.#glitches = this.#glitches.filter((old) => glitchEnd(old) > keepFrom);
    this.#glitches.push(glitch);
  }

  /** The sample at `index`, in volts, before the channel clips it. */
  sample(index: number): number {
    const { function: func, amplitude, offset, noise } = this.#settings;
    const wave =
      func === "NOIS" ? 2 * uniform(this.#noiseKey, index) - 1 : shape(func, this.#phaseAt(index));
    let volts = offset + (amplitude / 2) * wave;
    if (noise > 0) volts += noise * gaussian(this.#radiusKey, this.#angleKey, index);
    for (const glitch of this.#glitches) {
      if (glitchCovers(glitch, index)) volts += glitch.magnitude;
    }
    return volts;
  }

  #phaseAt(index: number): number {
    return wrapPhase(this.#anchorPhase + (index - this.#anchorIndex) * this.#cyclesPerSample);
  }
}

/** The first sample index after `glitch`, like the engine's `Fault::end()`. */
function glitchEnd(glitch: Glitch): number {
  return glitch.start + glitch.duration;
}

/** Whether `glitch` adds its magnitude at `index`, like the engine's `Fault::apply()`. */
function glitchCovers(glitch: Glitch, index: number): boolean {
  return index >= glitch.start && index < glitchEnd(glitch);
}

/** MurmurHash3's 32-bit finaliser: a bijection that spreads every input bit over the output. */
function mix(value: number): number {
  let x = value;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

/**
 * A uniform value in [0, 1) from the stream's key and the sample index alone: counter-based, so
 * any sample can be made without making the ones before it.
 */
function uniform(key: number, index: number): number {
  return mix(mix(key + Math.floor(index / 2 ** 32)) + (index >>> 0)) / 2 ** 32;
}

/** A standard normal value for `index` from two streams (Box-Muller). */
function gaussian(radiusKey: number, angleKey: number, index: number): number {
  const radius = 1 - uniform(radiusKey, index); // In (0, 1]: the log is finite.
  return Math.sqrt(-2 * Math.log(radius)) * Math.cos(2 * Math.PI * uniform(angleKey, index));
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
    case "DC":
    case "NOIS":
      return 0; // DC is the offset alone; sample() makes NOISe.
  }
}
