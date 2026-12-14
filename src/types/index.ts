/**
 * Shared TypeScript interface contracts for ImageGrains 2.0 Web.
 * Consumed across M1–M5 modules, Web Workers, and tests.
 */

export type ModelId =
  | 'ig2_unet_fp32'
  | 'ig2_cpsam_fp16'
  | 'ig2_cpsam_int8_wo_fp32scale'
  | 'ig2_cpsam_fp4_e2m1_lut';

/**
 * Which Cellpose-SAM weight file to use. All three gave the same accuracy on the 40-image
 * held-out benchmark (PQ 0.652–0.653, median D50 error 2.8–2.9%).
 * 'auto': FP16 on a WebGPU GPU with shader-f16, otherwise INT8 (faster on CPU, half the memory).
 */
export type CpsamWeights = 'auto' | 'fp16' | 'int8' | 'fp4';

export type ModelKind = 'unet' | 'cpsam';

export type ScaleMode = 'auto' | '1.0x' | '0.5x' | '0.25x';

/**
 * Optional multi-scale pyramid analysis: runs the model across multiple resolutions
 * (coarse-to-fine, up to a side-length cap) and fuses the masks so large cobbles stay
 * intact while fine grains gain resolution.
 *
 * - Upscaled: `'1x-2x'`, `'1x-2x-4x'` (fine gravel; coarser rescue passes are added
 *   automatically when the base working image is already large).
 * - Downscaled: `'0.5x-1x'`, `'0.25x-0.5x-1x'` (high-resolution photos of cobbles/boulders).
 * - Mixed: `'0.5x-1x-2x'` (poorly sorted beds: one pass below and one above the base) and
 *   `'0.5x-1x-2x-4x'` (very widely graded beds: boulders down to fine gravel).
 */
export type MultiScaleMode = 'off' | '1x-2x' | '1x-2x-4x' | '0.5x-1x' | '0.25x-0.5x-1x' | '0.5x-1x-2x' | '0.5x-1x-2x-4x';

/**
 * How multi-scale passes larger than the photo's own pixels are made: 'bilinear' interpolation
 * (default, the only upscaling benchmarked), 'pulse' (PULSE 2× AI upscaling, run again for
 * passes beyond 2×) or 'pulse-bilinear' (PULSE 2× once, then bilinear for the rest).
 */
export type MultiScaleUpscale = 'bilinear' | 'pulse' | 'pulse-bilinear';

export type ExecutionProvider = 'webgpu' | 'wasm';

export interface DownloadProgress {
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  speedMBps: number;
}

export interface CachedModelInfo {
  modelId: ModelId;
  fileName: string;
  sizeBytes: number;
  cachedAt: number;
  sha256?: string;
}

export interface StorageQuotaInfo {
  usageBytes: number;
  quotaBytes: number;
  availableBytes: number;
}

export interface ModelDownloadOptions {
  onProgress?: (progress: DownloadProgress) => void;
  signal?: AbortSignal;
  baseUrl?: string;
  forceRefresh?: boolean;
  /**
   * Throw if the model cannot be stored for offline use (explicit "Download" in the model
   * manager). Default false: during analysis a failed cache write is only a warning.
   */
  requireCache?: boolean;
}

export interface WorkingImageResult {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  effectiveScaleFactor: number;
  scaleModeApplied: Exclude<ScaleMode, 'auto'>;
}

export interface ModelRecommendation {
  model: ModelKind;
  confidence: number;
  rationale: string;
  metrics: {
    sobelEntropy: number;
    multiScaleContrastVar: number;
    shadowGlareRange: number;
    hasWebGPU: boolean;
    hasShaderF16?: boolean;
    deviceMemoryGB: number | null;
    elapsedMs: number;
  };
}

export interface InferenceProgress {
  completedTiles: number;
  totalTiles: number;
  percent: number;
}

export interface InferenceOutput {
  flowY: Float32Array;
  flowX: Float32Array;
  cellprob: Float32Array;
  width: number;
  height: number;
  /** Present when tiles were skipped (ROI): which areas the network actually saw. */
  tiling?: TileSkipRecord;
}

/** Record of an analysis that skipped tiles outside the ROI (working-image px). */
export interface TileSkipRecord {
  tilesRun: number;
  tilesTotal: number;
  /** Margin around the valid area that was always analysed. */
  marginPx: number;
  /** Analysed tile rectangles [x0, y0, x1, y1], end-exclusive. */
  analysedRects: Array<[number, number, number, number]>;
}

/** Region test in working-image px (end-exclusive): true = run inference there. */
export type RegionNeedTest = (x0: number, y0: number, x1: number, y1: number) => boolean;

export interface PostProcessOptions {
  niter?: number;
  cellprobThreshold?: number;
  flowThreshold?: number;
  minSize?: number;
  minSeedDensity?: number;
  excludeBorderMargin?: number;
  maxGrainAreaFraction?: number;
}

export type SizeMetric = 'bAxis' | 'dEq' | 'minFeret';

export interface GrainMorphometrics {
  id: number;
  areaPx: number;
  centroidX: number;
  centroidY: number;
  aAxisPx: number;
  bAxisPx: number;
  dEqPx: number;
  orientationRad: number;
  touchesBorder: boolean;
  /** Bounding box as `[minX, minY, maxX, maxY]` inclusive. */
  bbox: [number, number, number, number];
  areaMm2?: number;
  aAxisMm?: number;
  bAxisMm?: number;
  dEqMm?: number;
  minFeretPx?: number;
  minFeretMm?: number;
  maxFeretPx?: number;
  maxFeretMm?: number;
}

export interface PostProcessResult {
  masks: Int32Array;
  width: number;
  height: number;
  grains: GrainMorphometrics[];
  grainCount: number;
  /** Per-grain normalized Flow-QC error indexed by grain ID (index 0 unused); lower is cleaner. */
  grainQcErrors?: Float32Array;
}

export interface WorkerRequest {
  type: 'postprocess';
  requestId: string;
  flowY: Float32Array;
  flowX: Float32Array;
  cellprob: Float32Array;
  width: number;
  height: number;
  options?: PostProcessOptions;
}

export type WorkerResponse =
  | {
      type: 'result';
      requestId: string;
      result: PostProcessResult;
      /** Build of the worker code (see modules/buildId.ts). */
      build?: string;
    }
  | {
      type: 'progress';
      requestId: string;
      stage: string;
      percent: number;
    }
  | {
      type: 'error';
      requestId: string;
      message: string;
      build?: string;
    };

export interface Point2D {
  x: number;
  y: number;
}

export interface CalibrationResult {
  mmPerPx: number;
  pointA: Point2D;
  pointB: Point2D;
  physicalLengthMm: number;
  pixelDistance: number;
  /**
   * Where the scale came from: measured on the photo (default when absent), perspective
   * rectification, GeoTIFF georeferencing, copied from another photo, or a known scale typed in
   * (mm/px or px/mm; `pointA`/`pointB` are then a synthetic span, not points on the photo).
   */
  source?: 'manual' | 'rectification' | 'geotiff' | 'copied' | 'entered';
  /** Label of the photo a copied scale came from. */
  copiedFrom?: string;
}

export interface PsdPercentiles {
  D5: number;
  D10: number;
  D16: number;
  D25: number;
  D50: number;
  D75: number;
  D84: number;
  D90: number;
  D95: number;
}

export interface FolkWardStats {
  meanPhi: number;
  sortingPhi: number;
  skewnessPhi: number;
  kurtosisPhi: number;
  meanMm: number;
  sortingLabel: string;
  skewnessLabel: string;
  kurtosisLabel: string;
}

export interface WentworthProportions {
  sandPct: number;
  gravelPct: number;
  cobblePct: number;
  boulderPct: number;
}

export interface SedimentStatsReport {
  totalGrains: number;
  includedGrains: number;
  excludedBorderGrains: number;
  /** Grains excluded by minBaxisPx or minSizeMm cutoffs. */
  excludedCutoffGrains?: number;
  unit: 'px' | 'mm';
  areaWeightedB: PsdPercentiles;
  numberWeightedB: PsdPercentiles;
  areaWeightedDEq: PsdPercentiles;
  numberWeightedDEq: PsdPercentiles;
  areaWeightedMinFeret?: PsdPercentiles;
  numberWeightedMinFeret?: PsdPercentiles;
  folkWard: FolkWardStats | null;
  wentworth: WentworthProportions | null;
  /** Mean diameters (incl. Sauter), geometric and moment statistics, percentile ratios. */
  extra?: import('../modules/grainStatsExtra.js').ExtraGrainStats;
  /** Human-readable caveats (small n, uncalibrated, mixed calibration). */
  warnings?: string[];
  /**
   * How the analysed area splits between counted grains, grains below the cutoff, other grains
   * and area with no grain (AnalysisSession.getStats; see bedCover.ts).
   */
  bedCover?: import('../modules/bedCover.js').BedCover;
}

export interface AnalysisConfig {
  model?: ModelKind | 'auto';
  /**
   * The photo's real pixel size when the image passed in was decoded smaller (very large
   * photos, see MAX_DECODE_PIXELS). Results are then reported in the photo's own pixels.
   */
  originalSize?: { width: number; height: number };
  /** Cellpose-SAM weight file (default 'auto'). Ignored for U-Net. */
  cpsamWeights?: CpsamWeights;
  /**
   * ROI / exclusions (original-image coordinates) used to skip inference tiles that lie
   * entirely outside the valid bed area plus a safety margin (Cellpose pipeline only).
   */
  inferenceRoi?: import('../modules/roiAndRectify.js').RoiExclusionConfig;
  /** Skip tiles outside the photo's ROI during batch analysis (default true). */
  skipTilesOutsideRoi?: boolean;
  /**
   * "Tidy outlines" right after the analysis (default true): every grain becomes one solid
   * piece (detached specks joined, made grains of their own or removed; enclosed holes filled;
   * see tidyGrains.ts). One undo step on the returned session, so the raw outlines stay one Undo
   * away. false gives the raw post-processing output.
   */
  tidyOutlines?: boolean;
  scaleMode?: ScaleMode;
  /**
   * Optional multi-scale pyramid analysis (see MultiScaleMode): runs coarse-to-fine and fuses
   * masks across resolutions so large cobbles stay intact while fine grains gain pixels.
   */
  multiScale?: MultiScaleMode;
  /**
   * Maximum side length (px) of a multi-scale pass (default 4096; at most MAX_MULTI_SCALE_SIDE,
   * 8192). Finer passes beyond it are shrunk to fit or left out. Larger caps cost memory (about
   * 57 bytes per pixel of the finest pass), time and storage.
   */
  multiScaleMaxSide?: number;
  /**
   * How multi-scale passes larger than the photo are made (default 'bilinear'; see
   * MultiScaleUpscale). PULSE is used only for passes more than PULSE_MIN_UPSCALE × the photo.
   */
  multiScaleUpscale?: MultiScaleUpscale;
  /**
   * Enlarge the working image by this factor before inference (e.g. 1.5). In testing this
   * helped U-Net on fine gravel (working median b-axis < 20 px); see validation/preprocessing.
   */
  fineGrainUpscale?: number;
  applyClahe?: boolean;
  claheClipLimit?: number;
  excludeBorder?: boolean;
  postProcess?: PostProcessOptions;
  calibration?: CalibrationResult;
  signal?: AbortSignal;
  onProgress?: (stage: string, detail?: unknown) => void;
}

export interface EngineCapabilities {
  hasWebGPU: boolean;
  hasShaderF16?: boolean;
  /** Phone or tablet: Auto uses U-Net, and Cellpose-SAM uses INT8 weights. */
  isMobile?: boolean;
  hasWasmSimd: boolean;
  deviceMemoryGB: number | null;
  cachedModels: CachedModelInfo[];
}

/** Everything needed to reproduce a single-photo analysis (see provenance.ts). */
export interface AnalysisProvenance {
  appVersion: string;
  /** Git commit of the build that ran the analysis (older results: absent). */
  appCommit?: string;
  ortVersion: string;
  analyzedAt: string;
  modelId: ModelId;
  modelFile: string;
  modelRevision: string;
  modelSha256: string;
  executionProvider?: string;
  /** Always 'cellpose' (upstream-exact tiling); archives from before v0.2 may say 'legacy'. */
  inferencePipeline?: string;
  scaleMode?: string;
  /** Multi-scale pyramid mode used, if enabled (see MultiScaleMode). */
  multiScale?: Exclude<MultiScaleMode, 'off'>;
  /** Effective scale factors (working px / original px) of every fused pass, coarsest to finest. */
  multiScaleScales?: number[];
  /** "Max pass size" (px) the multi-scale run was planned with (recorded with multiScale). */
  multiScaleMaxSide?: number;
  /**
   * How passes larger than the photo were made (recorded when a pass was larger): 'bilinear',
   * or a PULSE method when PULSE made at least one pass.
   */
  multiScaleUpscale?: MultiScaleUpscale;
  /** The PULSE weights used (with a PULSE multiScaleUpscale). */
  multiScaleUpscaleModel?: { modelId: string; revision: string; sha256: string };
  /** Working image enlarged by this factor for fine gravel (U-Net), if any. */
  fineGrainUpscale?: number;
  /** Size the photo was decoded at when it was larger than MAX_DECODE_PIXELS. */
  decodedSize?: { width: number; height: number };
  effectiveScaleFactor?: number;
  applyClahe?: boolean;
  claheClipLimit?: number;
  postProcess?: Record<string, number>;
  /** Set when inference skipped tiles outside the ROI. */
  tileSkipping?: TileSkipRecord;
}

export interface SerializedAnalysisSession {
  version: 1;
  /** The label mask (working-image px); empty when `workingMasksRle` holds it instead. */
  workingMasks: Int32Array;
  /** The label mask run-length encoded as `[id, count, …]` (see maskRle.ts). */
  workingMasksRle?: Int32Array;
  workingImage: WorkingImageResult;
  recommendation: ModelRecommendation;
  calibration?: CalibrationResult;
  excludeBorder: boolean;
  borderMargin: number;
  provenance?: AnalysisProvenance;
  /** Manual outline edits (split, merge, delete, add) kept in the masks; undo subtracts. */
  manualEdits?: number;
  /** Times "Tidy outlines" was applied and kept. */
  outlinesTidied?: number;
}

