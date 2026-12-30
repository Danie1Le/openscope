/** What the end-to-end test sets, reads back and counts, apart from the browser and the engine. */
import { DELAYS_KEPT, type DisplayMetrics, GLITCH } from "../src/display/liveDisplay";
import { CHANNELS } from "../src/scope/frame";

/** The page's switches the test turns on: every channel but CH1, which `*RST` turns on. */
export const CHANNEL_SWITCHES = CHANNELS.slice(1).map((channel) => `CH${String(channel)}`);

/** Reads back the sample rate, the record length and each channel's state. */
export const SETTINGS_QUERY = [
  "ACQ:SRAT?;POIN?",
  ...CHANNELS.map((channel) => `:CHAN${String(channel)}:DISP?`),
].join(";");

/** Whether the reply to SETTINGS_QUERY says every channel is on. */
export function allChannelsOn(reply: string): boolean {
  const states = reply.split(";").slice(2);
  return states.length === CHANNELS.length && states.every((state) => state === "1");
}

/**
 * What the page counted over the measurement period, from its metrics at the start and the end.
 * Its delay percentiles cover the newest DELAYS_KEPT frames since it connected, so
 * `delayFramesBeforePeriod` says how many of those were drawn before the period began.
 */
export function periodCounts(start: DisplayMetrics, end: DisplayMetrics) {
  const frames = end.frames - start.frames;
  const delayFrames = Math.min(end.frames, DELAYS_KEPT);
  return {
    frames,
    errorFrames: end.errorFrames - start.errorFrames,
    delayFrames,
    delayFramesBeforePeriod: Math.max(0, delayFrames - frames),
  };
}

/**
 * Whether the measurement period should go on, `elapsedMs` into it: always until `minMs`, then
 * for as long as some of the page's kept delays (`delayFramesBeforePeriod`) were drawn before it
 * began, so the percentiles cover frames of the period alone, but never past `capMs`. A slow
 * display just measures longer; at the cap the results say how many kept delays are older.
 */
export function keepMeasuring(
  delayFramesBeforePeriod: number,
  elapsedMs: number,
  period: { readonly minMs: number; readonly capMs: number },
): boolean {
  if (elapsedMs < period.minMs) return true;
  return delayFramesBeforePeriod > 0 && elapsedMs < period.capMs;
}

/**
 * Reads whether the channel "Catch a glitch" puts its spike on is enabled, then its samples in the
 * latest capture, as ASCII. A capture without the channel stops the line there, and the state
 * before it is still replied (docs/scpi-reference.md, Errors), so the query always answers.
 */
export const GLITCH_QUERY = [
  `:CHAN${String(GLITCH.channel)}:DISP?`,
  `:WAV:FORM ASC;SOUR CHAN${String(GLITCH.channel)};DATA?`,
].join(";");

/** The samples in the reply to GLITCH_QUERY: none when the latest capture lacks the channel. */
export function glitchSamples(reply: string): number[] {
  return reply.split(";")[1]?.split(",").map(Number) ?? [];
}

/**
 * Where the glitch's capture holds its spike, from two reads of it with a pause between: both
 * must find the spike, at the same place. Two reads that both find none would otherwise agree,
 * so a capture that was never frozen could pass as a frozen one.
 */
export function frozenGlitchAt(first: number | null, second: number | null): number {
  if (first === null) throw new Error("the first read found no glitch in the capture");
  if (second === null) throw new Error("the capture changed: the second read found no glitch");
  if (second !== first) {
    throw new Error(`the capture changed: glitch at ${String(first)}, then at ${String(second)}`);
  }
  return first;
}

/** The reply, or `error:<message>` when there is none, to record before checking it. */
export function replyOrError(reply: Promise<string>): Promise<string> {
  return reply.catch((error: unknown) => {
    return `error: ${error instanceof Error ? error.message : String(error)}`;
  });
}
