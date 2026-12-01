import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveDisplay } from "../display/liveDisplay";
import { parseClock, READ_CLOCK } from "../metrics/clock";
import { ScpiError } from "../scpi/errors";
import { text } from "../scpi/reply";
import type { ScpiSocket, WebSocketLike } from "../scpi/socket";
import type { Waveform } from "../scope/frame";
import { CommandTree } from "./commandTree";
import { simulatedCommands } from "./commands";
import { SimulatedEngine } from "./engine";
import { SimulatedSocket, simulatedOpener } from "./transport";

/** The fake wall clock's start, in ms since the Unix epoch: whole, so every reading is exact. */
const START = 1_764_403_200_000;

let engine: SimulatedEngine;
let tree: CommandTree;

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  engine = new SimulatedEngine({ now: () => Date.now() });
  tree = new CommandTree(simulatedCommands(engine, () => Date.now()));
});

afterEach(() => {
  vi.useRealTimers();
});

/** Resolves `pending` once the tasks it waits on have run. */
async function settled<T>(pending: Promise<T>): Promise<T> {
  pending.catch(() => undefined); // The caller handles a rejection, once the tasks have run.
  await vi.advanceTimersByTimeAsync(20);
  return pending;
}

/** A ScpiSocket on a new connection to the tree. */
function connect(): Promise<ScpiSocket> {
  return settled(simulatedOpener(tree)("demo"));
}

describe("SimulatedSocket", () => {
  it("opens, runs lines and replies only in later tasks", async () => {
    const socket: WebSocketLike = new SimulatedSocket(tree);
    const events: string[] = [];
    socket.addEventListener("open", () => events.push("open"));
    socket.addEventListener("message", (event) => {
      events.push(text(new Uint8Array(event.data as ArrayBuffer)));
    });
    socket.send("STOP");
    socket.send(":CHAN1:DISP?;:CHAN2:DISP?");
    // Not even in a microtask: the display's frame loop would then never yield to the page.
    await Promise.resolve();
    expect(events).toEqual([]);
    expect(engine.runState()).toBe("Running");
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["open", "1;0"]);
    expect(engine.runState()).toBe("Stopped");
  });

  it("sends each reply as an ArrayBuffer of exactly its bytes", async () => {
    const socket: WebSocketLike = new SimulatedSocket(tree);
    const replies: unknown[] = [];
    socket.addEventListener("message", (event) => replies.push(event.data));
    socket.send(READ_CLOCK);
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toBeInstanceOf(ArrayBuffer);
    expect(text(new Uint8Array(replies[0] as ArrayBuffer))).toBe(`${String(START)}000`);
  });

  it("drops the lines not yet run and reports the close once, in a later task", async () => {
    const socket: WebSocketLike = new SimulatedSocket(tree);
    const events: unknown[] = [];
    socket.addEventListener("open", () => events.push("open"));
    socket.addEventListener("message", () => events.push("message"));
    socket.addEventListener("close", (event) => events.push(event));
    socket.send("STOP");
    socket.close(1000, "done");
    socket.close(1001);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    socket.send("STOP");
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([{ code: 1000, reason: "done" }]);
    expect(engine.runState()).toBe("Running");
    // Like a browser's, a close without a code reports 1005, no status received.
    const other: WebSocketLike = new SimulatedSocket(tree);
    other.addEventListener("close", (event) => events.push(event));
    other.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(events.at(-1)).toEqual({ code: 1005, reason: "" });
  });
});

describe("simulatedOpener", () => {
  it("gives the display's ScpiSocket a Session that answers as the engine does", async () => {
    const socket = await connect();
    const asked = Date.now();
    const engineTime = parseClock(text((await settled(socket.query(READ_CLOCK))).reply));
    expect(engineTime).toBeGreaterThanOrEqual(asked);
    expect(engineTime).toBeLessThanOrEqual(Date.now());
    expect((await settled(socket.run("CHAN2:DISP ON"))).reply).toBeNull();
    const states = await settled(socket.query(":CHAN1:DISP?;:CHAN2:DISP?"));
    expect(text(states.reply)).toBe("1;1");
    const failed = settled(socket.run("CHAN2:DISP ON;BOGUS"));
    await expect(failed).rejects.toThrow(ScpiError);
    await expect(failed).rejects.toMatchObject({
      errors: [{ code: -113, message: "Undefined header" }],
    });
    expect(socket.closed).toBe(false);
  });

  it("gives each connection a Session of its own", async () => {
    const [first, second] = [await connect(), await connect()];
    await settled(first.run("WAV:SOUR CHAN2"));
    await vi.advanceTimersByTimeAsync(20); // A capture of CH1 alone.
    const read = (socket: ScpiSocket) => settled(socket.run(":WAV:FORM REAL;DATA?"));
    await expect(read(first)).rejects.toMatchObject({
      errors: [{ code: -221, message: "Settings conflict" }],
    });
    expect((await read(second)).reply?.length).toBe(40_007);
  });
});

describe("a LiveDisplay on a Simulated engine", () => {
  it("connects through the real ScpiSocket and draws frames of four channels", async () => {
    const drawn: (readonly Waveform[])[] = [];
    const animationFrames: ((time: number) => void)[] = [];
    const live = new LiveDisplay({
      open: simulatedOpener(tree),
      draw: (waveforms) => drawn.push(waveforms),
      animationFrame: (callback) => animationFrames.push(callback),
      now: () => Date.now(),
      handshakeSamples: 4,
      retryDelayMs: 1,
    });
    await settled(live.connect("demo"));
    expect(live.state).toMatchObject({ connection: "connected", message: null });

    await settled(live.command("SOUR2:FUNC SQU;:SOUR3:FUNC TRI;:SOUR4:FUNC DC;OFFS 0.5"));
    for (const channel of [2, 3, 4] as const) await settled(live.setChannel(channel, true));
    expect(live.state.message).toBeNull();
    await vi.advanceTimersByTimeAsync(30); // Room for a capture of all four channels.
    for (const callback of animationFrames.splice(0)) callback(Date.now());

    expect(live.state).toMatchObject({ enabled: [true, true, true, true], frameError: null });
    const waveforms = drawn.at(-1) ?? [];
    expect(waveforms.map(({ channel }) => channel)).toEqual([1, 2, 3, 4]);
    for (const { preamble, samples } of waveforms) {
      expect(preamble).toEqual({
        sampleRate: 1e6,
        recordLength: 10_000,
        scale: 1,
        offset: 0,
        timeZero: 5000,
        untriggered: false,
      });
      expect(samples).toHaveLength(10_000);
    }
    const [, square, , dc] = waveforms;
    expect(new Set(square?.samples)).toEqual(new Set([1, -1]));
    expect(new Set(dc?.samples)).toEqual(new Set([0.5]));
    expect(live.metrics().frames).toBe(1);
    live.disconnect();
  });
});
