import { describe, expect, it } from "vitest";
import { CHANNELS, type ChannelNumber } from "../scope/frame";
import { type Capture, MOST_SAMPLES_PER_CALL, SimulatedEngine } from "./engine";
import { SAMPLE_RATE } from "./generator";

/**
 * A Simulated engine on a fake clock, and `at(index)` to move that clock to sample index `index`.
 * The engine catches up when it is next called.
 */
function startEngine(seed = 1) {
  let now = 0;
  const engine = new SimulatedEngine({ seed, now: () => now });
  return {
    engine,
    at: (index: number) => {
      now = index / (SAMPLE_RATE / 1000);
    },
  };
}

describe("SimulatedEngine", () => {
  it("takes an untriggered capture every record length plus pre-trigger samples", () => {
    const { engine, at } = startEngine();
    at(14_000);
    expect(engine.latestCapture()).toBeNull();
    at(15_000);
    expect(engine.latestCapture()).toMatchObject({
      firstIndex: 5000,
      preamble: {
        sampleRate: 1e6,
        recordLength: 10_000,
        scale: 1,
        offset: 0,
        timeZero: 5000,
        untriggered: true,
      },
    });
    at(30_000);
    expect(engine.latestCapture()?.firstIndex).toBe(20_000);
  });

  it("keeps only the enabled channels, and an enable drops the capture in progress", () => {
    const { engine, at } = startEngine();
    at(6000);
    engine.setEnabled(3, true);
    expect(CHANNELS.map((n) => engine.isEnabled(n))).toEqual([true, false, true, false]);
    at(21_000);
    const capture = latest(engine);
    expect(capture.firstIndex).toBe(11_000);
    expect([...capture.samples.keys()]).toEqual([1, 3]);
  });

  it("keeps the phase continuous across a frequency change", () => {
    const { engine, at } = startEngine();
    at(3250); // A quarter cycle at 1 kHz: the peak.
    engine.setGenerator(1, { frequency: 2000 });
    at(19_000);
    const capture = latest(engine);
    expect(capture.firstIndex).toBe(8250);
    channel(capture, 1).forEach((value, at) => {
      const index = capture.firstIndex + at;
      const phase = 0.25 + (index - 3250) * 0.002;
      expect(value).toBeCloseTo(Math.sin(2 * Math.PI * phase), 6);
    });
  });

  it("freezes exactly one capture on Single, reading the one before until it completes", () => {
    const { engine, at } = startEngine();
    at(15_000);
    const before = latest(engine);
    engine.single(); // Its capture collects from 15000: 20000 to 29999.
    at(29_000);
    expect(engine.runState()).toBe("Armed-single");
    expect(engine.latestCapture()).toBe(before);
    at(30_000);
    const frozen = latest(engine);
    expect(frozen.firstIndex).toBe(20_000);
    expect(engine.runState()).toBe("Stopped");
    at(90_000);
    expect(engine.latestCapture()).toBe(frozen);
  });

  it("starts a Single over when armed again", () => {
    const { engine, at } = startEngine();
    engine.single();
    at(3000);
    engine.single();
    at(18_000);
    expect(latest(engine).firstIndex).toBe(8000);
  });

  it("keeps the latest capture while Stopped, and Run starts a new one", () => {
    const { engine, at } = startEngine();
    at(15_000);
    const kept = latest(engine);
    engine.stop();
    at(60_000);
    expect(engine.runState()).toBe("Stopped");
    expect(engine.latestCapture()).toBe(kept);
    engine.run();
    at(75_000);
    expect(engine.runState()).toBe("Running");
    expect(latest(engine).firstIndex).toBe(65_000);
  });

  it("drops the capture in progress on Stop, so Run starts a new one", () => {
    const { engine, at } = startEngine();
    at(6000); // Collecting from 0; it would complete at 15000.
    engine.stop();
    at(7000);
    engine.run();
    at(22_000);
    expect(latest(engine).firstIndex).toBe(12_000);
  });

  it("takes exactly one capture when one catch-up runs past a Single's completion", () => {
    const { engine, at } = startEngine();
    engine.single();
    at(90_000); // Six captures' worth of samples in one call.
    expect(latest(engine).firstIndex).toBe(5000);
    expect(engine.runState()).toBe("Stopped");
  });

  it("carries the fraction of a sample between calls", () => {
    let now = 0;
    const engine = new SimulatedEngine({ now: () => now });
    for (let step = 0; step < 30_720; step += 1) {
      now += 2 ** -11; // 0.48828125 samples, exact in binary: 15000 samples in all.
      engine.runState();
    }
    expect(engine.latestCapture()?.firstIndex).toBe(5000);
  });

  it("keeps an armed Single's capture in progress on Run", () => {
    const { engine, at } = startEngine();
    engine.single();
    at(3000);
    engine.single(); // Collecting from 3000; starting over at 6000 would complete at 21000.
    at(6000);
    engine.run();
    at(18_000);
    expect(latest(engine).firstIndex).toBe(8000);
    at(33_000);
    expect(latest(engine).firstIndex).toBe(23_000);
  });

  it("shows a glitch in the capture that covers its index, clipped to the input range", () => {
    const { engine, at } = startEngine();
    engine.setEnabled(2, true); // The capture covers 5000 to 14999.
    engine.setGenerator(2, { function: "DC" });
    at(6000);
    engine.injectGlitch(2, 1.5, 20);
    at(7000);
    engine.injectGlitch(2, 10, 1); // Beyond the 4 V input range.
    at(8000);
    engine.injectGlitch(2); // The engine's defaults: 2 V for one sample.
    at(9000);
    engine.injectGlitch(2, -10, 1); // Held at the nearer limit, -4 V.
    at(15_000);
    const capture = latest(engine);
    expect(capture.firstIndex).toBe(5000);
    const raised = [...channel(capture, 2).entries()]
      .filter(([, value]) => value !== 0)
      .map(([at, value]) => [capture.firstIndex + at, value]);
    expect(raised).toEqual([
      ...Array.from({ length: 20 }, (_, n) => [6000 + n, 1.5]),
      [7000, 4],
      [8000, 2],
      [9000, -4],
    ]);
  });

  it("gives the same samples from the same seed, and other noise from another", () => {
    const take = (seed: number) => {
      const { engine, at } = startEngine(seed);
      engine.setGenerator(1, { noise: 0.2 });
      at(16_000);
      return latest(engine);
    };
    expect(take(9)).toEqual(take(9));
    expect(channel(take(9), 1)).not.toEqual(channel(take(10), 1));
  });

  it("derives a seed per channel, so the four channels never share noise", () => {
    const { engine, at } = startEngine(7);
    for (const n of CHANNELS) {
      engine.setEnabled(n, true);
      engine.setGenerator(n, { function: "DC", noise: 0.2 });
    }
    at(15_000);
    const capture = latest(engine);
    const first = CHANNELS.map((n) => [...channel(capture, n).slice(0, 3)]);
    // Golden samples for seed 7: the four channels' noise differs.
    expect(first).toEqual([
      [-0.13578620553016663, 0.09285152703523636, -0.15157413482666016],
      [-0.18860116600990295, 0.24009370803833008, 0.09863441437482834],
      [-0.14055116474628448, 0.08665935695171356, -0.09768200665712357],
      [-0.034183602780103683, -0.16092611849308014, -0.33391815423965454],
    ]);
  });

  it("skips the samples beyond its catch-up limit, so its clock runs behind", () => {
    const { engine, at } = startEngine();
    engine.stop();
    at(3_600_000_000); // An hour away, as in a background tab.
    engine.single();
    at(3_600_015_000);
    expect(latest(engine).firstIndex).toBe(MOST_SAMPLES_PER_CALL + 5000);
  });

  it("paces itself by the browser's clock by default", () => {
    const engine = new SimulatedEngine();
    expect(engine.runState()).toBe("Running");
    expect(engine.latestCapture()).toBeNull();
  });
});

function latest(engine: SimulatedEngine): Capture {
  const capture = engine.latestCapture();
  if (capture === null) throw new Error("no capture yet");
  return capture;
}

function channel(capture: Capture, n: ChannelNumber): Float32Array {
  const samples = capture.samples.get(n);
  if (samples === undefined) throw new Error(`CH${String(n)} is not in the capture`);
  return samples;
}
