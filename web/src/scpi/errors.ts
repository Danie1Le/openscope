/** What the SCPI client throws, and the error-queue entries the instrument reports. */

/** The most entries a Session's error queue holds (docs/scpi-reference.md, Error queue). */
export const QUEUE_DEPTH = 20;

/** One entry of a Session's error queue, as `SYST:ERR?` replies it: `<code>,"<message>"`. */
export interface ErrorEntry {
  readonly code: number;
  readonly message: string;
}

/** Whether `value` is an ErrorEntry rather than some other value, such as a reply or an array. */
export function isErrorEntry(value: unknown): value is ErrorEntry {
  return typeof value === "object" && value !== null && "code" in value;
}

/** `entry` as `SYST:ERR?` replies it: `<code>,"<message>"` (src/openscope/scpi_error.hpp). */
export function errorReply(entry: ErrorEntry): string {
  return `${String(entry.code)},"${entry.message}"`;
}

/**
 * The instrument sent something that is not the reply the client expected, such as a bad block
 * header. The client closes the connection after one: it no longer knows which line a reply
 * answers.
 */
export class ProtocolError extends Error {
  override readonly name = "ProtocolError";
}

/** The connection is closed, could not be opened, or was lost. */
export class ConnectionError extends Error {
  override readonly name = "ConnectionError";
}

/** A line's reply did not arrive whole within the timeout. The client closes the connection. */
export class ReplyTimeoutError extends Error {
  override readonly name = "ReplyTimeoutError";
}

/**
 * The instrument queued errors while it ran a line, such as `-113,"Undefined header"`.
 * `errors` holds every entry queued, oldest (the first cause) first. `reply` is what the line
 * replied before the error stopped it, or null when it replied nothing (docs/scpi-reference.md,
 * Several commands on one line).
 */
export class ScpiError extends Error {
  override readonly name = "ScpiError";

  constructor(
    readonly errors: readonly [ErrorEntry, ...ErrorEntry[]],
    readonly reply: Uint8Array | null,
  ) {
    const [first] = errors;
    const more = errors.length > 1 ? ` (and ${String(errors.length - 1)} more)` : "";
    super(`${errorReply(first)}${more}`);
  }
}

const ERROR_ENTRY = /^([+-]?[0-9]+),"((?:[^"]|"")*)"$/;
/**
 * The longest entry read as one: SCPI-99 caps an error message at 255 characters, so this leaves
 * room for the code and quotes doubled inside. It spares decoding a megabyte waveform reply,
 * which the client tests every reply against, to find it is not an entry.
 */
const MAX_ENTRY_BYTES = 1024;

/** The error-queue entry `field` holds, or null when it is not one. */
export function parseErrorEntry(field: Uint8Array): ErrorEntry | null {
  if (field.length > MAX_ENTRY_BYTES) return null;
  const match = ERROR_ENTRY.exec(new TextDecoder().decode(field));
  if (match === null) return null;
  const [, code = "", message = ""] = match;
  return { code: Number(code), message: message.replaceAll('""', '"') };
}
