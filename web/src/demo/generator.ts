/**
 * The Simulated engine's Generators (GLOSSARY.md), following src/openscope/generator.cpp
 * (ADR 0005). The output depends only on the settings, the sample indexes they took effect at
 * and the sample index (ADR 0003): the same calls give the same samples.
 */

/** The shape a Generator produces, as the `SOURce<n>:FUNCtion` keyword's short form. */
export type GeneratorFunction = "SIN" | "SQU" | "TRI" | "RAMP" | "DC";

/** What a Generator is set to produce (`SOURce<n>:...`). */
export interface GeneratorSettings {
  /** `SOURce<n>:FUNCtion`. */
  readonly function: GeneratorFunction;
  /** Hertz; DC ignores it. */
  readonly frequency: number;
  /** Volts peak to peak: the signal swings from offset - amplitude/2 to offset + amplitude/2. */
  readonly amplitude: number;
  /** Volts added to the whole signal. */
  readonly offset: number;
}

/** The `*RST` settings. */
export const DEFAULT_GENERATOR: GeneratorSettings = {
  function: "SIN",
  frequency: 1000,
  amplitude: 2,
  offset: 0,
};

/** Samples per second on the Simulated engine's sample clock, the `*RST` `ACQ:SRAT`. */
export const SAMPLE_RATE = 1e6;

/** The simulated signal producer feeding one channel. */
export class Generator {
  #settings: GeneratorSettings = DEFAULT_GENERATOR;
  /** The phase is #anchorPhase cycles at #anchorIndex and advances #cyclesPerSample a sample. */
  #anchorIndex = 0;
  #anchorPhase = 0;
  #cyclesPerSample = cyclesPerSample(DEFAULT_GENERATOR.frequency);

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

  /** The sample at `index`, in volts, before the channel clips it. */
  sample(index: number): number {
    const { function: func, amplitude, offset } = this.#settings;
    return offset + (amplitude / 2) * shape(func, this.#phaseAt(index));
  }

  #phaseAt(index: number): number {
    return wrapPhase(this.#anchorPhase + (index - this.#anchorIndex) * this.#cyclesPerSample);
  }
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
      return 0; // DC is the offset alone.
  }
}
