/**
 * The live display's controller: connects to the engine, aligns clocks, reads frames as fast as
 * the engine answers while the page is visible, draws the newest on each animation frame and
 * measures the result (#91). React renders its state; it holds no React code so tests can
 * drive it with a fake engine.
 */
import { type ClockOffset, endToEndDelay, measureClockOffset } from "../metrics/clock";
import { FrameRate, RollingStats, type Summary } from "../metrics/metrics";
import { ScpiError } from "../scpi/errors";
import { ScpiSocket, wallClock } from "../scpi/socket";
import {
  CHANNELS,
  type ChannelNumber,
  type Frame,
  frameLine,
  parseFrame,
  readChannelStates,
  type Waveform,
} from "../scope/frame";

/** End-to-end delays kept for the percentiles: about 15 s at 60 frames per second. */
export const DELAYS_KEPT = 1000;

/** The glitch "Catch a glitch" injects: `volts` added to `samples` samples of `channel` (#103). */
export const GLITCH = { channel: 2, volts: 1.5, samples: 20 } as const;
/**
 * How long "Catch a glitch" waits after sending its Single before injecting the glitch. A glitch
 * 2 to 10 ms after it lands inside the Single's capture (ADR 0005).
 */
const GLITCH_DELAY_MS = 5;

/**
 * How long a hidden page goes without a line before it sends one, so the engine does not drop it
 * as idle (after 300 s by default). Browsers run a hidden page's timers as rarely as once a
 * minute: at 30 s each such minute sends one, while at 60 s only every other minute would (#131).
 */
const KEEP_ALIVE_MS = 30_000;

/** What the page shows about the connection and the channels; it changes with each event. */
export interface DisplayState {
  /** "connecting" covers opening the WebSocket and the clock handshake. */
  readonly connection: "connecting" | "connected" | "disconnected";
  /** Why the display disconnected, or the error the last command queued. */
  readonly message: string | null;
  /** The error the newest frame line queued, such as -230 before the first capture. */
  readonly frameError: string | null;
  /** Whether each channel, CH1 first, is enabled, as the engine last reported. */
  readonly enabled: readonly boolean[];
  /** Whether a "Catch a glitch" is in progress: the page offers no second one meanwhile. */
  readonly catching: boolean;
}

/** A display before it first connects. */
export const NOT_CONNECTED: DisplayState = {
  connection: "disconnected",
  message: null,
  frameError: null,
  enabled: CHANNELS.map(() => false),
  catching: false,
};

/** Whether the page offers "Catch a glitch": connected, and no catch in progress. */
export function canCatchGlitch(state: DisplayState): boolean {
  return state.connection === "connected" && !state.catching;
}

/** What the overlay shows and `window.__openscopeMetrics` exposes to tests. */
export interface DisplayMetrics {
  /** Frames drawn since connecting. */
  readonly frames: number;
  /** Display frames drawn per second over the last second; 0 while the page is hidden. */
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

declare global {
  interface Window {
    /** The display's metrics, which App defines and the end-to-end test reads (#91). */
    readonly __openscopeMetrics?: DisplayMetrics;
  }
}

/** The part of `document` that says whether the page is hidden, with `visibilitychange` events. */
type PageVisibility = EventTarget & { readonly hidden: boolean };

/** What a LiveDisplay draws with; the rest are test seams with browser defaults. */
export interface LiveDisplayOptions {
  /** Draws one frame's waveforms. */
  readonly draw: (waveforms: readonly Waveform[]) => void;
  /** Connects to the engine; ScpiSocket.open by default. */
  readonly open?: (url: string) => Promise<ScpiSocket>;
  /** Runs a callback before the next repaint, with its timestamp; requestAnimationFrame. */
  readonly animationFrame?: (callback: (time: number) => void) => void;
  /** The wall clock in milliseconds since the Unix epoch, as ScpiSocket reads it. */
  readonly now?: () => number;
  /** The page the display is on; `document`. */
  readonly page?: PageVisibility;
  /** SYST:CLOC? round trips in the clock handshake. */
  readonly handshakeSamples?: number;
  /** Milliseconds to wait after a frame line the engine answered with an error. */
  readonly retryDelayMs?: number;
}

/**
 * One connection at a time to the engine, as its own Session: reads display frames, draws them
 * and measures frame rate and end-to-end delay. Every control is a SCPI line (ADR 0001).
 */
export class LiveDisplay {
  /** Called after every change of `state`. */
  onChange: ((state: DisplayState) => void) | null = null;

  #state = NOT_CONNECTED;
  readonly #draw: (waveforms: readonly Waveform[]) => void;
  readonly #open: (url: string) => Promise<ScpiSocket>;
  readonly #animationFrame: (callback: (time: number) => void) => void;
  readonly #now: () => number;
  readonly #page: PageVisibility;
  readonly #handshakeSamples: number;
  readonly #retryDelayMs: number;

  /** Goes up with each connect and disconnect, so the loops and callbacks of an older one stop. */
  #generation = 0;
  #socket: ScpiSocket | null = null;
  #clock: ClockOffset | null = null;
  /** The newest frame read and not yet drawn. */
  #pending: Frame | null = null;
  /** Resolves once the frame line on the wire is answered or has failed; null with none there. */
  #frameLine: Promise<void> | null = null;
  /** Settles when the catch in progress ends; the frame loop sends no line until then. */
  #catching: Promise<void> | null = null;
  /** Ends the frame loop's wait while the page is hidden. */
  #wake: () => void = () => undefined;
  /** Goes up each time the page is hidden or shown, so a frame asked for before that is dropped. */
  #visibilityChanges = 0;
  #frames = 0;
  #errorFrames = 0;
  #framesPerSecond = 0;
  #frameRate = new FrameRate();
  #delays = new RollingStats(DELAYS_KEPT);

  /** Starts afresh as the page is hidden or shown, so the hidden time counts neither as a frame's delay nor in the frame rate. */
  readonly #visibilityChanged = () => {
    this.#visibilityChanges += 1;
    this.#pending = null;
    this.#frameRate = new FrameRate();
    this.#framesPerSecond = 0;
    this.#wake();
  };

  constructor(options: LiveDisplayOptions) {
    this.#draw = options.draw;
    this.#open = options.open ?? ((url) => ScpiSocket.open(url));
    this.#animationFrame =
      options.animationFrame ?? ((callback) => requestAnimationFrame(callback));
    this.#now = options.now ?? wallClock;
    this.#page = options.page ?? document;
    this.#handshakeSamples = options.handshakeSamples ?? 16;
    this.#retryDelayMs = options.retryDelayMs ?? 100;
  }

  /** The connection and channel states now. */
  get state(): DisplayState {
    return this.#state;
  }

  /** The measurements now; they stay readable after a disconnect until the next connect. */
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
    const generation = this.#generation;
    this.#clock = null;
    this.#frames = 0;
    this.#errorFrames = 0;
    this.#frameRate = new FrameRate();
    this.#delays = new RollingStats(DELAYS_KEPT);
    // The channel states belong to the old engine: the first frame line reads this one's.
    this.#update({ ...NOT_CONNECTED, connection: "connecting" });
    let socket: ScpiSocket | null = null;
    try {
      socket = await this.#open(url);
      const clock = await measureClockOffset(socket, this.#handshakeSamples);
      if (generation !== this.#generation) {
        socket.close();
        return;
      }
      this.#socket = socket;
      this.#clock = clock;
    } catch (error) {
      socket?.close();
      this.#end(generation, error);
      return;
    }
    socket.onClose = (reason) => {
      this.#end(generation, reason);
    };
    this.#page.addEventListener("visibilitychange", this.#visibilityChanged);
    this.#update({ connection: "connected" });
    this.#animate(generation);
    void this.#read(socket, generation);
  }

  /** Closes the connection, if any. */
  disconnect(): void {
    this.#close();
    this.#update({ connection: "disconnected", message: null });
  }

  /** Enters the Running run state. */
  run(): Promise<void> {
    return this.command("RUN");
  }

  /** Enters the Stopped run state; frames keep showing the latest capture. */
  stop(): Promise<void> {
    return this.command("STOP");
  }

  /** Arms a Single: one capture, then Stopped. */
  single(): Promise<void> {
    return this.command("SING");
  }

  /**
   * "Catch a glitch": arms a Single, turning GLITCH's channel on first if it is off, then injects
   * GLITCH on a line of its own GLITCH_DELAY_MS after the Single was sent, so the Single's frozen
   * capture shows the spike. Sent on one line with the Single, the glitch would come before the
   * capture starts (ADR 0005).
   *
   * The channel goes on in the Single's own line, before it: a capture keeps only the channels on
   * when it starts, and in one line the wait below still counts from the Single's send. A channel
   * already on is not set again: any channel setting resets the measurement statistics of every
   * Session, which a Single and a glitch keep. One turned off since the newest frame is missed, so
   * that press shows no spike (#130).
   *
   * What places the glitch is the time between the two lines reaching the engine, so the wait
   * counts from the Single's send: its answer comes a varying time later (~4 ms a line on the
   * Simulated engine, the browser's clamp on nested timers). For the same reason no frame line
   * goes out from the Single until the glitch line has: either line would queue behind it, and
   * on the Simulated engine that pushed the glitch past the capture (#103).
   *
   * The Single never goes out from the press itself. After a press Chromium holds timers and
   * replies back until it has drawn the next screen frame, up to 16 ms later, but not a line sent
   * from the press: that Single reached the engine at once, and its glitch came after the capture
   * (#153). The answer to a frame line on the wire comes after the hold; with none there, as while
   * the frame loop waits after an error, a timer does.
   */
  catchGlitch(): Promise<void> {
    // One catch at a time: a second click joins the one in progress rather than sending a second
    // Single, and the frame-line hold waits on exactly one catch.
    if (this.#catching !== null) return this.#catching;
    const catching = this.#catchGlitch().finally(() => {
      // A reconnect clears `#catching` and may start a catch of its own meanwhile.
      if (this.#catching !== catching) return;
      this.#catching = null;
      this.#update({ catching: false });
    });
    this.#catching = catching;
    this.#update({ catching: true });
    return catching;
  }

  async #catchGlitch(): Promise<void> {
    const generation = this.#generation;
    // The socket is idle after this, and the browser has drawn the press: the Single goes out now.
    await (this.#frameLine ?? delay(0));
    const { channel, volts, samples } = GLITCH;
    // Read here, not on the press: the frame line just answered has reported the channel states.
    const on = this.#state.enabled[channel - 1];
    const waited = delay(GLITCH_DELAY_MS);
    await (on ? this.single() : this.command(`${channelLine(channel, true)};:SING`));
    await waited;
    // Never into another connection's engine, which armed no Single.
    if (generation !== this.#generation) return;
    await this.command(`SOUR${String(channel)}:FAUL GLIT,${String(volts)},${String(samples)}`);
  }

  /** Enables or disables `channel`; the next frames report and read it. */
  setChannel(channel: ChannelNumber, on: boolean): Promise<void> {
    return this.command(channelLine(channel, on));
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

  /**
   * Reads frames one line at a time, keeping the newest for the next animation frame. A hidden
   * page runs no animation frame, so it reads no waveform either: only the clock and channel
   * states, every KEEP_ALIVE_MS, which keeps the Session open unless the browser
   * freezes the page (#131).
   */
  async #read(socket: ScpiSocket, generation: number): Promise<void> {
    while (generation === this.#generation) {
      if (this.#page.hidden) await this.#untilShownOrKeepAlive();
      while (this.#catching !== null) await this.#catching;
      const { hidden } = this.#page;
      const changes = this.#visibilityChanges;
      const channels = CHANNELS.filter((channel) => !hidden && this.#state.enabled[channel - 1]);
      try {
        const query = socket.query(frameLine(channels));
        const settled = () => {
          this.#frameLine = null;
        };
        this.#frameLine = query.then(settled, settled);
        const { reply } = await query;
        const frame = parseFrame(reply, channels);
        if (generation !== this.#generation) return;
        if (frame === null) continue; // Read from two captures: the next frame reads again.
        if (!hidden && changes === this.#visibilityChanges) this.#pending = frame;
        // Only on a change: each update renders the page again, and frames come every few ms.
        const { enabled } = this.#state;
        // A keep-alive reads no waveform, so it cannot say that a frame line's error is over.
        const frameError = hidden ? this.#state.frameError : null;
        if (
          frameError !== this.#state.frameError ||
          frame.enabled.some((on, index) => on !== enabled[index])
        ) {
          this.#update({ enabled: frame.enabled, frameError });
        }
      } catch (error) {
        if (generation !== this.#generation) return;
        if (!(error instanceof ScpiError)) {
          this.#end(generation, error);
          return;
        }
        this.#errorFrames += 1;
        const enabled = error.reply === null ? null : readChannelStates(error.reply);
        this.#update({ frameError: error.message, ...(enabled === null ? {} : { enabled }) });
        await delay(this.#retryDelayMs);
      }
    }
  }

  /** Resolves once the page is shown, and at the latest after KEEP_ALIVE_MS. */
  #untilShownOrKeepAlive(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, KEEP_ALIVE_MS);
      this.#wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /** Draws the newest frame, if a new one came, on each animation frame. */
  #animate(generation: number): void {
    this.#animationFrame((time) => {
      if (generation !== this.#generation) return;
      const frame = this.#pending;
      if (frame !== null && this.#clock !== null) {
        this.#pending = null;
        this.#draw(frame.waveforms);
        this.#delays.add(endToEndDelay(frame.engineTime, this.#now(), this.#clock.offset));
        this.#frames += 1;
        this.#frameRate.frameAt(time);
      }
      this.#framesPerSecond = this.#frameRate.perSecond(time);
      this.#animate(generation);
    });
  }

  /** Ends connection `generation` for `reason`, unless a newer one has started. */
  #end(generation: number, reason: unknown): void {
    if (generation !== this.#generation) return;
    this.#close();
    const message = reason instanceof Error ? reason.message : String(reason);
    this.#update({ connection: "disconnected", message });
  }

  /** Stops the current connection's loops and closes its socket; the metrics stay readable. */
  #close(): void {
    this.#generation += 1;
    this.#socket?.close();
    this.#socket = null;
    this.#page.removeEventListener("visibilitychange", this.#visibilityChanged);
    this.#wake();
    this.#catching = null;
    this.#pending = null;
    this.#framesPerSecond = 0;
  }

  #update(change: Partial<DisplayState>): void {
    this.#state = { ...this.#state, ...change };
    this.onChange?.(this.#state);
  }
}

/** The line that enables or disables `channel`. */
function channelLine(channel: ChannelNumber, on: boolean): string {
  return `CHAN${String(channel)}:DISP ${on ? "ON" : "OFF"}`;
}

/** Resolves after `ms` milliseconds. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
