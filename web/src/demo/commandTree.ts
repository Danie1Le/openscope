/**
 * Running the Simulated engine's SCPI lines as the engine's CommandTree does
 * (src/openscope/scpi/command_tree.cpp; docs/scpi-reference.md, Headers and Several commands on
 * one line): `;`-separated commands, compound header paths, the replies joined with `;`, and an
 * error that stops the line.
 *
 * shortcut: it has no syntax check (-102): a malformed command, an empty one included, is an
 * undefined header (-113) when the line reaches it, after the commands before it have run. The
 * display and the demo page send no malformed lines.
 *
 * shortcut: it does not read quoted strings. A `,` or `;` inside quotes still splits, so
 * `CHAN1:DISP "a,b"` is a -108 (parameter not allowed) here, where the engine reads one string
 * and answers -104 (data type error). The display and the demo page send no strings.
 */
import { type ErrorEntry, isErrorEntry } from "../scpi/errors";
import { SEMICOLON } from "../scpi/reply";
import {
  convert,
  matchMnemonic,
  type Mnemonic,
  mnemonic,
  OUT_OF_RANGE,
  type Rule,
  WHITE_SPACE,
} from "./parameters";
import { HEADER_SUFFIX_OUT_OF_RANGE, UNDEFINED_HEADER } from "./replies";
import type { Session } from "./session";

/** What a command gives: a reply, nothing, or an error that stops the line. */
export type Outcome = string | Uint8Array | undefined | ErrorEntry;

/** One command: its header, its parameters and what it does. */
export interface Command<T extends readonly unknown[] = readonly unknown[]> {
  /** Its header pattern, such as `SOURce<1-4>:FREQuency`, or `CHANnel<1-4>:DISPlay?` for a query. */
  readonly header: string;
  readonly parameters: { readonly [K in keyof T]: Rule<T[K]> };
  /** Runs it with the suffix of each node that takes one, and the parameters' values. */
  run(session: Session, suffixes: readonly number[], values: T): Outcome;
}

/** `definition`, typed by its parameters. */
export function command<T extends readonly unknown[]>(definition: Command<T>): Command<T> {
  return definition;
}

const SPACE = new RegExp(WHITE_SPACE);
/** A command: its header, then white space and its parameters. */
const COMMAND = new RegExp(`^(.*?)(?:${WHITE_SPACE}+(.*))?$`, "s");

interface Header {
  readonly nodes: readonly Mnemonic[];
  readonly query: boolean;
}

/** The commands a Simulated engine answers, and how lines run against them. */
export class CommandTree {
  readonly #entries: readonly { header: Header; command: Command }[];

  constructor(commands: readonly Command[]) {
    this.#entries = commands.map((command) => {
      const query = command.header.endsWith("?");
      const nodes = command.header.replace(/\?$/, "").split(":").map(mnemonic);
      return { header: { nodes, query }, command };
    });
  }

  /** Runs `line` for `session`: the replies of its queries joined with `;`, or null for none. */
  execute(session: Session, line: string): Uint8Array | null {
    const replies: Uint8Array[] = [];
    let path: readonly string[] = [];
    for (const text of trim(line) === "" ? [] : line.split(";")) {
      const [, header = "", parameters] = COMMAND.exec(trim(text)) ?? [];
      const query = header.endsWith("?");
      const typed = header.replace(/^:|\?$/g, "").split(":");
      // SCPI-99 compound headers: without a leading `:` it continues the previous command's path.
      const full = header.startsWith(":") ? typed : [...path, ...typed];
      path = full.slice(0, -1);
      const outcome = this.#run(session, full, query, parameters?.split(",").map(trim) ?? []);
      if (isErrorEntry(outcome)) {
        session.pushError(outcome);
        break;
      }
      if (outcome !== undefined) {
        replies.push(typeof outcome === "string" ? new TextEncoder().encode(outcome) : outcome);
      }
    }
    return replies.length === 0 ? null : joined(replies);
  }

  #run(session: Session, path: readonly string[], query: boolean, texts: string[]): Outcome {
    let error = UNDEFINED_HEADER;
    for (const { header, command } of this.#entries) {
      const suffixes = match(header, path, query);
      if (suffixes === OUT_OF_RANGE) error = HEADER_SUFFIX_OUT_OF_RANGE;
      if (suffixes === null || suffixes === OUT_OF_RANGE) continue;
      const values = convert(texts, command.parameters);
      return isErrorEntry(values) ? values : command.run(session, suffixes, values);
    }
    return error;
  }
}

/** The suffixes `path` gives `header`'s suffixed nodes, OUT_OF_RANGE, or null for no match. */
function match(
  header: Header,
  path: readonly string[],
  query: boolean,
): number[] | typeof OUT_OF_RANGE | null {
  if (header.query !== query || header.nodes.length !== path.length) return null;
  const found = header.nodes.map((node, at) => matchMnemonic(node, path[at] ?? ""));
  if (found.includes(null)) return null;
  if (found.includes(OUT_OF_RANGE)) return OUT_OF_RANGE;
  return (found as number[]).filter((suffix) => suffix > 0); // 0: a node that takes none.
}

/** `text` without its white space at either end, in one pass from each end (linear time). */
function trim(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && SPACE.test(text.charAt(start))) start += 1;
  while (end > start && SPACE.test(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

function joined(parts: readonly Uint8Array[]): Uint8Array {
  const reply = new Uint8Array(parts.reduce((total, part) => total + part.length + 1, -1));
  reply.fill(SEMICOLON);
  let at = 0;
  for (const part of parts) {
    reply.set(part, at);
    at += part.length + 1;
  }
  return reply;
}
