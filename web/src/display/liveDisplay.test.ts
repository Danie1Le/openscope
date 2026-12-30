import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READ_CLOCK } from "../metrics/clock";
import { ConnectionError } from "../scpi/errors";
import { DEFAULT_ENGINE_URL as URL, NEXT_ERROR } from "../scpi/socket";
import type { Waveform } from "../scope/frame";
import { block, bytes, float32Bytes, PREAMBLE } from "../test/bytes";
import { type FakeWebSocket, NO_ERROR, openFake } from "../test/fakeWebSocket";
import {
  canCatchGlitch,
  type DisplayState,
  LiveDisplay,
  type LiveDisplayOptions,
  NOT_CONNECTED,
} from "./liveDisplay";

/** The engine's clock runs this far ahead of the browser's. */
const ENGINE_AHEAD_MS = 5000;
/** Each reply takes this long to arrive. */
const REPLY_MS = 1;

/**
 * A scripted engine behind a FakeWebSocket: answers each line after `replyMs` with what `answer`
 * returns for it, and keeps the Session's error queue for SYST:ERR?.
 */
class Engine {
  /** How long each reply takes to arrive. */
  replyMs = REPLY_MS;
  readonly lines: string[] = [];
  /** When each line arrived, by the fake clock; the latest time for a line sent more than once. */
  readonly arrivedAt = new Map<string, number>();
  /** Channel states, CH1 first, as `CHAN<n>:DISP?` replies them. */
  enabled = [true, false, false, false];
  /** Errors the next frame line queues instead of its waveforms, such as -230. */
  frameErrors: string[] = [];
  /** Whether a frame line with errors replies what came before them (false: a syntax error). */
  repliesBeforeErrors = true;
  /** The samples each waveform sends; PREAMBLE gives its record length as 4. */
  samples = [1, -1, 0.5, 0];
  readonly #queue: string[] = [];

  constructor(
    readonly socket: FakeWebSocket,
    /** The address the display opened. */
    readonly url: string,
  ) {
    socket.respond = (line) => {
      if (line !== NEXT_ERROR) {
        this.lines.push(line);
        this.arrivedAt.set(line, now());
      }
      setTimeout(() => {
        this.#answer(line);
      }, this.replyMs);
    };
  }

  #answer(line: string): void {
    if (line === NEXT_ERROR) {
      this.socket.receive(bytes(this.#queue.shift() ?? NO_ERROR));
      return;
    }
    const stamp = String((now() + ENGINE_AHEAD_MS) * 1000);
    if (line === "SYST:CLOC?") {
      this.socket.receive(bytes(stamp));
    } else if (line.startsWith("SYST:CLOC?;")) {
      const states = this.enabled.map((on) => (on ? "1" : "0")).join(";");
      if (this.frameErrors.length > 0) {
        this.#queue.push(...this.frameErrors.splice(0));
        if (this.repliesBeforeErrors) this.socket.receive(bytes(`${stamp};${states}`));
        return;
      }
      const waveforms = [...line.matchAll(/SOUR CHAN\d/g)].map(() =>
        bytes(";", PREAMBLE, ";", block(float32Bytes(this.samples))),
      );
      this.socket.receive(bytes(`${stamp};${states}`, ...waveforms));
    } else if (line === "BAD") {
      this.#queue.push('-113,"Undefined header"');
    } else if (line === "GARBLED") {
      this.socket.receive(bytes('"unterminated'));
    }
  }
}

/** The browser's wall clock in the test: the fake timers' clock. */
function now(): number {
  return Date.now();
}

let engine: Engine;
/** Every engine connected to in the test, oldest first. */
let engines: Engine[];
let animationFrames: ((time: number) => void)[];
let drawn: (readonly Waveform[])[];

/** Runs the pending animation frames, as the browser does before a repaint. */
function animate(): void {
  const callbacks = animationFrames.splice(0);
  for (const callback of callbacks) callback(now());
}

function display(overrides: Partial<LiveDisplayOptions> = {}): LiveDisplay {
  return new LiveDisplay({
    open: async (url) => {
      const { socket, engine: fake } = await openFake({ now });
      engine = new Engine(fake, url);
      engines.push(engine);
      return socket;
    },
    draw: (waveforms) => drawn.push(waveforms),
    animationFrame: (callback) => animationFrames.push(callback),
    now,
    handshakeSamples: 4,
    retryDelayMs: 50,
    ...overrides,
  });
}

/** Connects and runs the handshake (4 SYST:CLOC? round trips). */
async function connected(): Promise<LiveDisplay> {
  const live = display();
  const connecting = live.connect(URL);
  await vi.advanceTimersByTimeAsync(4 * REPLY_MS);
  await connecting;
  return live;
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  animationFrames = [];
  engines = [];
  drawn = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe("LiveDisplay.connect", () => {
  it("runs the clock handshake, then reports connected with the offset", async () => {
    const live = display();
    const states: string[] = [];
    live.onChange = (state) => states.push(state.connection);
    const connecting = live.connect(URL);
    expect(live.state.connection).toBe("connecting");
    await vi.advanceTimersByTimeAsync(4 * REPLY_MS);
    await connecting;
    expect(engine.lines.slice(0, 4)).toEqual(Array(4).fill("SYST:CLOC?"));
    expect(live.state.connection).toBe("connected");
    expect(states).toEqual(["connecting", "connected"]);
    // Stamped on arrival after a 1 ms round trip: the midpoint is 0.5 ms early.
    expect(live.metrics()).toMatchObject({ clockOffsetMs: ENGINE_AHEAD_MS + 0.5, roundTripMs: 1 });
  });

  it("reports why it could not connect", async () => {
    const live = display({
      open: () => Promise.reject(new ConnectionError("could not connect to ws://x")),
    });
    await live.connect(URL);
    expect(live.state).toMatchObject({
      connection: "disconnected",
      message: "could not connect to ws://x",
    });
  });

  it("starts the delay and frame-rate statistics afresh on each connection", async () => {
    const live = await connected();
    engine.socket.respond = null; // Answer the first frame line only.
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    await vi.advanceTimersByTimeAsync(500);
    animate(); // One frame drawn 500 ms late, on the old connection's clock offset.
    animate();
    expect(live.metrics().delayMs?.max).toBe(500.5);
    const reconnecting = live.connect(URL);
    expect(live.metrics()).toMatchObject({ frames: 0, delayMs: null, framesPerSecond: 0 });
    await vi.advanceTimersByTimeAsync(4 * REPLY_MS);
    await reconnecting;
    for (let frame = 0; frame < 5; frame += 1) {
      await vi.advanceTimersByTimeAsync(16);
      animate();
    }
    expect(live.metrics().delayMs?.max).toBeLessThan(16);
    expect(live.metrics().framesPerSecond).toBeCloseTo(1000 / 16, 6);
  });

  it("forgets the old engine's channel states on connecting, so its first line reads none", async () => {
    const live = await connected();
    engine.enabled = [true, true, true, true];
    await vi.advanceTimersByTimeAsync(3 * REPLY_MS);
    expect(live.state.enabled).toEqual([true, true, true, true]);
    const reconnecting = live.connect(URL);
    expect(live.state.enabled).toEqual([false, false, false, false]);
    await vi.advanceTimersByTimeAsync(4 * REPLY_MS);
    await reconnecting;
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    const frameLines = engine.lines.filter((line) => line.startsWith("SYST:CLOC?;"));
    expect(frameLines[0]).not.toContain("SOUR");
    expect(live.metrics().errorFrames).toBe(0);
  });

  it("closes the previous connection when it connects again", async () => {
    const live = await connected();
    const first = engine;
    const reconnecting = live.connect(URL);
    expect(first.socket.closedWith).not.toBeNull();
    await vi.advanceTimersByTimeAsync(4 * REPLY_MS);
    await reconnecting;
    expect(engine).not.toBe(first);
    expect(live.state.connection).toBe("connected");
  });

  it("drops a connection that finishes opening after a newer connect", async () => {
    const live = display();
    const first = live.connect(URL);
    const second = live.connect("ws://elsewhere");
    await vi.advanceTimersByTimeAsync(8 * REPLY_MS);
    await Promise.all([first, second]);
    expect(live.state.connection).toBe("connected");
    expect(engines.map((opened) => opened.url)).toEqual([URL, "ws://elsewhere"]);
    expect(engines).toHaveLength(2);
    expect(engines[0]?.socket.closedWith).not.toBeNull();
    expect(engines[0]?.lines.every((line) => line === "SYST:CLOC?")).toBe(true);
  });
});

describe("LiveDisplay frames", () => {
  it("reads frames of the enabled channels and draws the newest on each animation frame", async () => {
    const live = await connected();
    await vi.advanceTimersByTimeAsync(5 * REPLY_MS);
    expect(engine.lines.at(-1)).toBe(
      "SYST:CLOC?;:CHAN1:DISP?;:CHAN2:DISP?;:CHAN3:DISP?;:CHAN4:DISP?;" +
        ":WAV:FORM REAL;SOUR CHAN1;PRE?;DATA?",
    );
    animate();
    expect(drawn).toHaveLength(1);
    expect(drawn[0]?.map((trace) => trace.channel)).toEqual([1]);
    expect(Array.from(drawn[0]?.[0]?.samples ?? [])).toEqual([1, -1, 0.5, 0]);
    expect(live.metrics().frames).toBe(1);
  });

  it("draws nothing on an animation frame with no new frame", async () => {
    const live = await connected();
    animate();
    expect(drawn).toHaveLength(0);
    engine.socket.respond = null; // Answer the first frame line only.
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    animate();
    animate();
    expect(drawn).toHaveLength(1);
    expect(live.metrics().frames).toBe(1);
  });

  it("keeps drawing frame after frame", async () => {
    const live = await connected();
    for (let frame = 1; frame <= 3; frame += 1) {
      await vi.advanceTimersByTimeAsync(16);
      animate();
    }
    expect(drawn).toHaveLength(3);
    expect(live.metrics().frames).toBe(3);
    expect(live.metrics().framesPerSecond).toBeCloseTo(1000 / 16, 6);
  });

  it("measures the delay from the engine's stamp to the draw", async () => {
    const live = await connected();
    engine.socket.respond = null; // Answer the first frame line only.
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    // The frame was stamped as it was answered; draw it 10 ms later.
    await vi.advanceTimersByTimeAsync(10);
    animate();
    // 10 ms, plus the 0.5 ms the handshake overestimates the offset by: the engine stamps on
    // answering, not half-way through the round trip as the handshake assumes.
    expect(live.metrics().delayMs).toEqual({ p50: 10.5, p95: 10.5, max: 10.5 });
  });

  it("changes its state only when a frame changes something", async () => {
    const live = await connected();
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    const changes = vi.fn();
    live.onChange = changes;
    await vi.advanceTimersByTimeAsync(10 * REPLY_MS);
    expect(changes).not.toHaveBeenCalled();
    engine.enabled = [true, true, false, false];
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it("follows the engine's channel states, reading each enabled channel", async () => {
    const live = await connected();
    engine.enabled = [false, true, false, true];
    await vi.advanceTimersByTimeAsync(3 * REPLY_MS);
    expect(live.state.enabled).toEqual([false, true, false, true]);
    expect(engine.lines.at(-1)).toContain(":WAV:FORM REAL;SOUR CHAN2;PRE?;DATA?;SOUR CHAN4");
  });

  it("counts a frame the engine answers with an error, shows it and carries on", async () => {
    const live = await connected();
    engine.frameErrors = ['-221,"Settings conflict"'];
    engine.enabled = [true, true, false, false];
    await vi.advanceTimersByTimeAsync(3 * REPLY_MS);
    expect(live.metrics().errorFrames).toBe(1);
    expect(live.state.frameError).toBe('-221,"Settings conflict"');
    // The states before the error still count, and reading carries on after the retry delay.
    expect(live.state.enabled).toEqual([true, true, false, false]);
    const lines = engine.lines.length;
    await vi.advanceTimersByTimeAsync(50);
    expect(engine.lines.length).toBeGreaterThan(lines);
    expect(live.state.connection).toBe("connected");
    // The next frame read whole clears the error, though nothing else changed.
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    expect(live.state.frameError).toBeNull();
  });

  it("keeps the channel states when a frame line with errors replied nothing", async () => {
    const live = await connected();
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    engine.frameErrors = ['-102,"Syntax error"'];
    engine.repliesBeforeErrors = false;
    engine.enabled = [false, false, false, true];
    await vi.advanceTimersByTimeAsync(3 * REPLY_MS);
    expect(live.state.frameError).toBe('-102,"Syntax error"');
    expect(live.state.enabled).toEqual([true, false, false, false]);
  });

  it("disconnects, saying why, when the engine closes the connection", async () => {
    const live = await connected();
    engine.socket.drop(1001, "going away");
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    expect(live.state.connection).toBe("disconnected");
    expect(live.state.message).toContain("1001");
    animate();
    expect(animationFrames).toHaveLength(0);
  });

  it("skips a frame whose preamble and data came from two captures, and reads on", async () => {
    const live = await connected();
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    animate();
    const before = drawn.length;
    engine.samples = [1, 2, 3, 4, 5, 6]; // ACQ:POIN changed between PRE? and DATA?
    await vi.advanceTimersByTimeAsync(3 * REPLY_MS);
    animate();
    expect(live.state.connection).toBe("connected");
    expect(drawn).toHaveLength(before);
    engine.samples = [0, 0, 0, 0];
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    animate();
    expect(drawn).toHaveLength(before + 1);
    expect(Array.from(drawn.at(-1)?.[0]?.samples ?? [])).toEqual([0, 0, 0, 0]);
  });

  it("disconnects on a frame it cannot read", async () => {
    const live = await connected();
    engine.enabled = [true, false, false, false];
    const answer = engine.socket.respond;
    engine.socket.respond = (line) => {
      answer?.(line.startsWith("SYST:CLOC?;") ? "GARBLED" : line);
    };
    await vi.advanceTimersByTimeAsync(3 * REPLY_MS);
    expect(live.state.connection).toBe("disconnected");
    expect(live.state.message).toContain("string");
    expect(engine.socket.closedWith).not.toBeNull();
  });

  it("stops reading and drawing on disconnect()", async () => {
    const live = await connected();
    live.disconnect();
    const lines = engine.lines.length;
    await vi.advanceTimersByTimeAsync(10 * REPLY_MS);
    animate();
    expect(engine.lines).toHaveLength(lines);
    expect(live.state).toMatchObject({ connection: "disconnected", message: null });
  });
});

describe("LiveDisplay commands", () => {
  it.each([
    ["run", "RUN"],
    ["stop", "STOP"],
    ["single", "SING"],
  ] as const)("%s sends %s", async (method, line) => {
    const live = await connected();
    const sending = live[method]();
    await vi.advanceTimersByTimeAsync(5 * REPLY_MS);
    await sending;
    expect(engine.lines).toContain(line);
  });

  it("switches a channel on and off", async () => {
    const live = await connected();
    const sending = Promise.all([live.setChannel(2, true), live.setChannel(1, false)]);
    await vi.advanceTimersByTimeAsync(10 * REPLY_MS);
    await sending;
    expect(engine.lines).toContain("CHAN2:DISP ON");
    expect(engine.lines).toContain("CHAN1:DISP OFF");
  });

  it("shows an error a command queued", async () => {
    const live = await connected();
    const sending = live.command("BAD");
    await vi.advanceTimersByTimeAsync(10 * REPLY_MS);
    await sending;
    expect(live.state.message).toBe('-113,"Undefined header"');
    const running = live.run();
    await vi.advanceTimersByTimeAsync(10 * REPLY_MS);
    await running;
    expect(live.state.message).toBeNull();
  });

  it("shows why the connection closed, not that a queued command could not run", async () => {
    const live = await connected();
    const sending = live.run(); // Queued behind the frame line on the wire.
    engine.socket.drop(1001, "going away");
    await sending;
    expect(live.state.message).toBe("the engine closed the connection (code 1001: going away)");
  });

  it("does nothing while disconnected", async () => {
    const live = display();
    await live.run();
    expect(live.state.connection).toBe("disconnected");
  });
});

describe("LiveDisplay.catchGlitch", () => {
  /** The lines themselves, not built from GLITCH: they are what the engine must receive. */
  /** The Single when CH2 is off, as it is on the fake engine; with CH2 on it is a plain SING. */
  const SINGLE_LINE = "CHAN2:DISP ON;:SING";
  const GLITCH_LINE = "SOUR2:FAUL GLIT,1.5,20";

  /** The lines `engine` received apart from the clock and frame lines. */
  function commands(of: Engine): string[] {
    return of.lines.filter((line) => !line.startsWith(READ_CLOCK));
  }

  /** The lines `of` received from the first Single to the last glitch line, both included. */
  function catchLines(of: Engine): string[] {
    return of.lines.slice(of.lines.indexOf(SINGLE_LINE), of.lines.lastIndexOf(GLITCH_LINE) + 1);
  }

  // 4 ms: what each line costs the Simulated engine in a browser, the nested-timer clamp.
  it.each([REPLY_MS, 4])(
    "turns CH2 on, when it is off, and arms a Single in one line, then sends the glitch on a line of its own 5 ms after it went out, when replies take %i ms",
    async (replyMs) => {
      const live = await connected();
      engine.replyMs = replyMs;
      await vi.advanceTimersByTimeAsync(10); // A frame line of replyMs is on the wire.
      const catching = live.catchGlitch();
      await vi.advanceTimersByTimeAsync(30);
      await catching;
      expect(commands(engine)).toEqual([SINGLE_LINE, GLITCH_LINE]);
      const single = engine.arrivedAt.get(SINGLE_LINE) ?? NaN;
      expect((engine.arrivedAt.get(GLITCH_LINE) ?? NaN) - single).toBe(5);
      expect(live.state.message).toBeNull();
    },
  );

  it("sends a plain Single when CH2 is on, which keeps the measurement statistics, with the same 5 ms to the glitch", async () => {
    const live = await connected();
    engine.enabled = [true, true, false, false];
    await vi.advanceTimersByTimeAsync(5 * REPLY_MS); // A frame reports it.
    const catching = live.catchGlitch();
    await vi.advanceTimersByTimeAsync(20);
    await catching;
    expect(commands(engine)).toEqual(["SING", GLITCH_LINE]);
    const single = engine.arrivedAt.get("SING") ?? NaN;
    expect((engine.arrivedAt.get(GLITCH_LINE) ?? NaN) - single).toBe(5);
  });

  it.each([
    { was: true, line: SINGLE_LINE },
    { was: false, line: "SING" },
  ])(
    "goes by the frame on the wire when pressed, not by the CH2 state shown then ($was)",
    async ({ was, line }) => {
      const live = await connected();
      engine.enabled = [true, was, false, false];
      await vi.advanceTimersByTimeAsync(5 * REPLY_MS);
      engine.enabled = [true, !was, false, false]; // The frame on the wire will report this.
      expect(live.state.enabled[1]).toBe(was);
      const catching = live.catchGlitch();
      await vi.advanceTimersByTimeAsync(20);
      await catching;
      expect(commands(engine)).toEqual([line, GLITCH_LINE]);
    },
  );

  it("turns CH2 on when no frame has reported the channel states yet", async () => {
    const live = display({ handshakeSamples: 1 });
    const connecting = live.connect(URL);
    await vi.advanceTimersByTimeAsync(0);
    engine.enabled = [true, true, false, false];
    engine.frameErrors = ['-102,"Syntax error"'];
    engine.repliesBeforeErrors = false; // The first frame line replies nothing.
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    await connecting;
    const catching = live.catchGlitch();
    await vi.advanceTimersByTimeAsync(20);
    await catching;
    expect(live.state.frameError).toContain("Syntax error");
    expect(commands(engine)).toEqual([SINGLE_LINE, GLITCH_LINE]);
  });

  it("sends no glitch when the connection drops after the Single", async () => {
    const live = await connected();
    const catching = live.catchGlitch();
    await vi.advanceTimersByTimeAsync(3); // The Single has its answer.
    engine.socket.drop(1001, "going away");
    await vi.advanceTimersByTimeAsync(20);
    await catching;
    expect(commands(engine)).toEqual([SINGLE_LINE]);
    expect(live.state.connection).toBe("disconnected");
    expect(live.state.message).toContain("going away");
    expect(canCatchGlitch(live.state)).toBe(false);
    const reconnecting = live.connect(URL);
    await vi.advanceTimersByTimeAsync(20);
    await reconnecting;
    expect(canCatchGlitch(live.state)).toBe(true);
    expect(commands(engine)).toEqual([]);
  });

  it("sends no frame line from the Single until the glitch line, then reads frames again", async () => {
    const live = await connected();
    const catching = live.catchGlitch();
    await vi.advanceTimersByTimeAsync(20);
    await catching;
    expect(catchLines(engine)).toEqual([SINGLE_LINE, GLITCH_LINE]);
    const after = engine.lines.slice(engine.lines.indexOf(GLITCH_LINE) + 1);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((line) => line.startsWith(READ_CLOCK))).toBe(true);
  });

  it("sends one Single and one glitch when called again during a catch, and returns the same catch", async () => {
    const live = await connected();
    const first = live.catchGlitch();
    await vi.advanceTimersByTimeAsync(3); // The Single has its answer.
    const second = live.catchGlitch();
    expect(second).toBe(first);
    await vi.advanceTimersByTimeAsync(20);
    await Promise.all([first, second]);
    expect(commands(engine)).toEqual([SINGLE_LINE, GLITCH_LINE]);
    expect(engine.lines.at(-1)?.startsWith(`${READ_CLOCK};`)).toBe(true); // Then frames again.
  });

  it("allows a new catch once the last one has ended", async () => {
    const live = await connected();
    const first = live.catchGlitch();
    await vi.advanceTimersByTimeAsync(20);
    await first;
    const second = live.catchGlitch();
    await vi.advanceTimersByTimeAsync(20);
    await second;
    expect(commands(engine)).toEqual([SINGLE_LINE, GLITCH_LINE, SINGLE_LINE, GLITCH_LINE]);
  });

  it("reports catching in its state from the call to the end of the glitch line", async () => {
    const live = await connected();
    const seen: boolean[] = [];
    live.onChange = (state) => seen.push(state.catching);
    expect(live.state.catching).toBe(false);
    const catching = live.catchGlitch();
    expect(live.state.catching).toBe(true);
    await vi.advanceTimersByTimeAsync(3);
    expect(live.state.catching).toBe(true); // Waiting out the 5 ms.
    await vi.advanceTimersByTimeAsync(20);
    await catching;
    expect(live.state.catching).toBe(false);
    expect(seen.filter((catching) => catching)).not.toHaveLength(0);
  });

  it("clears catching on connecting again mid-catch, and the old catch ending does not clear the new one's", async () => {
    const live = display({ handshakeSamples: 1 });
    const connecting = live.connect(URL);
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    await connecting;
    const first = live.catchGlitch();
    await vi.advanceTimersByTimeAsync(2 * REPLY_MS); // Its Single has its answer.
    const reconnecting = live.connect(URL);
    expect(live.state.catching).toBe(false);
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    await reconnecting;
    const second = live.catchGlitch(); // A catch of the new connection.
    expect(second).not.toBe(first);
    expect(live.state.catching).toBe(true);
    let secondEnded = false;
    void second.then(() => {
      secondEnded = true;
    });
    await vi.advanceTimersByTimeAsync(3); // The first catch's wait is over, the second's is not.
    await first;
    expect(secondEnded).toBe(false);
    expect(live.state.catching).toBe(true);
    await vi.advanceTimersByTimeAsync(20);
    await second;
    expect(live.state.catching).toBe(false);
  });

  it("sends no glitch to an engine it connected to during the wait", async () => {
    // A one-round-trip handshake, so the new connection is up well before the wait ends.
    const live = display({ handshakeSamples: 1 });
    const connecting = live.connect(URL);
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    await connecting;
    const first = engine;
    const catching = live.catchGlitch();
    await vi.advanceTimersByTimeAsync(2 * REPLY_MS); // The Single has its answer.
    expect(commands(first)).toEqual([SINGLE_LINE]);
    const reconnecting = live.connect(URL);
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    expect(live.state.connection).toBe("connected"); // With 3 ms of the wait left.
    await vi.advanceTimersByTimeAsync(20);
    await Promise.all([catching, reconnecting]);
    expect(engine).not.toBe(first);
    expect(commands(first)).toEqual([SINGLE_LINE]);
    expect(commands(engine)).toEqual([]);
  });

  it("sends no glitch to an engine it connected to before the Single", async () => {
    const live = await connected();
    const first = engine;
    const catching = live.catchGlitch();
    const reconnecting = live.connect(URL); // Closes the old connection before the Single goes out.
    await vi.advanceTimersByTimeAsync(20);
    await Promise.all([catching, reconnecting]);
    expect(engine).not.toBe(first);
    expect(live.state.connection).toBe("connected");
    expect(commands(first)).toEqual([]);
    expect(commands(engine)).toEqual([]);
  });

  it("does nothing while disconnected", async () => {
    const live = display();
    const catching = live.catchGlitch();
    await vi.advanceTimersByTimeAsync(20);
    await catching;
    expect(live.state).toMatchObject({ connection: "disconnected", message: null });
    expect(engines).toEqual([]);
  });
});

describe("canCatchGlitch", () => {
  const connected: DisplayState = { ...NOT_CONNECTED, connection: "connected" };

  it("offers the catch only when connected and not catching", () => {
    expect(canCatchGlitch(connected)).toBe(true);
    expect(canCatchGlitch({ ...connected, catching: true })).toBe(false);
    expect(canCatchGlitch({ ...NOT_CONNECTED, connection: "connecting" })).toBe(false);
    expect(canCatchGlitch(NOT_CONNECTED)).toBe(false);
  });
});
