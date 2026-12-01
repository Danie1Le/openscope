/**
 * Reading what the Simulated engine is sent: mnemonics, in their short or long form with an
 * optional numeric suffix, and parameters, with the engine's error for each wrong one
 * (docs/scpi-reference.md, Headers and Parameters; src/openscope/scpi/command_tree.cpp).
 */
import { type ErrorEntry, isErrorEntry } from "../scpi/errors";
import type { ChannelNumber } from "../scope/frame";
import {
  DATA_OUT_OF_RANGE,
  DATA_TYPE_ERROR,
  ILLEGAL_PARAMETER_VALUE,
  INVALID_SUFFIX,
  MISSING_PARAMETER,
  PARAMETER_NOT_ALLOWED,
} from "./replies";

/** A mnemonic pattern such as `CHANnel<1-4>`: its two forms, upper-case, and its suffix range. */
export interface Mnemonic {
  readonly short: string;
  readonly long: string;
  /** The largest suffix it takes, from 1; 0 when it takes none. */
  readonly maxSuffix: number;
}

/** `pattern` read: the short form in capitals, the rest of the long form in lower case. */
export function mnemonic(pattern: string): Mnemonic {
  const match = /^([A-Z]+)([a-z]*)(?:<1-([1-9])>)?$/.exec(pattern);
  if (match === null) throw new RangeError(`not a mnemonic pattern: ${pattern}`);
  const [, short = "", rest = "", maxSuffix = "0"] = match;
  return { short, long: (short + rest).toUpperCase(), maxSuffix: Number(maxSuffix) };
}

/** What a typed mnemonic with a suffix outside the pattern's range matches as. */
export const OUT_OF_RANGE = "out of range";

/** A typed mnemonic: a letter, then letters, digits and `_`; trailing digits are its suffix. */
const TYPED = /^([A-Za-z][A-Za-z0-9_]*?)([0-9]*)$/;

/**
 * The suffix `typed` (such as `chan2`) gives `pattern`: 1 when left out, 0 when the pattern takes
 * none. OUT_OF_RANGE when only its suffix is outside the range; null when it does not match.
 */
export function matchMnemonic(
  pattern: Mnemonic,
  typed: string,
): number | typeof OUT_OF_RANGE | null {
  const [, name = "", digits = ""] = TYPED.exec(typed) ?? [];
  const upper = name.toUpperCase();
  if (upper !== pattern.short && upper !== pattern.long) return null;
  if (digits === "") return pattern.maxSuffix > 0 ? 1 : 0;
  if (pattern.maxSuffix === 0) return null; // A suffix on a mnemonic that takes none.
  const suffix = Number(digits);
  return suffix >= 1 && suffix <= pattern.maxSuffix ? suffix : OUT_OF_RANGE;
}

/** Reads one parameter's text, or undefined when it was not sent, into its value or its error. */
export type Rule<T> = (text: string | undefined) => T | ErrorEntry;

/** IEEE 488.2 white space, as a regular expression class: any byte from 0x00 to 0x20 but `\n`. */
export const WHITE_SPACE = "[\\0-\\t\\v- ]";

/** A decimal number, then any unit suffix behind optional white space. */
const NUMBER = new RegExp(
  `^([+-]?(?:[0-9]+\\.?[0-9]*|\\.[0-9]+)(?:E[+-]?[0-9]+)?)${WHITE_SPACE}*([A-Z]*)$`,
  "i",
);

/**
 * A number from `min` to `max`. shortcut: it takes no unit suffix (the engine takes `1kHz`), as
 * the demo sends none, so any suffix reports -131; and a number too small for a double (`1E-999`)
 * reads as 0, where the engine reports -222.
 */
export function decimal(min: number, max: number): Rule<number> {
  return (text) => {
    if (text === undefined) return MISSING_PARAMETER;
    const [, number, suffix] = NUMBER.exec(text) ?? [];
    if (number === undefined) return DATA_TYPE_ERROR;
    if (suffix !== "") return INVALID_SUFFIX;
    const value = Number(number);
    return value >= min && value <= max ? value : DATA_OUT_OF_RANGE;
  };
}

/** `ON`, `OFF`, or a number that rounds (half away from zero) to non-zero for `ON`. */
export const boolean: Rule<boolean> = (text) => {
  if (text === undefined) return MISSING_PARAMETER;
  const word = text.toUpperCase();
  if (word === "ON" || word === "OFF") return word === "ON";
  const [, number, suffix] = NUMBER.exec(text) ?? [];
  if (number === undefined) return TYPED.test(text) ? ILLEGAL_PARAMETER_VALUE : DATA_TYPE_ERROR;
  if (suffix !== "") return INVALID_SUFFIX;
  const value = Math.abs(Number(number));
  return Number.isFinite(value) ? value >= 0.5 : DATA_OUT_OF_RANGE;
};

/** A keyword parameter: `read` gives a typed mnemonic's value, or null for any other keyword. */
function keywordRule<T>(read: (typed: string) => T | null): Rule<T> {
  return (text) => {
    if (text === undefined) return MISSING_PARAMETER;
    if (!TYPED.test(text)) return DATA_TYPE_ERROR;
    return read(text) ?? ILLEGAL_PARAMETER_VALUE;
  };
}

/** One of `choices`, keyed by mnemonic pattern (`{ SINusoid: "SIN" }`): its value. */
export function keyword<T>(choices: Readonly<Record<string, T>>): Rule<T> {
  const patterns = Object.entries(choices).map(([pattern, value]) => ({
    pattern: mnemonic(pattern),
    value,
  }));
  return keywordRule(
    (typed) => patterns.find(({ pattern }) => matchMnemonic(pattern, typed) === 0)?.value ?? null,
  );
}

const CHANNEL = mnemonic("CHANnel<1-4>");

/** `CHANnel<1-4>`: the channel it names. */
export const channel: Rule<ChannelNumber> = keywordRule((typed) => {
  const suffix = matchMnemonic(CHANNEL, typed);
  return typeof suffix === "number" ? (suffix as ChannelNumber) : null;
});

/** `rule`, for a parameter that may be left out and then takes `fallback`. */
export function optional<T>(rule: Rule<T>, fallback: T): Rule<T> {
  return (text) => (text === undefined ? fallback : rule(text));
}

/**
 * The values of `texts`, the parameters sent, read by `rules`, or the first error. As on the
 * engine, the count is checked before any value: more than `rules` reports -108, and a required
 * parameter left out -109, whatever the values.
 */
export function convert<T extends readonly unknown[]>(
  texts: readonly string[],
  rules: { readonly [K in keyof T]: Rule<T[K]> },
): T | ErrorEntry {
  if (texts.length > rules.length) return PARAMETER_NOT_ALLOWED;
  const values: unknown[] = rules.map((rule: Rule<unknown>, at) => rule(texts[at]));
  if (values.includes(MISSING_PARAMETER)) return MISSING_PARAMETER;
  return values.find(isErrorEntry) ?? (values as unknown as T);
}
