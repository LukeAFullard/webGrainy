/**
 * Run-length encoding of label masks (one Int32 grain id per pixel, row-major).
 *
 * A label mask is long runs of one id (background or a grain), so `[id, count, id, count, …]`
 * pairs are typically 50–200× smaller than the mask. Used for analysis results kept in browser
 * storage and in project files, and for masks of photos not currently in use (see
 * AnalysisSession), so large multi-scale masks do not fill memory or storage.
 */

/** Encodes `masks` as `[id0, count0, id1, count1, …]` (counts > 0, adjacent ids differ). */
export function encodeLabelRle(masks: Int32Array): Int32Array {
  const n = masks.length;
  if (n === 0) return new Int32Array(0);
  // Count runs first so the output is allocated once at its exact size.
  let runs = 1;
  for (let i = 1; i < n; i++) if (masks[i] !== masks[i - 1]) runs++;
  const out = new Int32Array(runs * 2);
  let o = 0;
  let id = masks[0]!;
  let count = 1;
  for (let i = 1; i < n; i++) {
    const v = masks[i]!;
    if (v === id) {
      count++;
    } else {
      out[o++] = id;
      out[o++] = count;
      id = v;
      count = 1;
    }
  }
  out[o++] = id;
  out[o] = count;
  return out;
}

/**
 * Decodes pairs from `encodeLabelRle` into a mask of exactly `length` pixels. Throws a
 * RangeError, before allocating the mask, if the pairs are malformed (odd length, a count
 * <= 0, a negative id) or do not add up to `length` (e.g. a damaged or crafted project file).
 */
export function decodeLabelRle(rle: Int32Array, length: number): Int32Array {
  if (!Number.isInteger(length) || length < 0) throw new RangeError(`Invalid mask length ${length}.`);
  if (rle.length % 2 !== 0) throw new RangeError('Run-length mask has an odd number of values.');
  let total = 0;
  for (let i = 0; i < rle.length; i += 2) {
    const id = rle[i]!;
    const count = rle[i + 1]!;
    if (id < 0) throw new RangeError('Run-length mask has a negative grain id.');
    if (count <= 0) throw new RangeError('Run-length mask has a run of length <= 0.');
    total += count;
    if (total > length) break;
  }
  if (total !== length) throw new RangeError(`Run-length mask covers ${total} pixels, expected ${length}.`);
  const out = new Int32Array(length);
  let p = 0;
  for (let i = 0; i < rle.length; i += 2) {
    const id = rle[i]!;
    const count = rle[i + 1]!;
    if (id !== 0) out.fill(id, p, p + count);
    p += count;
  }
  return out;
}
