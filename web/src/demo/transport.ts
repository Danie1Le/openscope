/**
 * The Simulated engine behind a WebSocket-like transport (ADR 0005), so the display's own
 * ScpiSocket talks to it as to the engine's WebSocket (docs/scpi-reference.md, WebSocket): each
 * text message is one line of its Session, and each line that replies gets one binary message
 * back. Events arrive as tasks, as a browser's do, never during the call that caused them.
 *
 * Each task is a `setTimeout`. Not a microtask: the display's frame loop would never yield to the
 * page. Not a `MessageChannel` message: a hidden tab does not throttle it, so the display would
 * spin building 4 x 10 000-sample replies as fast as the CPU allows. The browser's 4 ms clamp on
 * nested timers is its own, not a delay added here: a frame line and its `SYST:ERR?` cost about
 * 4 ms, up to ~250 lines/s.
 *
 * shortcut: a message is the line as it is; it neither drops a trailing `\n` nor refuses a line
 * over 4096 bytes (-363). ScpiSocket sends neither.
 */
import { EventListeners } from "../scpi/eventListeners";
import { ScpiSocket, wallClock, type WebSocketLike } from "../scpi/socket";
import { CommandTree } from "./commandTree";
import { simulatedCommands } from "./commands";
import type { SimulatedEngine } from "./engine";
import { Session } from "./session";

/** A WebSocket to a Simulated engine's command tree, with a Session of its own. */
export class SimulatedSocket implements WebSocketLike {
  /** ScpiSocket sets it to `arraybuffer`; replies are always ArrayBuffers. */
  binaryType: BinaryType = "blob";
  readonly #tree: CommandTree;
  readonly #session = new Session();
  readonly #listeners = new EventListeners();
  #opened = false;
  #closed = false;

  /** Opens a connection to `tree`; it reports `open` in a later task. */
  constructor(tree: CommandTree) {
    this.#tree = tree;
    setTimeout(() => {
      if (this.#closed) return;
      this.#opened = true;
      this.#listeners.emit("open", {});
    });
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    this.#listeners.add(type, listener);
  }

  /**
   * Runs `line` in a later task, in order, and sends its reply, if any, as one binary message.
   * As in a browser, it throws before `open` and does nothing after `close()`. A line sent
   * before `close()` still runs, as the engine's Session runs it, but its reply is not delivered.
   */
  send(line: string): void {
    if (this.#closed) return;
    if (!this.#opened) {
      throw new DOMException("the connection is still connecting", "InvalidStateError");
    }
    setTimeout(() => {
      const reply = this.#tree.execute(this.#session, line);
      // A reply is a new array of its own, so its buffer holds exactly its bytes.
      if (reply !== null && !this.#closed) this.#listeners.emit("message", { data: reply.buffer });
    });
  }

  /**
   * Ends the Session and reports `close` once, in a later task. Before `open` the connection
   * fails, as in a browser: `error`, then `close` with 1006 whatever the code.
   */
  close(code = 1005, reason = ""): void {
    if (this.#closed) return;
    this.#closed = true;
    const connecting = !this.#opened;
    setTimeout(() => {
      if (connecting) this.#listeners.emit("error", {});
      this.#listeners.emit("close", connecting ? { code: 1006, reason: "" } : { code, reason });
    });
  }
}

/** LiveDisplay's `open` option for a Simulated engine: each connection is a new Session of `tree`. */
export function simulatedOpener(tree: CommandTree): (url: string) => Promise<ScpiSocket> {
  return (url) => ScpiSocket.open(url, { createSocket: () => new SimulatedSocket(tree) });
}

/** The opener for `engine` itself: each connection is a Session of its command tree on `now`. */
export function engineOpener(
  engine: SimulatedEngine,
  now: () => number = wallClock,
): (url: string) => Promise<ScpiSocket> {
  return simulatedOpener(new CommandTree(simulatedCommands(engine, now)));
}
