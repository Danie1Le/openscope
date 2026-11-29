/**
 * The live display's controller: connects to the engine, aligns clocks, reads frames as fast as
 * the engine answers, draws the newest on each animation frame and measures the result (#91).
 * React renders its state; it holds no React code so tests can drive it with a fake engine.
 */
import { type ClockOffset, endToEndDelay, measureClockOffset } from "../metrics/clock";
import { FrameRate, RollingStats, type Summary } from "../metrics/metrics";
import { ProtocolError, ScpiError } from "../scpi/errors";
import { ScpiSocket } from "../scpi/socket";
import {
  CHANNELS,
  type ChannelNumber,
  type Frame,
  frameLine,
  parseFrame,
  readChannelStates,
  type Trace,
} from "../scope/frame";

/** The engine the display connects to unless told otherwise (`--ws-port 5026`). */
export const DEFAULT_ENGINE_URL = "ws://127.0.0.1:5026";
/** End-to-end delays kept for the percentiles: about 15 s at 60 frames per second. */
const DELAYS_KEPT = 1000;

export interface DisplayState {
  readonly connection: "connecting" | "connected" | "disconnected";
  readonly url: string;
  /** Why the display disconnected, or the error the last command queued. */
  readonly message: string | null;
  /** The error the newest frame line queued, such as -230 before the first capture. */
  readonly frameError: string | null;
  /** Whether each channel, CH1 first, is enabled, as the engine last reported. */
  readonly enabled: readonly boolean[];
}

/** A display before it first connects. */
export const NOT_CONNECTED: DisplayState = {
  connection: "disconnected",
  url: DEFAULT_ENGINE_URL,
  message: null,
  frameError: null,
  enabled: CHANNELS.map(() => false),
};

/** What the overlay shows and `window.__openscopeMetrics` exposes to tests. */
export interface DisplayMetrics {
  /** Frames drawn since connecting. */
  readonly frames: number;
  readonly framesPerSecond: number;
  /** End-to-end delay over the newest frames: engine stamp to the end of the draw calls. */
  readonly delayMs: Summary | null;
  /** Frame lines the engine answered with an error (not drawn). */
  readonly errorFrames: number;
  /** Engine clock minus browser clock, from the handshake. */
  readonly clockOffsetMs: number | null;
  /** The handshake round trip the offset came from: the offset is within half of it. */
  readonly roundTripMs: number | null;
}

export interface LiveDisplayOptions {
  /** Draws one frame's traces. */
  readonly draw: (traces: readonly Trace[]) => void;
  /** Connects to the engine; ScpiSocket.open by default. */
  readonly open?: (url: string) => Promise<ScpiSocket>;
  /** Runs a callback before the next repaint, with its timestamp; requestAnimationFrame. */
  readonly animationFrame?: (callback: (time: number) => void) => void;
  /** The wall clock in milliseconds since the Unix epoch, as ScpiSocket reads it. */
  readonly now?: () => number;
  /** SYST:CLOC? round trips in the clock handshake. */
  readonly handshakeSamples?: number;
  /** Milliseconds to wait after a frame line the engine answered with an error. */
  readonly retryDelayMs?: number;
}

export class LiveDisplay {
  /** Called after every change of `state`. */
  onChange: ((state: DisplayState) => void) | null = null;

  #state = NOT_CONNECTED;
  readonly #draw: (traces: readonly Trace[]) => void;
  readonly #open: (url: string) => Promise<ScpiSocket>;
  readonly #animationFrame: (callback: (time: number) => void) => void;
  readonly #now: () => number;
  readonly #handshakeSamples: number;
  readonly #retryDelayMs: number;

  /** Counts connections, so the loops and callbacks of an older one stop. */
  #session = 0;
  #socket: ScpiSocket | null = null;
  #clock: ClockOffset | null = null;
  /** The newest frame read and not yet drawn. */
  #pending: Frame | null = null;
  #frames = 0;
  #errorFrames = 0;
  #framesPerSecond = 0;
  readonly #frameRate = new FrameRate();
  readonly #delays = new RollingStats(DELAYS_KEPT);

  constructor(options: LiveDisplayOptions) {
    this.#draw = options.draw;
    this.#open = options.open ?? ((url) => ScpiSocket.open(url));
    this.#animationFrame =
      options.animationFrame ?? ((callback) => requestAnimationFrame(callback));
    this.#now = options.now ?? (() => performance.timeOrigin + performance.now());
    this.#handshakeSamples = options.handshakeSamples ?? 16;
    this.#retryDelayMs = options.retryDelayMs ?? 100;
  }

  get state(): DisplayState {
    return this.#state;
  }

  metrics(): DisplayMetrics {
    return {
      frames: this.#frames,
      framesPerSecond: this.#framesPerSecond,
      delayMs: this.#delays.summary(),
      errorFrames: this.#errorFrames,
      clockOffsetMs: this.#clock?.offset ?? null,
      roundTripMs: this.#clock?.roundTrip ?? null,
    };
  }

  /** Connects to the engine at `url`, closing any connection first; resolves once settled. */
  async connect(url: string): Promise<void> {
    this.#close();
    const session = this.#session;
    this.#clock = null;
    this.#frames = 0;
    this.#errorFrames = 0;
    this.#update({ connection: "connecting", url, message: null, frameError: null });
    let socket: ScpiSocket | null = null;
    try {
      socket = await this.#open(url);
      const clock = await measureClockOffset(socket, this.#handshakeSamples);
      if (session !== this.#session) {
        socket.close();
        return;
      }
      this.#socket = socket;
      this.#clock = clock;
    } catch (error) {
      socket?.close();
      if (session === this.#session) this.#end(session, error);
      return;
    }
    socket.onClose = (reason) => {
      this.#end(session, reason);
    };
    this.#update({ connection: "connected" });
    this.#animate(session);
    void this.#read(socket, session);
  }

  /** Closes the connection, if any. */
  disconnect(): void {
    this.#close();
    this.#update({ connection: "disconnected", message: null });
  }

  run(): Promise<void> {
    return this.command("RUN");
  }

  stop(): Promise<void> {
    return this.command("STOP");
  }

  single(): Promise<void> {
    return this.command("SING");
  }

  setChannel(channel: ChannelNumber, on: boolean): Promise<void> {
    return this.command(`CHAN${String(channel)}:DISP ${on ? "ON" : "OFF"}`);
  }

  /** Runs `line`, showing an error it queued. Lost connections end the display elsewhere. */
  async command(line: string): Promise<void> {
    const socket = this.#socket;
    if (socket === null) return;
    try {
      await socket.run(line);
      this.#update({ message: null });
    } catch (error) {
      if (error instanceof ScpiError) this.#update({ message: error.message });
    }
  }

  /** Reads frames one line at a time, keeping the newest for the next animation frame. */
  async #read(socket: ScpiSocket, session: number): Promise<void> {
    while (session === this.#session) {
      const channels = CHANNELS.filter((channel) => this.#state.enabled[channel - 1]);
      try {
        const { reply } = await socket.run(frameLine(channels));
        if (reply === null) throw new ProtocolError("a frame line sent no reply");
        const frame = parseFrame(reply, channels);
        if (session !== this.#session) return;
        this.#pending = frame;
        this.#update({ enabled: frame.enabled, frameError: null });
      } catch (error) {
        if (session !== this.#session) return;
        if (!(error instanceof ScpiError)) {
          this.#end(session, error);
          return;
        }
        this.#errorFrames += 1;
        const enabled = error.reply === null ? null : readChannelStates(error.reply);
        this.#update({ frameError: error.message, ...(enabled === null ? {} : { enabled }) });
        await new Promise((resolve) => setTimeout(resolve, this.#retryDelayMs));
      }
    }
  }

  /** Draws the newest frame, if a new one came, on each animation frame. */
  #animate(session: number): void {
    this.#animationFrame((time) => {
      if (session !== this.#session) return;
      const frame = this.#pending;
      if (frame !== null && this.#clock !== null) {
        this.#pending = null;
        this.#draw(frame.traces);
        this.#delays.add(endToEndDelay(frame.engineTime, this.#now(), this.#clock.offset));
        this.#frames += 1;
        this.#frameRate.frameAt(time);
      }
      this.#framesPerSecond = this.#frameRate.perSecond(time);
      this.#animate(session);
    });
  }

  /** Ends connection `session` for `reason`, unless a newer one has started. */
  #end(session: number, reason: unknown): void {
    if (session !== this.#session) return;
    this.#close();
    const message = reason instanceof Error ? reason.message : String(reason);
    this.#update({ connection: "disconnected", message });
  }

  /** Stops the current connection's loops and closes its socket; the metrics stay readable. */
  #close(): void {
    this.#session += 1;
    this.#socket?.close();
    this.#socket = null;
    this.#pending = null;
    this.#framesPerSecond = 0;
  }

  #update(change: Partial<DisplayState>): void {
    this.#state = { ...this.#state, ...change };
    this.onChange?.(this.#state);
  }
}
