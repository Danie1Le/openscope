/**
 * The page side of catchGlitch.spec.ts: a LiveDisplay on a Simulated engine, its frame loop
 * running and its frames drawn on animation frames, as the demo page runs them (#103).
 */
import { CommandTree } from "../src/demo/commandTree";
import { simulatedCommands } from "../src/demo/commands";
import { SimulatedEngine } from "../src/demo/engine";
import { simulatedOpener } from "../src/demo/transport";
import { LiveDisplay } from "../src/display/liveDisplay";
import { wallClock } from "../src/scpi/socket";
import type { Waveform } from "../src/scope/frame";
import { glitchAt } from "../src/test/glitch";

declare global {
  interface Window {
    /**
     * Runs, then catches a glitch, `count` times; for each, where the CH2 frame drawn after it
     * holds the spike (glitchAt), or null.
     */
    catchGlitches?: (count: number) => Promise<(number | null)[]>;
  }
}

/** Time to run before each catch, so its Single starts from a fresh Running capture. */
const RUNNING_MS = 50;
/** Time for the Single's capture to complete (~12 ms) and a frame of it to be drawn. */
const CAPTURE_MS = 100;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

window.catchGlitches = async (count) => {
  const engine = new SimulatedEngine();
  const tree = new CommandTree(simulatedCommands(engine, wallClock));
  let drawn: readonly Waveform[] = [];
  const live = new LiveDisplay({
    open: simulatedOpener(tree),
    draw: (waveforms) => {
      drawn = waveforms;
    },
  });
  await live.connect("demo");
  // The demo's trigger channel: at 500 Hz the Single waits longest for its trigger event.
  await live.command("SOUR1:FREQ 500");
  await live.setChannel(2, true);
  const found: (number | null)[] = [];
  for (let catches = 0; catches < count; catches += 1) {
    await live.run();
    await sleep(RUNNING_MS);
    await live.catchGlitch();
    await sleep(CAPTURE_MS);
    found.push(glitchAt(drawn.find(({ channel }) => channel === 2)?.samples ?? []));
  }
  live.disconnect();
  return found;
};
