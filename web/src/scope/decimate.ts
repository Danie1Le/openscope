/**
 * The lowest and highest sample in each of `width` pixel columns. Column c covers samples
 * floor(c n / width) up to floor((c + 1) n / width), so every sample falls in exactly one column
 * and a one-sample glitch survives however long the record. With fewer samples than columns, a
 * column takes the sample it falls on. No samples or no width give no columns.
 */
export function decimate(
  samples: Float32Array,
  width: number,
): { min: Float32Array; max: Float32Array } {
  const columns = samples.length === 0 ? 0 : Math.max(0, Math.floor(width));
  const min = new Float32Array(columns);
  const max = new Float32Array(columns);
  const count = samples.length;
  for (let column = 0; column < columns; column += 1) {
    const start = Math.floor((column * count) / columns);
    const end = Math.max(start + 1, Math.floor(((column + 1) * count) / columns));
    let low = Infinity;
    let high = -Infinity;
    for (let index = start; index < end; index += 1) {
      const sample = samples[index] ?? 0;
      if (sample < low) low = sample;
      if (sample > high) high = sample;
    }
    min[column] = low;
    max[column] = high;
  }
  return { min, max };
}
