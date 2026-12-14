/**
 * Multi-scale (image-pyramid) segmentation and coarse-to-fine mask fusion.
 *
 * Why: Cellpose models operate in fixed pixel tiles (256 px for CP-SAM, ~395 working px for
 * U-Net). Upscaling an image 2× or 4× recovers fine gravel grains, but enlarges large cobbles
 * past the tile window so they lose coherent flows, over-split on surface texture, or fail
 * Flow-QC and vanish.
 *
 * Running coarse-to-fine across multiple resolutions of the exact same pixel grid (no external
 * calibration or GeoTIFF required) and fusing the resulting label masks onto the finest grid
 * preserves large cobbles from coarser passes while adding fine grains and crisper outlines
 * from finer passes.
 */
import type {
  GrainMorphometrics,
  ModelKind,
  MultiScaleMode,
  MultiScaleUpscale,
  RegionNeedTest,
  ScaleMode,
  WorkingImageResult,
} from '../types/index.js';
import {
  resizeRgbaArea,
  resizeRgbaBilinear,
  scaleModeLabel,
  workingScaleFor,
} from './imagePreprocess.js';
import { computeGrainMorphometrics, DEFAULT_POSTPROCESS_OPTIONS } from './postprocessCore.js';

/**
 * Hard upper cap on a multi-scale pass's side length (px). 8192² = 67 MP is also the largest
 * mask a project archive accepts (projectArchive MAX_ARCHIVE_MASK_PIXELS). Measured peak memory
 * is about 57 bytes per pixel of the finest pass: ~0.8 GB at 4096 × 3072, ~2.9 GB at 8192 × 6144.
 */
export const MAX_MULTI_SCALE_SIDE = 8192;

/** The usual cap on a pass's side (px): safe on phones and tablets and the default. */
export const SAFE_MULTI_SCALE_SIDE = 4096;

/** Pass-size caps the app offers ("Max pass size"); above SAFE_MULTI_SCALE_SIDE it warns. */
export const MULTI_SCALE_MAX_SIDE_CHOICES: readonly number[] = [4096, 6144, 8192];

/** Every multi-scale mode other than 'off', in the order the app offers them. */
export const MULTI_SCALE_MODES: readonly Exclude<MultiScaleMode, 'off'>[] = [
  '1x-2x',
  '1x-2x-4x',
  '0.5x-1x',
  '0.25x-0.5x-1x',
  '0.5x-1x-2x',
  '0.5x-1x-2x-4x',
];

/** Default side-length caps for each multi-scale mode. */
export const DEFAULT_MULTI_SCALE_MAX_SIDE: Readonly<Record<Exclude<MultiScaleMode, 'off'>, number>> = {
  '1x-2x': 4096,
  '1x-2x-4x': 4096,
  '0.5x-1x': 4096,
  '0.25x-0.5x-1x': 4096,
  '0.5x-1x-2x': 4096,
  '0.5x-1x-2x-4x': 4096,
};

/**
 * Resolution multipliers (relative to the base working image) each mode asks for, below and
 * above `1×`. `autoCoarse` modes also get coarser rescue passes when the base is already large.
 */
const MULTI_SCALE_LADDERS: Readonly<
  Record<Exclude<MultiScaleMode, 'off'>, { coarse: readonly number[]; fine: readonly number[]; autoCoarse: boolean }>
> = {
  '1x-2x': { coarse: [], fine: [2], autoCoarse: true },
  '1x-2x-4x': { coarse: [], fine: [2, 4], autoCoarse: true },
  '0.5x-1x': { coarse: [0.5], fine: [], autoCoarse: false },
  '0.25x-0.5x-1x': { coarse: [0.25, 0.5], fine: [], autoCoarse: false },
  '0.5x-1x-2x': { coarse: [0.5], fine: [2], autoCoarse: false },
  '0.5x-1x-2x-4x': { coarse: [0.5], fine: [2, 4], autoCoarse: false },
};

/**
 * Smallest longest side (px) of a downscaled pass: below this a pass is a thumbnail of one or
 * two model tiles and adds nothing, so it is left out.
 */
export const MIN_COARSE_PASS_SIDE = 512;

/**
 * The pass-size cap (px) a multi-scale run uses: `override` (the "Max pass size" setting) if it
 * is a positive number, else the mode's default; never above MAX_MULTI_SCALE_SIDE. (A base
 * working image larger than the cap is still analysed at its own size; only finer passes are
 * held to the cap.)
 */
export function multiScaleSideCap(mode: Exclude<MultiScaleMode, 'off'>, override?: number): number {
  const requested =
    override !== undefined && Number.isFinite(override) && override > 0 ? Math.round(override) : DEFAULT_MULTI_SCALE_MAX_SIDE[mode];
  return Math.min(MAX_MULTI_SCALE_SIDE, requested);
}

/** Ways to make passes larger than the photo, in the order the app offers them (default first). */
export const MULTI_SCALE_UPSCALE_METHODS: readonly MultiScaleUpscale[] = ['bilinear', 'pulse', 'pulse-bilinear'];

/**
 * PULSE makes a pass only when it is more than this many times the photo's own pixels (per
 * side). Smaller enlargements are bilinear: the difference is slight, and PULSE would run over
 * the whole photo for it (e.g. a 4096 px pass of a 4000 px photo).
 */
export const PULSE_MIN_UPSCALE = 1.25;

/** True if the mode has passes finer than 1× (where the upscaling method can matter). */
export function multiScaleModeUpscales(mode: MultiScaleMode): boolean {
  return mode !== 'off' && isMultiScaleMode(mode) && MULTI_SCALE_LADDERS[mode].fine.length > 0;
}

export interface UpscaleStep {
  kind: 'pulse' | 'bilinear';
  width: number;
  height: number;
}

/**
 * Steps that make a `targetWidth` × `targetHeight` pass from a `sourceWidth` × `sourceHeight`
 * photo with `method`, each from the previous result; empty when the ordinary resampling
 * (buildScaleWorkingImage) is used: bilinear, a pass no larger than PULSE_MIN_UPSCALE × the
 * photo, or a smaller pass. A PULSE step goes to any size between 1× and 2× of its input:
 * - up to 2×: one PULSE step to the target;
 * - 'pulse-bilinear' beyond 2×: PULSE to exactly 2×, then bilinear to the target;
 * - 'pulse' beyond 2×: PULSE to half the target (recursively), then PULSE 2× to the target
 *   (so 4× is PULSE twice).
 */
export function planUpscaleSteps(
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
  method: MultiScaleUpscale,
): UpscaleStep[] {
  if (method === 'bilinear') return [];
  if (targetWidth <= sourceWidth * PULSE_MIN_UPSCALE && targetHeight <= sourceHeight * PULSE_MIN_UPSCALE) return [];
  if (targetWidth < sourceWidth || targetHeight < sourceHeight) return [];
  const steps = (tw: number, th: number): UpscaleStep[] => {
    if (tw === sourceWidth && th === sourceHeight) return [];
    if (tw <= 2 * sourceWidth && th <= 2 * sourceHeight) return [{ kind: 'pulse', width: tw, height: th }];
    if (method === 'pulse-bilinear') {
      return [
        { kind: 'pulse', width: 2 * sourceWidth, height: 2 * sourceHeight },
        { kind: 'bilinear', width: tw, height: th },
      ];
    }
    const mw = Math.max(sourceWidth, Math.ceil(tw / 2));
    const mh = Math.max(sourceHeight, Math.ceil(th / 2));
    return [...steps(mw, mh), { kind: 'pulse', width: tw, height: th }];
  };
  return steps(targetWidth, targetHeight);
}

/** True if `value` is a multi-scale mode name (including 'off'). */
export function isMultiScaleMode(value: unknown): value is MultiScaleMode {
  return value === 'off' || (MULTI_SCALE_MODES as readonly unknown[]).includes(value);
}

/** Effective working-image tile size seen by each segmentation model. */
export function modelWorkingTileSize(modelKind: ModelKind): number {
  // CP-SAM runs 256 px tiles at 1:1. U-Net rescales by 17/30 before 224 px tiles (~395 working px).
  return modelKind === 'unet' ? Math.round(224 / (17 / 30)) : 256;
}

/** Optimal minimum working minor-axis (px) below which a model under-resolves / merges grains. */
function modelMinReliableBPx(modelKind: ModelKind): number {
  return modelKind === 'unet' ? 24 : 20;
}

/** Fraction of a model's tile window a grain's major axis may span before tiling degrades it. */
const SAFE_TILE_SPAN_FRAC = 0.65;

export interface MultiScalePlanLevel {
  /** Resolution multiplier relative to the base working image (e.g. 0.5, 1, 2, 4). */
  scaleMultiplier: number;
  /** Human-readable pass label (e.g. "1×", "2×", "4×"). */
  label: string;
  /** Working image width (px) at this level. */
  width: number;
  /** Working image height (px) at this level. */
  height: number;
  /** Ratio of working pixels to original-photo pixels (`width / originalWidth`). */
  effectiveScaleFactor: number;
}

export interface MultiScaleLevelResult {
  scaleMultiplier: number;
  effectiveScaleFactor: number;
  width: number;
  height: number;
  masks: Int32Array;
  grains: GrainMorphometrics[];
  /** Optional per-grain normalized Flow-QC error indexed by grain ID (index 0 unused). */
  qcErrors?: Float32Array;
}

export interface MultiScaleFusionOptions {
  modelKind: ModelKind;
  /** Minimum pixel area on the finest grid (default DEFAULT_POSTPROCESS_OPTIONS.minSize). */
  minSize?: number;
  /** Flow threshold used during post-processing (default DEFAULT_POSTPROCESS_OPTIONS.flowThreshold). */
  flowThreshold?: number;
  /** Border margin (px) on the final fused grid (default DEFAULT_POSTPROCESS_OPTIONS.excludeBorderMargin). */
  excludeBorderMargin?: number;
}

export interface MultiScaleLevelStat {
  scaleMultiplier: number;
  width: number;
  height: number;
  detected: number;
  kept: number;
}

export interface MultiScaleFusionResult {
  masks: Int32Array;
  width: number;
  height: number;
  grains: GrainMorphometrics[];
  grainCount: number;
  /** Map from final grain ID to the `scaleMultiplier` of the pass that supplied it. */
  grainSourceScales: Map<number, number>;
  /** Per-level detection and retention counts, coarsest to finest. */
  levelStats: MultiScaleLevelStat[];
}

function formatScaleLabel(mult: number): string {
  // Two decimals at most, trailing zeros dropped: 0.25×, 0.5×, 1×, 2×, 2.56×.
  return `${+(Math.round(mult * 100) / 100).toFixed(2)}×`;
}

/**
 * Plans the coarse-to-fine resolution ladder for a photo.
 *
 * - Always includes the base working image (`1×`) determined by `scaleMode`.
 * - Downscaled modes (`'0.5x-1x'`, `'0.25x-0.5x-1x'`) and the mixed modes (`'0.5x-1x-2x'`, `'0.5x-1x-2x-4x'`) add
 *   exactly the coarser passes they name, each resampled from the full decoded photo, leaving
 *   out any pass whose longest side would be under `MIN_COARSE_PASS_SIDE`.
 * - Upscaled modes (`'1x-2x'`, `'1x-2x-4x'`) add no coarse pass on ordinary photos, but when
 *   the base working image itself is already large (`>= 1536 px`, e.g. `1.0x Full` on a high-res
 *   photo) prepend a `0.5×` (and `0.25×` at `>= 3072 px`) rescue pass so very large cobbles still
 *   fit inside a single model tile.
 * - Finer passes (`2×`, `4×`) are capped at `maxSide` (default 4096 px), skipping any that adds
 *   less than 25% linear resolution over the previous pass.
 */
export function planMultiScaleLevels(
  decodedWidth: number,
  decodedHeight: number,
  originalWidth: number,
  _originalHeight: number,
  scaleMode: ScaleMode,
  mode: MultiScaleMode,
  maxSideOverride?: number,
): MultiScalePlanLevel[] {
  const baseScale = workingScaleFor(decodedWidth, decodedHeight, scaleMode);
  const baseW = Math.max(1, Math.round(decodedWidth * baseScale));
  const baseH = Math.max(1, Math.round(decodedHeight * baseScale));
  const baseMax = Math.max(baseW, baseH);

  const makeLevel = (w: number, h: number): MultiScalePlanLevel => {
    const mult = w / baseW;
    return {
      scaleMultiplier: mult,
      label: formatScaleLabel(mult),
      width: w,
      height: h,
      effectiveScaleFactor: w / originalWidth,
    };
  };

  if (mode === 'off' || !isMultiScaleMode(mode)) {
    return [makeLevel(baseW, baseH)];
  }

  const ladder = MULTI_SCALE_LADDERS[mode];
  const maxSide = Math.min(MAX_MULTI_SCALE_SIDE, Math.max(baseMax, multiScaleSideCap(mode, maxSideOverride)));

  // Coarser passes, coarsest first.
  const coarseMultipliers: number[] = [...ladder.coarse];
  if (ladder.autoCoarse) {
    // Rescue passes when the base working size is already large, so boulders fit comfortably
    // inside a single model tile.
    if (baseMax >= 3072) coarseMultipliers.push(0.25);
    if (baseMax >= 1536) coarseMultipliers.push(0.5);
  }
  coarseMultipliers.sort((a, b) => a - b);

  const levels: MultiScalePlanLevel[] = [];
  for (const m of coarseMultipliers) {
    if (Math.round(baseMax * m) < MIN_COARSE_PASS_SIDE) continue;
    const w = Math.max(1, Math.round(baseW * m));
    const h = Math.max(1, Math.round(baseH * m));
    const prev = levels[levels.length - 1];
    if (prev !== undefined && prev.width === w && prev.height === h) continue;
    levels.push(makeLevel(w, h));
  }

  // Base 1x level
  levels.push(makeLevel(baseW, baseH));

  // Finer levels up to maxSide
  for (const m of ladder.fine) {
    let w = Math.max(1, Math.round(baseW * m));
    let h = Math.max(1, Math.round(baseH * m));
    const maxDim = Math.max(w, h);
    if (maxDim > maxSide) {
      const clamp = maxSide / maxDim;
      w = Math.max(1, Math.round(w * clamp));
      h = Math.max(1, Math.round(h * clamp));
    }
    const prev = levels[levels.length - 1]!;
    // Skip redundant levels that add less than 25% linear resolution.
    if (w >= Math.round(prev.width * 1.25) || h >= Math.round(prev.height * 1.25)) {
      levels.push(makeLevel(w, h));
    }
  }

  return levels;
}

/**
 * Border-exclusion margin (px) for one pyramid level. The configured margin is given in pixels
 * of the base (`1×`) working image, so it is scaled by the level's resolution relative to that
 * base, not relative to the coarsest level (which is a `0.5×`/`0.25×` pass on large photos).
 */
export function levelBorderMarginPx(
  baseMarginPx: number,
  level: Pick<MultiScalePlanLevel, 'scaleMultiplier'>,
): number {
  if (!Number.isFinite(baseMarginPx) || baseMarginPx <= 0) return 0;
  const m = Number.isFinite(level.scaleMultiplier) && level.scaleMultiplier > 0 ? level.scaleMultiplier : 1;
  return Math.max(0, Math.round(baseMarginPx * m));
}

/**
 * Resamples the decoded source image directly to a pyramid level's dimensions.
 * Using the source buffer directly means high-resolution photos (e.g. 4000×3000 in Auto mode)
 * get real optical pixels at 2× and 4× instead of interpolating a downsampled 1024 px buffer.
 */
export function buildScaleWorkingImage(
  sourceRgba: Uint8ClampedArray,
  sourceWidth: number,
  sourceHeight: number,
  originalWidth: number,
  originalHeight: number,
  level: MultiScalePlanLevel,
): WorkingImageResult {
  let data: Uint8ClampedArray;
  if (level.width === sourceWidth && level.height === sourceHeight) {
    data = new Uint8ClampedArray(sourceRgba.subarray(0, sourceWidth * sourceHeight * 4));
  } else if (level.width < sourceWidth && level.height < sourceHeight) {
    data = resizeRgbaArea(sourceRgba, sourceWidth, sourceHeight, level.width, level.height);
  } else {
    data = resizeRgbaBilinear(sourceRgba, sourceWidth, sourceHeight, level.width, level.height);
  }
  return {
    data,
    width: level.width,
    height: level.height,
    originalWidth,
    originalHeight,
    effectiveScaleFactor: level.effectiveScaleFactor,
    scaleModeApplied: scaleModeLabel(level.effectiveScaleFactor),
  };
}

/**
 * Builds a `RegionNeedTest` for the next finer scale that skips tiles lying strictly inside
 * already-protected large coarse cobbles (grains whose major axis projected to the next scale
 * exceeds `SAFE_TILE_SPAN_FRAC * tileSize`, so the finer scale will never replace or split them).
 *
 * A safety margin around every cobble boundary ensures tiles touching grain edges or
 * interstitial gaps always run.
 */
export function buildProtectedCobbleTileTest(
  coarseMasks: Int32Array,
  coarseW: number,
  coarseH: number,
  coarseGrains: ReadonlyArray<{ id: number; aAxisPx: number }>,
  nextW: number,
  nextH: number,
  modelKind: ModelKind,
  baseNeedRegion?: RegionNeedTest | null,
): RegionNeedTest | null {
  const tileSize = modelWorkingTileSize(modelKind);
  const scaleRatio = nextW / coarseW;
  const protectedIds = new Set<number>();
  for (const g of coarseGrains) {
    if (g.aAxisPx * scaleRatio > SAFE_TILE_SPAN_FRAC * tileSize) {
      protectedIds.add(g.id);
    }
  }
  if (protectedIds.size === 0) {
    return baseNeedRegion ?? null;
  }

  // Mark pixels belonging to protected cobbles.
  const nCoarse = coarseW * coarseH;
  const prot = new Uint8Array(nCoarse);
  for (let i = 0; i < nCoarse; i++) {
    const id = coarseMasks[i]!;
    if (id > 0 && protectedIds.has(id)) {
      prot[i] = 1;
    }
  }

  // Erode protected interior by at least 16 fine-scale pixels (mapped to coarse pixels, min 3)
  // using separable 1D box erosion so cobble boundaries and neighbouring gaps are never skipped.
  const margin = Math.max(3, Math.ceil(16 / Math.max(1, scaleRatio)));
  const horiz = new Uint8Array(nCoarse);
  for (let y = 0; y < coarseH; y++) {
    const row = y * coarseW;
    let run = 0;
    for (let x = 0; x < coarseW; x++) {
      run = prot[row + x] === 1 ? run + 1 : 0;
      if (run > 2 * margin) {
        horiz[row + x - margin] = 1;
      }
    }
  }
  const eroded = new Uint8Array(nCoarse);
  for (let x = 0; x < coarseW; x++) {
    let run = 0;
    for (let y = 0; y < coarseH; y++) {
      run = horiz[y * coarseW + x] === 1 ? run + 1 : 0;
      if (run > 2 * margin) {
        eroded[(y - margin) * coarseW + x] = 1;
      }
    }
  }

  // Build 2D prefix sum of unprotected pixels (1 - eroded) for O(1) tile queries.
  const stride = coarseW + 1;
  const integral = new Int32Array(stride * (coarseH + 1));
  for (let y = 0; y < coarseH; y++) {
    let rowSum = 0;
    const srcRow = y * coarseW;
    const prevIntRow = y * stride;
    const currIntRow = (y + 1) * stride;
    for (let x = 0; x < coarseW; x++) {
      rowSum += eroded[srcRow + x] === 1 ? 0 : 1;
      integral[currIntRow + x + 1] = integral[prevIntRow + x + 1]! + rowSum;
    }
  }

  const sx = coarseW / nextW;
  const sy = coarseH / nextH;

  return (x0: number, y0: number, x1: number, y1: number): boolean => {
    if (baseNeedRegion && !baseNeedRegion(x0, y0, x1, y1)) {
      return false;
    }
    const cx0 = Math.max(0, Math.floor(x0 * sx) - 1);
    const cy0 = Math.max(0, Math.floor(y0 * sy) - 1);
    const cx1 = Math.min(coarseW, Math.ceil(x1 * sx) + 1);
    const cy1 = Math.min(coarseH, Math.ceil(y1 * sy) + 1);
    if (cx1 <= cx0 || cy1 <= cy0) return false;
    const unprotectedCount =
      integral[cy1 * stride + cx1]! -
      integral[cy0 * stride + cx1]! -
      integral[cy1 * stride + cx0]! +
      integral[cy0 * stride + cx0]!;
    return unprotectedCount > 0;
  };
}

/**
 * Projects a coarse label mask onto a finer grid `(dstW, dstH)` using pixel-centre-aligned
 * bilinear indicator smoothing (threshold 0.5) inside each grain's bounding box.
 *
 * Compared to nearest-neighbor upsampling, bilinear indicator projection avoids staircased
 * block edges (keeping Crofton perimeters accurate) while preserving grain area and centroids.
 */
export function projectLabelMaskToGrid(
  srcMasks: Int32Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  bboxes: ReadonlyMap<number, readonly [number, number, number, number]>,
): { masks: Int32Array; areas: Map<number, number> } {
  const dstLen = dstW * dstH;
  const out = new Int32Array(dstLen);
  const areas = new Map<number, number>();

  if (srcW === dstW && srcH === dstH) {
    out.set(srcMasks);
    for (let i = 0; i < dstLen; i++) {
      const id = out[i]!;
      if (id > 0) areas.set(id, (areas.get(id) ?? 0) + 1);
    }
    return { masks: out, areas };
  }

  const sx = srcW / dstW;
  const sy = srcH / dstH;

  // Fast bilinear indicator projection per grain bbox. For pixels near a boundary between
  // two touching grains, track the winning interpolated weight so the stronger grain claims
  // the pixel deterministically (no arbitrary overwrite order).
  const bestWeight = new Float32Array(dstLen);

  for (const [id, bbox] of bboxes.entries()) {
    const dx0 = Math.max(0, Math.floor(bbox[0] / sx) - 1);
    const dy0 = Math.max(0, Math.floor(bbox[1] / sy) - 1);
    const dx1 = Math.min(dstW - 1, Math.ceil((bbox[2] + 1) / sx) + 1);
    const dy1 = Math.min(dstH - 1, Math.ceil((bbox[3] + 1) / sy) + 1);

    for (let dy = dy0; dy <= dy1; dy++) {
      const srcY = Math.min(srcH - 1, Math.max(0, (dy + 0.5) * sy - 0.5));
      const y0 = Math.floor(srcY);
      const y1 = Math.min(srcH - 1, y0 + 1);
      const fy = srcY - y0;
      const row0 = y0 * srcW;
      const row1 = y1 * srcW;
      const dstRow = dy * dstW;

      for (let dx = dx0; dx <= dx1; dx++) {
        const srcX = Math.min(srcW - 1, Math.max(0, (dx + 0.5) * sx - 0.5));
        const x0 = Math.floor(srcX);
        const x1 = Math.min(srcW - 1, x0 + 1);
        const fx = srcX - x0;

        const m00 = srcMasks[row0 + x0] === id ? 1 : 0;
        const m10 = srcMasks[row0 + x1] === id ? 1 : 0;
        const m01 = srcMasks[row1 + x0] === id ? 1 : 0;
        const m11 = srcMasks[row1 + x1] === id ? 1 : 0;
        if ((m00 | m10 | m01 | m11) === 0) continue;

        const w =
          m00 * (1 - fx) * (1 - fy) +
          m10 * fx * (1 - fy) +
          m01 * (1 - fx) * fy +
          m11 * fx * fy;

        const p = dstRow + dx;
        if (w >= 0.5 && w > bestWeight[p]!) {
          bestWeight[p] = w;
          out[p] = id;
        }
      }
    }
  }

  for (let i = 0; i < dstLen; i++) {
    const id = out[i]!;
    if (id > 0) {
      areas.set(id, (areas.get(id) ?? 0) + 1);
    }
  }

  return { masks: out, areas };
}

interface TrackedGrain {
  id: number;
  nativeScaleFactor: number;
  nativeLevelIndex: number;
  scaleMultiplier: number;
  nativeAAxisPx: number;
  nativeBAxisPx: number;
  nativeQcErr: number;
  bbox: [number, number, number, number];
}

/**
 * Scale-affinity + Flow-QC quality score for a grain detected at its native resolution.
 * Peaks when the grain sits comfortably inside the model's reliable diameter window
 * `[bOpt, 0.55 * tileSize]` and has low Flow-QC error.
 */
function grainScaleScore(
  nativeA: number,
  nativeB: number,
  qcErr: number,
  levelIndex: number,
  tileSize: number,
  bOpt: number,
  flowThreshold: number,
): number {
  const smallPen = Math.min(1, Math.max(0, nativeB) / bOpt);
  const hiStart = 0.55 * tileSize;
  const hiEnd = 0.90 * tileSize;
  const largePen =
    nativeA <= hiStart
      ? 1.0
      : nativeA >= hiEnd
        ? 0.1
        : 1.0 - 0.9 * ((nativeA - hiStart) / (hiEnd - hiStart));
  const qcPen =
    1.0 - 0.45 * Math.min(1, Math.max(0, qcErr) / Math.max(0.05, flowThreshold));
  // Mild preference for sharper boundaries when both scales are cleanly in-band.
  const resBonus = smallPen >= 0.95 && largePen >= 0.95 ? 0.03 * levelIndex : 0;
  return smallPen * largePen * qcPen + resBonus;
}

function qcErrOf(qcErrors: Float32Array | undefined, grainId: number, fallback: number): number {
  if (qcErrors !== undefined && grainId >= 0 && grainId < qcErrors.length) {
    const v = qcErrors[grainId]!;
    if (Number.isFinite(v)) return v;
  }
  return fallback;
}

/**
 * Fuses instance masks from multiple resolution passes (sorted coarsest → finest) onto the
 * finest level's grid.
 */
export function fuseMultiScaleMasks(
  levels: readonly MultiScaleLevelResult[],
  options: MultiScaleFusionOptions,
): MultiScaleFusionResult {
  if (levels.length === 0) {
    return {
      masks: new Int32Array(0),
      width: 0,
      height: 0,
      grains: [],
      grainCount: 0,
      grainSourceScales: new Map(),
      levelStats: [],
    };
  }

  const sorted = [...levels].sort((a, b) => a.effectiveScaleFactor - b.effectiveScaleFactor);
  const tileSize = modelWorkingTileSize(options.modelKind);
  const bOpt = modelMinReliableBPx(options.modelKind);
  const minSize = options.minSize ?? DEFAULT_POSTPROCESS_OPTIONS.minSize;
  const flowThreshold = options.flowThreshold ?? DEFAULT_POSTPROCESS_OPTIONS.flowThreshold;
  const borderMargin = options.excludeBorderMargin ?? DEFAULT_POSTPROCESS_OPTIONS.excludeBorderMargin;
  const defaultQcErr = 0.4 * flowThreshold;

  // Single level pass-through
  if (sorted.length === 1) {
    const only = sorted[0]!;
    const masks = new Int32Array(only.masks);
    const grains = computeGrainMorphometrics(masks, only.width, only.height, borderMargin);
    const grainSourceScales = new Map<number, number>();
    for (const g of grains) grainSourceScales.set(g.id, only.scaleMultiplier);
    return {
      masks,
      width: only.width,
      height: only.height,
      grains,
      grainCount: grains.length,
      grainSourceScales,
      levelStats: [
        {
          scaleMultiplier: only.scaleMultiplier,
          width: only.width,
          height: only.height,
          detected: only.grains.length,
          kept: grains.length,
        },
      ],
    };
  }

  // Initialize accumulator with the coarsest level.
  const first = sorted[0]!;
  let accW = first.width;
  let accH = first.height;
  let accMasks = new Int32Array(first.masks);
  let accTracked = new Map<number, TrackedGrain>();
  for (const g of first.grains) {
    accTracked.set(g.id, {
      id: g.id,
      nativeScaleFactor: first.effectiveScaleFactor,
      nativeLevelIndex: 0,
      scaleMultiplier: first.scaleMultiplier,
      nativeAAxisPx: g.aAxisPx,
      nativeBAxisPx: g.bAxisPx,
      nativeQcErr: qcErrOf(first.qcErrors, g.id, defaultQcErr),
      bbox: [g.bbox[0], g.bbox[1], g.bbox[2], g.bbox[3]],
    });
  }

  // Fuse each finer level sequentially onto its own grid.
  for (let levelIndex = 1; levelIndex < sorted.length; levelIndex++) {
    const fine = sorted[levelIndex]!;
    const nextW = fine.width;
    const nextH = fine.height;
    const nPix = nextW * nextH;

    // 1. Project current accumulated coarse masks onto the finer grid.
    const coarseBboxes = new Map<number, readonly [number, number, number, number]>();
    for (const [id, tg] of accTracked.entries()) {
      coarseBboxes.set(id, tg.bbox);
    }
    const { masks: projMasks, areas: coarseAreas } = projectLabelMaskToGrid(
      accMasks,
      accW,
      accH,
      nextW,
      nextH,
      coarseBboxes,
    );

    const fineById = new Map<number, GrainMorphometrics>();
    for (const fg of fine.grains) fineById.set(fg.id, fg);

    // 2. Build pixel overlap maps in a single linear pass.
    const fineAreas = new Map<number, number>();
    const coarseToFine = new Map<number, Map<number, number>>();
    const fineToCoarse = new Map<number, Map<number, number>>();

    for (let i = 0; i < nPix; i++) {
      const fId = fine.masks[i]!;
      const cId = projMasks[i]!;
      if (fId > 0) {
        fineAreas.set(fId, (fineAreas.get(fId) ?? 0) + 1);
        if (cId > 0) {
          let cf = coarseToFine.get(cId);
          if (cf === undefined) {
            cf = new Map<number, number>();
            coarseToFine.set(cId, cf);
          }
          cf.set(fId, (cf.get(fId) ?? 0) + 1);

          let fc = fineToCoarse.get(fId);
          if (fc === undefined) {
            fc = new Map<number, number>();
            fineToCoarse.set(fId, fc);
          }
          fc.set(cId, (fc.get(cId) ?? 0) + 1);
        }
      }
    }

    const replacedCoarse = new Set<number>();
    const acceptedFine = new Set<number>();
    const rejectedFine = new Set<number>();

    // 3. Evaluate each coarse grain against its overlapping fine candidates.
    for (const [cId, cGrain] of accTracked.entries()) {
      const cArea = coarseAreas.get(cId) ?? 0;
      if (cArea <= 0) {
        replacedCoarse.add(cId);
        continue;
      }

      const overlaps = coarseToFine.get(cId);
      if (overlaps === undefined || overlaps.size === 0) {
        // Coarse grain was missed at the finer scale -> keep coarse grain intact.
        continue;
      }

      const scaleRatio = fine.effectiveScaleFactor / cGrain.nativeScaleFactor;
      const projMajorAtFine = cGrain.nativeAAxisPx * scaleRatio;
      const cScore = grainScaleScore(
        cGrain.nativeAAxisPx,
        cGrain.nativeBAxisPx,
        cGrain.nativeQcErr,
        cGrain.nativeLevelIndex,
        tileSize,
        bOpt,
        flowThreshold,
      );

      // Find best single-grain match by IoU.
      let bestFId = -1;
      let bestIoU = 0;
      let bestOv = 0;
      for (const [fId, ov] of overlaps.entries()) {
        if (acceptedFine.has(fId) || rejectedFine.has(fId)) continue;
        const fArea = fineAreas.get(fId) ?? 0;
        const union = cArea + fArea - ov;
        const iou = union > 0 ? ov / union : 0;
        if (iou > bestIoU) {
          bestIoU = iou;
          bestFId = fId;
          bestOv = ov;
        }
      }

      if (bestFId > 0 && bestIoU >= 0.50) {
        const fg = fineById.get(bestFId);
        const fArea = fineAreas.get(bestFId) ?? 0;
        // Make sure bestFId isn't merging another major coarse grain.
        let spansOtherCoarse = false;
        const fcMap = fineToCoarse.get(bestFId);
        if (fcMap !== undefined) {
          for (const [otherC, otherOv] of fcMap.entries()) {
            if (otherC === cId) continue;
            const otherArea = coarseAreas.get(otherC) ?? 0;
            if (otherArea > 0 && otherOv / otherArea >= 0.40 && otherOv / fArea >= 0.25) {
              spansOtherCoarse = true;
              break;
            }
          }
        }

        if (fg !== undefined && !spansOtherCoarse && bestOv / fArea >= 0.55) {
          const fQc = qcErrOf(fine.qcErrors, bestFId, defaultQcErr);
          const fScore = grainScaleScore(
            fg.aAxisPx,
            fg.bAxisPx,
            fQc,
            levelIndex,
            tileSize,
            bOpt,
            flowThreshold,
          );
          if (fg.aAxisPx <= SAFE_TILE_SPAN_FRAC * tileSize && fScore >= cScore - 0.05) {
            replacedCoarse.add(cId);
            acceptedFine.add(bestFId);
          } else {
            // Keep coarse grain (e.g. cobble too large for a fine tile) and suppress fine duplicate.
            rejectedFine.add(bestFId);
          }
          continue;
        }
      }

      // Check 1-to-many split: fine grains predominantly inside this coarse grain.
      const containedChildren: Array<{ fId: number; ov: number; fg: GrainMorphometrics; qc: number }> = [];
      let coveredByChildren = 0;
      for (const [fId, ov] of overlaps.entries()) {
        if (rejectedFine.has(fId)) continue;
        const fArea = fineAreas.get(fId) ?? 0;
        const fg = fineById.get(fId);
        if (fg === undefined || fArea <= 0) continue;
        if (ov / fArea >= 0.50) {
          containedChildren.push({
            fId,
            ov,
            fg,
            qc: qcErrOf(fine.qcErrors, fId, defaultQcErr),
          });
          coveredByChildren += ov;
        }
      }

      if (containedChildren.length >= 2) {
        const coveredFrac = coveredByChildren / cArea;
        let qcWeightedSum = 0;
        for (const ch of containedChildren) qcWeightedSum += ch.qc * ch.ov;
        const meanChildQc = coveredByChildren > 0 ? qcWeightedSum / coveredByChildren : defaultQcErr;

        // Only allow the finer scale to split a coarse grain if:
        //  1) The WHOLE coarse grain fits comfortably inside a single fine tile (prevents
        //     4x from ever over-splitting a cobble that doesn't fit in a 256 px tile),
        //  2) The fine children cover most of the coarse grain's footprint (>= 55%), AND
        //  3) The coarse grain was under-resolved at its own scale OR had noticeably worse flow QC.
        const fitsInFineTile = projMajorAtFine <= SAFE_TILE_SPAN_FRAC * tileSize;
        const coarseUnderResolved = cGrain.nativeBAxisPx < 1.5 * bOpt;
        const coarsePoorFlow = cGrain.nativeQcErr > meanChildQc + 0.08;

        if (fitsInFineTile && coveredFrac >= 0.55 && (coarseUnderResolved || coarsePoorFlow)) {
          replacedCoarse.add(cId);
          for (const ch of containedChildren) {
            acceptedFine.add(ch.fId);
          }
        } else {
          // Protect the coarse cobble and suppress the internal fragments/speckles.
          for (const ch of containedChildren) {
            rejectedFine.add(ch.fId);
          }
        }
        continue;
      }

      // Single small fragment contained inside a larger coarse grain (IoU < 0.50): suppress speckle.
      if (containedChildren.length === 1) {
        rejectedFine.add(containedChildren[0]!.fId);
      }
    }

    // 4. Evaluate remaining fine grains (interstitial fine pebbles & potential many-to-1 merges).
    for (const fg of fine.grains) {
      const fId = fg.id;
      if (acceptedFine.has(fId) || rejectedFine.has(fId)) continue;

      const fArea = fineAreas.get(fId) ?? 0;
      if (fArea <= 0) continue;

      const fcMap = fineToCoarse.get(fId);
      if (fcMap === undefined || fcMap.size === 0) {
        // Purely in background -> new fine grain!
        acceptedFine.add(fId);
        continue;
      }

      let overlapWithKept = 0;
      const spannedKept: TrackedGrain[] = [];
      for (const [cId, ov] of fcMap.entries()) {
        if (replacedCoarse.has(cId)) continue;
        overlapWithKept += ov;
        const cArea = coarseAreas.get(cId) ?? 0;
        const cg = accTracked.get(cId);
        if (cg !== undefined && cArea > 0 && ov / cArea >= 0.40) {
          spannedKept.push(cg);
        }
      }

      // Many-to-1 merge check: one fine grain spanning >= 2 kept coarse grains.
      if (spannedKept.length >= 2) {
        const allTiny = spannedKept.every((cg) => cg.nativeBAxisPx < bOpt);
        const meanCoarseQc =
          spannedKept.reduce((s, cg) => s + cg.nativeQcErr, 0) / spannedKept.length;
        const fQc = qcErrOf(fine.qcErrors, fId, defaultQcErr);
        if (allTiny && fg.aAxisPx <= SAFE_TILE_SPAN_FRAC * tileSize && fQc + 0.05 < meanCoarseQc) {
          for (const cg of spannedKept) replacedCoarse.add(cg.id);
          acceptedFine.add(fId);
        } else {
          rejectedFine.add(fId);
        }
        continue;
      }

      // If mostly outside kept coarse grains (< 35% overlap), accept it (its overlapping edge
      // pixels will be trimmed below so kept coarse grains are untouched).
      if (overlapWithKept / fArea < 0.35) {
        acceptedFine.add(fId);
      } else {
        rejectedFine.add(fId);
      }
    }

    // 5. Assemble the fused label mask on the finer grid with compact sequential IDs.
    const nextMasks = new Int32Array(nPix);
    const nextTracked = new Map<number, TrackedGrain>();
    const coarseIdMap = new Map<number, number>();
    const fineIdMap = new Map<number, number>();
    let nextId = 0;

    // Reserve IDs for kept coarse grains and write them first.
    for (const [cId, cg] of accTracked.entries()) {
      if (replacedCoarse.has(cId)) continue;
      if ((coarseAreas.get(cId) ?? 0) <= 0) continue;
      nextId++;
      coarseIdMap.set(cId, nextId);
      nextTracked.set(nextId, {
        ...cg,
        id: nextId,
        bbox: [nextW, nextH, -1, -1],
      });
    }

    for (let y = 0; y < nextH; y++) {
      const row = y * nextW;
      for (let x = 0; x < nextW; x++) {
        const cId = projMasks[row + x]!;
        if (cId <= 0) continue;
        const mapped = coarseIdMap.get(cId);
        if (mapped === undefined) continue;
        nextMasks[row + x] = mapped;
        const tg = nextTracked.get(mapped)!;
        if (x < tg.bbox[0]) tg.bbox[0] = x;
        if (y < tg.bbox[1]) tg.bbox[1] = y;
        if (x > tg.bbox[2]) tg.bbox[2] = x;
        if (y > tg.bbox[3]) tg.bbox[3] = y;
      }
    }

    // Reserve IDs for accepted fine grains and write only into unassigned pixels.
    for (const fId of acceptedFine) {
      const fg = fineById.get(fId);
      if (fg === undefined) continue;
      nextId++;
      fineIdMap.set(fId, nextId);
      nextTracked.set(nextId, {
        id: nextId,
        nativeScaleFactor: fine.effectiveScaleFactor,
        nativeLevelIndex: levelIndex,
        scaleMultiplier: fine.scaleMultiplier,
        nativeAAxisPx: fg.aAxisPx,
        nativeBAxisPx: fg.bAxisPx,
        nativeQcErr: qcErrOf(fine.qcErrors, fId, defaultQcErr),
        bbox: [nextW, nextH, -1, -1],
      });
    }

    const writtenCount = new Int32Array(nextId + 1);
    for (let y = 0; y < nextH; y++) {
      const row = y * nextW;
      for (let x = 0; x < nextW; x++) {
        const p = row + x;
        const existing = nextMasks[p]!;
        if (existing > 0) {
          writtenCount[existing]!++;
          continue;
        }
        const fId = fine.masks[p]!;
        if (fId <= 0) continue;
        const mapped = fineIdMap.get(fId);
        if (mapped === undefined) continue;
        nextMasks[p] = mapped;
        writtenCount[mapped]!++;
        const tg = nextTracked.get(mapped)!;
        if (x < tg.bbox[0]) tg.bbox[0] = x;
        if (y < tg.bbox[1]) tg.bbox[1] = y;
        if (x > tg.bbox[2]) tg.bbox[2] = x;
        if (y > tg.bbox[3]) tg.bbox[3] = y;
      }
    }

    // Drop any trimmed fine grain sliver smaller than minSize.
    const dropIds = new Set<number>();
    for (const [id, tg] of nextTracked.entries()) {
      if (writtenCount[id]! === 0 || (tg.nativeLevelIndex === levelIndex && writtenCount[id]! < minSize)) {
        dropIds.add(id);
      }
    }
    if (dropIds.size > 0) {
      for (let i = 0; i < nPix; i++) {
        if (dropIds.has(nextMasks[i]!)) nextMasks[i] = 0;
      }
      for (const id of dropIds) nextTracked.delete(id);
    }

    accW = nextW;
    accH = nextH;
    accMasks = nextMasks;
    accTracked = nextTracked;
  }

  // Compact final grain IDs sequentially 1..K and compute exact morphometrics on the final mask.
  const finalMasks = new Int32Array(accW * accH);
  const remap = new Map<number, number>();
  const grainSourceScales = new Map<number, number>();
  const keptPerLevel = new Int32Array(sorted.length);
  let finalNextId = 0;

  for (const [oldId, tg] of accTracked.entries()) {
    finalNextId++;
    remap.set(oldId, finalNextId);
    grainSourceScales.set(finalNextId, tg.scaleMultiplier);
    keptPerLevel[tg.nativeLevelIndex]!++;
  }

  for (let i = 0; i < accMasks.length; i++) {
    const oldId = accMasks[i]!;
    if (oldId > 0) {
      finalMasks[i] = remap.get(oldId) ?? 0;
    }
  }

  const grains = computeGrainMorphometrics(finalMasks, accW, accH, borderMargin);
  const levelStats: MultiScaleLevelStat[] = sorted.map((lvl, idx) => ({
    scaleMultiplier: lvl.scaleMultiplier,
    width: lvl.width,
    height: lvl.height,
    detected: lvl.grains.length,
    kept: keptPerLevel[idx]!,
  }));

  return {
    masks: finalMasks,
    width: accW,
    height: accH,
    grains,
    grainCount: grains.length,
    grainSourceScales,
    levelStats,
  };
}
