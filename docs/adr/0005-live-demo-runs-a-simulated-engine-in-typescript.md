# The live demo runs a simulated engine in TypeScript, behind the WebSocket transport

The hosted live demo has no server: it is the real web display, built with a demo flag, talking to a Simulated engine that runs in the browser. The Simulated engine replaces the WebSocket under the display's SCPI client and answers the same SCPI lines in the engine's reply formats and error codes, so every part of the display (its SCPI client, frame reader and drawing) runs unchanged and, as ADR 0001 requires, the UI still controls the instrument only with SCPI. We wrote it in TypeScript rather than compiling the C++ engine to WebAssembly. The engine is built on threads and Asio sockets. WebAssembly threads need `SharedArrayBuffer`, and that needs cross-origin isolation headers, which a static host such as GitHub Pages cannot send. Such a build would also be too large to load in about two seconds.

## Consequences

- **Generators are implemented twice.** The Simulated engine has its own Generators, trigger and glitch fault, and they can drift from the engine's. It covers only what the demo sends:
  - the six functions and noise;
  - a rising-edge `AUTO` trigger;
  - `GLITch`;
  - the `*RST` sample rate and record length.

  Anything else gets the engine's error codes.
- **Nothing it times is a measurement.** It adds no artificial delay. The display's fps and end-to-end delay readout is hidden in demo mode. An always-visible banner links to the numbers measured against the real engine (`docs/benchmarks.md`).
- **The normal build is unaffected.** It contains none of the Simulated engine, and the demo-only banner, hint and read-only Engine field render only in demo mode.
