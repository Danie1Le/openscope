import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveDisplay } from "../display/liveDisplay";
import { parseClock, READ_CLOCK } from "../metrics/clock";
import { ScpiError } from "../scpi/errors";
import { text } from "../scpi/reply";
import type { ScpiSocket, WebSocketLike } from "../scpi/socket";
import type { Waveform } from "../scope/frame";
import { FakePage } from "../test/fakePage";
import { glitchAt } from "../test/glitch";
import { command, CommandTree } from "./commandTree";
import { simulatedCommands } from "./commands";
import { SimulatedEngine } from "./engine";
import { engineOpener, SimulatedSocket, simulatedOpener } from "./transport";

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
  vi.restoreAllMocks();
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

/** The differences between each sample and the next. */
function steps(samples: Float32Array | undefined): number[] {
  const values = Array.from(samples ?? []);
  return values.slice(1).map((value, at) => value - (values[at] ?? 0));
}

describe("SimulatedSocket", () => {
  it("opens, runs lines and replies only in later tasks", async () => {
    const socket: WebSocketLike = new SimulatedSocket(tree);
    const events: string[] = [];
    socket.addEventListener("open", () => events.push("open"));
    socket.addEventListener("message", (event) => {
      events.push(text(new Uint8Array(event.data as ArrayBuffer)));
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["open"]);
    socket.send("STOP");
    socket.send(":CHAN1:DISP?;:CHAN2:DISP?");
    // Not even in a microtask: the display's frame loop would then never yield to the page.
    await Promise.resolve();
    expect(events).toEqual(["open"]);
    expect(engine.runState()).toBe("Running");
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["open", "1;0"]);
    expect(engine.runState()).toBe("Stopped");
  });

  it("opens in a later task, not during the constructor", async () => {
    const socket: WebSocketLike = new SimulatedSocket(tree);
    const events: string[] = [];
    socket.addEventListener("open", () => events.push("open"));
    await Promise.resolve();
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["open"]);
  });

  it("throws InvalidStateError from send() before open, and runs nothing", async () => {
    const socket: WebSocketLike = new SimulatedSocket(tree);
    expect(() => {
      socket.send("STOP");
    }).toThrow(expect.objectContaining({ name: "InvalidStateError" }) as Error);
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.runState()).toBe("Running");
    expect(() => {
      socket.send("STOP");
    }).not.toThrow();
  });

  it("fails a close() before open as a browser does: error, then close with 1006", async () => {
    const socket: WebSocketLike = new SimulatedSocket(tree);
    const events: unknown[] = [];
    socket.addEventListener("open", () => events.push("open"));
    socket.addEventListener("error", () => events.push("error"));
    socket.addEventListener("close", (event) => events.push(event));
    socket.close(1000, "done");
    socket.close(1001);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["error", { code: 1006, reason: "" }]);
    expect(() => {
      socket.send("STOP");
    }).not.toThrow(); // Closing, not connecting.
  });

  it("sends each reply as an ArrayBuffer of exactly its bytes", async () => {
    const socket: WebSocketLike = new SimulatedSocket(tree);
    const replies: unknown[] = [];
    socket.addEventListener("message", (event) => replies.push(event.data));
    await vi.advanceTimersByTimeAsync(0);
    socket.send(READ_CLOCK);
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toBeInstanceOf(ArrayBuffer);
    expect(text(new Uint8Array(replies[0] as ArrayBuffer))).toBe(`${String(START)}000`);
  });

  it("sends exactly the reply's bytes even when a command replies with a view of a larger buffer", async () => {
    const wide = new Uint8Array([9, 9, 65, 66, 67, 9, 9]);
    const viewing = new CommandTree([
      command({ header: "VIEW?", parameters: [], run: () => wide.subarray(2, 5) }),
    ]);
    const socket: WebSocketLike = new SimulatedSocket(viewing);
    const replies: ArrayBuffer[] = [];
    socket.addEventListener("message", (event) => replies.push(event.data as ArrayBuffer));
    await vi.advanceTimersByTimeAsync(0);
    socket.send("VIEW?");
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.byteLength).toBe(3);
    expect(text(new Uint8Array(replies[0] ?? new ArrayBuffer(0)))).toBe("ABC");
  });

  it("runs the lines sent before close(), delivers no message after it, and reports the close once", async () => {
    const socket: WebSocketLike = new SimulatedSocket(tree);
    await vi.advanceTimersByTimeAsync(0);
    const events: unknown[] = [];
    socket.addEventListener("message", () => events.push("message"));
    socket.addEventListener("close", (event) => events.push(event));
    socket.send("STOP");
    socket.send(":CHAN1:DISP?");
    socket.close(1000, "done");
    socket.close(1001);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    // As the engine's Session runs a line that was on the wire before the close.
    expect(engine.runState()).toBe("Stopped");
    expect(events).toEqual([{ code: 1000, reason: "done" }]);
    // A send after close() does nothing.
    socket.send("RUN");
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.runState()).toBe("Stopped");
    expect(events).toEqual([{ code: 1000, reason: "done" }]);
    // Like a browser's, a close without a code reports 1005, no status received.
    const other: WebSocketLike = new SimulatedSocket(tree);
    await vi.advanceTimersByTimeAsync(0);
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

describe("engineOpener", () => {
  it("opens Sessions of the engine's own command tree, on the clock it is given", async () => {
    const socket = await settled(engineOpener(engine, () => START + 7_000)("demo"));
    expect(parseClock(text((await settled(socket.query(READ_CLOCK))).reply))).toBe(START + 7_000);
    await settled(socket.run("CHAN2:DISP ON"));
    expect(engine.isEnabled(2)).toBe(true);
  });
});

describe("a LiveDisplay on a Simulated engine", () => {
  /** A LiveDisplay on the tree, what it drew, and the animation frames it waits on. */
  function simulatedDisplay() {
    const drawn: (readonly Waveform[])[] = [];
    const animationFrames: ((time: number) => void)[] = [];
    const page = new FakePage();
    const live = new LiveDisplay({
      open: simulatedOpener(tree),
      draw: (waveforms) => drawn.push(waveforms),
      animationFrame: (callback) => animationFrames.push(callback),
      now: () => Date.now(),
      page,
      handshakeSamples: 4,
      retryDelayMs: 1,
    });
    return { live, drawn, animationFrames, page };
  }

  it("is live again within one capture after an hour hidden", async () => {
    const { live, drawn, animationFrames, page } = simulatedDisplay();
    await settled(live.connect("demo"));
    page.setHidden(true);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(live.state.connection).toBe("connected");
    page.setHidden(false);
    await vi.advanceTimersByTimeAsync(5);
    const first = engine.latestCapture()?.firstIndex ?? NaN;
    for (const callback of animationFrames.splice(0)) callback(Date.now());
    expect(drawn).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(15);
    expect(engine.latestCapture()?.firstIndex).toBeGreaterThan(first);
    expect(live.metrics().delayMs?.max).toBeLessThan(5);
  });

  it("connects through the real ScpiSocket and draws frames of four channels", async () => {
    const { live, drawn, animationFrames } = simulatedDisplay();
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
    const [sine, square, triangle, dc] = waveforms;
    // 1 kHz at 1 MS/s: 1000 samples a cycle. A triangle climbs 4 V/1000 samples a step; a sine
    // never climbs by that step for long, and a square has no steps between its two levels.
    const sineSteps = steps(sine?.samples);
    expect(Math.max(...(sine?.samples ?? []))).toBeGreaterThan(0.9999);
    expect(Math.min(...(sine?.samples ?? []))).toBeLessThan(-0.9999);
    expect(sineSteps.filter((step) => Math.abs(step - 0.004) < 1e-5).length).toBeLessThan(100);
    expect(Math.max(...sineSteps.map(Math.abs))).toBeLessThan(0.0063);
    expect(new Set(square?.samples)).toEqual(new Set([1, -1]));
    const triangleSteps = steps(triangle?.samples);
    expect(Math.max(...(triangle?.samples ?? []))).toBeGreaterThan(0.99);
    expect(Math.max(...(triangle?.samples ?? []))).toBeLessThanOrEqual(1);
    expect(Math.min(...(triangle?.samples ?? []))).toBeLessThan(-0.99);
    expect(Math.min(...(triangle?.samples ?? []))).toBeGreaterThanOrEqual(-1);
    expect(Math.max(...triangleSteps.map(Math.abs))).toBeLessThan(0.004 + 1e-5);
    // Nearly every step is the constant slope, up or down.
    expect(
      triangleSteps.filter((step) => Math.abs(Math.abs(step) - 0.004) < 1e-5).length,
    ).toBeGreaterThan(9_900);
    expect(new Set(dc?.samples)).toEqual(new Set([0.5]));
    expect(live.metrics().frames).toBe(1);
    live.disconnect();
  });

  /**
   * Makes every timer wait at least `floorMs`, as a browser clamps nested timers to 4 ms: each
   * SimulatedSocket task then costs what it costs on the page, with the frame loop running.
   */
  function clampTimers(floorMs: number): void {
    const fake = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms = 0) =>
      fake(callback, Math.max(ms, floorMs)),
    );
  }

  it.each([
    { ch2: "off", floorMs: 0 },
    { ch2: "off", floorMs: 4 },
    { ch2: "on", floorMs: 0 },
    { ch2: "on", floorMs: 4 },
    { ch2: "turned on while Stopped", floorMs: 4 },
  ])(
    "freezes a capture whose CH2 holds the whole 1.5 V, 20-sample glitch it catches, from CH2 $ch2, timers clamped to $floorMs ms",
    async ({ ch2, floorMs }) => {
      clampTimers(floorMs);
      const { live } = simulatedDisplay();
      await settled(live.connect("demo"));
      // The demo's trigger channel: at 500 Hz the Single waits longest for its trigger event.
      await settled(live.command("SOUR1:FREQ 500"));
      if (ch2 === "turned on while Stopped") await settled(live.stop());
      await settled(live.setChannel(2, ch2 !== "off"));
      await settled(live.catchGlitch());
      await vi.advanceTimersByTimeAsync(30); // Room for the Single's capture to complete.
      expect(live.state).toMatchObject({ message: null, enabled: [true, true, false, false] });
      expect(engine.runState()).toBe("Stopped");
      const capture = engine.latestCapture();
      expect(glitchAt(capture?.samples.get(2) ?? [])).not.toBeNull();
      await vi.advanceTimersByTimeAsync(30);
      expect(engine.latestCapture()).toBe(capture); // Frozen: Stopped after the Single.
      live.disconnect();
    },
  );
});
