import { type CSSProperties, useEffect, useRef, useState } from "react";
import {
  canCatchGlitch,
  type DisplayMetrics,
  type DisplayState,
  LiveDisplay,
  NOT_CONNECTED,
} from "./display/liveDisplay";
import { type StartingEngine, startingEngine } from "./display/engineUrl";
import {
  CHANNEL_COLORS,
  DIVISIONS_X,
  DIVISIONS_Y,
  drawScreen,
  SCREEN_BACKGROUND,
} from "./scope/draw";
import { CHANNELS, type Waveform } from "./scope/frame";

/**
 * Demo mode, in a build with `VITE_DEMO=1` (#103, ADR 0005): the page runs a Simulated engine and
 * ignores `?engine=`. Imported only there, so the normal build holds no demo module: a static
 * import would keep the parts of them that run on loading.
 */
const demo = import.meta.env.VITE_DEMO === "1" ? await import("./demo/demoMode") : null;

/** The engine the page starts with. */
function startingPageEngine(): StartingEngine {
  return demo === null
    ? startingEngine(window.location.search)
    : { url: demo.DEMO_ENGINE, connectNow: true };
}

/** Where the demo page's links lead: the repository's files on GitHub. */
const REPOSITORY = "https://github.com/Danie1Le/openscope/blob/main";

/** How often the overlay refreshes; drawing itself runs on every animation frame. */
const OVERLAY_INTERVAL_MS = 250;

/** The screen's shape and colour for app.css, from the constants the drawing uses. */
const SCREEN_STYLE = {
  "--divisions-aspect": String(DIVISIONS_X / DIVISIONS_Y),
  "--screen-background": SCREEN_BACKGROUND,
} as CSSProperties;

/** Paints the screen and `waveforms` over the whole of `canvas`, once it is mounted. */
function paint(canvas: HTMLCanvasElement | null, waveforms: readonly Waveform[]): void {
  const context = canvas?.getContext("2d");
  if (canvas && context) drawScreen(context, canvas.width, canvas.height, waveforms);
}

/** The live display: a scope screen, its controls and the metrics overlay. */
export function App() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const live = useRef<LiveDisplay | null>(null);
  const [state, setState] = useState<DisplayState>(NOT_CONNECTED);
  const [metrics, setMetrics] = useState<DisplayMetrics | null>(null);
  const [url, setUrl] = useState(() => startingPageEngine().url);

  useEffect(() => {
    const display = new LiveDisplay({
      draw: (waveforms) => {
        paint(canvas.current, waveforms);
      },
      ...(demo === null ? {} : { open: demo.demoOpener() }),
    });
    live.current = display;
    display.onChange = setState;
    Object.defineProperty(window, "__openscopeMetrics", {
      configurable: true,
      get: () => display.metrics(),
    });
    const engine = startingPageEngine();
    if (engine.connectNow) void display.connect(engine.url);
    // No overlay in demo mode: the Simulated engine's timings are not measurements (ADR 0005).
    const overlay =
      demo === null
        ? setInterval(() => {
            setMetrics(display.metrics());
          }, OVERLAY_INTERVAL_MS)
        : undefined;
    return () => {
      clearInterval(overlay);
      display.onChange = null;
      display.disconnect();
      live.current = null;
    };
  }, []);

  // Keep the canvas at the pixel size it is shown at, so one column is one device pixel.
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const resize = () => {
      element.width = Math.round(element.clientWidth * window.devicePixelRatio);
      element.height = Math.round(element.clientHeight * window.devicePixelRatio);
      paint(element, []);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);

  const connected = state.connection === "connected";
  return (
    <main className="scope">
      {demo === null ? null : <DemoBanner />}
      <header className="bar">
        <h1>OpenScope</h1>
        <form
          className="engine"
          onSubmit={(event) => {
            event.preventDefault();
            void live.current?.connect(url);
          }}
        >
          <label htmlFor="engine-url">Engine</label>
          <input
            id="engine-url"
            value={url}
            readOnly={demo !== null}
            spellCheck={false}
            onChange={(event) => {
              setUrl(event.target.value);
            }}
          />
          <button type="submit">{connected ? "Reconnect" : "Connect"}</button>
          <button
            type="button"
            disabled={state.connection === "disconnected"}
            onClick={() => {
              live.current?.disconnect();
            }}
          >
            Disconnect
          </button>
        </form>
        <p className={`status ${state.connection}`} role="status" data-testid="connection">
          {state.connection}
          {state.message === null ? "" : `: ${state.message}`}
        </p>
      </header>

      <div className="screen" style={SCREEN_STYLE}>
        <canvas ref={canvas} role="img" aria-label="Oscilloscope screen" data-testid="screen" />
        {metrics === null ? null : <MetricsOverlay metrics={metrics} />}
        {state.frameError === null ? null : <p className="frame-error">{state.frameError}</p>}
      </div>

      <footer className="controls">
        <div className="run" role="group" aria-label="Run control">
          <button type="button" disabled={!connected} onClick={() => void live.current?.run()}>
            Run
          </button>
          <button type="button" disabled={!connected} onClick={() => void live.current?.stop()}>
            Stop
          </button>
          <button type="button" disabled={!connected} onClick={() => void live.current?.single()}>
            Single
          </button>
          <button
            type="button"
            disabled={!canCatchGlitch(state)}
            onClick={() => void live.current?.catchGlitch()}
          >
            Catch a glitch
          </button>
        </div>
        <div className="channels" role="group" aria-label="Channels">
          {CHANNELS.map((channel) => (
            <label key={channel} style={{ color: CHANNEL_COLORS[channel] }}>
              <input
                type="checkbox"
                disabled={!connected}
                checked={state.enabled[channel - 1] ?? false}
                onChange={(event) => void live.current?.setChannel(channel, event.target.checked)}
              />
              CH{channel}
            </label>
          ))}
        </div>
      </footer>
      {demo === null ? null : (
        <>
          <p className="demo-hint">
            Press Catch a glitch to freeze a capture with a spike on CH2, then Run to go live again.
          </p>
          <p className="demo-hint">
            <a href={`${REPOSITORY}/README.md#build-and-test`}>Run the real engine</a>
          </p>
        </>
      )}
    </main>
  );
}

/** Says the page is a demo, always and with no way to dismiss it, and links the real results. */
function DemoBanner() {
  return (
    <p className="demo-banner" role="note">
      Demo mode: simulated signals running in your browser. The real system is a C++20 oscilloscope
      engine serving SCPI over TCP and WebSocket. See the{" "}
      <a href={`${REPOSITORY}/docs/media/openscope-web.mp4`}>video</a> and the{" "}
      <a href={`${REPOSITORY}/docs/benchmarks.md`}>measured results</a>.
    </p>
  );
}

/** Frame rate, end-to-end delay and the clock handshake, over the screen's corner. */
function MetricsOverlay({ metrics }: { metrics: DisplayMetrics }) {
  const { delayMs, clockOffsetMs, roundTripMs } = metrics;
  return (
    <dl className="overlay" data-testid="metrics">
      <dt>fps</dt>
      <dd>{metrics.framesPerSecond.toFixed(1)}</dd>
      <dt>delay p50 / p95 / max</dt>
      <dd>
        {delayMs === null ? "-" : `${ms(delayMs.p50)} / ${ms(delayMs.p95)} / ${ms(delayMs.max)}`}
      </dd>
      <dt>frames</dt>
      <dd>
        {metrics.frames}
        {metrics.errorFrames > 0 ? ` (${String(metrics.errorFrames)} with errors)` : ""}
      </dd>
      <dt>clock offset</dt>
      <dd>
        {clockOffsetMs === null || roundTripMs === null
          ? "-"
          : `${ms(clockOffsetMs)} ± ${ms(roundTripMs / 2)}`}
      </dd>
    </dl>
  );
}

function ms(value: number): string {
  return `${value.toFixed(1)} ms`;
}
