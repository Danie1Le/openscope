/**
 * Reading the reply the engine sends for one line: the replies of the line's queries joined with
 * `;` (docs/scpi-reference.md, Several commands on one line). The rules mirror the Python
 * client's `transport.read_response`.
 */
import { ProtocolError } from "./errors";

export const SEMICOLON = 0x3b;
const HASH = 0x23;
const DOUBLE_QUOTE = 0x22;
const SINGLE_QUOTE = 0x27;
const ZERO = 0x30;
const NINE = 0x39;

/**
 * The fields of `reply`: the reply of each query on the line, in order, as views of `reply`.
 *
 * A `;` separates fields only outside quoted strings (`"..."` or `'...'`, a doubled quote
 * standing for itself) and outside definite-length blocks (`#<n><length><bytes>`), whose bytes
 * may take any value. Throws ProtocolError for a string the reply ends inside, a malformed
 * block (including one whose length runs past the end of the reply), or more than `maxFields`
 * fields: the caller knows how many queries its line holds, and a peer that is not the engine
 * could otherwise turn 64 MiB of `;` into tens of millions of views.
 */
export function splitReply(reply: Uint8Array, maxFields: number): Uint8Array[] {
  const fields: Uint8Array[] = [];
  let start = 0;
  let position = 0;
  while (position < reply.length) {
    const byte = reply[position];
    if (byte === SEMICOLON) {
      if (fields.length + 1 === maxFields) {
        throw new ProtocolError(`a reply of more than ${String(maxFields)} fields`);
      }
      fields.push(reply.subarray(start, position));
      start = position + 1;
      position = start;
    } else if (byte === DOUBLE_QUOTE || byte === SINGLE_QUOTE) {
      const end = reply.indexOf(byte, position + 1);
      if (end < 0) throw new ProtocolError(`a reply that ends inside a string: ${preview(reply)}`);
      position = end + 1; // A doubled quote closes the string and opens the next one.
    } else if (byte === HASH) {
      position = blockExtent(reply, position).end;
    } else {
      position += 1;
    }
  }
  fields.push(reply.subarray(start));
  return fields;
}

/** The data of `field`, which must be one definite-length block and nothing else. */
export function blockPayload(field: Uint8Array): Uint8Array {
  if (field[0] !== HASH) throw new ProtocolError(`expected a binary block, got ${preview(field)}`);
  const { start, end } = blockExtent(field, 0);
  if (end !== field.length) {
    throw new ProtocolError(`bytes after a binary block: ${preview(field.subarray(end))}`);
  }
  return field.subarray(start, end);
}

/** Little-endian IEEE 754 float32 values, as `WAV:FORM REAL` writes samples. */
export function float32Values(data: Uint8Array): Float32Array {
  if (data.length % 4 !== 0) {
    throw new ProtocolError(`a float32 block of ${String(data.length)} bytes, not a multiple of 4`);
  }
  // One copy (the data need not start on a 4-byte boundary) read in the host's byte order, which
  // is little-endian on every platform browsers run on; the engine sends little-endian too.
  if (!LITTLE_ENDIAN_HOST) throw new Error("float32 decoding needs a little-endian host");
  return new Float32Array(data.slice().buffer);
}

const LITTLE_ENDIAN_HOST = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** `field` as text. Throws ProtocolError for a byte outside ASCII. */
export function text(field: Uint8Array): string {
  if (field.some((byte) => byte > 0x7f)) {
    throw new ProtocolError(`a reply that is not ASCII text: ${preview(field)}`);
  }
  return new TextDecoder().decode(field);
}

/**
 * Where the data of the block whose `#` is at `hash` starts and ends. Only definite-length blocks
 * are allowed (`#`, a digit n from 1 to 9, n digits of length): the engine never sends `#0`.
 */
function blockExtent(reply: Uint8Array, hash: number): { start: number; end: number } {
  const count = (reply[hash + 1] ?? 0) - ZERO;
  const digits = reply.subarray(hash + 2, hash + 2 + count);
  if (count < 1 || count > 9 || digits.length < count || !digits.every(isDigit)) {
    throw new ProtocolError(`not a definite-length block header: ${preview(reply, hash)}`);
  }
  const start = hash + 2 + count;
  const end = start + Number(new TextDecoder().decode(digits));
  if (end > reply.length) {
    throw new ProtocolError(
      `a block of ${String(end - start)} bytes runs past the end of the reply (${String(reply.length)} bytes)`,
    );
  }
  return { start, end };
}

function isDigit(byte: number): boolean {
  return byte >= ZERO && byte <= NINE;
}

/** The first bytes of `data` from `from`, for an error message. */
function preview(data: Uint8Array, from = 0): string {
  return JSON.stringify(String.fromCharCode(...data.subarray(from, from + 40)));
}
