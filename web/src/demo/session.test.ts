import { describe, expect, it } from "vitest";
import { errorReply } from "../scpi/errors";
import { openSession } from "../test/demoSession";
import { command, CommandTree } from "./commandTree";
import { QUEUE_OVERFLOW, SETTINGS_CONFLICT, UNDEFINED_HEADER } from "./replies";

/** A tree of the error queue's query and a command in error, and a Session that runs its lines. */
function startSession() {
  const tree = new CommandTree([
    command({
      header: "SYSTem:ERRor?",
      parameters: [],
      run: (session) => errorReply(session.nextError()),
    }),
    command({ header: "FAIL?", parameters: [], run: () => SETTINGS_CONFLICT }),
  ]);
  return { tree, ...openSession(tree) };
}

describe("Session", () => {
  it("keeps its own error queue, oldest first", () => {
    const { tree, run } = startSession();
    const other = openSession(tree);
    run("BOGUS");
    run("FAIL?");
    other.run("SYST2:ERR?");
    expect(other.errors()).toEqual([errorReply(UNDEFINED_HEADER)]);
    expect(run("SYST:ERR?")).toBe(errorReply(UNDEFINED_HEADER));
    expect(run("SYST:ERR?")).toBe(errorReply(SETTINGS_CONFLICT));
    expect(run("SYST:ERR?")).toBe('0,"No error"');
  });

  it("holds 20 entries, the newest replaced by -350 once it is full", () => {
    const { session, errors } = startSession();
    for (let entry = 0; entry < 19; entry += 1) session.pushError(UNDEFINED_HEADER);
    session.pushError(SETTINGS_CONFLICT);
    expect(errors()).toEqual([
      ...Array<string>(19).fill(errorReply(UNDEFINED_HEADER)),
      errorReply(SETTINGS_CONFLICT),
    ]);
    for (let entry = 0; entry < 25; entry += 1) session.pushError(UNDEFINED_HEADER);
    session.pushError(SETTINGS_CONFLICT);
    expect(errors()).toEqual([
      ...Array<string>(19).fill(errorReply(UNDEFINED_HEADER)),
      errorReply(QUEUE_OVERFLOW),
    ]);
  });

  it("takes entries again once some are read", () => {
    const { session, errors } = startSession();
    for (let entry = 0; entry < 21; entry += 1) session.pushError(UNDEFINED_HEADER);
    session.nextError();
    session.pushError(SETTINGS_CONFLICT);
    expect(errors().slice(-2)).toEqual([errorReply(QUEUE_OVERFLOW), errorReply(SETTINGS_CONFLICT)]);
  });
});
