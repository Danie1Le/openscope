/** A Session of the Simulated engine (GLOSSARY.md, ADR 0002). */
import type { ErrorEntry } from "../scpi/errors";
import { QUEUE_DEPTH } from "../scpi/socket";
import type { ChannelNumber } from "../scope/frame";
import { NO_ERROR, QUEUE_OVERFLOW } from "./replies";

/** One connected client's state: its error queue and `WAVeform:SOURce`. */
export class Session {
  /** The channel `WAV:PRE?` and `WAV:DATA?` read. */
  waveformSource: ChannelNumber = 1;
  readonly #errors: ErrorEntry[] = [];

  /** Queues `entry`. A full queue keeps its oldest entries and ends in -350. */
  pushError(entry: ErrorEntry): void {
    if (this.#errors.length < QUEUE_DEPTH) this.#errors.push(entry);
    else this.#errors[QUEUE_DEPTH - 1] = QUEUE_OVERFLOW;
  }

  /** Removes and returns the oldest entry, or NO_ERROR. */
  nextError(): ErrorEntry {
    return this.#errors.shift() ?? NO_ERROR;
  }
}
