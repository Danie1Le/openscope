import {
  DEFAULT_ENGINE_URL,
  NEXT_ERROR,
  ScpiSocket,
  type ScpiSocketOptions,
  type WebSocketLike,
} from "../scpi/socket";
import { bytes } from "./bytes";

type Listener = (event: never) => void;

/** What `SYST:ERR?` replies once the error queue is empty. */
export const NO_ERROR = '0,"No error"';

/** A WebSocket the test drives by hand: it records what the client sends and plays the engine. */
export class FakeWebSocket implements WebSocketLike {
  binaryType: BinaryType = "blob";
  /** The text messages sent, in order. */
  readonly sent: string[] = [];
  /** The code and reason the client closed with, once it has. */
  closedWith: { code?: number | undefined; reason?: string | undefined } | null = null;
  /** Called in a microtask after each line is sent, to answer it as the engine would. */
  respond: ((line: string) => void) | null = null;
  readonly #listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: Listener): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }

  send(data: string): void {
    if (this.closedWith !== null) throw new Error("send() on a closed FakeWebSocket");
    this.sent.push(data);
    queueMicrotask(() => {
      if (this.closedWith === null) this.respond?.(data);
    });
  }

  close(code?: number, reason?: string): void {
    if (this.closedWith !== null) return;
    this.closedWith = { code, reason };
    this.#emit("close", { code: code ?? 1005, reason: reason ?? "" });
  }

  // The engine's side.

  /**
   * Answers each line with what `reply` returns for it (null: no reply), and the client's error
   * check with an empty queue: an engine that queues no errors.
   */
  answer(reply: (line: string) => string | null): void {
    this.respond = (line) => {
      const answer = line === NEXT_ERROR ? NO_ERROR : reply(line);
      if (answer !== null) this.receive(bytes(answer));
    };
  }

  open(): void {
    this.#emit("open", {});
  }

  /** Sends `data` to the client as one message: bytes as a binary message, a string as text. */
  receive(data: Uint8Array | string): void {
    this.#emit("message", { data: typeof data === "string" ? data : data.slice().buffer });
  }

  /** The engine closes the connection, or the browser reports it lost. */
  drop(code = 1006, reason = ""): void {
    this.#emit("error", {});
    this.closedWith = { code, reason };
    this.#emit("close", { code, reason });
  }

  #emit(type: string, event: object): void {
    for (const listener of this.#listeners.get(type) ?? []) {
      (listener as (e: object) => void)(event);
    }
  }
}

/** An open ScpiSocket, and the FakeWebSocket under it that plays the engine. */
export async function openFake(
  options: ScpiSocketOptions = {},
): Promise<{ socket: ScpiSocket; engine: FakeWebSocket }> {
  const engines: FakeWebSocket[] = [];
  const opening = ScpiSocket.open(DEFAULT_ENGINE_URL, {
    ...options,
    createSocket: (url) => {
      const engine = new FakeWebSocket(url);
      engines.push(engine);
      return engine;
    },
  });
  const [engine] = engines;
  if (engine === undefined) throw new Error("ScpiSocket.open made no WebSocket");
  engine.open();
  return { socket: await opening, engine };
}
