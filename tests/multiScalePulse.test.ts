import { describe, expect, it } from 'vitest';
import { planUpscaleSteps, PULSE_MIN_UPSCALE, multiScaleModeUpscales } from '../src/modules/multiScaleFusion.js';
import { pulseResampleWithSession, type EnhanceSessionLike, type PulseUpscaler } from '../src/modules/imageEnhance.js';
import { ImageGrainsEngine, type InferenceSessionLike } from '../src/modules/engine.js';
import { sanitizeProvenance } from '../src/modules/archiveSanitize.js';
import { multiScaleSettingLabel } from '../src/modules/siteProvenance.js';
import { sanitizeAnalysisParams } from '../src/ui/savedSettings.js';
import { defaultAnalysisParams, toAnalysisConfig } from '../src/ui/state.js';
import { applyEvent, describeActivity, newActivity, startPhoto } from '../src/ui/progress.js';

/** A stand-in for PULSE: nearest-neighbour 2× (so results can be checked exactly). */
const nearest2x: EnhanceSessionLike = {
  inputNames: ['input'],
  outputNames: ['output'],
  async run(feeds) {
    const t = feeds['input'] as { data: Float32Array; dims: readonly number[] };
    const [, , h, w] = t.dims as [number, number, number, number];
    const out = new Float32Array(3 * 4 * h * w);
    for (let c = 0; c < 3; c++)
      for (let y = 0; y < 2 * h; y++)
        for (let x = 0; x < 2 * w; x++) out[c * 4 * h * w + y * 2 * w + x] = t.data[c * h * w + (y >> 1) * w + (x >> 1)]!;
    return { output: { data: out, dims: [1, 3, 2 * h, 2 * w] } };
  },
};

function testImage(w: number, h: number): Uint8ClampedArray {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      d[p] = (x * 37 + y * 11) % 256;
      d[p + 1] = (x * 5 + y * 71) % 256;
      d[p + 2] = (x * y) % 256;
      d[p + 3] = 255;
    }
  return d;
}

describe('PULSE for multi-scale passes', () => {
  it('plans the steps for each method', () => {
    expect(multiScaleModeUpscales('1x-2x')).toBe(true);
    expect(multiScaleModeUpscales('0.5x-1x')).toBe(false);
    expect(multiScaleModeUpscales('off')).toBe(false);
    expect(planUpscaleSteps(1000, 750, 2000, 1500, 'bilinear')).toEqual([]);
    // No larger than 1.25x the photo, or smaller: ordinary resampling.
    expect(PULSE_MIN_UPSCALE).toBe(1.25);
    expect(planUpscaleSteps(4000, 3000, 4096, 3072, 'pulse')).toEqual([]);
    expect(planUpscaleSteps(4000, 3000, 2048, 1536, 'pulse')).toEqual([]);
    // Up to 2x: one PULSE step straight to the pass size.
    expect(planUpscaleSteps(1000, 750, 1500, 1125, 'pulse')).toEqual([{ kind: 'pulse', width: 1500, height: 1125 }]);
    expect(planUpscaleSteps(1000, 750, 2000, 1500, 'pulse-bilinear')).toEqual([{ kind: 'pulse', width: 2000, height: 1500 }]);
    // 4x: PULSE twice, or PULSE 2x then bilinear.
    expect(planUpscaleSteps(1000, 750, 4000, 3000, 'pulse')).toEqual([
      { kind: 'pulse', width: 2000, height: 1500 },
      { kind: 'pulse', width: 4000, height: 3000 },
    ]);
    expect(planUpscaleSteps(1000, 750, 4000, 3000, 'pulse-bilinear')).toEqual([
      { kind: 'pulse', width: 2000, height: 1500 },
      { kind: 'bilinear', width: 4000, height: 3000 },
    ]);
    // A capped 4x pass (3.07x): PULSE to half the pass, then PULSE 2x.
    expect(planUpscaleSteps(1334, 1000, 4096, 3071, 'pulse')).toEqual([
      { kind: 'pulse', width: 2048, height: 1536 },
      { kind: 'pulse', width: 4096, height: 3071 },
    ]);
  });

  it('resamples to any size between 1x and 2x, in blocks without seams', async () => {
    const w = 150;
    const h = 97;
    const src = testImage(w, h);
    // Exactly 2x: the model output itself (here nearest-neighbour).
    const two = await pulseResampleWithSession(src, w, h, 2 * w, 2 * h, nearest2x, { blockSide: 64 });
    for (let y = 0; y < 2 * h; y += 7)
      for (let x = 0; x < 2 * w; x += 5)
        for (let c = 0; c < 4; c++) expect(two.data[(y * 2 * w + x) * 4 + c]).toBe(src[((y >> 1) * w + (x >> 1)) * 4 + c]);
    // 1.6x: the same with small blocks as with one block covering the whole image.
    const small = await pulseResampleWithSession(src, w, h, 240, 155, nearest2x, { blockSide: 64 });
    const whole = await pulseResampleWithSession(src, w, h, 240, 155, nearest2x, { blockSide: 4096 });
    expect(small.width).toBe(240);
    expect(small.height).toBe(155);
    expect(Array.from(small.data)).toEqual(Array.from(whole.data));
    // Out of range.
    await expect(pulseResampleWithSession(src, w, h, 400, 155, nearest2x)).rejects.toThrow(RangeError);
    await expect(pulseResampleWithSession(src, w, h, 100, 155, nearest2x)).rejects.toThrow(RangeError);
  });

  describe('in the analysis', () => {
    const size = 300;
    const rgba = testImage(size, size);
    const seg: InferenceSessionLike = {
      async run(feeds) {
        const t = feeds['image'] as { dims: readonly number[] };
        const n = t.dims[2]! * t.dims[3]!;
        const out = new Float32Array(3 * n);
        out.fill(-5, 2 * n, 3 * n);
        return { flows_cellprob: { data: out, dims: [1, 3, t.dims[2]!, t.dims[3]!] } };
      },
    };
    function engineWithPulse(calls: string[], fail = false): ImageGrainsEngine {
      return new ImageGrainsEngine({
        sessionFactory: async () => seg,
        pulseUpscalerFactory: async () => {
          if (fail) throw new Error('offline');
          const up: PulseUpscaler = {
            async resample(data, w, h, tw, th, opts) {
              calls.push(`${w}->${tw}`);
              return pulseResampleWithSession(data, w, h, tw, th, nearest2x, opts);
            },
            async release() {
              calls.push('release');
            },
          };
          return up;
        },
      });
    }
    const analyse = (engine: ImageGrainsEngine, method: 'bilinear' | 'pulse' | 'pulse-bilinear', progress?: string[]) =>
      engine.analyzeImage(
        { data: rgba, width: size, height: size },
        {
          model: 'cpsam',
          scaleMode: '1.0x',
          multiScale: '1x-2x-4x',
          multiScaleUpscale: method,
          onProgress: (stage) => progress?.push(stage),
        },
      );

    it('runs PULSE twice for the 4x pass, reusing the 2x pass, and records it', async () => {
      const calls: string[] = [];
      const progress: string[] = [];
      const s = await analyse(engineWithPulse(calls), 'pulse', progress);
      expect(calls).toEqual(['300->600', '600->1200', 'release']);
      expect(progress).toContain('upscale');
      const prov = s.getProvenance()!;
      expect(prov.multiScaleScales).toEqual([1, 2, 4]);
      expect(prov.multiScaleUpscale).toBe('pulse');
      expect(prov.multiScaleUpscaleModel?.modelId).toBe('pulse_2x_fp32');
      expect(sanitizeProvenance(prov, 1)!.multiScaleUpscale).toBe('pulse');
      expect(sanitizeProvenance(prov, 1)!.multiScaleUpscaleModel).toEqual(prov.multiScaleUpscaleModel);
      expect(multiScaleSettingLabel(prov)).toBe('1x-2x-4x (max pass 4096 px, PULSE upscaling)');
    }, 120_000);

    it('runs PULSE once, then bilinear, for "PULSE 2x then bilinear"', async () => {
      const calls: string[] = [];
      const s = await analyse(engineWithPulse(calls), 'pulse-bilinear');
      expect(calls).toEqual(['300->600', 'release']);
      expect(s.getProvenance()!.multiScaleUpscale).toBe('pulse-bilinear');
    }, 120_000);

    it('never opens PULSE with bilinear, and records bilinear', async () => {
      const calls: string[] = [];
      const s = await analyse(engineWithPulse(calls), 'bilinear');
      expect(calls).toEqual([]);
      expect(s.getProvenance()!.multiScaleUpscale).toBe('bilinear');
      expect(s.getProvenance()!.multiScaleUpscaleModel).toBeUndefined();
      expect(multiScaleSettingLabel(s.getProvenance())).toBe('1x-2x-4x (max pass 4096 px)');
    }, 120_000);

    it('says what to do when PULSE cannot be loaded', async () => {
      await expect(analyse(engineWithPulse([], true), 'pulse')).rejects.toThrow(/Choose "Bilinear" under Upscaled passes/);
    }, 120_000);
  });

  it('is a remembered setting passed to the analysis with multi-scale on', () => {
    expect(sanitizeAnalysisParams({}).multiScaleUpscale).toBe('bilinear');
    expect(sanitizeAnalysisParams({ multiScaleUpscale: 'pulse' }).multiScaleUpscale).toBe('pulse');
    expect(sanitizeAnalysisParams({ multiScaleUpscale: 'lanczos' }).multiScaleUpscale).toBe('bilinear');
    const p = { ...defaultAnalysisParams(), multiScaleUpscale: 'pulse' as const };
    expect(toAnalysisConfig(p).multiScaleUpscale).toBeUndefined();
    expect(toAnalysisConfig({ ...p, multiScale: '1x-2x' }).multiScaleUpscale).toBe('pulse');
  });

  it('shows PULSE progress in the activity bar', () => {
    let a = startPhoto(newActivity(1), 1, 'p');
    a = applyEvent(a, 'upscale', { message: 'Upscaling with PULSE: block 2 of 4', fraction: 0.5, scaleIndex: 3, scaleTotal: 3, scaleLabel: '4×' }, 0);
    expect(describeActivity(a).detail).toBe('Upscaling with PULSE: block 2 of 4 (4× · pass 3/3)');
  });
});
