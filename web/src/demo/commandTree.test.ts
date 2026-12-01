import { describe, expect, it } from "vitest";
import { errorReply } from "../scpi/errors";
import { splitReply } from "../scpi/reply";
import { bytes, texts } from "../test/bytes";
import { openSession } from "../test/demoSession";
import { command, CommandTree } from "./commandTree";
import { boolean, decimal } from "./parameters";
import {
  HEADER_SUFFIX_OUT_OF_RANGE,
  ILLEGAL_PARAMETER_VALUE,
  PARAMETER_NOT_ALLOWED,
  QUEUE_OVERFLOW,
  SETTINGS_CONFLICT,
  UNDEFINED_HEADER,
} from "./replies";

/** A command tree over four channel states, and a Session that runs its lines. */
function startTree() {
  const enabled = [false, false, false, false];
  const tree = new CommandTree([
    command({
      header: "SYSTem:ERRor?",
      parameters: [],
      run: (session) => errorReply(session.nextError()),
    }),
    command({
      header: "CHANnel<1-4>:DISPlay",
      parameters: [boolean],
      run: (_, [channel = 0], [on]) => {
        enabled[channel - 1] = on;
      },
    }),
    command({
      header: "CHANnel<1-4>:DISPlay?",
      parameters: [],
      run: (_, [channel = 0]) => (enabled[channel - 1] === true ? "1" : "0"),
    }),
    command({ header: "WAVeform:DATA?", parameters: [], run: () => bytes("#13a;b") }),
    command({
      header: "PAIR?",
      parameters: [decimal(0, 9), decimal(0, 9)],
      run: (_, __, [a, b]) => String(a + b),
    }),
    command({ header: "FAIL?", parameters: [], run: () => SETTINGS_CONFLICT }),
    command({
      header: "PROBe<1-4>:TIP:SIZE<1-9>?",
      parameters: [],
      run: (_, suffixes) => suffixes.join(","),
    }),
  ]);
  return { tree, enabled, ...openSession(tree) };
}

describe("CommandTree", () => {
  it.each(["SYST:ERR?", "SYSTem:ERRor?", "syst:err?", "System:Error?", ":SYST:ERR?"])(
    "runs %s in either form and any case",
    (line) => {
      const { run } = startTree();
      expect(run(line)).toBe('0,"No error"');
    },
  );

  it.each([
    ["a third form", "SYSTE:ERR?"],
    ["a setter where only the query exists", "SYST:ERR"],
    ["a suffix on a mnemonic that takes none", "SYST2:ERR?"],
    ["too many nodes", "SYST:ERR:NEXT?"],
    ["too few nodes", "SYST?"],
    ["a common command", "*OPC?"],
    ["a suffix out of range on a header that matches nothing", "CHAN5:BOGUS?"],
    ["an empty command", "PAIR? 1,2;;PAIR? 1,2"],
  ])("reports -113 for %s", (_, line) => {
    const { run, errors } = startTree();
    run(line);
    expect(errors()).toEqual([errorReply(UNDEFINED_HEADER)]);
  });

  it("passes each suffix, 1 when left out, and reports -114 for one out of range", () => {
    const { run, enabled, errors } = startTree();
    expect(run("CHAN:DISP ON;:CHANNEL3:DISP ON;:chan4:disp 1")).toBeNull();
    expect(enabled).toEqual([true, false, true, true]);
    expect(errors()).toEqual([]);
    run("CHAN5:DISP OFF");
    run("CHAN0:DISP?");
    expect(errors()).toEqual([
      errorReply(HEADER_SUFFIX_OUT_OF_RANGE),
      errorReply(HEADER_SUFFIX_OUT_OF_RANGE),
    ]);
    expect(enabled).toEqual([true, false, true, true]);
  });

  it("passes one suffix for each node that takes one, in order", () => {
    const { run } = startTree();
    expect(run("PROB3:TIP:SIZE7?;:PROBE:TIP:SIZE?")).toBe("3,7;1,1");
  });

  it("continues a header without a leading colon from the previous command's path", () => {
    const { run, enabled, errors } = startTree();
    expect(run("CHAN2:DISP ON;DISP?;:CHAN3:DISP?")).toBe("1;0");
    expect(enabled).toEqual([false, true, false, false]);
    expect(run("SYST:ERR?;ERR?")).toBe('0,"No error";0,"No error"');
    expect(run("SYST:ERR?;SYST:ERR?")).toBe('0,"No error"'); // The second is SYST:SYST:ERR?.
    expect(errors()).toEqual([errorReply(UNDEFINED_HEADER)]);
  });

  it("starts every line at the root", () => {
    const { run, errors } = startTree();
    run("CHAN2:DISP ON");
    expect(run("DISP?")).toBeNull();
    expect(errors()).toEqual([errorReply(UNDEFINED_HEADER)]);
  });

  it("joins the replies with ;, a block's bytes as they are", () => {
    const { run } = startTree();
    const reply = run("CHAN1:DISP?;:WAV:DATA?;:PAIR? 4,5");
    expect(reply).toBe("0;#13a;b;9");
    expect(texts(splitReply(bytes(reply ?? ""), 3))).toEqual(["0", "#13a;b", "9"]);
  });

  it("ignores white space around the commands and parameters", () => {
    const { run, errors } = startTree();
    expect(run(" \tPAIR?  1 ,\t2 ; :PAIR?\r3,4 \r")).toBe("3;7");
    expect(run("")).toBeNull();
    expect(run(" \t\r\0")).toBeNull();
    expect(errors()).toEqual([]);
  });

  it("stops the line at a command in error, returning the replies before it", () => {
    const { run, enabled, errors } = startTree();
    expect(run("CHAN1:DISP?;:FAIL?;:CHAN2:DISP ON")).toBe("0");
    expect(run("CHAN1:DISP ON;BOGUS;:CHAN2:DISP ON")).toBeNull();
    expect(run("CHAN3:DISP MAYBE;:CHAN4:DISP ON")).toBeNull();
    expect(run("CHAN3:DISP? ON;:CHAN4:DISP ON")).toBeNull();
    expect(enabled).toEqual([true, false, false, false]);
    expect(errors()).toEqual(
      [SETTINGS_CONFLICT, UNDEFINED_HEADER, ILLEGAL_PARAMETER_VALUE, PARAMETER_NOT_ALLOWED].map(
        errorReply,
      ),
    );
  });
});

describe("Session", () => {
  it("keeps its own error queue, oldest first", () => {
    const { tree, run } = startTree();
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
    const { session, errors } = startTree();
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
    const { session, errors } = startTree();
    for (let entry = 0; entry < 21; entry += 1) session.pushError(UNDEFINED_HEADER);
    session.nextError();
    session.pushError(SETTINGS_CONFLICT);
    expect(errors().slice(-2)).toEqual([errorReply(QUEUE_OVERFLOW), errorReply(SETTINGS_CONFLICT)]);
  });
});
