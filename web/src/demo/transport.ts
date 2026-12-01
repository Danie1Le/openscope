/**
 * The Simulated engine behind a WebSocket-like transport (ADR 0005), so the display's own
 * ScpiSocket talks to it as to the engine's WebSocket (docs/scpi-reference.md, WebSocket): each
 * text message is one line of its Session, and each line that replies gets one binary message
 * back. Events arrive as tasks, as a browser's do, never during the call that caused them.
 *
 * shortcut: a message is the line as it is; it neither drops a trailing `\n` nor refuses a line
 * over 4096 bytes (-363). ScpiSocket sends neither.
 */
import { EventListeners } from "../scpi/eventListeners";
import { ScpiSocket, type WebSocketLike } from "../scpi/socket";
import type { CommandTree } from "./commandTree";
import { Session } from "./session";

/** A WebSocket to a Simulated engine's command tree, with a Session of its own. */
export class SimulatedSocket implements WebSocketLike {
  /** ScpiSocket sets it to `arraybuffer`; replies are always ArrayBuffers. */
  binaryType: BinaryType = "blob";
  readonly #tree: CommandTree;
  readonly #session = new Session();
  readonly #listeners = new EventListeners();
  #closed = false;

  /** Opens a connection to `tree`; it reports `open` in a later task. */
  constructor(tree: CommandTree) {
    this.#tree = tree;
    this.#later(() => {
      this.#listeners.emit("open", {});
    });
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    this.#listeners.add(type, listener);
  }

  /** Runs `line` in a later task, in order, and sends its reply, if any, as one binary message. */
  send(line: string): void {
    this.#later(() => {
      const reply = this.#tree.execute(this.#session, line);
      // A reply is a new array of its own, so its buffer holds exactly its bytes.
      if (reply !== null) this.#listeners.emit("message", { data: reply.buffer });
    });
  }

  /** Ends the Session: lines not yet run are dropped, and `close` follows in a later task. */
  close(code = 1005, reason = ""): void {
    if (this.#closed) return;
    this.#closed = true;
    setTimeout(() => {
      this.#listeners.emit("close", { code, reason });
    });
  }

  /** Runs `task` in a later task, unless the connection has closed by then. */
  #later(task: () => void): void {
    setTimeout(() => {
      if (!this.#closed) task();
    });
  }
}

/** LiveDisplay's `open` option for a Simulated engine: each connection is a new Session of `tree`. */
export function simulatedOpener(tree: CommandTree): (url: string) => Promise<ScpiSocket> {
  return (url) => ScpiSocket.open(url, { createSocket: () => new SimulatedSocket(tree) });
}
