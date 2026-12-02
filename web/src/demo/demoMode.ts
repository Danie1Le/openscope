/**
 * Demo mode (#103, ADR 0005): what the page built with `VITE_DEMO=1` connects to instead of the
 * engine. Only that build imports this module.
 */
import { ScpiSocket, wallClock } from "../scpi/socket";
import { CommandTree } from "./commandTree";
import { simulatedCommands } from "./commands";
import { SimulatedEngine } from "./engine";
import { simulatedOpener } from "./transport";

/** What the Engine field shows in demo mode, read-only: the Simulated engine has no address. */
export const DEMO_ENGINE = "demo: simulated engine";

/**
 * What the page sends on each connection, as one line: the signals of the README video (CH1 the
 * trigger), then CH2 to CH4 on, and Running.
 */
const DEMO_SETUP = [
  "SOUR1:FUNC SIN;FREQ 500;AMPL 2;OFFS 2.4;NOIS 0.03",
  "SOUR2:FUNC SQU;FREQ 1000;AMPL 1.4;OFFS 0.8",
  "SOUR3:FUNC TRI;FREQ 1500;AMPL 1.6;OFFS -0.9",
  "SOUR4:FUNC SIN;FREQ 1003;AMPL 1.4;OFFS -2.6;NOIS 0.06",
  "TRIG:SOUR CHAN1;LEV 2.4",
  "CHAN2:DISP ON;:CHAN3:DISP ON;:CHAN4:DISP ON",
  "RUN",
];

/**
 * LiveDisplay's `open` option in demo mode: each connection is a Session of `engine`, set up with
 * the demo's signals before the display reads from it. It ignores the URL and opens no WebSocket.
 */
export function demoOpener(engine = new SimulatedEngine()): (url: string) => Promise<ScpiSocket> {
  const open = simulatedOpener(new CommandTree(simulatedCommands(engine, wallClock)));
  return async (url) => {
    const socket = await open(url);
    // One line: each line costs a task of ~4 ms in a browser, before the first frame.
    await socket.run(DEMO_SETUP.join(";:"));
    return socket;
  };
}
