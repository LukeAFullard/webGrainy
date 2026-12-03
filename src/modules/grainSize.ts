/**
 * The size of a grain for the chosen size metric and unit: the one rule every statistic, cutoff,
 * histogram and export uses, so they can never disagree about a grain's size.
 */
import type { GrainMorphometrics, SizeMetric } from '../types/index.js';

/**
 * A grain's size for `metric` in `unit`, never mixing units. In px, a missing min-Feret
 * falls back to the b-axis (px). In mm, a missing mm value is derived from the grain's own
 * px value and scale (`bAxisMm / bAxisPx`); if no mm scale exists the result is NaN (the
 * grain is then skipped), never a px number labelled as mm.
 */
export function grainSizeIn(grain: GrainMorphometrics, metric: SizeMetric, unit: 'mm' | 'px'): number {
  const px = metric === 'dEq' ? grain.dEqPx : metric === 'minFeret' ? (grain.minFeretPx ?? grain.bAxisPx) : grain.bAxisPx;
  if (unit === 'px') return px;
  const mm = metric === 'dEq' ? grain.dEqMm : metric === 'minFeret' ? grain.minFeretMm : grain.bAxisMm;
  if (typeof mm === 'number' && Number.isFinite(mm)) return mm;
  const b = grain.bAxisMm;
  if (typeof b === 'number' && Number.isFinite(b) && grain.bAxisPx > 0) return px * (b / grain.bAxisPx);
  return Number.NaN;
}

/**
 * Converts the configured `minBaxisPx` pixel cutoff into original-photo pixels.
 *
 * At `<= 1×` working scale (`Auto` downscale or `1.0x Full`), the cutoff applies directly in
 * original-photo pixels. When an analysis upscales the working grid above native resolution
 * (`effectiveScaleFactor > 1`, e.g. multi-scale `2×`/`4×` or fine-grain enlargement), the
 * cutoff applies in finest-pass working pixels (`minBaxisPx / effectiveScaleFactor` original
 * photo pixels), matching the 15-px model-reliability floor of a pre-upscaled photo so fine
 * grains resolved by upscaled passes are kept rather than rejected as too small.
 */
export function effectiveMinBaxisPx(minBaxisPx: number, effectiveScaleFactor = 1): number {
  if (!Number.isFinite(minBaxisPx) || minBaxisPx <= 0) return 0;
  const scale =
    Number.isFinite(effectiveScaleFactor) && effectiveScaleFactor > 1 ? effectiveScaleFactor : 1;
  return minBaxisPx / scale;
}

/**
 * Smallest grain size (original-photo px) an analysis can resolve: the equal-area diameter of
 * the segmentation area floor (`minSizeWorkingPx`, working-image px) converted to the photo with
 * the working scale, or the effective `minBaxisPx` cutoff if larger. The one formula behind the
 * detection limit shown in the app and the common size cutoff of a site.
 */
export function detectionLimitPx(minSizeWorkingPx: number, effectiveScaleFactor: number, minBaxisPx = 0): number {
  const floorPx =
    Number.isFinite(minSizeWorkingPx) && minSizeWorkingPx > 0 && Number.isFinite(effectiveScaleFactor) && effectiveScaleFactor > 0
      ? (2 * Math.sqrt(minSizeWorkingPx / Math.PI)) / effectiveScaleFactor
      : 0;
  return Math.max(effectiveMinBaxisPx(minBaxisPx, effectiveScaleFactor), floorPx);
}
