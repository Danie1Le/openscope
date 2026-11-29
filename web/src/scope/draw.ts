/** Painting the screen: the division grid and one trace per enabled channel. */
import { decimate } from "./decimate";
import type { ChannelNumber, Preamble, Trace } from "./frame";

/** Horizontal divisions: the whole record spans them. */
export const DIVISIONS_X = 10;
/** Vertical divisions: a channel's input range is its offset plus or minus four. */
export const DIVISIONS_Y = 8;

export const CHANNEL_COLORS: Readonly<Record<ChannelNumber, string>> = {
  1: "#f2d544",
  2: "#3fd0e8",
  3: "#ee5fd6",
  4: "#59e36b",
};
const BACKGROUND = "#0b0f14";
const GRID = "#2a3440";

/** The part of a 2D canvas context that drawing uses, so tests can record it. */
export type Painter = Pick<
  CanvasRenderingContext2D,
  | "fillStyle"
  | "strokeStyle"
  | "lineWidth"
  | "fillRect"
  | "beginPath"
  | "moveTo"
  | "lineTo"
  | "stroke"
>;

/**
 * The y pixel of `volts` on a screen `height` pixels tall, for a channel whose capture was taken
 * at `preamble`'s scale and offset: the offset at the centre, four divisions either side at the
 * edges.
 */
export function voltsToY(volts: number, preamble: Preamble, height: number): number {
  return height / 2 - ((volts - preamble.offset) / preamble.scale) * (height / DIVISIONS_Y);
}

/** Paints the background, the grid and `traces` on a `width` x `height` pixel canvas. */
export function drawScreen(
  painter: Painter,
  width: number,
  height: number,
  traces: readonly Trace[],
): void {
  painter.fillStyle = BACKGROUND;
  painter.fillRect(0, 0, width, height);
  painter.lineWidth = 1;
  painter.strokeStyle = GRID;
  painter.beginPath();
  // Half-pixel positions put a 1-pixel line on one row or column of pixels.
  for (let division = 1; division < DIVISIONS_X; division += 1) {
    const x = Math.round((division * width) / DIVISIONS_X) + 0.5;
    painter.moveTo(x, 0);
    painter.lineTo(x, height);
  }
  for (let division = 1; division < DIVISIONS_Y; division += 1) {
    const y = Math.round((division * height) / DIVISIONS_Y) + 0.5;
    painter.moveTo(0, y);
    painter.lineTo(width, y);
  }
  painter.stroke();
  for (const trace of traces) drawTrace(painter, width, height, trace);
}

/** One segment per pixel column from its highest sample to its lowest, joined column to column. */
function drawTrace(painter: Painter, width: number, height: number, trace: Trace): void {
  const { min, max } = decimate(trace.samples, width);
  if (min.length === 0) return;
  painter.strokeStyle = CHANNEL_COLORS[trace.channel];
  painter.beginPath();
  min.forEach((low, column) => {
    const x = column + 0.5;
    const top = voltsToY(max[column] ?? low, trace.preamble, height);
    if (column === 0) painter.moveTo(x, top);
    else painter.lineTo(x, top);
    painter.lineTo(x, voltsToY(low, trace.preamble, height));
  });
  painter.stroke();
}
