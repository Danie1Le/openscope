import { describe, expect, it } from "vitest";
import { CHANNELS, type ChannelNumber } from "../scope/frame";
import { type Capture, MOST_SAMPLES_PER_CALL, SimulatedEngine } from "./engine";
import { SAMPLE_RATE } from "./generator";

/**
 * At the trigger level 0.5 V, the 1 kHz *RST sine first rises through it at index 84
 * (sin(2pi 0.084) = 0.5036), then every 1000 samples: a capture that starts collecting at index
 * s places time zero at the first of those at or after s + 5000.
 */
const FIRST_RISE = 84;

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
    untriggered(engine);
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

  it("places time zero at the first trigger event after the pre-trigger samples", () => {
    const { engine, at } = startEngine();
    engine.setTrigger({ level: 0.5 });
    at(11_000);
    const capture = latest(engine);
    expect(capture.firstIndex).toBe(FIRST_RISE);
    expect(capture.preamble).toMatchObject({ timeZero: 5000, untriggered: false });
    const samples = channel(capture, 1);
    expect(samples[5000]).toBeGreaterThanOrEqual(0.5);
    expect(samples[4999]).toBeLessThan(0.5);
    samples.forEach((value, at) => {
      expect(value).toBe(Math.fround(Math.sin(2 * Math.PI * ((FIRST_RISE + at) % 1000) * 0.001)));
    });
    // The next capture collects from 10084, so its pre-trigger samples fill at 15084.
    at(21_000);
    expect(latest(engine).firstIndex).toBe(10_000 + FIRST_RISE);
  });

  it("ignores a signal that never passes the hysteresis band below the level", () => {
    const { engine, at } = startEngine();
    // +-0.09 V about the 0 V level crosses it every cycle but never reaches -0.1 V.
    engine.setGenerator(1, { amplitude: 0.18 });
    at(15_000);
    expect(latest(engine)).toMatchObject({ firstIndex: 5000, preamble: { untriggered: true } });
  });

  it("triggers on the trigger source, even a disabled channel", () => {
    const { engine, at } = startEngine();
    // A ramp from -1 V rises through 0.5 V three quarters into its cycle, at index 750.
    engine.setGenerator(2, { function: "RAMP" });
    engine.setTrigger({ source: 2, level: 0.5 });
    at(16_000);
    const capture = latest(engine);
    expect(capture.firstIndex).toBe(750);
    expect([...capture.samples.keys()]).toEqual([1]);
  });

  it("keeps only the enabled channels, and an enable drops the capture in progress", () => {
    const { engine, at } = startEngine();
    engine.setTrigger({ level: 0.5 });
    at(6000);
    engine.setEnabled(3, true);
    expect(CHANNELS.map((n) => engine.isEnabled(n))).toEqual([true, false, true, false]);
    at(17_000);
    const capture = latest(engine);
    expect(capture.firstIndex).toBe(6000 + FIRST_RISE);
    expect([...capture.samples.keys()]).toEqual([1, 3]);
  });

  it("keeps the phase continuous across a frequency change", () => {
    const { engine, at } = startEngine();
    untriggered(engine);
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
    engine.setTrigger({ level: 0.5 });
    at(11_000);
    const before = latest(engine);
    engine.single(); // Its capture collects from 11000: time zero at 16084.
    at(21_000);
    expect(engine.runState()).toBe("Armed-single");
    expect(engine.latestCapture()).toBe(before);
    at(22_000);
    const frozen = latest(engine);
    expect(frozen.firstIndex).toBe(11_000 + FIRST_RISE);
    expect(engine.runState()).toBe("Stopped");
    at(90_000);
    expect(engine.latestCapture()).toBe(frozen);
  });

  it("starts a Single over when armed again", () => {
    const { engine, at } = startEngine();
    engine.setTrigger({ level: 0.5 });
    engine.single();
    at(3000);
    engine.single();
    at(14_000);
    expect(latest(engine).firstIndex).toBe(3000 + FIRST_RISE);
  });

  it("keeps the latest capture while Stopped, and Run starts a new one", () => {
    const { engine, at } = startEngine();
    engine.setTrigger({ level: 0.5 });
    at(11_000);
    const kept = latest(engine);
    engine.stop();
    at(60_000);
    expect(engine.runState()).toBe("Stopped");
    expect(engine.latestCapture()).toBe(kept);
    engine.run();
    at(71_000);
    expect(engine.runState()).toBe("Running");
    expect(latest(engine).firstIndex).toBe(60_000 + FIRST_RISE);
  });

  it("drops the capture in progress on Stop, so Run starts a new one", () => {
    const { engine, at } = startEngine();
    untriggered(engine);
    at(6000); // Collecting from 0; it would complete at 15000.
    engine.stop();
    at(7000);
    engine.run();
    at(22_000);
    expect(latest(engine).firstIndex).toBe(12_000);
  });

  it("takes exactly one capture when one catch-up runs past a Single's completion", () => {
    const { engine, at } = startEngine();
    untriggered(engine);
    engine.single();
    at(90_000); // Six captures' worth of samples in one call.
    expect(latest(engine).firstIndex).toBe(5000);
    expect(engine.runState()).toBe("Stopped");
  });

  it("carries the fraction of a sample between calls", () => {
    let now = 0;
    const engine = new SimulatedEngine({ now: () => now });
    untriggered(engine);
    for (let step = 0; step < 30_720; step += 1) {
      now += 2 ** -11; // 0.48828125 samples, exact in binary: 15000 samples in all.
      engine.runState();
    }
    expect(engine.latestCapture()?.firstIndex).toBe(5000);
  });

  it("keeps an armed Single's capture in progress on Run", () => {
    const { engine, at } = startEngine();
    engine.setTrigger({ level: 0.5 });
    engine.single();
    at(3000);
    engine.single(); // Collecting from 3000; starting over at 6000 would place it at 6084.
    at(6000);
    engine.run();
    at(14_000);
    expect(latest(engine).firstIndex).toBe(3000 + FIRST_RISE);
    at(24_000);
    expect(latest(engine).firstIndex).toBe(13_000 + FIRST_RISE);
  });

  it("shows a glitch in the capture that covers its index, clipped to the input range", () => {
    const { engine, at } = startEngine();
    engine.setTrigger({ level: 0.5 }); // The capture covers 84 to 10083.
    engine.setEnabled(2, true);
    engine.setGenerator(2, { function: "DC" });
    at(6000);
    engine.injectGlitch(2, 1.5, 20);
    at(7000);
    engine.injectGlitch(2, 10, 1); // Beyond the 4 V input range.
    at(8000);
    engine.injectGlitch(2); // The engine's defaults: 2 V for one sample.
    at(9000);
    engine.injectGlitch(2, -10, 1); // Held at the nearer limit, -4 V.
    at(11_000);
    const capture = latest(engine);
    expect(capture.firstIndex).toBe(FIRST_RISE);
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
    untriggered(engine);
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
    untriggered(engine);
    engine.stop();
    at(3_600_000_000); // An hour away, as in a background tab.
    engine.single();
    at(3_600_015_000);
    expect(latest(engine).firstIndex).toBe(MOST_SAMPLES_PER_CALL + 5000);
  });

  describe("the hysteresis band", () => {
    // Each case: a glitch of `magnitude` volts on the -0.05 V DC at index 100, then a rise to 0.95 V
    // at 6000. The rise places a capture only if the glitch took the signal past the band.
    it.each([
      { magnitude: -0.04, name: "just inside the band (-0.09 V)", triggers: false },
      { magnitude: -0.05, name: "exactly at its lower edge (-0.1 V)", triggers: true },
      { magnitude: -0.15, name: "well past it (-0.2 V)", triggers: true },
    ])("arms the trigger only $name: triggered is $triggers", ({ magnitude, triggers }) => {
      const { engine, at } = startEngine();
      restInBand(engine);
      at(100);
      engine.injectGlitch(1, magnitude);
      at(6000);
      engine.injectGlitch(1, 1);
      at(15_000);
      expect(latest(engine)).toMatchObject({
        firstIndex: triggers ? 1000 : 5000,
        preamble: { untriggered: !triggers },
      });
    });

    it("reads the clipped sample, so a level beyond the input range never triggers", () => {
      const { engine, at } = startEngine();
      engine.setGenerator(1, { amplitude: 10 }); // Swings +-5 V, held to +-4 V.
      engine.setTrigger({ level: 4.5 });
      at(15_000);
      expect(latest(engine)).toMatchObject({ firstIndex: 5000, preamble: { untriggered: true } });
    });

    it("disarms after a trigger event, even one too early to place a capture", () => {
      const { engine, at } = startEngine();
      restInBand(engine);
      at(100);
      engine.injectGlitch(1, -1); // Arms.
      at(1000);
      engine.injectGlitch(1, 1); // An event before the pre-trigger samples fill: ignored, disarms.
      at(7000);
      engine.injectGlitch(1, 1); // Needs the band passed again first.
      at(15_000);
      expect(latest(engine)).toMatchObject({ firstIndex: 5000, preamble: { untriggered: true } });
    });

    it("arms during a placed capture's post-trigger samples, for the next capture", () => {
      const { engine, at } = startEngine();
      restInBand(engine);
      at(100);
      engine.injectGlitch(1, -1);
      at(6000);
      engine.injectGlitch(1, 1); // Places a capture at 1000, which completes at 11000.
      at(8000);
      engine.injectGlitch(1, -1); // Arms inside that capture's post-trigger samples.
      at(17_000);
      engine.injectGlitch(1, 1); // The next capture collects from 11000: 17000 is past 16000.
      at(23_000);
      expect(latest(engine)).toMatchObject({
        firstIndex: 12_000,
        preamble: { untriggered: false },
      });
    });

    it("restarts the trigger unarmed, and drops the capture in progress, on any trigger setting", () => {
      const { engine, at } = startEngine();
      restInBand(engine);
      at(100);
      engine.injectGlitch(1, -1); // Arms.
      at(2000);
      engine.setTrigger({ level: 0 }); // The value already in place still restarts.
      at(8000);
      engine.injectGlitch(1, 1); // The band was not passed since: no event.
      at(17_000);
      // The capture dropped at 2000 collects from 2000 and completes untriggered at 17000.
      expect(latest(engine)).toMatchObject({ firstIndex: 7000, preamble: { untriggered: true } });
    });

    it("restarts the trigger unarmed when a Single completes, so a Run does not keep its arming", () => {
      const { engine, at } = startEngine();
      restInBand(engine);
      engine.single();
      at(100);
      engine.injectGlitch(1, -1); // Arms; no event follows, so the Single completes untriggered.
      at(15_000);
      expect(engine.runState()).toBe("Stopped");
      expect(latest(engine).firstIndex).toBe(5000);
      at(20_000);
      engine.run(); // The next capture collects from 20000.
      at(26_000);
      engine.injectGlitch(1, 1); // Without the band passed again, no event.
      at(40_000);
      expect(latest(engine)).toMatchObject({ firstIndex: 25_000, preamble: { untriggered: true } });
    });
  });

  it("paces itself by the browser's clock by default", () => {
    const engine = new SimulatedEngine();
    expect(engine.runState()).toBe("Running");
    expect(engine.latestCapture()).toBeNull();
  });
});

/** Sets a trigger level the 1 V *RST sine never reaches, so every capture is untriggered. */
function untriggered(engine: SimulatedEngine): void {
  engine.setTrigger({ level: 3 });
}

/** CH1 at DC -0.05 V under the trigger level 0 V: inside the hysteresis band, so unarmed. */
function restInBand(engine: SimulatedEngine): void {
  engine.setGenerator(1, { function: "DC", offset: -0.05 });
}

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
