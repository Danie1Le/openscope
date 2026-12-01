/**
 * How the Simulated engine writes replies, byte for byte as the engine does, and the error-queue
 * entries it reports (src/openscope/scpi/response.hpp, src/openscope/scpi_error.hpp,
 * docs/scpi-reference.md). `errorReply` (scpi/errors.ts) writes an entry as `SYST:ERR?` replies it.
 */
import type { ErrorEntry } from "../scpi/errors";
import type { Preamble } from "../scope/frame";

/**
 * `value` in the shortest form that reads back as the same number, with an upper-case exponent of
 * at least two digits: `1000`, `0.001`, `1E+06`, `2.5E-07`. Like the engine's `std::format("{}")`,
 * it takes the shorter of the fixed and scientific forms, the fixed one on a tie.
 */
export function formatReal(value: number): string {
  const [mantissa = "", exponentText = ""] = Math.abs(value).toExponential().split("e");
  const digits = mantissa.replace(".", "");
  const exponent = Number(exponentText);
  const sign = value < 0 ? "-" : "";
  const power = String(Math.abs(exponent)).padStart(2, "0");
  const scientific = `${mantissa}E${exponent < 0 ? "-" : "+"}${power}`;
  let fixed: string;
  if (exponent < 0) {
    fixed = `0.${"0".repeat(-exponent - 1)}${digits}`;
  } else if (exponent + 1 >= digits.length) {
    fixed = digits.padEnd(exponent + 1, "0");
  } else {
    fixed = `${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
  }
  if (scientific.length < fixed.length) return sign + scientific;
  // Past 2^53 the engine's `to_chars` writes the integer's exact digits, not the shortest ones
  // padded with zeros.
  return sign + (Math.abs(value) >= 2 ** 53 ? BigInt(Math.abs(value)).toString() : fixed);
}

/** The `WAV:PRE?` reply: sample rate, points, scale, offset, time-zero sample, untriggered. */
export function preambleReply(preamble: Preamble): string {
  const { sampleRate, recordLength, scale, offset, timeZero, untriggered } = preamble;
  const fields = [formatReal(sampleRate), recordLength, formatReal(scale), formatReal(offset)];
  return [...fields, timeZero, untriggered ? 1 : 0].join(",");
}

/** The largest block the engine writes (`kMaxBlockBytes`): its length must fit nine digits. */
const MAX_BLOCK_BYTES = 999_999_999;

/** `values` as `WAV:FORM REAL` writes them: `#<n><length>`, then 4 bytes each, LSB first. */
export function float32Block(values: Float32Array): Uint8Array {
  if (values.length * 4 > MAX_BLOCK_BYTES) {
    throw new RangeError(
      `block of ${String(values.length * 4)} bytes is over ${String(MAX_BLOCK_BYTES)}`,
    );
  }
  const length = String(values.length * 4);
  const header = new TextEncoder().encode(`#${String(length.length)}${length}`);
  const block = new Uint8Array(header.length + values.length * 4);
  block.set(header);
  const view = new DataView(block.buffer, header.length);
  values.forEach((value, at) => {
    view.setFloat32(at * 4, value, true);
  });
  return block;
}

/** What `SYST:ERR?` replies on an empty error queue. */
export const NO_ERROR: ErrorEntry = { code: 0, message: "No error" };
/** A number where a keyword belongs, a keyword where a number belongs, or neither. */
export const DATA_TYPE_ERROR: ErrorEntry = { code: -104, message: "Data type error" };
export const PARAMETER_NOT_ALLOWED: ErrorEntry = { code: -108, message: "Parameter not allowed" };
export const MISSING_PARAMETER: ErrorEntry = { code: -109, message: "Missing parameter" };
/** No command matches the header, including a suffix on a mnemonic that takes none. */
export const UNDEFINED_HEADER: ErrorEntry = { code: -113, message: "Undefined header" };
/** The header matches a command except for a suffix outside its range (`CHAN5`). */
export const HEADER_SUFFIX_OUT_OF_RANGE: ErrorEntry = {
  code: -114,
  message: "Header suffix out of range",
};
export const INVALID_SUFFIX: ErrorEntry = { code: -131, message: "Invalid suffix" };
/** A query reads a channel that is not in the latest capture. */
export const SETTINGS_CONFLICT: ErrorEntry = { code: -221, message: "Settings conflict" };
export const DATA_OUT_OF_RANGE: ErrorEntry = { code: -222, message: "Data out of range" };
/** A keyword that is not one of the parameter's choices. */
export const ILLEGAL_PARAMETER_VALUE: ErrorEntry = {
  code: -224,
  message: "Illegal parameter value",
};
/** A query reads capture data before the first capture has completed. */
export const DATA_CORRUPT_OR_STALE: ErrorEntry = { code: -230, message: "Data corrupt or stale" };
/** Recorded in place of the newest entry when a Session's error queue is full. */
export const QUEUE_OVERFLOW: ErrorEntry = { code: -350, message: "Queue overflow" };
