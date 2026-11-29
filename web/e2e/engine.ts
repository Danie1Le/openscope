/** The real engine, started for the end-to-end test, and a plain TCP SCPI session to it. */
import { type ChildProcess, spawn } from "node:child_process";
import { connect } from "node:net";
import { createInterface } from "node:readline";

/** One JSON log event the engine wrote to standard error. */
type LogEvent = Record<string, unknown> & { event: string };

/** A running engine: its ports, the events it has logged, and how to stop it. */
export interface Engine {
  readonly tcpPort: number;
  readonly wsPort: number;
  readonly events: readonly LogEvent[];
  /** Stops it with SIGTERM and resolves with its exit code. */
  stop(): Promise<number | null>;
}

/** How long the engine may take to log both `listening` events. */
const START_TIMEOUT_MS = 30_000;

/**
 * Starts the engine at `path` with `args`, and resolves once it has logged a `listening` event
 * for each transport (one per server; README, Running the engine).
 */
export function startEngine(path: string, args: readonly string[]): Promise<Engine> {
  const child = spawn(path, args, { stdio: ["ignore", "ignore", "pipe"] });
  const events: LogEvent[] = [];
  const ports = new Map<string, number>();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`the engine did not listen within ${String(START_TIMEOUT_MS)} ms`));
    }, START_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the engine exited with ${String(code)} before listening`));
    });
    createInterface({ input: child.stderr as NodeJS.ReadableStream }).on("line", (line) => {
      const event = parseEvent(line);
      if (event === null) return;
      events.push(event);
      if (event.event !== "listening") return;
      ports.set(String(event.transport), Number(event.port));
      const tcpPort = ports.get("tcp");
      const wsPort = ports.get("websocket");
      if (tcpPort === undefined || wsPort === undefined) return;
      clearTimeout(timer);
      resolve({ tcpPort, wsPort, events, stop: () => stop(child) });
    });
  });
}

/** The log event `line` holds; null for anything else (the engine writes only events). */
function parseEvent(line: string): LogEvent | null {
  try {
    const value: unknown = JSON.parse(line);
    const event = value as Partial<LogEvent> | null;
    return typeof event?.event === "string" ? (event as LogEvent) : null;
  } catch {
    return null;
  }
}

function stop(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once("exit", resolve);
    child.kill("SIGTERM");
  });
}

/** Sends `line` over TCP to the engine on `port` and resolves with its reply line. */
export function query(port: number, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(`${line}\n`));
    let received = "";
    socket.setEncoding("ascii");
    socket.setTimeout(10_000, () => socket.destroy(new Error(`${line} was not answered`)));
    socket.on("data", (chunk: string) => {
      received += chunk;
      const end = received.indexOf("\n");
      if (end < 0) return;
      socket.end();
      resolve(received.slice(0, end));
    });
    socket.on("error", reject);
  });
}
