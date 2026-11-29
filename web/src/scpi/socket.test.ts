import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { block, bytes, texts } from "../test/bytes";
import { FakeWebSocket, NO_ERROR, openFake } from "../test/fakeWebSocket";
import { ConnectionError, ProtocolError, ReplyTimeoutError, ScpiError } from "./errors";
import {
  DEFAULT_ENGINE_URL as URL,
  MAX_REPLY_BYTES,
  ScpiSocket,
  type ScpiSocketOptions,
} from "./socket";

const TIMEOUT_MS = 1000;

/** The fake WebSocket the last `ScpiSocket.open` created. */
let fake: FakeWebSocket;
/** The time the injected clock reads, in milliseconds. */
let clock: number;

function options(overrides: ScpiSocketOptions = {}): ScpiSocketOptions {
  return {
    timeoutMs: TIMEOUT_MS,
    now: () => clock,
    createSocket: (url) => (fake = new FakeWebSocket(url)),
    ...overrides,
  };
}

/** An open ScpiSocket over a fresh fake. */
async function connected(): Promise<ScpiSocket> {
  const { socket, engine } = await openFake(options());
  fake = engine;
  return socket;
}

/** Settles `promise` into a value or an error, so a test can assert on a rejection later. */
function settled<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  clock = 1000;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ScpiSocket.open", () => {
  it("resolves once the WebSocket opens, reading binary messages as ArrayBuffers", async () => {
    const socket = await connected();
    expect(fake.url).toBe(URL);
    expect(fake.binaryType).toBe("arraybuffer");
    expect(socket.closed).toBe(false);
  });

  it("rejects when the connection closes before it opens (refused, or the origin not allowed)", async () => {
    const opening = settled(ScpiSocket.open(URL, options()));
    fake.drop(1006);
    const { error } = await opening;
    expect(error).toBeInstanceOf(ConnectionError);
    expect((error as Error).message).toContain(URL);
    expect((error as Error).message).toContain("--ws-origin");
  });

  it("rejects an engine URL the WebSocket constructor refuses", async () => {
    const opening = ScpiSocket.open(
      "http://x",
      options({
        createSocket: () => {
          throw new SyntaxError("bad scheme");
        },
      }),
    );
    await expect(opening).rejects.toThrow(ConnectionError);
    await expect(opening).rejects.toThrow("bad scheme");
  });

  it("rejects and closes the WebSocket when it does not open within the timeout", async () => {
    const opening = settled(ScpiSocket.open(URL, options()));
    vi.advanceTimersByTime(TIMEOUT_MS);
    expect((await opening).error).toBeInstanceOf(ConnectionError);
    expect(fake.closedWith).not.toBeNull();
  });

  it("does not time out once open", async () => {
    const socket = await connected();
    vi.advanceTimersByTime(TIMEOUT_MS * 10);
    expect(socket.closed).toBe(false);
    expect(fake.closedWith).toBeNull();
  });
});

describe("ScpiSocket.run", () => {
  it("sends the line, then SYST:ERR?, and resolves with the line's reply", async () => {
    const socket = await connected();
    const running = socket.run("*IDN?");
    expect(fake.sent).toEqual(["*IDN?", "SYST:ERR?"]);
    clock = 1005;
    fake.receive(bytes("OpenScope,OS-4,1,0.1"));
    clock = 1006;
    fake.receive(bytes(NO_ERROR));
    const response = await running;
    expect(texts([response.reply ?? new Uint8Array()])).toEqual(["OpenScope,OS-4,1,0.1"]);
    expect(response.sentAt).toBe(1000);
    expect(response.receivedAt).toBe(1005);
  });

  it("resolves with a null reply for a line that replies nothing", async () => {
    const socket = await connected();
    const running = socket.run("RUN");
    fake.receive(bytes(NO_ERROR));
    expect((await running).reply).toBeNull();
  });

  it("query() resolves with the reply of a line that replies", async () => {
    const socket = await connected();
    const querying = socket.query("*IDN?");
    fake.receive(bytes("OpenScope"));
    fake.receive(bytes(NO_ERROR));
    expect(texts([(await querying).reply])).toEqual(["OpenScope"]);
  });

  it("query() rejects a line that replies nothing, and stays open", async () => {
    const socket = await connected();
    const querying = socket.query("RUN");
    fake.receive(bytes(NO_ERROR));
    await expect(querying).rejects.toThrow(ProtocolError);
    expect(socket.closed).toBe(false);
  });

  it("passes a block with ;, quotes and an error-entry look-alike through whole", async () => {
    const socket = await connected();
    const running = socket.run("WAV:DATA?");
    const reply = bytes(block(bytes(`0,"No error";'`)));
    fake.receive(reply);
    fake.receive(bytes(NO_ERROR));
    expect((await running).reply).toEqual(reply);
  });

  it("drains every queued error and rejects with all of them, oldest first", async () => {
    const socket = await connected();
    const running = settled(socket.run("CHAN5:SCAL 1"));
    fake.receive(bytes('-114,"Header suffix out of range"'));
    expect(fake.sent).toEqual(["CHAN5:SCAL 1", "SYST:ERR?", "SYST:ERR?"]);
    fake.receive(bytes('-350,"Queue overflow"'));
    fake.receive(bytes(NO_ERROR));
    const { error } = await running;
    expect(error).toBeInstanceOf(ScpiError);
    expect((error as ScpiError).errors).toEqual([
      { code: -114, message: "Header suffix out of range" },
      { code: -350, message: "Queue overflow" },
    ]);
    expect((error as ScpiError).reply).toBeNull();
    expect(socket.closed).toBe(false);
  });

  it("keeps what a line replied before an error stopped it", async () => {
    const socket = await connected();
    const running = settled(socket.run("SYST:CLOC?;:WAV:DATA?"));
    fake.receive(bytes("1764400000000000"));
    fake.receive(bytes('-230,"Data corrupt or stale"'));
    fake.receive(bytes(NO_ERROR));
    const error = (await running).error as ScpiError;
    expect(texts([error.reply ?? new Uint8Array()])).toEqual(["1764400000000000"]);
    expect(error.errors).toEqual([{ code: -230, message: "Data corrupt or stale" }]);
  });

  it("reads 20 queued errors, the queue's depth", async () => {
    const socket = await connected();
    const running = settled(socket.run("X"));
    for (let entry = 0; entry < 20; entry += 1) fake.receive(bytes('-113,"Undefined header"'));
    fake.receive(bytes(NO_ERROR));
    expect(((await running).error as ScpiError).errors).toHaveLength(20);
  });

  it("closes on a 21st queued error: the peer is not following the protocol", async () => {
    const socket = await connected();
    const running = settled(socket.run("X"));
    for (let entry = 0; entry < 21; entry += 1) fake.receive(bytes('-113,"Undefined header"'));
    expect((await running).error).toBeInstanceOf(ProtocolError);
    expect(socket.closed).toBe(true);
  });

  it("runs queued lines one at a time, each after the one before has its answer", async () => {
    const socket = await connected();
    const first = socket.run("*IDN?");
    const second = socket.run("CHAN1:DISP?");
    expect(fake.sent).toEqual(["*IDN?", "SYST:ERR?"]);
    fake.receive(bytes("OpenScope"));
    expect(fake.sent).toHaveLength(2);
    fake.receive(bytes(NO_ERROR));
    await first;
    expect(fake.sent).toEqual(["*IDN?", "SYST:ERR?", "CHAN1:DISP?", "SYST:ERR?"]);
    fake.receive(bytes("1"));
    fake.receive(bytes(NO_ERROR));
    expect(texts([(await second).reply ?? new Uint8Array()])).toEqual(["1"]);
  });

  it("runs the next queued line after one that failed", async () => {
    const socket = await connected();
    const first = settled(socket.run("BAD"));
    const second = socket.run("RUN");
    fake.receive(bytes('-113,"Undefined header"'));
    fake.receive(bytes(NO_ERROR));
    expect((await first).error).toBeInstanceOf(ScpiError);
    expect(fake.sent.slice(-2)).toEqual(["RUN", "SYST:ERR?"]);
    fake.receive(bytes(NO_ERROR));
    expect((await second).reply).toBeNull();
  });

  it.each([
    ["a newline", "*IDN?\n*RST"],
    ["a carriage return and newline", "*IDN?\r\n"],
    ["a byte outside ASCII", "SOUR1:FREQ 1µ"],
    ["a query of the error queue", "SYST:ERR?"],
    ["a long-form query of the error queue", "*CLS;:system:error:next?"],
  ])("refuses a line with %s, sending nothing and staying open", async (_, line) => {
    const socket = await connected();
    await expect(socket.run(line)).rejects.toThrow(TypeError);
    expect(fake.sent).toEqual([]);
    expect(socket.closed).toBe(false);
  });

  it("sends every ASCII byte but the newline, a carriage return included", async () => {
    const socket = await connected();
    const line = String.fromCharCode(...Array.from({ length: 128 }, (_, code) => code)).replace(
      "\n",
      "",
    );
    void socket.run(line);
    expect(fake.sent[0]).toBe(line);
  });
});

describe("ScpiSocket failures", () => {
  /** An open socket with one line on the wire and one queued behind it. */
  async function busy() {
    const socket = await connected();
    const onClose = vi.fn();
    socket.onClose = onClose;
    const current = settled(socket.run("*IDN?"));
    const queued = settled(socket.run("RUN"));
    return { socket, onClose, current, queued };
  }

  async function expectClosed(
    { socket, onClose, current, queued }: Awaited<ReturnType<typeof busy>>,
    currentError: new (...args: never[]) => Error,
  ) {
    expect((await current).error).toBeInstanceOf(currentError);
    expect((await queued).error).toBeInstanceOf(ConnectionError);
    expect(socket.closed).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose.mock.calls[0]?.[0]).toBeInstanceOf(currentError);
    await expect(socket.run("*IDN?")).rejects.toThrow(ConnectionError);
    expect(fake.sent).toEqual(["*IDN?", "SYST:ERR?"]);
  }

  it("closes when the reply does not arrive within the timeout", async () => {
    const state = await busy();
    vi.advanceTimersByTime(TIMEOUT_MS - 1);
    expect(state.socket.closed).toBe(false);
    vi.advanceTimersByTime(1);
    await expectClosed(state, ReplyTimeoutError);
    expect(fake.closedWith).not.toBeNull();
  });

  it("times out the whole exchange, not each message", async () => {
    const state = await busy();
    vi.advanceTimersByTime(TIMEOUT_MS - 10);
    fake.receive(bytes("OpenScope"));
    vi.advanceTimersByTime(10);
    await expectClosed(state, ReplyTimeoutError);
  });

  it("starts the timeout of a queued line when it is sent", async () => {
    const socket = await connected();
    const first = socket.run("*IDN?");
    const second = socket.run("RUN");
    vi.advanceTimersByTime(TIMEOUT_MS - 1);
    fake.receive(bytes(NO_ERROR));
    await first;
    vi.advanceTimersByTime(TIMEOUT_MS - 1);
    fake.receive(bytes(NO_ERROR));
    await expect(second).resolves.toEqual({ reply: null, sentAt: 1000, receivedAt: 1000 });
  });

  it("closes when the engine drops the connection mid-exchange", async () => {
    const state = await busy();
    fake.drop(1001, "going away");
    await expectClosed(state, ConnectionError);
    const error = (await state.current).error as Error;
    expect(error.message).toContain("1001");
  });

  it("closes on a text message: the engine replies in binary", async () => {
    const state = await busy();
    fake.receive(NO_ERROR);
    await expectClosed(state, ProtocolError);
  });

  it("closes on a message no line is waiting for", async () => {
    const socket = await connected();
    const onClose = vi.fn();
    socket.onClose = onClose;
    fake.receive(bytes(NO_ERROR));
    expect(socket.closed).toBe(true);
    expect(onClose.mock.calls[0]?.[0]).toBeInstanceOf(ProtocolError);
  });

  it("closes when the error check does not reply an error-queue entry", async () => {
    const state = await busy();
    fake.receive(bytes("OpenScope"));
    fake.receive(bytes("1"));
    await expectClosed(state, ProtocolError);
  });

  it("closes on a reply longer than the limit", async () => {
    const state = await busy();
    fake.receive(new Uint8Array(MAX_REPLY_BYTES + 1));
    await expectClosed(state, ProtocolError);
  });

  it("accepts a reply exactly at the limit", async () => {
    const socket = await connected();
    const running = socket.run("WAV:DATA?");
    fake.receive(new Uint8Array(MAX_REPLY_BYTES));
    fake.receive(bytes(NO_ERROR));
    expect((await running).reply).toHaveLength(MAX_REPLY_BYTES);
  });

  it("ignores messages and close events after it has closed", async () => {
    const state = await busy();
    state.socket.close();
    fake.receive(bytes(NO_ERROR));
    fake.drop();
    vi.advanceTimersByTime(TIMEOUT_MS * 2);
    await expectClosed(state, ConnectionError);
  });

  it("close() rejects the line on the wire and those queued, with a normal close code", async () => {
    const state = await busy();
    state.socket.close();
    expect(fake.closedWith?.code).toBe(1000);
    await expectClosed(state, ConnectionError);
    state.socket.close();
    expect(state.onClose).toHaveBeenCalledTimes(1);
  });
});
