/**
 * The grain-colour overlay is painted into an offscreen canvas at working resolution and drawn
 * scaled over the photo. Browsers refuse canvases above a size limit (Safari: 16,777,216 pixels;
 * Chrome/Firefox: 32,767 px a side and about 268 MP), and a refused canvas draws nothing. A
 * multi-scale analysis with a large Max pass size, or a 1.0x analysis of a large photo, can give
 * a working mask above that, so the overlay is then painted at a reduced size (nearest pixel).
 * The mask itself, measurements and exports are unaffected.
 */

/** Largest overlay canvas, in pixels (Safari's limit; also safe in every other browser). */
export const MAX_OVERLAY_CANVAS_PIXELS = 16_777_216;
/** Largest overlay canvas side (px). */
export const MAX_OVERLAY_CANVAS_SIDE = 16_384;

/** Size to paint a `width` × `height` mask overlay at: itself, or shrunk (aspect kept) to fit the limits. */
export function overlayRasterSize(width: number, height: number): { width: number; height: number } {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const k = Math.min(1, Math.sqrt(MAX_OVERLAY_CANVAS_PIXELS / (w * h)), MAX_OVERLAY_CANVAS_SIDE / Math.max(w, h));
  if (k >= 1) return { width: w, height: h };
  // floor keeps the product under the limit after rounding.
  return { width: Math.max(1, Math.floor(w * k)), height: Math.max(1, Math.floor(h * k)) };
}

/**
 * Paints `masks` (`width` × `height` label image) into `out` (RGBA, `outWidth` × `outHeight`),
 * sampling the nearest mask pixel when the sizes differ. `colorOf(id)` gives a grain's colour,
 * or null for a grain drawn grey and hatched (outside the ROI or in an exclusion). Background
 * pixels are left transparent.
 */
export function paintLabelOverlay(
  masks: Int32Array,
  width: number,
  height: number,
  out: Uint8ClampedArray,
  outWidth: number,
  outHeight: number,
  colorOf: (id: number) => readonly [number, number, number] | null,
): void {
  const xs = new Int32Array(outWidth);
  for (let x = 0; x < outWidth; x++) xs[x] = Math.min(width - 1, Math.floor(((x + 0.5) * width) / outWidth));
  for (let y = 0; y < outHeight; y++) {
    const row = Math.min(height - 1, Math.floor(((y + 0.5) * height) / outHeight)) * width;
    for (let x = 0; x < outWidth; x++) {
      const id = masks[row + xs[x]!] ?? 0;
      if (id <= 0) continue;
      const p = (y * outWidth + x) * 4;
      const rgb = colorOf(id);
      if (rgb === null) {
        out[p] = 140;
        out[p + 1] = 140;
        out[p + 2] = 140;
        out[p + 3] = ((x + y) >> 2) & 1 ? 150 : 25;
        continue;
      }
      out[p] = rgb[0];
      out[p + 1] = rgb[1];
      out[p + 2] = rgb[2];
      out[p + 3] = 255;
    }
  }
}
