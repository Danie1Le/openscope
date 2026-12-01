/** A Session of the Simulated engine (GLOSSARY.md, ADR 0002). */
import type { ErrorEntry } from "../scpi/errors";
import { QUEUE_DEPTH } from "../scpi/socket";
import { NO_ERROR, QUEUE_OVERFLOW } from "./replies";

/** One connected client's state: its error queue (docs/scpi-reference.md, Error queue). */
export class Session {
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
