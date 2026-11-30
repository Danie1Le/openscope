import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { startEngine } from "./engine";

/** Starts the stand-in engine in `mode` (see testdata/stand-in-engine.mjs). */
function standIn(mode: string) {
  const script = fileURLToPath(new URL("testdata/stand-in-engine.mjs", import.meta.url));
  return startEngine(process.execPath, [script, mode]);
}

describe("startEngine", () => {
  it("resolves with both ports once the engine has logged both listening events", async () => {
    const engine = await standIn("clean");
    expect([engine.tcpPort, engine.wsPort]).toEqual([41001, 41002]);
    expect(engine.events.map((event) => event.transport)).toEqual(["tcp", "websocket"]);
    await engine.stop();
  });

  it("skips a line that is not a log event", async () => {
    const engine = await standIn("noisy");
    expect(engine.events).toHaveLength(2);
    await engine.stop();
  });

  it("rejects when the engine exits before listening", async () => {
    await expect(standIn("early")).rejects.toThrow("exited with 3");
  });
});

describe("Engine.stop", () => {
  it("reports a clean exit after SIGTERM", async () => {
    const engine = await standIn("clean");
    expect(await engine.stop()).toEqual({ code: 0, signal: null });
  });

  it("reports the signal of an engine that crashed before it was stopped", async () => {
    const engine = await standIn("crash");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await engine.stop()).toEqual({ code: null, signal: "SIGSEGV" });
  });

  it("kills an engine that ignores SIGTERM once its patience runs out", async () => {
    const engine = await standIn("stubborn");
    const started = performance.now();
    expect(await engine.stop(300)).toEqual({ code: null, signal: "SIGKILL" });
    expect(performance.now() - started).toBeGreaterThanOrEqual(290);
  });

  it("answers again once the engine has stopped", async () => {
    const engine = await standIn("clean");
    await engine.stop();
    expect(await engine.stop()).toEqual({ code: 0, signal: null });
  });
});
