/** Test helpers that build the bytes the engine sends. */

/** A `WAV:PRE?` reply for a record of 4 samples at 1 MS/s, 1 V/div, offset 0, time zero at 2. */
export const PREAMBLE = "1E+06,4,1,0,2,0";

/** `parts` joined into one byte array: strings as ASCII, byte arrays as they are. */
export function bytes(...parts: (string | Uint8Array)[]): Uint8Array {
  const encoded = parts.map((part) => (typeof part === "string" ? ascii(part) : part));
  const joined = new Uint8Array(encoded.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of encoded) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

/** A definite-length block holding `data`, as `WAV:DATA?` writes it: `#<n><length><data>`. */
export function block(data: Uint8Array): Uint8Array {
  const length = String(data.length);
  return bytes(`#${String(length.length)}${length}`, data);
}

/** `values` as little-endian float32, the `WAV:FORM REAL` layout. */
export function float32Bytes(values: readonly number[]): Uint8Array {
  const data = new Uint8Array(values.length * 4);
  const view = new DataView(data.buffer);
  values.forEach((value, index) => {
    view.setFloat32(index * 4, value, true);
  });
  return data;
}

/** The fields as text, to compare in assertions. */
export function texts(fields: readonly Uint8Array[]): string[] {
  return fields.map((field) => new TextDecoder("latin1").decode(field));
}

function ascii(text: string): Uint8Array {
  return Uint8Array.from(text, (character) => character.charCodeAt(0));
}
