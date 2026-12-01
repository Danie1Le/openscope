/**
 * SCPI over WebSocket (#90, ADR 0001): each text message to the engine is one line, and each line
 * that replies gets one binary message back. The rules mirror the Python client's `OpenScope`.
 */
import {
  ConnectionError,
  type ErrorEntry,
  parseErrorEntry,
  ProtocolError,
  ReplyTimeoutError,
  ScpiError,
} from "./errors";

/**
 * The most bytes one reply may hold; a longer one is a ProtocolError. It equals the engine's
 * `scpi::kMaxReplyLength` and the Python client's `MAX_RESPONSE_BYTES` (64 MiB): the engine never
 * sends more (docs/scpi-reference.md, Lines).
 */
export const MAX_REPLY_BYTES = 64 * 2 ** 20;

/** The most entries a Session's error queue holds (docs/scpi-reference.md, Error queue). */
export const QUEUE_DEPTH = 20;
/** The line that reads the next entry of the Session's error queue; sent after every line. */
export const NEXT_ERROR = "SYST:ERR?";
/**
 * A query of the error queue, in any of its forms: the client reads the queue itself after every
 * line, so a line that replied an entry could not be told from that check.
 */
const ERROR_QUERY = /ERR(?:OR)?(?::NEXT)?\?/i;
/** Close code 1000, normal closure. */
const NORMAL_CLOSURE = 1000;

/** The part of the browser's WebSocket that ScpiSocket uses, so tests can supply a fake. */
export interface WebSocketLike {
  binaryType: BinaryType;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code: number; reason: string }) => void,
  ): void;
}

/** The engine's WebSocket address when it runs with `--ws-port 5026` (#90). */
export const DEFAULT_ENGINE_URL = "ws://127.0.0.1:5026";

/**
 * The browser's wall clock in milliseconds since the Unix epoch, at `performance.now()`
 * resolution: the clock the engine's `SYST:CLOC?` stamps are compared with.
 */
export function wallClock(): number {
  return performance.timeOrigin + performance.now();
}

/** How `ScpiSocket.open` connects; every field has a default for the browser. */
export interface ScpiSocketOptions {
  /** Milliseconds a line's whole answer (reply and error check) may take; also bounds opening. */
  timeoutMs?: number;
  /** The wall clock in milliseconds since the Unix epoch, for `sentAt` and `receivedAt`. */
  now?: () => number;
  /** Makes the WebSocket; the browser's by default. */
  createSocket?: (url: string) => WebSocketLike;
}

/** What one line answered. */
export interface Response {
  /** The line's reply (its queries' replies joined with `;`), or null when it replied nothing. */
  readonly reply: Uint8Array | null;
  /** The wall-clock time the line was sent, in milliseconds since the Unix epoch. */
  readonly sentAt: number;
  /** The wall-clock time its first message arrived: the reply, or the error check's. */
  readonly receivedAt: number;
}

interface Pending {
  readonly line: string;
  readonly resolve: (response: Response) => void;
  readonly reject: (error: Error) => void;
}

/** The line on the wire, and what has arrived for it so far. */
interface Exchange extends Pending {
  readonly sentAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
  /** Null until the first message arrives. */
  receivedAt: number | null;
  reply: Uint8Array | null;
  readonly errors: ErrorEntry[];
}

/**
 * One Session with the engine over WebSocket.
 *
 * Lines run one at a time, in the order `run` was called, each once the line before it has its
 * whole answer. After each line the client sends `SYST:ERR?` as a line of its own and reads the
 * error queue until it is empty. A trailing `;:SYST:ERR?` on the same line would not do: an error
 * stops the rest of the line and a syntax error runs none of it, so it would send no reply
 * (docs/scpi-reference.md, Several commands on one line). A separate line always replies, so a
 * line that fails without replying is still answered.
 *
 * Any failure while a line is on the wire (a timeout, a malformed or unexpected message, the
 * connection closing) closes the client and rejects every line queued: a late reply would
 * otherwise be read as the answer to the next line.
 */
export class ScpiSocket {
  /** Called once when the connection closes, for whatever reason, with that reason. */
  onClose: ((reason: Error) => void) | null = null;

  readonly #socket: WebSocketLike;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #queue: Pending[] = [];
  #exchange: Exchange | null = null;
  #closedBy: Error | null = null;

  private constructor(socket: WebSocketLike, timeoutMs: number, now: () => number) {
    this.#socket = socket;
    this.#timeoutMs = timeoutMs;
    this.#now = now;
    socket.addEventListener("message", (event) => {
      this.#receive(event.data);
    });
    socket.addEventListener("close", (event) => {
      const reason = event.reason === "" ? "" : `: ${event.reason}`;
      this.#fail(
        new ConnectionError(
          `the engine closed the connection (code ${String(event.code)}${reason})`,
        ),
      );
    });
  }

  /** Connects to the engine at `url`, such as DEFAULT_ENGINE_URL. */
  static open(url: string, options: ScpiSocketOptions = {}): Promise<ScpiSocket> {
    const {
      timeoutMs = 10_000,
      now = wallClock,
      createSocket = (address: string) => new WebSocket(address),
    } = options;
    return new Promise((resolve, reject) => {
      let socket: WebSocketLike;
      try {
        socket = createSocket(url);
      } catch (error) {
        reject(new ConnectionError(`cannot open ${url}: ${String(error)}`));
        return;
      }
      socket.binaryType = "arraybuffer";
      const timer = setTimeout(() => {
        reject(new ConnectionError(`${url} did not answer within ${String(timeoutMs)} ms`));
        socket.close();
      }, timeoutMs);
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new ScpiSocket(socket, timeoutMs, now));
      });
      // Once open, rejecting does nothing: the ScpiSocket handles closes from then on.
      socket.addEventListener("close", (event) => {
        clearTimeout(timer);
        reject(
          new ConnectionError(
            `could not connect to ${url} (code ${String(event.code)}): is the engine running ` +
              `with --ws-port, and does its --ws-origin allow this page's origin?`,
          ),
        );
      });
    });
  }

  /** Whether the connection has closed; every later `run` rejects with ConnectionError. */
  get closed(): boolean {
    return this.#closedBy !== null;
  }

  /** Runs `line`, which must reply, as `run` does. Rejects with ProtocolError when it replied nothing. */
  async query(line: string): Promise<Response & { readonly reply: Uint8Array }> {
    const response = await this.run(line);
    const { reply } = response;
    if (reply === null) throw new ProtocolError(`${JSON.stringify(line)} sent no reply`);
    return { ...response, reply };
  }

  /**
   * Runs `line` and checks the error queue. Resolves with what it replied; rejects with
   * ScpiError, carrying every queued entry and any reply, when it queued errors. A line holding a
   * newline or a byte outside ASCII, or querying the error queue, is refused with TypeError and
   * the client stays open.
   */
  run(line: string): Promise<Response> {
    // Lines are ASCII (each character one UTF-8 byte), and `\n` would end one inside the engine.
    if (line.includes("\n") || new TextEncoder().encode(line).length !== line.length) {
      return Promise.reject(new TypeError("a line must be ASCII and cannot hold a newline"));
    }
    if (ERROR_QUERY.test(line)) {
      return Promise.reject(new TypeError("the client reads the error queue after every line"));
    }
    if (this.#closedBy !== null) return Promise.reject(this.#closedError());
    return new Promise((resolve, reject) => {
      this.#queue.push({ line, resolve, reject });
      this.#sendNext();
    });
  }

  /** Closes the connection, rejecting the line on the wire and every line queued. */
  close(): void {
    this.#fail(new ConnectionError("the client closed the connection"));
  }

  #sendNext(): void {
    if (this.#exchange !== null) return;
    const pending = this.#queue.shift();
    if (pending === undefined) return;
    this.#exchange = {
      ...pending,
      sentAt: this.#now(),
      timer: setTimeout(() => {
        this.#fail(
          new ReplyTimeoutError(
            `${JSON.stringify(pending.line)} was not answered within ${String(this.#timeoutMs)} ms`,
          ),
        );
      }, this.#timeoutMs),
      receivedAt: null,
      reply: null,
      errors: [],
    };
    // Pipelined: the engine runs a Session's lines in order, one at a time.
    this.#socket.send(pending.line);
    this.#socket.send(NEXT_ERROR);
  }

  #receive(data: unknown): void {
    if (this.#closedBy !== null) return;
    try {
      this.#answer(data);
    } catch (error) {
      this.#fail(error as Error);
    }
  }

  #answer(data: unknown): void {
    if (!(data instanceof ArrayBuffer)) throw new ProtocolError("expected a binary message");
    if (data.byteLength > MAX_REPLY_BYTES) {
      throw new ProtocolError(`a reply longer than ${String(MAX_REPLY_BYTES)} bytes`);
    }
    const exchange = this.#exchange;
    if (exchange === null) throw new ProtocolError("a message when no line was waiting");
    const message = new Uint8Array(data);
    const entry = parseErrorEntry(message);
    if (exchange.receivedAt === null) {
      exchange.receivedAt = this.#now();
      // A line that fails, or has no query, sends no reply: then this is the check's entry.
      if (entry === null) {
        exchange.reply = message;
        return;
      }
    }
    if (entry === null) throw new ProtocolError("expected an error-queue entry");
    if (entry.code !== 0) {
      if (exchange.errors.length === QUEUE_DEPTH) {
        throw new ProtocolError(`more than ${String(QUEUE_DEPTH)} error-queue entries`);
      }
      exchange.errors.push(entry);
      this.#socket.send(NEXT_ERROR);
      return;
    }
    clearTimeout(exchange.timer);
    this.#exchange = null;
    const [first, ...rest] = exchange.errors;
    if (first === undefined) {
      exchange.resolve({
        reply: exchange.reply,
        sentAt: exchange.sentAt,
        receivedAt: exchange.receivedAt,
      });
    } else {
      exchange.reject(new ScpiError([first, ...rest], exchange.reply));
    }
    this.#sendNext();
  }

  #fail(reason: Error): void {
    if (this.#closedBy !== null) return;
    this.#closedBy = reason;
    const exchange = this.#exchange;
    this.#exchange = null;
    if (exchange !== null) {
      clearTimeout(exchange.timer);
      exchange.reject(reason);
    }
    for (const pending of this.#queue.splice(0)) pending.reject(this.#closedError());
    this.#socket.close(NORMAL_CLOSURE);
    this.onClose?.(reason);
  }

  #closedError(): ConnectionError {
    return new ConnectionError(`the connection is closed: ${this.#closedBy?.message ?? ""}`);
  }
}
