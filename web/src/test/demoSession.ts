/** A test helper that runs SCPI lines on one Session of a Simulated engine's command tree. */
import type { CommandTree } from "../demo/commandTree";
import { NO_ERROR } from "../demo/replies";
import { Session } from "../demo/session";
import { errorReply } from "../scpi/errors";
import { texts } from "./bytes";

/** A new Session of `tree`, and what a test does with it. */
export function openSession(tree: CommandTree) {
  const session = new Session();
  /** Runs `line`: its reply's bytes, or null when it replied nothing. */
  const bytes = (line: string) => tree.execute(session, line);
  return {
    session,
    bytes,
    /** Runs `line`: its reply as text, a block's bytes as they are, or null for none. */
    run: (line: string) => {
      const reply = bytes(line);
      return reply === null ? null : (texts([reply])[0] ?? "");
    },
    /** Empties the error queue: its entries, oldest first, as `SYST:ERR?` replies them. */
    errors: () => {
      const entries: string[] = [];
      for (let entry = session.nextError(); entry !== NO_ERROR; entry = session.nextError()) {
        entries.push(errorReply(entry));
      }
      return entries;
    },
  };
}
