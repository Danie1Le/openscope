import { describe, expect, it } from "vitest";
import { bytes } from "../test/bytes";
import { NO_ERROR, openFake } from "../test/fakeWebSocket";
import { ProtocolError } from "../scpi/errors";
import { clockOffset, endToEndDelay, measureClockOffset } from "./clock";

describe("clockOffset", () => {
  it("takes engine time minus the midpoint of the round trip", () => {
    // Sent at 1000, answered at 1010: the stamp was taken around 1005 on the browser's clock.
    expect(clockOffset([{ sentAt: 1000, receivedAt: 1010, engineTime: 1505 }])).toEqual({
      offset: 500,
      roundTrip: 10,
    });
  });

  it("uses the sample with the shortest round trip, the least uncertain", () => {
    const samples = [
      { sentAt: 0, receivedAt: 40, engineTime: 1000 }, // offset 980, round trip 40
      { sentAt: 100, receivedAt: 102, engineTime: 1101 }, // offset 1000, round trip 2
      { sentAt: 200, receivedAt: 230, engineTime: 1230 }, // offset 1015, round trip 30
    ];
    expect(clockOffset(samples)).toEqual({ offset: 1000, roundTrip: 2 });
  });

  it("keeps the first of equally short round trips", () => {
    const samples = [
      { sentAt: 0, receivedAt: 2, engineTime: 7 },
      { sentAt: 10, receivedAt: 12, engineTime: 99 },
    ];
    expect(clockOffset(samples).offset).toBe(6);
  });

  it("reads a negative offset for an engine clock behind the browser's", () => {
    expect(clockOffset([{ sentAt: 1000, receivedAt: 1000, engineTime: 900 }]).offset).toBe(-100);
  });

  it("refuses no samples", () => {
    expect(() => clockOffset([])).toThrow(RangeError);
  });
});

describe("endToEndDelay", () => {
  it("is the draw time minus the stamp, moved onto the browser's clock", () => {
    // The engine runs 500 ms ahead: its stamp 1500 is 1000 on the browser's clock.
    expect(endToEndDelay(1500, 1012, 500)).toBe(12);
  });
});

describe("measureClockOffset", () => {
  it("sends SYST:CLOC? the given number of times and keeps the shortest round trip", async () => {
    let clock = 0;
    const { socket, engine } = await openFake({ now: () => clock });
    // Each SYST:CLOC? takes the next round trip; the engine's clock runs 1 s ahead, its stamp
    // taken half-way through the trip, except on the 8 ms trip, whose reply waited 3 ms more.
    const trips = [8, 2, 6];
    engine.respond = (line) => {
      if (line !== "SYST:CLOC?") {
        engine.receive(bytes(NO_ERROR));
        return;
      }
      const trip = trips.shift() ?? 0;
      const stamped = clock + 1000 + trip / 2 - (trip === 8 ? 3 : 0);
      clock += trip;
      engine.receive(bytes(String(stamped * 1000)));
    };
    const result = await measureClockOffset(socket, 3);
    expect(engine.sent.filter((line) => line === "SYST:CLOC?")).toHaveLength(3);
    expect(result).toEqual({ offset: 1000, roundTrip: 2 });
  });

  it("rejects a reply that is not a clock reading", async () => {
    const { socket, engine } = await openFake();
    engine.respond = (line) => {
      engine.receive(bytes(line === "SYST:CLOC?" ? "soon" : NO_ERROR));
    };
    await expect(measureClockOffset(socket, 1)).rejects.toThrow(ProtocolError);
  });

  it("rejects a line that replies nothing", async () => {
    const { socket, engine } = await openFake();
    engine.respond = (line) => {
      if (line !== "SYST:CLOC?") engine.receive(bytes(NO_ERROR));
    };
    await expect(measureClockOffset(socket, 1)).rejects.toThrow(ProtocolError);
  });

  it("refuses fewer than one sample", async () => {
    const { socket } = await openFake();
    await expect(measureClockOffset(socket, 0)).rejects.toThrow(RangeError);
  });
});
