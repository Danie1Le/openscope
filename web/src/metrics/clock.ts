/**
 * Aligning the engine's wall clock with the browser's, to measure end-to-end delay (#91): a
 * handshake of `SYST:CLOC?` round trips, keeping the one with the shortest round trip.
 */
import { ProtocolError } from "../scpi/errors";
import { text } from "../scpi/reply";
import type { ScpiSocket } from "../scpi/socket";

/** The query of the engine's wall clock: whole microseconds since the Unix epoch (#90). */
export const READ_CLOCK = "SYST:CLOC?";

/** `SYST:CLOC?`'s reply, whole microseconds since the Unix epoch, in milliseconds. */
export function parseClock(reply: string): number {
  const microseconds = /^\d+$/.test(reply) ? Number(reply) : NaN;
  if (!Number.isSafeInteger(microseconds)) {
    throw new ProtocolError(`not a clock reading: ${JSON.stringify(reply)}`);
  }
  return microseconds / 1000;
}

/** One `SYST:CLOC?` round trip. Times are milliseconds since the Unix epoch. */
export interface ClockSample {
  /** The browser's clock when the line was sent. */
  readonly sentAt: number;
  /** The browser's clock when the reply arrived. */
  readonly receivedAt: number;
  /** The engine's clock in its reply. */
  readonly engineTime: number;
}

/** What the handshake found: how far the engine's clock is from the browser's, and how surely. */
export interface ClockOffset {
  /** Engine clock minus browser clock, in milliseconds. */
  readonly offset: number;
  /** The round trip of the sample it came from: the offset is within half of it. */
  readonly roundTrip: number;
}

/**
 * The offset of the engine's clock from the browser's. Each sample assumes the engine stamped
 * its reply half-way through the round trip, so it is off by at most half the round trip; the
 * sample with the shortest round trip is the least uncertain.
 */
export function clockOffset(samples: readonly ClockSample[]): ClockOffset {
  const [first, ...rest] = samples;
  if (first === undefined) throw new RangeError("no clock samples");
  const roundTrip = (sample: ClockSample) => sample.receivedAt - sample.sentAt;
  const best = rest.reduce(
    (kept, sample) => (roundTrip(sample) < roundTrip(kept) ? sample : kept),
    first,
  );
  return {
    offset: best.engineTime - (best.sentAt + best.receivedAt) / 2,
    roundTrip: roundTrip(best),
  };
}

/** Sends `SYST:CLOC?` `count` times, one after another, and returns the clock offset. */
export async function measureClockOffset(socket: ScpiSocket, count: number): Promise<ClockOffset> {
  const samples: ClockSample[] = [];
  for (let sample = 0; sample < count; sample += 1) {
    const { reply, sentAt, receivedAt } = await socket.query(READ_CLOCK);
    samples.push({ sentAt, receivedAt, engineTime: parseClock(text(reply)) });
  }
  return clockOffset(samples);
}

/**
 * Milliseconds from the engine stamping `engineTime` to the browser's clock reading `drawnAt`,
 * given the clock `offset` (engine minus browser).
 */
export function endToEndDelay(engineTime: number, drawnAt: number, offset: number): number {
  return drawnAt - (engineTime - offset);
}
