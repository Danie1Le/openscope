/** A test helper that runs a Simulated engine on a fake clock. */
import { SimulatedEngine } from "../demo/engine";
import { SAMPLE_RATE } from "../demo/generator";

/**
 * A Simulated engine on a fake clock, and `at(index)` to move that clock to sample index `index`.
 * The engine catches up when it is next called. `clock` reads the fake clock (in milliseconds), for
 * another engine or a command that shares it; `setNow(ms)` sets it directly.
 */
export function startEngine(seed = 1) {
  let now = 0;
  const clock = () => now;
  return {
    engine: new SimulatedEngine({ seed, now: clock }),
    clock,
    at: (index: number) => {
      now = index / (SAMPLE_RATE / 1000);
    },
    setNow: (ms: number) => {
      now = ms;
    },
  };
}
