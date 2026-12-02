import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ENGINE_URL, ScpiSocket } from "../scpi/socket";
import { startEngine } from "../test/testEngine";
import { demoOpener } from "./demoMode";
import { SimulatedEngine } from "./engine";

/** Two triggers of the demo's 500 Hz CH1 after the setup: long enough to place a capture. */
const LATER = 30_000;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("demoOpener", () => {
  it("sets up the README video's signals, CH2 to CH4 on, Running, as the engine's API does", async () => {
    const { engine, clock, at } = startEngine(5);
    const twin = new SimulatedEngine({ seed: 5, now: clock });
    engine.stop(); // RUN must start it again.
    twin.setGenerator(1, {
      function: "SIN",
      frequency: 500,
      amplitude: 2,
      offset: 2.4,
      noise: 0.03,
    });
    twin.setGenerator(2, { function: "SQU", frequency: 1000, amplitude: 1.4, offset: 0.8 });
    twin.setGenerator(3, { function: "TRI", frequency: 1500, amplitude: 1.6, offset: -0.9 });
    twin.setGenerator(4, {
      function: "SIN",
      frequency: 1003,
      amplitude: 1.4,
      offset: -2.6,
      noise: 0.06,
    });
    twin.setTrigger({ source: 1, level: 2.4 });
    for (const channel of [2, 3, 4] as const) twin.setEnabled(channel, true);

    const socket = await demoOpener(engine)("demo");
    at(LATER);
    expect(engine.runState()).toBe("Running");
    const capture = engine.latestCapture();
    expect(capture).toEqual(twin.latestCapture());
    expect([...(capture?.samples.keys() ?? [])]).toEqual([1, 2, 3, 4]);
    expect(capture?.preamble.untriggered).toBe(false);
    socket.close();
  });

  it("sets the engine up again on each connection", async () => {
    const { engine } = startEngine();
    const open = demoOpener(engine);
    (await open("demo")).close();
    engine.stop();
    engine.setEnabled(3, false);
    (await open("demo")).close();
    expect(engine.runState()).toBe("Running");
    expect(engine.isEnabled(3)).toBe(true);
  });

  it("closes the socket it opened and rejects when the setup line fails", async () => {
    const failure = new Error("setup failed");
    vi.spyOn(ScpiSocket.prototype, "run").mockRejectedValue(failure);
    const close = vi.spyOn(ScpiSocket.prototype, "close");
    await expect(demoOpener(new SimulatedEngine())("demo")).rejects.toBe(failure);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("opens no WebSocket: the page makes no network connection", async () => {
    const opened = vi.fn();
    vi.stubGlobal("WebSocket", opened);
    const socket = await demoOpener(new SimulatedEngine())(DEFAULT_ENGINE_URL);
    await socket.run("RUN");
    socket.close();
    expect(opened).not.toHaveBeenCalled();
  });
});
