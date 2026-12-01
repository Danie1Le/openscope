import { describe, expect, it } from "vitest";
import { glitchAt } from "./glitch";

/** CH2's `*RST` 1 kHz sine at 1 MS/s over 10 000 float32 samples, plus `spikes` added to it. */
function samples(spikes: { from: number; volts: number; samples: number }[] = []): Float32Array {
  const values = Array.from({ length: 10_000 }, (_, k) => Math.sin((2 * Math.PI * k) / 1000));
  for (const { from, volts, samples: count } of spikes) {
    for (let k = from; k < from + count && k < values.length; k += 1) {
      values[k] = (values[k] ?? 0) + volts;
    }
  }
  return Float32Array.from(values);
}

describe("glitchAt", () => {
  it.each([1, 4321, 9979])("finds a 1.5 V, 20-sample spike from sample %i", (from) => {
    expect(glitchAt(samples([{ from, volts: 1.5, samples: 20 }]))).toBe(from);
  });

  it("finds none in a signal without one", () => {
    expect(glitchAt(samples())).toBeNull();
  });

  it.each([
    ["too low", [{ from: 4321, volts: 1.3, samples: 20 }]],
    ["too high", [{ from: 4321, volts: 1.7, samples: 20 }]],
    ["falling", [{ from: 4321, volts: -1.5, samples: 20 }]],
    [
      "rising 1.3 V and falling 1.5 V",
      [
        { from: 4321, volts: 1.3, samples: 20 },
        { from: 4341, volts: -0.2, samples: 100 },
      ],
    ],
    [
      "rising 1.5 V and falling 1.3 V",
      [
        { from: 4321, volts: 1.5, samples: 20 },
        { from: 4341, volts: 0.2, samples: 100 },
      ],
    ],
    ["too short", [{ from: 4321, volts: 1.5, samples: 19 }]],
    ["too long", [{ from: 4321, volts: 1.5, samples: 21 }]],
    ["at the start, with no rise", [{ from: 0, volts: 1.5, samples: 20 }]],
    ["at the end, with no fall", [{ from: 9980, volts: 1.5, samples: 20 }]],
    [
      "one of two",
      [
        { from: 1000, volts: 1.5, samples: 20 },
        { from: 6000, volts: 1.5, samples: 20 },
      ],
    ],
  ])("finds none when the spike is %s", (_, spikes) => {
    expect(glitchAt(samples(spikes))).toBeNull();
  });
});
