import { describe, expect, it } from "vitest";
import { CHANNEL_COLORS, drawScreen, voltsToY, type Painter } from "./draw";
import type { ChannelNumber, Preamble, Waveform } from "./frame";

const PREAMBLE: Preamble = {
  sampleRate: 1e6,
  recordLength: 4,
  scale: 0.5,
  offset: 1,
  timeZero: 2,
  untriggered: false,
};

describe("voltsToY", () => {
  it("puts the offset at the centre and four divisions either side at the edges", () => {
    // 0.5 V/div, offset 1 V: the input range is -1 V to 3 V over 800 pixels.
    expect(voltsToY(1, PREAMBLE, 800)).toBe(400);
    expect(voltsToY(3, PREAMBLE, 800)).toBe(0);
    expect(voltsToY(-1, PREAMBLE, 800)).toBe(800);
    expect(voltsToY(1.5, PREAMBLE, 800)).toBe(300);
  });
});

/** A canvas context that records what is drawn. */
class RecordingPainter implements Painter {
  fillStyle = "";
  strokeStyle = "";
  lineWidth = 1;
  readonly strokes: { style: string; points: [number, number][] }[] = [];
  #points: [number, number][] = [];

  fillRect(): void {}
  beginPath(): void {
    this.#points = [];
  }
  moveTo(x: number, y: number): void {
    this.#points.push([x, y]);
  }
  lineTo(x: number, y: number): void {
    this.#points.push([x, y]);
  }
  stroke(): void {
    this.strokes.push({ style: this.strokeStyle, points: this.#points });
  }
}

function waveform(channel: ChannelNumber, samples: number[]): Waveform {
  return {
    channel,
    preamble: { ...PREAMBLE, recordLength: samples.length },
    samples: Float32Array.from(samples),
  };
}

describe("drawScreen", () => {
  it("draws a 10 x 8 division grid: 9 inner vertical and 7 inner horizontal lines", () => {
    const painter = new RecordingPainter();
    drawScreen(painter, 100, 80, []);
    expect(painter.strokes).toHaveLength(1);
    const lines = painter.strokes[0]?.points ?? [];
    const expected = [
      ...[10, 20, 30, 40, 50, 60, 70, 80, 90].flatMap((x) => [
        [x + 0.5, 0],
        [x + 0.5, 80],
      ]),
      ...[10, 20, 30, 40, 50, 60, 70].flatMap((y) => [
        [0, y + 0.5],
        [100, y + 0.5],
      ]),
    ];
    expect(lines).toEqual(expected);
  });

  it("strokes each trace in its channel's colour, one min-max segment per pixel column", () => {
    const painter = new RecordingPainter();
    // 0.5 V/div around 1 V on 80 pixels: 20 pixels per volt, 3 V at the top, -1 V at the bottom.
    drawScreen(painter, 2, 80, [waveform(1, [3, -1, 1, 2]), waveform(3, [1, 1])]);
    const [first, second] = painter.strokes.slice(-2);
    expect(first).toEqual({
      style: CHANNEL_COLORS[1],
      points: [
        [0.5, 0],
        [0.5, 80],
        [1.5, 20],
        [1.5, 40],
      ],
    });
    expect(second?.style).toBe(CHANNEL_COLORS[3]);
  });

  it("draws nothing for a trace on a canvas with no width", () => {
    const painter = new RecordingPainter();
    drawScreen(painter, 0, 80, [waveform(2, [1, 2])]);
    expect(painter.strokes.filter((stroke) => stroke.style === CHANNEL_COLORS[2])).toEqual([]);
  });
});
