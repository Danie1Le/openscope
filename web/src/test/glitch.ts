/** A test helper that finds the spike "Catch a glitch" injects in a channel's samples (#103). */
import { GLITCH } from "../display/liveDisplay";

/** How far a jump at the spike's ends may be from GLITCH.volts; CH2's sine moves < 0.0063 V. */
const JUMP_TOLERANCE = 0.1;

/**
 * Where `samples` hold the whole spike "Catch a glitch" injects: the index of its first sample.
 * The signal jumps by more than half GLITCH.volts from one sample to the next in exactly two
 * places: up by GLITCH.volts there, and back down GLITCH.samples later. Null for any other signal.
 */
export function glitchAt(samples: ArrayLike<number>): number | null {
  const jumps: { at: number; by: number }[] = [];
  for (let at = 1; at < samples.length; at += 1) {
    const by = (samples[at] ?? NaN) - (samples[at - 1] ?? NaN);
    if (Math.abs(by) > GLITCH.volts / 2) jumps.push({ at, by });
  }
  const [up, down] = jumps;
  if (jumps.length !== 2 || up === undefined || down === undefined) return null;
  const near = (by: number, volts: number) => Math.abs(by - volts) < JUMP_TOLERANCE;
  const spike =
    near(up.by, GLITCH.volts) && near(down.by, -GLITCH.volts) && down.at - up.at === GLITCH.samples;
  return spike ? up.at : null;
}
