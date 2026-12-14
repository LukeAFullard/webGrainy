/**
 * The analysis engine: hardware probing, model download and session lifecycle (WebGPU /
 * WASM, weight-file choice, GPU fallbacks), preprocessing, Cellpose inference with ROI
 * tile skipping, post-processing (optionally in a worker), and creation of an
 * `AnalysisSession` with full provenance.
 */
import type * as ort from 'onnxruntime-web';
import { buildMismatchError } from './buildId.js';
import type {
  AnalysisConfig,
  EngineCapabilities,
  InferenceOutput,
  ModelDownloadOptions,
  ModelId,
  ModelKind,
  MultiScaleMode,
  MultiScaleUpscale,
  PostProcessOptions,
  PostProcessResult,
  RegionNeedTest,
  TileSkipRecord,
  WorkerRequest,
  WorkerResponse,
  WorkingImageResult,
} from '../types/index.js';
import { buildRegionNeedTest, ROI_TILE_MARGIN_PX } from './roiTileSkip.js';
import {
  buildProtectedCobbleTileTest,
  buildScaleWorkingImage,
  fuseMultiScaleMasks,
  levelBorderMarginPx,
  multiScaleSideCap,
  planMultiScaleLevels,
  planUpscaleSteps,
  type MultiScaleLevelResult,
} from './multiScaleFusion.js';
import { ENHANCE_MODELS, openPulseUpscaler, type EnhanceProgressEvent, type PulseUpscaler } from './imageEnhance.js';
import {
  getCachedModels,
  getLastCacheWriteError,
  getModel,
  modelKindOf,
  resolveModelId,
  WEBGPU_UNVERIFIED_MODELS,
} from './modelCache.js';
import {
  applyCLAHE,
  prepareWorkingImage,
  resizeRgbaBilinear,
  upscaleWorkingImage,
  MAX_FINE_GRAIN_UPSCALE,
  isMobileDevice,
  recommendModel,
  type ImageBufferLike,
} from './imagePreprocess.js';
import {
  createInferenceSession,
  isWebGpuDeviceLostError,
  NumericInstabilityError,
  probeWebGpuCapabilities,
  runCpsamCellposeInference,
  runUnetCellposeInference,
  type SessionCreateOptions,
} from './onnxInference.js';
import { DEFAULT_POSTPROCESS_OPTIONS, flowsToMasksBrowser } from './postprocessCore.js';
import { createAnalysisAbortError } from './abort.js';
import { buildAnalysisProvenance } from './provenance.js';
import { AnalysisSession } from './analysisSession.js';

export interface InferenceSessionLike {
  run(
    feeds: Record<string, unknown>,
    options?: unknown,
  ): Promise<Record<string, { data: unknown; dims?: readonly number[] }>>;
  release?: () => Promise<void>;
}

export interface ImageGrainsEngineOptions {
  sessionFactory?: (
    modelKind: ModelKind,
    modelId: ModelId,
  ) => Promise<ort.InferenceSession | InferenceSessionLike>;
  workerFactory?: () => Worker;
  useWorker?: boolean;
  modelDownloadOptions?: ModelDownloadOptions;
  sessionCreateOptions?: SessionCreateOptions;
  /**
   * Opens the PULSE upscaler for multi-scale passes with a PULSE `multiScaleUpscale` (default:
   * openPulseUpscaler with `sessionCreateOptions`). Injected in tests.
   */
  pulseUpscalerFactory?: (options: {
    signal?: AbortSignal;
    onProgress?: (ev: EnhanceProgressEvent) => void;
  }) => Promise<PulseUpscaler>;
}



function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAnalysisAbortError();
  }
}

function probeWasmSimd(): boolean {
  try {
    if (
      typeof WebAssembly === 'undefined' ||
      typeof WebAssembly.validate !== 'function'
    ) {
      return false;
    }
    const simdWasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d,
      0x01, 0x00, 0x00, 0x00,
      0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
      0x03, 0x02, 0x01, 0x00,
      0x0a, 0x16, 0x01, 0x14, 0x00,
      0xfd, 0x0c,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x0b,
    ]);
    return WebAssembly.validate(simdWasm);
  } catch {
    return false;
  }
}

function isImageBufferLike(
  image: ImageBitmap | ImageData | ImageBufferLike,
): image is ImageData | ImageBufferLike {
  return (
    typeof image === 'object' &&
    image !== null &&
    'data' in image &&
    'width' in image &&
    'height' in image
  );
}

function extractImageBuffer(
  image: ImageBitmap | ImageData | ImageBufferLike,
): ImageBufferLike {
  if (isImageBufferLike(image)) {
    return {
      data: image.data,
      width: image.width,
      height: image.height,
    };
  }

  const width = image.width;
  const height = image.height;

  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to acquire 2D context on OffscreenCanvas.');
    }
    ctx.drawImage(image, 0, 0);
    const imgData = ctx.getImageData(0, 0, width, height);
    return {
      data: imgData.data,
      width: imgData.width,
      height: imgData.height,
    };
  }

  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to acquire 2D context on HTMLCanvasElement.');
    }
    ctx.drawImage(image, 0, 0);
    const imgData = ctx.getImageData(0, 0, width, height);
    return {
      data: imgData.data,
      width: imgData.width,
      height: imgData.height,
    };
  }

  throw new Error(
    'Cannot convert ImageBitmap: neither OffscreenCanvas nor document is available.',
  );
}

function stripUndefined<T extends object>(obj: T | undefined): Partial<T> {
  const out: Partial<T> = {};
  if (obj === undefined) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

/**
 * End-to-end ImageGrains 2.0 Web orchestrator managing capability probing,
 * model session lifecycle, preprocessing, ONNX inference, post-processing,
 * and reactive `AnalysisSession` creation.
 */
export class ImageGrainsEngine {
  private readonly options: ImageGrainsEngineOptions;
  private capabilities: EngineCapabilities | null = null;
  private readonly sessionCache = new Map<
    ModelId,
    ort.InferenceSession | InferenceSessionLike
  >();
  private readonly ownedSessions = new Set<
    ort.InferenceSession | InferenceSessionLike
  >();
  private workerInstance: Worker | null = null;
  private requestSeq = 0;
  private disposed = false;
  private readonly pendingWorkerRejects = new Set<(err: Error) => void>();
  private readonly sessionExecutionProviders = new Map<ModelId, string>();
  /** Models forced onto WASM after the GPU produced numerically invalid output. */
  private readonly wasmOnlyModels = new Set<ModelId>();
  /** Set after a WebGPU device loss; GPU inference stays off until the page reloads. */
  private webgpuDisabledReason: string | null = null;
  private readonly inFlightSessions = new Map<
    ModelId,
    Promise<ort.InferenceSession | InferenceSessionLike>
  >();
  private readonly progressListeners = new Set<
    (stage: string, detail?: unknown) => void
  >();

  constructor(options: ImageGrainsEngineOptions = {}) {
    this.options = options;
  }

  onProgress(listener: (stage: string, detail?: unknown) => void): () => void {
    this.progressListeners.add(listener);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  subscribe(listener: (stage: string, detail?: unknown) => void): () => void {
    return this.onProgress(listener);
  }

  async initialize(): Promise<EngineCapabilities> {
    const nav = globalThis.navigator as
      | { gpu?: unknown; deviceMemory?: number }
      | undefined;

    // navigator.gpu may exist without a usable adapter (headless, blocklisted GPU) or shader-f16.
    // After a device loss WebGPU stays off for this page, whatever the adapter reports.
    const { hasAdapter: hasWebGPU, hasShaderF16 } =
      this.webgpuDisabledReason !== null
        ? { hasAdapter: false, hasShaderF16: false }
        : await probeWebGpuCapabilities();
    const hasWasmSimd = probeWasmSimd();
    const deviceMemoryGB =
      typeof nav?.deviceMemory === 'number' && Number.isFinite(nav.deviceMemory)
        ? nav.deviceMemory
        : null;

    const cachedModels = await getCachedModels().catch(() => []);

    this.capabilities = {
      hasWebGPU,
      ...(hasShaderF16 !== undefined ? { hasShaderF16 } : {}),
      isMobile: isMobileDevice(),
      hasWasmSimd,
      deviceMemoryGB,
      cachedModels,
    };

    return this.capabilities;
  }

  async analyzeImage(
    image: ImageBitmap | ImageData | ImageBufferLike,
    config?: AnalysisConfig,
  ): Promise<AnalysisSession> {
    const signal = config?.signal;
    throwIfAborted(signal);

    if (this.capabilities === null) {
      await this.initialize();
      throwIfAborted(signal);
    }

    const emit = (stage: string, detail?: unknown): void => {
      config?.onProgress?.(stage, detail);
      for (const listener of this.progressListeners) {
        listener(stage, detail);
      }
    };

    const rawImg = extractImageBuffer(image);
    emit('preprocess', { width: rawImg.width, height: rawImg.height });

    const preImg: ImageBufferLike = config?.applyClahe
      ? applyCLAHE(rawImg, config.claheClipLimit)
      : rawImg;

    const recommendation = await recommendModel(
      preImg.data,
      preImg.width,
      preImg.height,
      {
        hasWebGPU: this.capabilities?.hasWebGPU ?? false,
        ...(this.capabilities?.hasShaderF16 !== undefined
          ? { hasShaderF16: this.capabilities.hasShaderF16 }
          : {}),
        deviceMemoryGB: this.capabilities?.deviceMemoryGB ?? null,
        isMobile: this.capabilities?.isMobile ?? false,
      },
    );
    throwIfAborted(signal);

    const selectedModel: ModelKind =
      config?.model && config.model !== 'auto'
        ? config.model
        : recommendation.model;

    // Weight file: Cellpose-SAM has FP16 / INT8 / FP4 variants (same accuracy).
    // On phones/tablets the 617 MB FP16 weights do not fit: Auto uses INT8 (1.4 GB).
    const fp16GpuUsable =
      this.capabilities?.isMobile !== true &&
      this.capabilities?.hasWebGPU === true &&
      this.capabilities?.hasShaderF16 === true &&
      this.webgpuDisabledReason === null &&
      !this.wasmOnlyModels.has('ig2_cpsam_fp16');
    let modelId = resolveModelId(selectedModel, config?.cpsamWeights ?? 'auto', fp16GpuUsable);
    // Weights for a retry on the CPU after a GPU failure: with Auto weights, Cellpose-SAM switches
    // to INT8 (the 617 MB FP16 file needs ~3.8 GB on the CPU), as later photos do.
    const cpuRetryModelId = (): ModelId =>
      selectedModel === 'cpsam' && (config?.cpsamWeights ?? 'auto') === 'auto' ? resolveModelId('cpsam', 'auto', false) : modelId;

    if (selectedModel === 'cpsam' && this.capabilities?.isMobile === true) {
      emit('warning', {
        code: 'cpsam-mobile',
        model: selectedModel,
        message:
          'Cellpose-SAM on a phone or tablet needs about 1.5 GB of memory and can take 10+ minutes per photo; the browser may close the tab. U-Net is recommended on mobile.',
      });
    }

    const requestedUpscale = config?.fineGrainUpscale;
    if (requestedUpscale !== undefined && !(Number.isFinite(requestedUpscale) && requestedUpscale <= MAX_FINE_GRAIN_UPSCALE)) {
      throw new RangeError(`fineGrainUpscale = ${requestedUpscale} is invalid (allowed up to ${MAX_FINE_GRAIN_UPSCALE}).`);
    }
    const multiScaleMode: MultiScaleMode = config?.multiScale ?? 'off';
    const fineGrainUpscale =
      multiScaleMode === 'off' && requestedUpscale !== undefined && requestedUpscale > 1
        ? requestedUpscale
        : undefined;
    // A very large photo may have been decoded smaller (MAX_DECODE_PIXELS): report everything
    // in the photo's own pixels by measuring the scale against its real size.
    const orig = config?.originalSize;
    // Only a proportional shrink counts: a stored size that disagrees otherwise (e.g. a
    // different orientation) must not rescale every measurement.
    const decodedSmaller =
      orig !== undefined &&
      orig.width > rawImg.width &&
      orig.height > rawImg.height &&
      Math.abs(orig.width / orig.height - rawImg.width / rawImg.height) <= 0.01 * (orig.width / orig.height);
    const origWidth = decodedSmaller ? orig.width : rawImg.width;
    const origHeight = decodedSmaller ? orig.height : rawImg.height;

    let session = await this.acquireSession(modelId, signal, emit);
    throwIfAborted(signal);

    /**
     * Runs tiled inference for one working image, retrying once on CPU (WASM) if WebGPU
     * hits float16 numeric instability or loses the GPUDevice.
     */
    const runInferenceWithFallback = async (
      wi: WorkingImageResult,
      needRegion: RegionNeedTest | null,
      progressExtra?: Record<string, unknown>,
    ): Promise<InferenceOutput> => {
      const skipOpts = needRegion ? { needRegion, needRegionMarginPx: ROI_TILE_MARGIN_PX } : {};
      const invoke = async (
        sess: ort.InferenceSession | InferenceSessionLike,
      ): Promise<InferenceOutput> => {
        const opts = {
          ...(signal ? { signal } : {}),
          onProgress: (progress: Record<string, unknown>): void =>
            emit('inference', progressExtra ? { ...progress, ...progressExtra } : progress),
          ...skipOpts,
        };
        return selectedModel === 'unet'
          ? runUnetCellposeInference(sess as ort.InferenceSession, wi.data, wi.width, wi.height, opts)
          : runCpsamCellposeInference(sess as ort.InferenceSession, wi.data, wi.width, wi.height, opts);
      };

      try {
        return await invoke(session);
      } catch (err) {
        if (
          err instanceof NumericInstabilityError &&
          this.sessionExecutionProviders.get(modelId) === 'webgpu' &&
          !this.wasmOnlyModels.has(modelId)
        ) {
          // Float16 GPU arithmetic produced invalid values: run this model on the CPU
          // (WASM) for the rest of the page and redo this pass once.
          this.wasmOnlyModels.add(modelId);
          await this.evictSession(modelId);
          modelId = cpuRetryModelId();
          emit('warning', {
            code: 'webgpu-numeric-instability',
            model: selectedModel,
            message:
              `The GPU produced invalid results for ${selectedModel === 'cpsam' ? 'Cellpose-SAM' : 'U-Net'} ` +
              '(float16 precision). This model now runs on the CPU for this page (slower). ' +
              'Please report your GPU and browser so this can be investigated.',
          });
          throwIfAborted(signal);
          session = await this.acquireSession(modelId, signal, emit);
          throwIfAborted(signal);
          return await invoke(session);
        }
        if (!isWebGpuDeviceLostError(err) || this.webgpuDisabledReason !== null) {
          throw err;
        }
        // The page's GPUDevice is gone for good: disable WebGPU for this page, drop every
        // GPU-backed session, and retry this pass once on the WASM (CPU) backend.
        await this.disableWebGpu(err instanceof Error ? err.message : String(err));
        modelId = cpuRetryModelId();
        emit('warning', {
          code: 'webgpu-device-lost',
          model: selectedModel,
          message:
            'The GPU was reset during analysis. GPU acceleration is now off for this page ' +
            'and analysis continues on the CPU (slower). Reload the page to use the GPU again.',
        });
        throwIfAborted(signal);
        session = await this.acquireSession(modelId, signal, emit);
        throwIfAborted(signal);
        return await invoke(session);
      }
    };

    const baseBorderMargin =
      config?.postProcess?.excludeBorderMargin ??
      DEFAULT_POSTPROCESS_OPTIONS.excludeBorderMargin;

    let workingImage: WorkingImageResult;
    let finalMasks: Int32Array;
    let finalGrains: PostProcessResult['grains'];
    let finalBorderMargin = baseBorderMargin;
    let tileSkipping: TileSkipRecord | undefined;
    let multiScaleUsed: Exclude<MultiScaleMode, 'off'> | undefined;
    let multiScaleScales: number[] | undefined;
    let multiScaleMaxSide: number | undefined;
    let multiScaleUpscale: MultiScaleUpscale | undefined;

    const plannedLevels =
      multiScaleMode !== 'off'
        ? planMultiScaleLevels(
            preImg.width,
            preImg.height,
            origWidth,
            origHeight,
            config?.scaleMode ?? 'auto',
            multiScaleMode,
            config?.multiScaleMaxSide,
          )
        : null;

    if (plannedLevels !== null && plannedLevels.length < 2) {
      // Nothing to fuse (e.g. a downscaled pass would be under MIN_COARSE_PASS_SIDE, or every
      // finer pass is beyond the side cap): say so rather than silently running one scale.
      emit('warning', {
        code: 'multi-scale-single-pass',
        model: selectedModel,
        message:
          `Multi-scale (${multiScaleMode}) needs at least two resolutions, but this photo allows only one ` +
          `(${plannedLevels[0]?.width ?? 0}×${plannedLevels[0]?.height ?? 0} px working image): it was analysed at a single scale. ` +
          (multiScaleMode.startsWith('0.')
            ? 'Downscaled passes need a working image of at least 1024 px a side: try Scale mode "1.0x Full" or an upscaled multi-scale mode.'
            : 'Try a lower Scale mode, a larger Max pass size, or Off.'),
      });
    }

    if (plannedLevels !== null && plannedLevels.length >= 2) {
      multiScaleUsed = multiScaleMode as Exclude<MultiScaleMode, 'off'>;
      multiScaleScales = plannedLevels.map((l) => l.effectiveScaleFactor);
      multiScaleMaxSide = multiScaleSideCap(multiScaleUsed, config?.multiScaleMaxSide);
      const levelResults: MultiScaleLevelResult[] = [];
      let coarsestRoiTiling: { tiling: TileSkipRecord; width: number; height: number } | undefined;
      let finestWorkingImage: WorkingImageResult | undefined;

      // Passes larger than the photo: bilinear, or PULSE (multiScaleUpscale). PULSE results are
      // kept for this photo, so a 4× pass reuses the first step of the 2× pass when they match.
      const upscaleMethod: MultiScaleUpscale = config?.multiScaleUpscale ?? 'bilinear';
      let pulse: PulseUpscaler | null = null;
      let pulseUsed = false;
      const pulseCache = new Map<string, ImageBufferLike>();
      const openPulse = async (meta: Record<string, unknown>): Promise<PulseUpscaler> => {
        if (pulse !== null) return pulse;
        const onProgress = (ev: EnhanceProgressEvent): void => emit('upscale', { message: ev.message, fraction: ev.fraction, ...meta });
        try {
          pulse = this.options.pulseUpscalerFactory
            ? await this.options.pulseUpscalerFactory({ ...(signal ? { signal } : {}), onProgress })
            : await openPulseUpscaler({ ...(this.options.sessionCreateOptions ? { sessionOptions: this.options.sessionCreateOptions } : {}), ...(signal ? { signal } : {}), onProgress });
        } catch (err) {
          if (signal?.aborted) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(
            `PULSE upscaling of the multi-scale passes needs the PULSE model, which could not be loaded (${msg}). ` +
              'Choose "Bilinear" under Upscaled passes, or connect to the internet once so it can download (1.4 MB).',
          );
        }
        return pulse;
      };
      const levelPixels = async (level: (typeof plannedLevels)[number], meta: Record<string, unknown>): Promise<Uint8ClampedArray | null> => {
        const steps = planUpscaleSteps(preImg.width, preImg.height, level.width, level.height, upscaleMethod);
        if (steps.length === 0) return null;
        let img: ImageBufferLike = preImg;
        let key = '';
        for (const step of steps) {
          key += `${step.kind}:${step.width}x${step.height};`;
          const cached = pulseCache.get(key);
          if (cached !== undefined) {
            img = cached;
            continue;
          }
          throwIfAborted(signal);
          if (step.kind === 'pulse') {
            const up = await (await openPulse(meta)).resample(img.data, img.width, img.height, step.width, step.height, {
              ...(signal ? { signal } : {}),
              onProgress: (ev) => emit('upscale', { message: ev.message, fraction: ev.fraction, ...meta }),
            });
            pulseUsed = true;
            img = up;
          } else {
            img = { data: resizeRgbaBilinear(img.data, img.width, img.height, step.width, step.height), width: step.width, height: step.height };
          }
          pulseCache.set(key, img);
        }
        return img.data;
      };

      try {
        for (let i = 0; i < plannedLevels.length; i++) {
          const level = plannedLevels[i]!;
          throwIfAborted(signal);

          const scaleMeta = {
            scaleIndex: i + 1,
            scaleTotal: plannedLevels.length,
            scaleLabel: level.label,
          };
          const upscaled = await levelPixels(level, scaleMeta);
          const levelWi =
            upscaled !== null
              ? buildScaleWorkingImage(upscaled, level.width, level.height, origWidth, origHeight, level)
              : buildScaleWorkingImage(preImg.data, preImg.width, preImg.height, origWidth, origHeight, level);
          emit('inference', {
            model: selectedModel,
            modelId,
            width: levelWi.width,
            height: levelWi.height,
            scaleFactor: levelWi.effectiveScaleFactor,
            ...scaleMeta,
          });

          let needRegion: RegionNeedTest | null =
            config?.inferenceRoi !== undefined
              ? buildRegionNeedTest(
                  levelWi.width,
                  levelWi.height,
                  levelWi.effectiveScaleFactor,
                  config.inferenceRoi,
                )
              : null;
          // Skip finer-scale tiles lying strictly inside already-protected coarse cobbles.
          for (const prev of levelResults) {
            needRegion = buildProtectedCobbleTileTest(
              prev.masks,
              prev.width,
              prev.height,
              prev.grains,
              levelWi.width,
              levelWi.height,
              selectedModel,
              needRegion,
            );
          }

          const inferenceOut = await runInferenceWithFallback(levelWi, needRegion, scaleMeta);
          throwIfAborted(signal);

          if (i === 0 && config?.inferenceRoi !== undefined && inferenceOut.tiling !== undefined) {
            coarsestRoiTiling = {
              tiling: inferenceOut.tiling,
              width: levelWi.width,
              height: levelWi.height,
            };
          }

          emit('postprocess', {
            width: inferenceOut.width,
            height: inferenceOut.height,
            ...scaleMeta,
          });

          const levelBorderMargin = levelBorderMarginPx(baseBorderMargin, level);
          const levelPpOpts: PostProcessOptions = {
            ...config?.postProcess,
            excludeBorderMargin: levelBorderMargin,
          };
          const ppLevel = await this.runPostprocess(
            inferenceOut,
            levelPpOpts,
            signal,
            (stage, percent) => emit('postprocess', { stage, percent, ...scaleMeta }),
          );
          throwIfAborted(signal);

          levelResults.push({
            scaleMultiplier: level.scaleMultiplier,
            effectiveScaleFactor: level.effectiveScaleFactor,
            width: ppLevel.width,
            height: ppLevel.height,
            masks: ppLevel.masks,
            grains: ppLevel.grains,
            ...(ppLevel.grainQcErrors !== undefined ? { qcErrors: ppLevel.grainQcErrors } : {}),
          });

          if (i === plannedLevels.length - 1) {
            finestWorkingImage = levelWi;
            finalBorderMargin = levelBorderMargin;
          }
        }
      } finally {
        pulseCache.clear();
        if (pulse !== null) await (pulse as PulseUpscaler).release();
      }
      if (plannedLevels.some((l) => l.width > preImg.width || l.height > preImg.height)) {
        multiScaleUpscale = pulseUsed ? upscaleMethod : 'bilinear';
      }

      emit('postprocess', { stage: 'multi-scale-fusion', percent: 95 });
      const fused = fuseMultiScaleMasks(levelResults, {
        modelKind: selectedModel,
        ...(config?.postProcess?.minSize !== undefined ? { minSize: config.postProcess.minSize } : {}),
        ...(config?.postProcess?.flowThreshold !== undefined
          ? { flowThreshold: config.postProcess.flowThreshold }
          : {}),
        excludeBorderMargin: finalBorderMargin,
      });

      workingImage = finestWorkingImage!;
      finalMasks = fused.masks;
      finalGrains = fused.grains;

      // Preserve ROI tile-skipping provenance mapped to the final grid (never mark cobble-skipped
      // tiles as unanalysed since those pixels were analysed at the coarser scale).
      if (coarsestRoiTiling !== undefined) {
        const rx = workingImage.width / coarsestRoiTiling.width;
        const ry = workingImage.height / coarsestRoiTiling.height;
        tileSkipping = {
          tilesRun: coarsestRoiTiling.tiling.tilesRun,
          tilesTotal: coarsestRoiTiling.tiling.tilesTotal,
          marginPx: Math.round(coarsestRoiTiling.tiling.marginPx * rx),
          analysedRects: coarsestRoiTiling.tiling.analysedRects.map(([x0, y0, x1, y1]) => [
            Math.floor(x0 * rx),
            Math.floor(y0 * ry),
            Math.min(workingImage.width, Math.ceil(x1 * rx)),
            Math.min(workingImage.height, Math.ceil(y1 * ry)),
          ]),
        };
      }
    } else {
      const prepared = prepareWorkingImage(preImg.data, preImg.width, preImg.height, config?.scaleMode ?? 'auto');
      // Optional enlargement for fine gravel (validation/preprocessing); results are converted back
      // to original-photo pixels through effectiveScaleFactor, so sizes are unaffected.
      const scaledWorking = fineGrainUpscale !== undefined ? upscaleWorkingImage(prepared, fineGrainUpscale) : prepared;
      workingImage = decodedSmaller
        ? {
            ...scaledWorking,
            originalWidth: origWidth,
            originalHeight: origHeight,
            effectiveScaleFactor: scaledWorking.width / origWidth,
          }
        : scaledWorking;
      throwIfAborted(signal);

      emit('inference', {
        model: selectedModel,
        modelId,
        width: workingImage.width,
        height: workingImage.height,
        scaleFactor: workingImage.effectiveScaleFactor,
      });

      // Skip tiles that cannot affect grains in the ROI.
      const needRegion =
        config?.inferenceRoi !== undefined
          ? buildRegionNeedTest(
              workingImage.width,
              workingImage.height,
              workingImage.effectiveScaleFactor,
              config.inferenceRoi,
            )
          : null;

      const inferenceOut = await runInferenceWithFallback(workingImage, needRegion);
      throwIfAborted(signal);
      tileSkipping = inferenceOut.tiling;

      emit('postprocess', {
        width: inferenceOut.width,
        height: inferenceOut.height,
      });

      const ppResult = await this.runPostprocess(
        inferenceOut,
        config?.postProcess,
        signal,
        (stage, percent) => emit('postprocess', { stage, percent }),
      );
      throwIfAborted(signal);

      finalMasks = ppResult.masks;
      finalGrains = ppResult.grains;
    }

    emit('stats', { grainCount: finalGrains.length });

    const analysisSession = new AnalysisSession({
      workingImage,
      recommendation,
      masks: finalMasks,
      workingGrains: finalGrains,
      calibration: config?.calibration,
      excludeBorder: config?.excludeBorder ?? true,
      borderMargin: finalBorderMargin,
      provenance: buildAnalysisProvenance({
        modelId,
        ...(this.sessionExecutionProviders.has(modelId)
          ? { executionProvider: this.sessionExecutionProviders.get(modelId)! }
          : {}),
        inferencePipeline: 'cellpose',
        ...(tileSkipping !== undefined ? { tileSkipping } : {}),
        scaleMode: config?.scaleMode ?? 'auto',
        ...(multiScaleUsed !== undefined ? { multiScale: multiScaleUsed } : {}),
        ...(multiScaleScales !== undefined ? { multiScaleScales } : {}),
        ...(multiScaleMaxSide !== undefined ? { multiScaleMaxSide } : {}),
        ...(multiScaleUpscale !== undefined ? { multiScaleUpscale } : {}),
        ...(multiScaleUpscale === 'pulse' || multiScaleUpscale === 'pulse-bilinear'
          ? {
              multiScaleUpscaleModel: {
                modelId: ENHANCE_MODELS['upscale-2x'].modelId,
                revision: ENHANCE_MODELS['upscale-2x'].revision,
                sha256: ENHANCE_MODELS['upscale-2x'].sha256,
              },
            }
          : {}),
        ...(fineGrainUpscale !== undefined ? { fineGrainUpscale } : {}),
        ...(decodedSmaller ? { decodedSize: { width: rawImg.width, height: rawImg.height } } : {}),
        effectiveScaleFactor: workingImage.effectiveScaleFactor,
        applyClahe: config?.applyClahe ?? false,
        ...(config?.applyClahe ? { claheClipLimit: config.claheClipLimit ?? 2 } : {}),
        postProcess: { ...DEFAULT_POSTPROCESS_OPTIONS, ...stripUndefined(config?.postProcess) },
      }),
    });
    // Tidy outlines (default on): every grain one solid piece. About 7–8% of grains otherwise
    // keep detached specks (held-out test photos), with no measured cost in accuracy.
    if (config?.tidyOutlines ?? true) analysisSession.tidyOutlines({ countIfUnchanged: true });

    emit('done', {
      grainCount: analysisSession.getResult().grainCount,
      stats: analysisSession.getStats(),
    });

    return analysisSession;
  }

  /** Why WebGPU was turned off for this page (device loss), or `null` if it is available. */
  getWebGpuDisabledReason(): string | null {
    return this.webgpuDisabledReason;
  }

  /**
   * Turns WebGPU off for the rest of this page after a device loss: releases every
   * GPU-backed session so the next `acquireSession` creates WASM sessions, and marks
   * the capability as unavailable so the model router stops choosing GPU models.
   */
  /** Drops a model's cached session (releasing it if the engine owns it). */
  private async evictSession(kind: ModelId): Promise<void> {
    const sess = this.sessionCache.get(kind);
    this.sessionCache.delete(kind);
    this.sessionExecutionProviders.delete(kind);
    if (sess && this.ownedSessions.has(sess)) {
      this.ownedSessions.delete(sess);
      if (typeof sess.release === 'function') await sess.release().catch(() => undefined);
    }
  }

  private async disableWebGpu(reason: string): Promise<void> {
    this.webgpuDisabledReason = reason;
    // Evict every session not known to be WASM-backed (custom factories don't report an EP).
    for (const kind of Array.from(this.sessionCache.keys())) {
      if (this.sessionExecutionProviders.get(kind) === 'wasm') continue;
      const lost = this.sessionCache.get(kind);
      this.sessionCache.delete(kind);
      this.sessionExecutionProviders.delete(kind);
      if (lost && this.ownedSessions.has(lost)) {
        this.ownedSessions.delete(lost);
        if (typeof lost.release === 'function') {
          await lost.release().catch(() => undefined);
        }
      }
    }
    if (this.capabilities !== null) {
      this.capabilities = { ...this.capabilities, hasWebGPU: false, hasShaderF16: false };
    }
  }

  /**
   * Releases all loaded ONNX segmentation sessions to free GPU/WASM memory without
   * permanently disposing the engine. Called before loading optional enhancement models
   * so segmentation and enhancement models are never loaded simultaneously.
   */
  async releaseSessions(): Promise<void> {
    for (const session of this.ownedSessions) {
      if (typeof session.release === 'function') {
        await session.release().catch(() => undefined);
      }
    }
    this.ownedSessions.clear();
    this.sessionCache.clear();
    this.sessionExecutionProviders.clear();
    this.inFlightSessions.clear();
  }

  async dispose(): Promise<void> {
    this.disposed = true;

    for (const rejectPending of Array.from(this.pendingWorkerRejects)) {
      rejectPending(
        new Error('ImageGrainsEngine was disposed while post-processing was in flight.'),
      );
    }
    this.pendingWorkerRejects.clear();

    await this.releaseSessions();

    if (this.workerInstance !== null) {
      this.workerInstance.terminate();
      this.workerInstance = null;
    }

    this.progressListeners.clear();
    this.capabilities = null;
  }

  private async acquireSession(
    modelId: ModelId,
    signal?: AbortSignal,
    emit?: (stage: string, detail?: unknown) => void,
  ): Promise<ort.InferenceSession | InferenceSessionLike> {
    if (this.disposed) {
      throw new Error('ImageGrainsEngine has been disposed.');
    }

    const modelKind = modelKindOf(modelId);
    const cached = this.sessionCache.get(modelId);
    if (cached !== undefined) {
      // A WASM session whose worker crashed or was stopped is gone: load the model again.
      if ((cached as { alive?: boolean }).alive === false) {
        this.sessionCache.delete(modelId);
        this.sessionExecutionProviders.delete(modelId);
      } else {
        return cached;
      }
    }

    const existingInFlight = this.inFlightSessions.get(modelId);
    if (existingInFlight !== undefined) {
      const session = await existingInFlight;
      if (this.disposed) {
        throw new Error('ImageGrainsEngine has been disposed.');
      }
      throwIfAborted(signal);
      return session;
    }

    const createPromise = (async () => {
      let session: ort.InferenceSession | InferenceSessionLike;
      let isOwned = false;

      if (this.options.sessionFactory !== undefined) {
        session = await this.options.sessionFactory(modelKind, modelId);
      } else {
        const userOnProgress = this.options.modelDownloadOptions?.onProgress;
        const dlOpts: ModelDownloadOptions = {
          ...this.options.modelDownloadOptions,
          signal: signal ?? this.options.modelDownloadOptions?.signal,
          // Report first-time model downloads to the analysis progress UI.
          onProgress: (p) => {
            userOnProgress?.(p);
            emit?.('download', { modelId, ...p });
          },
        };
        emit?.('model-load', { modelId, phase: 'fetch' });
        const cacheErrBefore = getLastCacheWriteError();
        const modelBytes = await getModel(modelId, dlOpts);
        throwIfAborted(signal);
        const cacheErr = getLastCacheWriteError();
        if (cacheErr !== null && cacheErr !== cacheErrBefore) {
          emit?.('warning', {
            code: 'model-cache-failed',
            model: modelKind,
            modelId,
            message:
              `The model could not be saved for offline use (${cacheErr}). Analysis continues, ` +
              'but the model will be downloaded again next time. Check free disk space, or leave private browsing.',
          });
        }
        emit?.('model-load', { modelId, phase: 'create-session', sizeBytes: modelBytes.byteLength });

        const created = await createInferenceSession(modelBytes, {
          ...this.options.sessionCreateOptions,
          ...(this.webgpuDisabledReason !== null ||
          this.wasmOnlyModels.has(modelId) ||
          WEBGPU_UNVERIFIED_MODELS.has(modelId)
            ? { forceWasm: true }
            : {}),
          requireShaderF16:
            this.options.sessionCreateOptions?.requireShaderF16 ??
            modelKind === 'cpsam',
        });
        session = created.session;
        this.sessionExecutionProviders.set(modelId, created.executionProvider);
        isOwned = true;

        if (modelKind === 'cpsam' && created.executionProvider === 'wasm') {
          emit?.('warning', {
            code: 'cpsam-wasm-fallback',
            model: modelKind,
            modelId,
            executionProvider: 'wasm',
            message: WEBGPU_UNVERIFIED_MODELS.has(modelId)
              ? `Cellpose-SAM (${modelId}) runs on the CPU (WASM): these quantized weights are not yet verified on WebGPU. Expect slow inference (roughly 15 s per 256 px tile); choose FP16 weights to use a float16 GPU.`
              : `Cellpose-SAM (${modelId}) is running on the CPU (WASM) because WebGPU with shader-f16 is unavailable; expect slow inference (roughly 15 s per 256 px tile with INT8 weights).`,
          });
        }
      }

      if (this.disposed) {
        if (typeof session.release === 'function') {
          await session.release().catch(() => undefined);
        }
        throw new Error('ImageGrainsEngine has been disposed.');
      }

      if (isOwned) {
        this.ownedSessions.add(session);
      }
      this.sessionCache.set(modelId, session);
      return session;
    })();

    this.inFlightSessions.set(modelId, createPromise);
    try {
      return await createPromise;
    } finally {
      this.inFlightSessions.delete(modelId);
    }
  }

  private shouldUseWorker(): boolean {
    if (this.options.workerFactory !== undefined) {
      return true;
    }
    return this.options.useWorker === true && typeof Worker !== 'undefined';
  }

  private getOrCreateWorker(): Worker {
    if (this.workerInstance !== null) {
      return this.workerInstance;
    }
    if (this.options.workerFactory !== undefined) {
      this.workerInstance = this.options.workerFactory();
      return this.workerInstance;
    }
    this.workerInstance = new Worker(
      new URL('../workers/grainPostprocess.worker.js', import.meta.url),
      { type: 'module' },
    );
    return this.workerInstance;
  }

  private async runPostprocess(
    inferenceOut: InferenceOutput,
    options?: PostProcessOptions,
    signal?: AbortSignal,
    onProgress?: (stage: string, percent: number) => void,
  ): Promise<PostProcessResult> {
    if (this.disposed) {
      throw new Error('ImageGrainsEngine has been disposed.');
    }

    if (!this.shouldUseWorker()) {
      return flowsToMasksBrowser(
        inferenceOut.flowY,
        inferenceOut.flowX,
        inferenceOut.cellprob,
        inferenceOut.width,
        inferenceOut.height,
        options,
        onProgress,
      );
    }

    const worker = this.getOrCreateWorker();
    const requestId = `pp_${++this.requestSeq}_${Date.now()}`;

    return new Promise<PostProcessResult>((resolve, reject) => {
      let settled = false;

      const rejectRequest = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const cleanup = (): void => {
        this.pendingWorkerRejects.delete(rejectRequest);
        worker.removeEventListener('message', handleMessage);
        worker.removeEventListener('error', handleError);
        signal?.removeEventListener('abort', handleAbort);
      };

      const handleAbort = (): void => {
        rejectRequest(createAnalysisAbortError());
        // The worker cannot be interrupted mid-job: stop it so a cancelled post-process does
        // not keep using a CPU core (and delay the next analysis). A new worker is created on
        // demand; any other request still waiting on this worker is rejected.
        if (this.workerInstance === worker) {
          try {
            worker.terminate();
          } catch {
            // ignore
          }
          this.workerInstance = null;
          for (const rejectOther of Array.from(this.pendingWorkerRejects)) {
            rejectOther(new Error('Post-process worker was restarted after a cancelled analysis.'));
          }
        }
      };

      const handleError = (ev: Event | ErrorEvent): void => {
        if (this.workerInstance === worker) {
          try {
            worker.terminate();
          } catch {
            // ignore
          }
          this.workerInstance = null;
        }
        const message =
          'message' in ev && typeof ev.message === 'string' && ev.message.length > 0
            ? ev.message
            : 'Post-process worker error';
        rejectRequest(new Error(message));
      };

      const handleMessage = (ev: MessageEvent<WorkerResponse>): void => {
        if (settled) return;
        const data = ev.data;
        if (!data || data.requestId !== requestId) {
          return;
        }
        if (data.type === 'progress') {
          onProgress?.(data.stage, data.percent);
          return;
        }
        // A worker from another build (a newer version took over in another tab): its result
        // must not be recorded under this page's provenance.
        const mismatch = buildMismatchError(data.build);
        if (mismatch !== null) {
          rejectRequest(mismatch);
          return;
        }
        if (data.type === 'result') {
          settled = true;
          cleanup();
          resolve(data.result);
          return;
        }
        if (data.type === 'error') {
          rejectRequest(new Error(data.message));
        }
      };

      if (signal?.aborted) {
        reject(createAnalysisAbortError());
        return;
      }

      if (this.disposed) {
        reject(new Error('ImageGrainsEngine has been disposed.'));
        return;
      }

      this.pendingWorkerRejects.add(rejectRequest);
      worker.addEventListener('message', handleMessage);
      worker.addEventListener('error', handleError);
      signal?.addEventListener('abort', handleAbort, { once: true });

      const req: WorkerRequest = {
        type: 'postprocess',
        requestId,
        flowY: inferenceOut.flowY,
        flowX: inferenceOut.flowX,
        cellprob: inferenceOut.cellprob,
        width: inferenceOut.width,
        height: inferenceOut.height,
        options,
      };

      worker.postMessage(req, [
        inferenceOut.flowY.buffer,
        inferenceOut.flowX.buffer,
        inferenceOut.cellprob.buffer,
      ]);
    });
  }
}
