import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READ_CLOCK } from "../metrics/clock";
import { ConnectionError } from "../scpi/errors";
import { DEFAULT_ENGINE_URL as URL, NEXT_ERROR } from "../scpi/socket";
import type { Waveform } from "../scope/frame";
import { block, bytes, float32Bytes, PREAMBLE } from "../test/bytes";
import { FakePage } from "../test/fakePage";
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
let page: FakePage;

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
    page,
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
  page = new FakePage();
});

afterEach(() => {
  vi.restoreAllMocks();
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

describe("LiveDisplay on a hidden page", () => {
  /** The channel states without any waveform. */
  const KEEP_ALIVE_LINE = "SYST:CLOC?;:CHAN1:DISP?;:CHAN2:DISP?;:CHAN3:DISP?;:CHAN4:DISP?";

  /** The lines the engine received while `during` ran. */
  async function linesDuring(during: () => Promise<unknown>): Promise<string[]> {
    const before = engine.lines.length;
    await during();
    return engine.lines.slice(before);
  }

  it("asks for no more frames, though no animation frame ever runs to draw the last one", async () => {
    await connected();
    const visible = await linesDuring(() => vi.advanceTimersByTimeAsync(20 * REPLY_MS));
    expect(visible).toHaveLength(20);
    page.setHidden(true);
    expect(await linesDuring(() => vi.advanceTimersByTimeAsync(20_000))).toEqual([]);
  });

  it("sends a line without waveforms every 30 s, which keeps its Session and its channel states", async () => {
    const live = await connected();
    page.setHidden(true);
    await vi.advanceTimersByTimeAsync(REPLY_MS); // The frame line on the wire is answered.
    engine.enabled = [false, true, false, true]; // By another Session.
    const lines = await linesDuring(() => vi.advanceTimersByTimeAsync(90_010));
    expect(lines).toEqual([KEEP_ALIVE_LINE, KEEP_ALIVE_LINE, KEEP_ALIVE_LINE]);
    expect(live.state.enabled).toEqual([false, true, false, true]);
  });

  it("is never silent for two minutes when the browser runs timers once a minute", async () => {
    await connected();
    // Chrome's intensive throttling of a hidden page. Replies are not timers, so they still come.
    const setTimer = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((run: () => void, ms = 0) => {
      const wholeMinute = Math.ceil((now() + ms) / 60_000) * 60_000;
      return setTimer(run, ms < 1000 ? ms : wholeMinute - now());
    });
    page.setHidden(true);
    const arrivals: number[] = [now()];
    for (let second = 0; second < 1800; second += 1) {
      const lines = await linesDuring(() => vi.advanceTimersByTimeAsync(1000));
      if (lines.length > 0) arrivals.push(now());
    }
    const gaps = arrivals.slice(1).map((at, index) => at - (arrivals[index] ?? NaN));
    expect(gaps.length).toBeGreaterThan(0);
    expect(Math.max(...gaps, now() - (arrivals.at(-1) ?? NaN))).toBeLessThan(120_000);
  });

  it("draws neither a keep-alive nor a frame from before it was hidden, whose delay would be the hidden time", async () => {
    const live = await connected();
    for (let frame = 0; frame < 5; frame += 1) {
      await vi.advanceTimersByTimeAsync(16);
      animate();
    }
    const before = live.metrics();
    await vi.advanceTimersByTimeAsync(5); // A frame waits to be drawn, and one is on the wire.
    page.setHidden(true);
    await vi.advanceTimersByTimeAsync(40_000); // One keep-alive.
    animate(); // Some browsers still run a few.
    page.setHidden(false);
    animate(); // Before the fresh frame's answer.
    expect(live.metrics().frames).toBe(before.frames);
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    animate();
    expect(live.metrics().frames).toBe(before.frames + 1);
    expect(drawn.at(-1)).toHaveLength(1);
    expect(live.metrics().delayMs?.max).toBe(before.delayMs?.max);
  });

  it("drops a frame it asked for before it was hidden that only comes once it is shown again", async () => {
    const live = await connected();
    engine.replyMs = 5000; // As when the browser freezes the page or the computer sleeps.
    await vi.advanceTimersByTimeAsync(REPLY_MS); // The first frame comes; the next takes 5 s.
    page.setHidden(true);
    await vi.advanceTimersByTimeAsync(3000);
    page.setHidden(false);
    engine.replyMs = REPLY_MS;
    await vi.advanceTimersByTimeAsync(2000);
    animate();
    expect(live.metrics()).toMatchObject({ frames: 0, delayMs: null });
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    animate();
    expect(live.metrics().frames).toBe(1);
    expect(live.metrics().delayMs?.max).toBeLessThan(2);
  });

  it("reads 0 fps while hidden, and the visible rate again from the second frame on return", async () => {
    const live = await connected();
    const drawFrames = async (count: number) => {
      for (let frame = 0; frame < count; frame += 1) {
        await vi.advanceTimersByTimeAsync(16);
        animate();
      }
    };
    await drawFrames(5);
    page.setHidden(true);
    expect(live.metrics().framesPerSecond).toBe(0);
    await vi.advanceTimersByTimeAsync(4000);
    page.setHidden(false);
    await drawFrames(1);
    expect(live.metrics().framesPerSecond).toBe(0); // One frame has no rate yet: not 0.25.
    await drawFrames(1);
    expect(live.metrics().framesPerSecond).toBeCloseTo(1000 / 16, 6);
  });

  it("keeps showing a frame line's error, which a line without waveforms says nothing about", async () => {
    const live = await connected();
    engine.frameErrors = ['-221,"Settings conflict"'];
    await vi.advanceTimersByTimeAsync(3 * REPLY_MS);
    page.setHidden(true);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(engine.lines.at(-1)).toBe(KEEP_ALIVE_LINE);
    expect(live.state.frameError).toBe('-221,"Settings conflict"');
  });

  it("connects while hidden without reading a waveform, and draws once shown", async () => {
    page.hidden = true;
    const live = await connected();
    expect(live.state.connection).toBe("connected");
    await vi.advanceTimersByTimeAsync(100_000);
    expect(engine.lines.filter((line) => line.includes("DATA?"))).toEqual([]);
    expect(live.state.enabled).toEqual([true, false, false, false]);
    page.setHidden(false);
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    animate();
    expect(drawn).toHaveLength(1);
    expect(live.metrics().delayMs?.max).toBeLessThan(2);
  });

  it("runs commands at once", async () => {
    const live = await connected();
    page.setHidden(true);
    await vi.advanceTimersByTimeAsync(1000);
    const lines = await linesDuring(async () => {
      void live.stop();
      await vi.advanceTimersByTimeAsync(REPLY_MS);
    });
    expect(lines).toEqual(["STOP"]);
  });

  it("stops waiting and watching the page when it disconnects", async () => {
    const watch = vi.spyOn(page, "addEventListener");
    const live = await connected();
    page.setHidden(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.getTimerCount()).toBe(1); // The keep-alive's.
    const unwatch = vi.spyOn(page, "removeEventListener");
    live.disconnect();
    expect(vi.getTimerCount()).toBe(0);
    // The same function: removing any other one leaves the page holding this display.
    expect(watch).toHaveBeenCalledTimes(1);
    expect(unwatch).toHaveBeenLastCalledWith("visibilitychange", watch.mock.calls[0]?.[1]);
  });

  it("shows why the engine closed the connection, and connects again, all while hidden", async () => {
    const live = await connected();
    page.setHidden(true);
    await vi.advanceTimersByTimeAsync(1000);
    engine.socket.drop(1001, "going away");
    expect(live.state).toMatchObject({ connection: "disconnected" });
    expect(live.state.message).toContain("going away");
    const reconnecting = live.connect(URL);
    await vi.advanceTimersByTimeAsync(4 * REPLY_MS);
    await reconnecting;
    expect(live.state.connection).toBe("connected");
    const [first, second] = engines;
    const old = first?.lines.length;
    page.setHidden(false);
    await vi.advanceTimersByTimeAsync(10 * REPLY_MS);
    animate();
    expect(drawn).toHaveLength(1);
    expect(first?.lines).toHaveLength(old ?? NaN);
    // One frame loop: the handshake's 4 lines, then a frame line each reply.
    expect(second?.lines).toHaveLength(4 + 11);
  });

  it.each([
    { after: 0, when: "before the Single goes out" },
    { after: 3, when: "between the Single and the glitch" },
  ])(
    "finishes a catch hidden and shown again $when, with no line of its own in between",
    async ({ after }) => {
      const live = await connected();
      await vi.advanceTimersByTimeAsync(5 * REPLY_MS);
      const lines = await linesDuring(async () => {
        const catching = live.catchGlitch();
        await vi.advanceTimersByTimeAsync(after);
        page.setHidden(true);
        await vi.advanceTimersByTimeAsync(1);
        page.setHidden(false);
        await vi.advanceTimersByTimeAsync(20);
        await catching;
      });
      expect(lines.slice(0, 2)).toEqual(["CHAN2:DISP ON;:SING", "SOUR2:FAUL GLIT,1.5,20"]);
      expect(lines[2]).toContain("DATA?");
    },
  );

  it("sends no keep-alive between a catch's Single and its glitch, however late its timer runs", async () => {
    const live = await connected();
    await vi.advanceTimersByTimeAsync(5 * REPLY_MS);
    page.setHidden(true);
    await vi.advanceTimersByTimeAsync(29_998); // The keep-alive comes due within the 5 ms.
    const lines = await linesDuring(async () => {
      const catching = live.catchGlitch();
      await vi.advanceTimersByTimeAsync(20);
      await catching;
    });
    expect(lines).toEqual(["CHAN2:DISP ON;:SING", "SOUR2:FAUL GLIT,1.5,20", KEEP_ALIVE_LINE]);
  });

  it("asks for one fresh frame the moment it is shown, then reads as before", async () => {
    await connected();
    await vi.advanceTimersByTimeAsync(5 * REPLY_MS);
    page.setHidden(true);
    await vi.advanceTimersByTimeAsync(20_000);
    const atOnce = await linesDuring(async () => {
      page.setHidden(false);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(atOnce).toEqual([expect.stringContaining(":WAV:FORM REAL;SOUR CHAN1;PRE?;DATA?")]);
    expect(await linesDuring(() => vi.advanceTimersByTimeAsync(20 * REPLY_MS))).toHaveLength(20);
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
  // The lines themselves, not built from GLITCH: they are what the engine must receive.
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

  it("keeps the 5 ms when pressed with no frame line on the wire, though the browser holds timers and replies back until it has drawn the press", async () => {
    const live = await connected();
    engine.frameErrors = ['-230,"Data corrupt or stale"']; // As after *RST, before a capture.
    await vi.advanceTimersByTimeAsync(5 * REPLY_MS);
    expect(live.metrics().errorFrames).toBe(1); // The frame loop waits, with nothing on the wire.
    const drawnAt = now() + 15; // The fake engine's replies are timers too.
    const { setTimeout } = globalThis;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((run: () => void, ms = 0) =>
      setTimeout(run, Math.max(ms, drawnAt - now())),
    );
    const catching = live.catchGlitch();
    await vi.advanceTimersByTimeAsync(40);
    await catching;
    expect(commands(engine)).toEqual([SINGLE_LINE, GLITCH_LINE]);
    const single = engine.arrivedAt.get(SINGLE_LINE) ?? NaN;
    expect((engine.arrivedAt.get(GLITCH_LINE) ?? NaN) - single).toBe(5);
  });

  it("sends the Single as soon as the frame line on the wire has its answer", async () => {
    const live = await connected();
    engine.replyMs = 3; // Under the clamp below, so a timer started at the press shows too.
    await vi.advanceTimersByTimeAsync(REPLY_MS + 1); // A frame line is on its way to its answer.
    const frameSentAt = engine.arrivedAt.get(engine.lines.at(-1) ?? "") ?? NaN;
    const { setTimeout } = globalThis; // With the browser's clamp, so a timer of its own shows.
    vi.spyOn(globalThis, "setTimeout").mockImplementation((run: () => void, ms = 0) =>
      setTimeout(run, Math.max(ms, 4)),
    );
    const catching = live.catchGlitch();
    await vi.advanceTimersByTimeAsync(60);
    await catching;
    expect((engine.arrivedAt.get(SINGLE_LINE) ?? NaN) - frameSentAt).toBe(3);
  });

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
