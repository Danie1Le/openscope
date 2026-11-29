import type { WebSocketLike } from "../scpi/socket";

type Listener = (event: never) => void;

/** A WebSocket the test drives by hand: it records what the client sends and plays the engine. */
export class FakeWebSocket implements WebSocketLike {
  binaryType: BinaryType = "blob";
  /** The text messages sent, in order. */
  readonly sent: string[] = [];
  /** The code and reason the client closed with, once it has. */
  closedWith: { code?: number | undefined; reason?: string | undefined } | null = null;
  readonly #listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: Listener): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }

  send(data: string): void {
    if (this.closedWith !== null) throw new Error("send() on a closed FakeWebSocket");
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.closedWith !== null) return;
    this.closedWith = { code, reason };
    this.#emit("close", { code: code ?? 1005, reason: reason ?? "" });
  }

  // The engine's side.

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
    for (const listener of this.#listeners.get(type) ?? [])
      (listener as (e: object) => void)(event);
  }
}
