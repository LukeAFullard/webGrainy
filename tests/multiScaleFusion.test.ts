import { describe, expect, it } from 'vitest';
import {
  buildProtectedCobbleTileTest,
  buildScaleWorkingImage,
  fuseMultiScaleMasks,
  levelBorderMarginPx,
  MULTI_SCALE_MODES,
  planMultiScaleLevels,
  projectLabelMaskToGrid,
  type MultiScaleLevelResult,
} from '../src/modules/multiScaleFusion.js';
import { computeGrainMorphometrics } from '../src/modules/postprocessCore.js';
import { ImageGrainsEngine, type InferenceSessionLike } from '../src/modules/engine.js';
import { AnalysisSession } from '../src/modules/analysisSession.js';
import { detectionLimitPx, effectiveMinBaxisPx } from '../src/modules/grainSize.js';
import { computeEffectiveDetectionLimit } from '../src/modules/photoQuality.js';
import { sizeCutoffExplanation } from '../src/modules/sedimentStats.js';
import { analyzeSite, exportSiteGrainsCsv } from '../src/modules/siteAnalysis.js';
import { DEFAULT_SITE_OPTIONS } from '../src/modules/siteOptions.js';
import { computeWorkspaceReports, photoCutoffs } from '../src/modules/siteWorkspace.js';
import { sanitizeProvenance } from '../src/modules/archiveSanitize.js';
import { withinSiteSettingDifferences } from '../src/modules/siteProvenance.js';
import { applyEvent, describeActivity, newActivity, startPhoto } from '../src/ui/progress.js';
import { computeViewExportDimensions } from '../src/ui/canvasViewport.js';
import { sanitizeAnalysisParams } from '../src/ui/savedSettings.js';
import { analysisWorkingScale } from '../src/modules/siteBatch.js';
import type { SitePhotoInput } from '../src/modules/siteTypes.js';

function drawDisk(
  masks: Int32Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  id: number,
): void {
  const x0 = Math.max(0, Math.floor(cx - rx - 1));
  const x1 = Math.min(w - 1, Math.ceil(cx + rx + 1));
  const y0 = Math.max(0, Math.floor(cy - ry - 1));
  const y1 = Math.min(h - 1, Math.ceil(cy + ry + 1));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      if (dx * dx + dy * dy <= 1) {
        masks[y * w + x] = id;
      }
    }
  }
}

function makeLevel(
  w: number,
  h: number,
  scaleMultiplier: number,
  effectiveScaleFactor: number,
  masks: Int32Array,
  qcMap?: Record<number, number>,
): MultiScaleLevelResult {
  const grains = computeGrainMorphometrics(masks, w, h, 2);
  let qcErrors: Float32Array | undefined;
  if (qcMap) {
    const maxId = grains.reduce((m, g) => Math.max(m, g.id), 0);
    qcErrors = new Float32Array(maxId + 1).fill(0.15);
    for (const [k, v] of Object.entries(qcMap)) {
      const id = Number(k);
      if (id >= 0 && id < qcErrors.length) qcErrors[id] = v;
    }
  }
  return {
    scaleMultiplier,
    effectiveScaleFactor,
    width: w,
    height: h,
    masks,
    grains,
    ...(qcErrors ? { qcErrors } : {}),
  };
}

describe('multiScaleFusion', () => {
  describe('planMultiScaleLevels', () => {
    it('plans 1x+2x and 1x+2x+4x ladders for standard Auto-scaled photos', () => {
      // 4000x3000 photo in Auto mode -> base is 1024x768
      const l2 = planMultiScaleLevels(4000, 3000, 4000, 3000, 'auto', '1x-2x');
      expect(l2.map((l) => [l.width, l.height, l.label])).toEqual([
        [1024, 768, '1×'],
        [2048, 1536, '2×'],
      ]);
      expect(l2[1]!.effectiveScaleFactor).toBeCloseTo(2048 / 4000, 6);

      const l3 = planMultiScaleLevels(4000, 3000, 4000, 3000, 'auto', '1x-2x-4x');
      expect(l3.map((l) => [l.width, l.height, l.label])).toEqual([
        [1024, 768, '1×'],
        [2048, 1536, '2×'],
        [4096, 3072, '4×'],
      ]);
    });

    it('respects side-length cap and omits redundant passes (< 25% gain)', () => {
      // 900x600 at 1.0x with cap 2048 -> 1x (900), 2x (1800); 4x capped to 2048 is only 1.14x of 1800 -> omitted
      const levels = planMultiScaleLevels(900, 600, 900, 600, '1.0x', '1x-2x-4x', 2048);
      expect(levels.map((l) => l.width)).toEqual([900, 1800]);
    });

    it('prepends coarser rescue passes when base working size is already large (1.0x Full)', () => {
      const levels = planMultiScaleLevels(3200, 2400, 3200, 2400, '1.0x', '1x-2x-4x');
      expect(levels.map((l) => l.width)).toEqual([800, 1600, 3200, 4096]);
      expect(levels[0]!.label).toBe('0.25×');
      expect(levels[1]!.label).toBe('0.5×');
      expect(levels[2]!.label).toBe('1×');
    });

    it('scales the border margin relative to the 1× base level, not the coarsest pass', () => {
      const levels = planMultiScaleLevels(3200, 2400, 3200, 2400, '1.0x', '1x-2x-4x');
      // 0.25× / 0.5× rescue passes, then 1× (base) and a capped finer pass.
      expect(levels.map((l) => levelBorderMarginPx(2, l))).toEqual([1, 1, 2, 3]);
      const auto = planMultiScaleLevels(4000, 3000, 4000, 3000, 'auto', '1x-2x-4x');
      expect(auto.map((l) => levelBorderMarginPx(2, l))).toEqual([2, 4, 8]);
      expect(levelBorderMarginPx(0, auto[2]!)).toBe(0);
    });

    it('plans downscaled ladders from the full photo for high-res images', () => {
      // 4000x3000 at 1.0x Full: base 4000; 0.5x = 2000, 0.25x = 1000 (resampled from the photo).
      const d1 = planMultiScaleLevels(4000, 3000, 4000, 3000, '1.0x', '0.5x-1x');
      expect(d1.map((l) => [l.width, l.height, l.label])).toEqual([
        [2000, 1500, '0.5×'],
        [4000, 3000, '1×'],
      ]);
      expect(d1[0]!.effectiveScaleFactor).toBeCloseTo(0.5, 6);
      const d2 = planMultiScaleLevels(4000, 3000, 4000, 3000, '1.0x', '0.25x-0.5x-1x');
      expect(d2.map((l) => l.label)).toEqual(['0.25×', '0.5×', '1×']);
      expect(d2.map((l) => l.width)).toEqual([1000, 2000, 4000]);
      // Explicit downscaled modes never add finer passes.
      expect(d2[d2.length - 1]!.scaleMultiplier).toBe(1);
    });

    it('leaves out downscaled passes under 512 px a side', () => {
      // Auto on a 4000x3000 photo: base 1024 -> 0.5x (512) kept, 0.25x (256) dropped.
      const auto = planMultiScaleLevels(4000, 3000, 4000, 3000, 'auto', '0.25x-0.5x-1x');
      expect(auto.map((l) => l.width)).toEqual([512, 1024]);
      // A small photo has no room for a downscaled pass: one level only (engine runs single-scale).
      const small = planMultiScaleLevels(800, 600, 800, 600, 'auto', '0.5x-1x');
      expect(small.map((l) => l.width)).toEqual([800]);
    });

    it('plans the mixed 0.5x + 1x + 2x ladder, capping the fine pass at 4096 px', () => {
      const auto = planMultiScaleLevels(4000, 3000, 4000, 3000, 'auto', '0.5x-1x-2x');
      expect(auto.map((l) => [l.width, l.label])).toEqual([
        [512, '0.5×'],
        [1024, '1×'],
        [2048, '2×'],
      ]);
      // 1.0x Full at 2400 px: 0.5x = 1200, base 2400, 2x capped to 4096 (1.7x of base, kept).
      const full = planMultiScaleLevels(2400, 1800, 2400, 1800, '1.0x', '0.5x-1x-2x');
      expect(full.map((l) => l.width)).toEqual([1200, 2400, 4096]);
      // Explicit modes add no automatic 0.25x rescue pass even on a large base.
      const big = planMultiScaleLevels(4000, 3000, 4000, 3000, '1.0x', '0.5x-1x-2x');
      expect(big.map((l) => l.width)).toEqual([2000, 4000]);
    });

    it('plans the mixed 0.5x + 1x + 2x + 4x ladder', () => {
      // Auto on a 4000x3000 photo: base 1024; 0.5x = 512, 2x = 2048, 4x = 4096 (all from the photo).
      const auto = planMultiScaleLevels(4000, 3000, 4000, 3000, 'auto', '0.5x-1x-2x-4x');
      expect(auto.map((l) => [l.width, l.height, l.label])).toEqual([
        [512, 384, '0.5×'],
        [1024, 768, '1×'],
        [2048, 1536, '2×'],
        [4096, 3072, '4×'],
      ]);
      // 1.0x Full at 1600 px: 4x (6400) is capped to 4096, still >= 1.25x the 2x pass (3200).
      const full = planMultiScaleLevels(1600, 1200, 1600, 1200, '1.0x', '0.5x-1x-2x-4x');
      expect(full.map((l) => l.width)).toEqual([800, 1600, 3200, 4096]);
      // At 2400 px both fine passes cap to 4096: the redundant 4x pass is left out.
      const big = planMultiScaleLevels(2400, 1800, 2400, 1800, '1.0x', '0.5x-1x-2x-4x');
      expect(big.map((l) => l.width)).toEqual([1200, 2400, 4096]);
      // Too small for the 0.5x pass: upscaled passes only.
      const small = planMultiScaleLevels(800, 600, 800, 600, 'auto', '0.5x-1x-2x-4x');
      expect(small.map((l) => l.width)).toEqual([800, 1600, 3200]);
      expect(analysisWorkingScale(4000, 3000, 'auto', undefined, '0.5x-1x-2x-4x')).toBeCloseTo(4096 / 4000, 6);
    });

    it('treats an unknown mode as single-scale', () => {
      const levels = planMultiScaleLevels(4000, 3000, 4000, 3000, 'auto', 'bogus' as never);
      expect(levels).toHaveLength(1);
    });

    it('reports the finest pass scale for Min size conversions in every mode', () => {
      expect(analysisWorkingScale(4000, 3000, '1.0x', undefined, '0.5x-1x')).toBeCloseTo(1, 6);
      expect(analysisWorkingScale(4000, 3000, 'auto', undefined, '0.5x-1x-2x')).toBeCloseTo(2048 / 4000, 6);
    });

    it('returns a single level when mode is off', () => {
      const levels = planMultiScaleLevels(1024, 768, 1024, 768, 'auto', 'off');
      expect(levels).toHaveLength(1);
      expect(levels[0]!.width).toBe(1024);
    });
  });

  describe('buildScaleWorkingImage', () => {
    it('resamples directly from high-res source (area downscale) rather than interpolating a shrunk buffer', () => {
      // 200x200 checkerboard source where 2x (100x100) retains sharper contrast than upscaling 50x50
      const w = 200;
      const h = 200;
      const rgba = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const val = ((x >> 1) + (y >> 1)) % 2 === 0 ? 240 : 20;
          const p = (y * w + x) * 4;
          rgba[p] = val;
          rgba[p + 1] = val;
          rgba[p + 2] = val;
          rgba[p + 3] = 255;
        }
      }
      const wi100 = buildScaleWorkingImage(rgba, w, h, w, h, {
        scaleMultiplier: 1,
        label: '1×',
        width: 100,
        height: 100,
        effectiveScaleFactor: 0.5,
      });
      // Every 2x2 block of constant 240 or 20 downscales cleanly to 240 or 20!
      expect(wi100.data[0]).toBe(240);
      expect(wi100.data[4]).toBe(20);
      expect(wi100.effectiveScaleFactor).toBeCloseTo(0.5, 6);
    });
  });

  describe('projectLabelMaskToGrid', () => {
    it('preserves grain area and centroid accurately when projecting 1x -> 4x', () => {
      const w = 100;
      const h = 100;
      const src = new Int32Array(w * h);
      drawDisk(src, w, h, 50, 50, 20, 15, 1);
      const grains = computeGrainMorphometrics(src, w, h, 0);
      const bboxes = new Map<number, readonly [number, number, number, number]>();
      bboxes.set(1, grains[0]!.bbox);

      const proj = projectLabelMaskToGrid(src, w, h, w * 4, h * 4, bboxes);
      const projGrains = computeGrainMorphometrics(proj.masks, w * 4, h * 4, 0);
      expect(projGrains).toHaveLength(1);
      // Area should scale by ~16x within 2%, axes by ~4x within 1%
      expect(projGrains[0]!.areaPx / (grains[0]!.areaPx * 16)).toBeCloseTo(1.0, 2);
      expect(projGrains[0]!.aAxisPx / (grains[0]!.aAxisPx * 4)).toBeCloseTo(1.0, 2);
      expect(projGrains[0]!.bAxisPx / (grains[0]!.bAxisPx * 4)).toBeCloseTo(1.0, 2);
    });
  });

  describe('buildProtectedCobbleTileTest', () => {
    it('skips tiles strictly inside a large cobble while keeping boundary and background tiles', () => {
      const cw = 200;
      const ch = 200;
      const coarse = new Int32Array(cw * ch);
      // Giant cobble: radius 60 at 1x -> diameter 120 at 1x -> 480 px at 4x (> 0.65 * 256)
      drawDisk(coarse, cw, ch, 100, 100, 60, 60, 1);
      const grains = computeGrainMorphometrics(coarse, cw, ch, 0);

      const need = buildProtectedCobbleTileTest(coarse, cw, ch, grains, cw * 4, ch * 4, 'cpsam');
      expect(need).not.toBeNull();
      // Tile deep inside cobble center [360..440, 360..440] at 4x -> skipped!
      expect(need!(360, 360, 440, 440)).toBe(false);
      // Tile straddling cobble edge [140..220, 360..440] -> must run!
      expect(need!(140, 360, 220, 440)).toBe(true);
      // Tile in background [0..100, 0..100] -> must run!
      expect(need!(0, 0, 100, 100)).toBe(true);
    });
  });

  describe('fuseMultiScaleMasks', () => {
    it('keeps a large cobble lost at 4x while adding fine interstitial pebbles from 4x', () => {
      const w1 = 200;
      const h1 = 200;
      const m1 = new Int32Array(w1 * h1);
      // Large cobble at 1x: diameter ~100 px (in sweet spot at 1x, 400 px > 256 tile at 4x)
      drawDisk(m1, w1, h1, 80, 100, 50, 45, 1);

      // At 2x (400x400): cobble is 200 px (approaching tile limit), plus a medium-small pebble
      const m2 = new Int32Array(w1 * 2 * h1 * 2);
      drawDisk(m2, w1 * 2, h1 * 2, 160, 200, 100, 90, 1);
      drawDisk(m2, w1 * 2, h1 * 2, 340, 120, 14, 12, 2);

      // At 4x (800x800): large cobble is COMPLETELY LOST; small pebbles around it are detected!
      const m4 = new Int32Array(w1 * 4 * h1 * 4);
      drawDisk(m4, w1 * 4, h1 * 4, 680, 240, 28, 24, 1); // matches 2x pebble
      drawDisk(m4, w1 * 4, h1 * 4, 650, 500, 16, 14, 2); // tiny pebble invisible at 1x/2x
      drawDisk(m4, w1 * 4, h1 * 4, 700, 620, 14, 12, 3); // tiny pebble invisible at 1x/2x

      const fused = fuseMultiScaleMasks(
        [
          makeLevel(w1, h1, 1, 1, m1),
          makeLevel(w1 * 2, h1 * 2, 2, 2, m2),
          makeLevel(w1 * 4, h1 * 4, 4, 4, m4),
        ],
        { modelKind: 'cpsam', minSize: 30, excludeBorderMargin: 2 },
      );

      // Should have all 4 grains: 1 large cobble (from 1x) + 3 small pebbles (from 4x)
      expect(fused.grainCount).toBe(4);
      const sortedB = fused.grains.map((g) => g.bAxisPx / 4).sort((a, b) => a - b);
      // Smallest two pebbles ~6-7 px at 1x, medium-small ~12 px, cobble ~90 px!
      expect(sortedB[0]!).toBeGreaterThan(5);
      expect(sortedB[0]!).toBeLessThan(8);
      expect(sortedB[3]!).toBeGreaterThan(85);
      expect(sortedB[3]!).toBeLessThan(95);
    });

    it('protects a large cobble from being over-split into texture shards at 4x', () => {
      const w1 = 200;
      const h1 = 200;
      const m1 = new Int32Array(w1 * h1);
      // Clean cobble at 1x: 110x100 px -> 440x400 px at 4x (exceeds 256 px tile)
      drawDisk(m1, w1, h1, 100, 100, 55, 50, 1);

      // At 4x (800x800): cobble is wrongly over-split into 4 quadrants inside its footprint
      const m4 = new Int32Array(w1 * 4 * h1 * 4);
      drawDisk(m4, w1 * 4, h1 * 4, 310, 310, 75, 70, 1);
      drawDisk(m4, w1 * 4, h1 * 4, 490, 310, 75, 70, 2);
      drawDisk(m4, w1 * 4, h1 * 4, 310, 490, 75, 70, 3);
      drawDisk(m4, w1 * 4, h1 * 4, 490, 490, 75, 70, 4);

      const fused = fuseMultiScaleMasks(
        [makeLevel(w1, h1, 1, 1, m1), makeLevel(w1 * 4, h1 * 4, 4, 4, m4)],
        { modelKind: 'cpsam', minSize: 30, excludeBorderMargin: 2 },
      );

      // Cobble must remain 1 single grain from 1x, NOT 4 shards!
      expect(fused.grainCount).toBe(1);
      expect(fused.grainSourceScales.get(fused.grains[0]!.id)).toBe(1);
      expect(fused.grains[0]!.bAxisPx / 4).toBeCloseTo(100, -1);
    });

    it('allows 2x to cleanly split two touching small pebbles that merged at 1x', () => {
      const w1 = 200;
      const h1 = 200;
      const m1 = new Int32Array(w1 * h1);
      // Merged peanut at 1x: two touching 10px pebbles merged into one 22x11 px blob (under-resolved!)
      drawDisk(m1, w1, h1, 94, 100, 6, 5.5, 1);
      drawDisk(m1, w1, h1, 106, 100, 6, 5.5, 1);
      for (let y = 96; y <= 104; y++) {
        for (let x = 96; x <= 104; x++) m1[y * w1 + x] = 1;
      }

      // At 2x (400x400): cleanly separated into two 22x22 px pebbles
      const m2 = new Int32Array(w1 * 2 * h1 * 2);
      drawDisk(m2, w1 * 2, h1 * 2, 188, 200, 11, 11, 1);
      drawDisk(m2, w1 * 2, h1 * 2, 212, 200, 11, 11, 2);

      const fused = fuseMultiScaleMasks(
        [makeLevel(w1, h1, 1, 1, m1, { 1: 0.38 }), makeLevel(w1 * 2, h1 * 2, 2, 2, m2, { 1: 0.08, 2: 0.08 })],
        { modelKind: 'cpsam', minSize: 30, excludeBorderMargin: 2 },
      );

      expect(fused.grainCount).toBe(2);
      for (const g of fused.grains) {
        expect(fused.grainSourceScales.get(g.id)).toBe(2);
      }
    });

    it('upgrades a well-matched medium grain from 1x to crisper 2x outline', () => {
      const w1 = 200;
      const h1 = 200;
      const m1 = new Int32Array(w1 * h1);
      drawDisk(m1, w1, h1, 100, 100, 18, 15, 1); // 36x30 px at 1x

      const m2 = new Int32Array(w1 * 2 * h1 * 2);
      drawDisk(m2, w1 * 2, h1 * 2, 200, 200, 36, 30, 1); // 72x60 px at 2x (sweet spot!)

      const fused = fuseMultiScaleMasks(
        [makeLevel(w1, h1, 1, 1, m1, { 1: 0.12 }), makeLevel(w1 * 2, h1 * 2, 2, 2, m2, { 1: 0.10 })],
        { modelKind: 'cpsam', minSize: 30, excludeBorderMargin: 2 },
      );

      expect(fused.grainCount).toBe(1);
      expect(fused.grainSourceScales.get(fused.grains[0]!.id)).toBe(2);
    });
  });

  describe('end-to-end engine, provenance, archive, and UI wiring', () => {
    it('runs multi-scale through ImageGrainsEngine, preserves provenance & sanitizes archive cleanly', async () => {
      // Synthetic 200x200 image; mock CP-SAM session returns a clean radial flow for 1 cobble at 1x
      // and 1 small pebble at 2x.
      const origW = 200;
      const origH = 200;
      const rgba = new Uint8ClampedArray(origW * origH * 4).fill(128);
      for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;

      const tileCalls: Array<[number, number]> = [];
      const mockSession: InferenceSessionLike = {
        async run(feeds) {
          const t = feeds['image'] as { dims: readonly number[] };
          const th = t.dims[2]!;
          const tw = t.dims[3]!;
          tileCalls.push([th, tw]);
          const n = th * tw;
          const out = new Float32Array(3 * n);
          // Cellprob background = -5
          out.fill(-5, 2 * n, 3 * n);
          // Put a synthetic radial grain at tile center (radius 25) so flowsToMasksBrowser finds it
          const cy = Math.floor(th / 2);
          const cx = Math.floor(tw / 2);
          const r = 25;
          for (let y = cy - r; y <= cy + r; y++) {
            for (let x = cx - r; x <= cx + r; x++) {
              if (y < 0 || y >= th || x < 0 || x >= tw) continue;
              const dy = cy - y;
              const dx = cx - x;
              const d = Math.hypot(dy, dx);
              if (d <= r) {
                const idx = y * tw + x;
                out[idx] = d > 0 ? (dy / d) * 2.0 : 0;
                out[n + idx] = d > 0 ? (dx / d) * 2.0 : 0;
                out[2 * n + idx] = 5.0;
              }
            }
          }
          return { flows_cellprob: { data: out, dims: [1, 3, th, tw] } };
        },
      };

      const progressEvents: Array<{ stage: string; detail: unknown }> = [];
      const engine = new ImageGrainsEngine({
        sessionFactory: async () => mockSession,
      });

      const session = await engine.analyzeImage(
        { data: rgba, width: origW, height: origH },
        {
          model: 'cpsam',
          scaleMode: '1.0x',
          multiScale: '1x-2x',
          onProgress: (stage, detail) => progressEvents.push({ stage, detail }),
        },
      );

      expect(tileCalls.length).toBeGreaterThan(1);
      const prov = session.getProvenance()!;
      expect(prov.multiScale).toBe('1x-2x');
      expect(prov.multiScaleScales).toEqual([1, 2]);
      expect(session.workingImage.effectiveScaleFactor).toBeCloseTo(2, 6);
      expect(session.getResult().grainCount).toBeGreaterThanOrEqual(1);

      // Verify archive sanitization round-trips multiScale fields
      const sanitized = sanitizeProvenance(prov, session.workingImage.effectiveScaleFactor)!;
      expect(sanitized.multiScale).toBe('1x-2x');
      expect(sanitized.multiScaleScales).toEqual([1, 2]);

      // Verify progress UI formats multi-scale pass info
      let act = startPhoto(newActivity(1), 1, 'bed.jpg');
      const infWithScale = progressEvents.find(
        (e) => e.stage === 'inference' && typeof (e.detail as Record<string, unknown>)?.['scaleTotal'] === 'number',
      );
      expect(infWithScale).toBeDefined();
      act = applyEvent(act, 'inference', { ...(infWithScale!.detail as Record<string, unknown>), completedTiles: 1, totalTiles: 4 }, 1000);
      expect(describeActivity(act).detail).toContain('pass 1/2');

      // Verify savedSettings accepts multiScale options and rejects bogus ones
      expect(sanitizeAnalysisParams({ multiScale: '1x-2x-4x' }).multiScale).toBe('1x-2x-4x');
      expect(sanitizeAnalysisParams({ multiScale: 'bogus' }).multiScale).toBe('off');
      for (const m of MULTI_SCALE_MODES) {
        expect(sanitizeAnalysisParams({ multiScale: m }).multiScale).toBe(m);
        expect(sanitizeProvenance({ ...prov, multiScale: m }, 1)!.multiScale).toBe(m);
      }
      expect(sanitizeProvenance({ ...prov, multiScale: 'bogus' }, 1)!.multiScale).toBeUndefined();

      // Verify withinSiteSettingDifferences warns when mixing single-scale and multi-scale photos
      const singleSession = await engine.analyzeImage(
        { data: rgba, width: origW, height: origH },
        { model: 'cpsam', scaleMode: '1.0x', multiScale: 'off' },
      );
      const inputs: SitePhotoInput[] = [
        { photoId: 'p1', label: 'p1', included: true, session },
        { photoId: 'p2', label: 'p2', included: true, session: singleSession },
      ];
      const diffs = withinSiteSettingDifferences(inputs);
      expect(diffs.some((d) => d.setting === 'multi-scale')).toBe(true);
    });

    it('runs a downscaled multi-scale mode through the engine on a high-res photo', async () => {
      // 1200x1200 at 1.0x Full: 0.5x pass (600 px) + 1x base (1200 px).
      const origW = 1200;
      const origH = 1200;
      const rgba = new Uint8ClampedArray(origW * origH * 4).fill(128);
      for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
      const mockSession: InferenceSessionLike = {
        async run(feeds) {
          const t = feeds['image'] as { dims: readonly number[] };
          const n = t.dims[2]! * t.dims[3]!;
          const out = new Float32Array(3 * n);
          out.fill(-5, 2 * n, 3 * n);
          return { flows_cellprob: { data: out, dims: [1, 3, t.dims[2]!, t.dims[3]!] } };
        },
      };
      const engine = new ImageGrainsEngine({ sessionFactory: async () => mockSession });
      const passes: number[] = [];
      const session = await engine.analyzeImage(
        { data: rgba, width: origW, height: origH },
        {
          model: 'cpsam',
          scaleMode: '1.0x',
          multiScale: '0.5x-1x',
          onProgress: (stage, detail) => {
            const d = detail as Record<string, unknown> | undefined;
            if (stage === 'inference' && typeof d?.['width'] === 'number' && typeof d?.['scaleIndex'] === 'number') {
              if (!passes.includes(d['width'] as number)) passes.push(d['width'] as number);
            }
          },
        },
      );
      expect(passes).toEqual([600, 1200]);
      const prov = session.getProvenance()!;
      expect(prov.multiScale).toBe('0.5x-1x');
      expect(prov.multiScaleScales).toEqual([0.5, 1]);
      // Results live on the finest (1x) grid, so the border margin is the configured 2 px.
      expect(session.workingImage.width).toBe(1200);
      expect(session.workingImage.effectiveScaleFactor).toBeCloseTo(1, 6);
      expect(session.getBorderMargin()).toBe(2);
    });

    it('runs all four passes of 0.5x + 1x + 2x + 4x through the engine', async () => {
      const origW = 1024;
      const origH = 768;
      const rgba = new Uint8ClampedArray(origW * origH * 4).fill(128);
      for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
      const mockSession: InferenceSessionLike = {
        async run(feeds) {
          const t = feeds['image'] as { dims: readonly number[] };
          const n = t.dims[2]! * t.dims[3]!;
          const out = new Float32Array(3 * n);
          out.fill(-5, 2 * n, 3 * n);
          return { flows_cellprob: { data: out, dims: [1, 3, t.dims[2]!, t.dims[3]!] } };
        },
      };
      const engine = new ImageGrainsEngine({ sessionFactory: async () => mockSession });
      const passes: string[] = [];
      const session = await engine.analyzeImage(
        { data: rgba, width: origW, height: origH },
        {
          model: 'cpsam',
          scaleMode: '1.0x',
          multiScale: '0.5x-1x-2x-4x',
          // Cap the finest pass at 3072 px to keep the test quick (4x would be 4096).
          multiScaleMaxSide: 3072,
          onProgress: (stage, detail) => {
            const d = detail as Record<string, unknown> | undefined;
            if (stage === 'inference' && typeof d?.['scaleLabel'] === 'string' && typeof d?.['width'] === 'number') {
              const tag = `${d['scaleLabel'] as string} ${d['width'] as number}`;
              if (!passes.includes(tag)) passes.push(tag);
            }
          },
        },
      );
      expect(passes).toEqual(['0.5× 512', '1× 1024', '2× 2048', '3× 3072']);
      const prov = session.getProvenance()!;
      expect(prov.multiScale).toBe('0.5x-1x-2x-4x');
      expect(prov.multiScaleScales).toEqual([0.5, 1, 2, 3]);
      expect(prov.multiScaleMaxSide).toBe(3072);
      expect(session.workingImage.width).toBe(3072);
      // Border margin: configured 2 px at 1x, so 6 px on the 3x finest grid.
      expect(session.getBorderMargin()).toBe(6);
    }, 120_000);

    it('warns and runs single-scale when a multi-scale mode leaves only one pass', async () => {
      const rgba = new Uint8ClampedArray(300 * 300 * 4).fill(128);
      const mockSession: InferenceSessionLike = {
        async run(feeds) {
          const t = feeds['image'] as { dims: readonly number[] };
          const n = t.dims[2]! * t.dims[3]!;
          const out = new Float32Array(3 * n);
          out.fill(-5, 2 * n, 3 * n);
          return { flows_cellprob: { data: out, dims: [1, 3, t.dims[2]!, t.dims[3]!] } };
        },
      };
      const engine = new ImageGrainsEngine({ sessionFactory: async () => mockSession });
      const warnings: string[] = [];
      const session = await engine.analyzeImage(
        { data: rgba, width: 300, height: 300 },
        {
          model: 'cpsam',
          scaleMode: '1.0x',
          multiScale: '0.5x-1x',
          onProgress: (stage, detail) => {
            if (stage === 'warning') warnings.push(String((detail as { code?: unknown }).code));
          },
        },
      );
      expect(warnings).toContain('multi-scale-single-pass');
      expect(session.getProvenance()!.multiScale).toBeUndefined();
      expect(session.workingImage.width).toBe(300);
    });
  });

  describe('upscaled multi-scale pixel cutoff (regression: newly found fine rocks must be counted)', () => {
    it('scales minBaxisPx and detectionLimitPx when effectiveScaleFactor > 1 without changing <= 1x', () => {
      // Single-scale <= 1x stays strictly in original-photo pixels
      expect(effectiveMinBaxisPx(15, 0.25)).toBe(15);
      expect(effectiveMinBaxisPx(15, 1)).toBe(15);
      // Upscaled multi-scale (2x / 4x) applies the 15-px floor in finest working pixels
      expect(effectiveMinBaxisPx(15, 2)).toBeCloseTo(7.5, 9);
      expect(effectiveMinBaxisPx(15, 4)).toBeCloseTo(3.75, 9);
      expect(effectiveMinBaxisPx(0, 4)).toBe(0);

      expect(detectionLimitPx(30, 1, 15)).toBe(15);
      expect(detectionLimitPx(30, 2, 15)).toBeCloseTo(7.5, 9);
      expect(detectionLimitPx(30, 4, 15)).toBeCloseTo(3.75, 9);
      // Downscaled 0.25x is still limited by minSize area floor (~24.7 px > 15 px)
      expect(detectionLimitPx(30, 0.25, 15)).toBeCloseTo((2 * Math.sqrt(30 / Math.PI)) / 0.25, 6);
    });

    it('runs 2x pass for 1.0x Full photos > 1024 px in 1x-2x mode (cap 4096 px)', () => {
      const levels = planMultiScaleLevels(1800, 1200, 1800, 1200, '1.0x', '1x-2x');
      expect(levels.map((l) => l.width)).toEqual([900, 1800, 3600]);
      expect(levels[levels.length - 1]!.effectiveScaleFactor).toBeCloseTo(2, 6);
    });

    it('counts new fine pebbles found in 2x/4x passes under default minBaxisPx=15 across single photo, site report, cutoffs, inspector, and pooled CSV', async () => {
      // Reproduce the reported scenario: 400x300 photo with 6 large cobbles (b >= 15 photo px)
      // found at 1x, plus 8 smaller pebbles (b = 6..10 photo px, i.e. 24..40 working px at 4x)
      // newly found at 4x, plus 2 tiny specks (b = 2.5 photo px = 10 working px < 15 at 4x).
      const origW = 400;
      const origH = 300;
      const m1 = new Int32Array(origW * origH);
      let id1 = 0;
      for (let col = 0; col < 3; col++) {
        for (let row = 0; row < 2; row++) {
          id1++;
          drawDisk(m1, origW, origH, 60 + col * 130, 70 + row * 140, 16, 12, id1); // b ~ 24 orig px
        }
      }

      // 4x pass (1600x1200): finds 8 new small pebbles in the gaps + 2 tiny sub-cutoff specks
      const w4 = origW * 4;
      const h4 = origH * 4;
      const m4 = new Int32Array(w4 * h4);
      let id4 = 0;
      // 8 new small pebbles with radius 14..18 working px -> b = 28..36 working px = 7..9 orig px (< 15 orig px, >= 3.75!)
      const fineSpots: Array<[number, number, number]> = [
        [500, 140, 14],
        [500, 280, 16],
        [500, 420, 18],
        [500, 960, 15],
        [1020, 140, 14],
        [1020, 280, 16],
        [1020, 420, 18],
        [1020, 960, 15],
      ];
      for (const [cx, cy, r] of fineSpots) {
        id4++;
        drawDisk(m4, w4, h4, cx, cy, r + 2, r, id4);
      }
      // 2 tiny specks with radius 5 working px -> b ~ 10 working px = 2.5 orig px (< 3.75 orig px -> still excluded!)
      id4++;
      drawDisk(m4, w4, h4, 1500, 200, 5, 5, id4);
      id4++;
      drawDisk(m4, w4, h4, 1500, 350, 5, 5, id4);

      const fused = fuseMultiScaleMasks(
        [makeLevel(origW, origH, 1, 1, m1), makeLevel(w4, h4, 4, 4, m4)],
        { modelKind: 'cpsam', excludeBorderMargin: 8 },
      );
      expect(fused.grainCount).toBe(16);

      const recommendation = {
        model: 'cpsam' as const,
        confidence: 1,
        rationale: 'test',
        metrics: {
          sobelEntropy: 0,
          multiScaleContrastVar: 0,
          shadowGlareRange: 0,
          hasWebGPU: true,
          deviceMemoryGB: 8,
          elapsedMs: 1,
        },
      };

      const session = new AnalysisSession({
        workingImage: {
          data: new Uint8ClampedArray(0),
          width: w4,
          height: h4,
          originalWidth: origW,
          originalHeight: origH,
          effectiveScaleFactor: 4,
          scaleModeApplied: '1.0x',
        },
        recommendation,
        masks: fused.masks,
        workingGrains: fused.grains,
        calibration: {
          mmPerPx: 1,
          pixelDistance: 100,
          physicalLengthMm: 100,
          pointA: { x: 0, y: 0 },
          pointB: { x: 100, y: 0 },
        },
        excludeBorder: true,
        borderMargin: 8,
      });

      const photoRecord = {
        photoId: 'p1',
        siteId: 's1',
        label: 'bed.jpg',
        imageBlob: new Blob(),
        width: origW,
        height: origH,
        included: true,
        addedAt: 0,
      };
      const reports = computeWorkspaceReports({
        photos: [photoRecord],
        sessions: new Map([['p1', session]]),
        activePhotoId: 'p1',
        siteOptions: { ...DEFAULT_SITE_OPTIONS, bootstrapReplicates: 50 },
      });

      // All 6 large cobbles + 8 newly found small pebbles MUST be counted (14 total, NOT 6!),
      // while the 2 sub-15-working-px specks (< 3.75 photo px) stay excluded.
      expect(reports.singlePhotoStats!.includedGrains).toBe(14);
      expect(reports.singlePhotoStats!.excludedCutoffGrains).toBe(2);
      expect(reports.siteReport!.validGrainCount).toBe(14);
      expect(reports.siteReport!.excludedTruncationCount).toBe(2);
      expect(reports.siteReport!.perPhoto[0]!.detectionLimitPx).toBeCloseTo(3.75, 6);
      expect(reports.siteReport!.perPhoto[0]!.effectiveScaleFactor).toBe(4);
      expect(reports.siteReport!.dCutoffCommonMm).toBeCloseTo(3.75, 6);

      // photoCutoffs works both with explicit scale factor and via siteReport.perPhoto (3-arg)
      expect(photoCutoffs(DEFAULT_SITE_OPTIONS, reports.siteReport, 'p1').minBaxisPx).toBeCloseTo(3.75, 6);
      expect(photoCutoffs(DEFAULT_SITE_OPTIONS, null, 'p1', 4).minBaxisPx).toBeCloseTo(3.75, 6);

      // Detection limit helper matches 3.75 mm
      const detLim = computeEffectiveDetectionLimit({
        minSizeWorkingPx: 30,
        effectiveScaleFactor: 4,
        minBaxisPx: 15,
        mmPerPx: 1,
      });
      expect(detLim!.value).toBeCloseTo(3.75, 6);

      // Inspector explanation: fine 7-px pebble passes (null); 2.5-px speck explains < 3.75 px
      const allGrains = session.getResult().grains;
      const finePebble = allGrains.find((g) => g.bAxisPx >= 6 && g.bAxisPx <= 10)!;
      const tinySpeck = allGrains.find((g) => g.bAxisPx < 3.5)!;
      const appliedCutoffs = photoCutoffs(DEFAULT_SITE_OPTIONS, reports.siteReport, 'p1', 4);
      expect(sizeCutoffExplanation(finePebble, { ...appliedCutoffs, sizeMetric: 'bAxis' })).toBeNull();
      expect(sizeCutoffExplanation(tinySpeck, { ...appliedCutoffs, sizeMetric: 'bAxis' })).toContain('3.75 px');

      // Pooled grains CSV matches analyzeSite: 14 included_in_stats=true, 2 below_px_cutoff
      const csvText = await exportSiteGrainsCsv(
        [{ photoId: 'p1', label: 'bed.jpg', included: true, session }],
        reports.siteReport!,
      ).text();
      const dataLines = csvText.trim().split('\n').filter((l) => !l.startsWith('#')).slice(1);
      expect(dataLines).toHaveLength(16);
      const includedRows = dataLines.filter((l) => l.includes(',true,'));
      const excludedRows = dataLines.filter((l) => l.includes(',false,below_px_cutoff,'));
      expect(includedRows).toHaveLength(14);
      expect(excludedRows).toHaveLength(2);

      // Mixing a 4x multi-scale photo with a 1x single-scale photo at the same mm/px still
      // harmonizes the site to the coarser 1x photo's 15 mm limit so pooling stays unbiased.
      const session1x = new AnalysisSession({
        workingImage: {
          data: new Uint8ClampedArray(0),
          width: origW,
          height: origH,
          originalWidth: origW,
          originalHeight: origH,
          effectiveScaleFactor: 1,
          scaleModeApplied: '1.0x',
        },
        recommendation,
        masks: m1,
        workingGrains: computeGrainMorphometrics(m1, origW, origH, 2),
        calibration: {
          mmPerPx: 1,
          pixelDistance: 100,
          physicalLengthMm: 100,
          pointA: { x: 0, y: 0 },
          pointB: { x: 100, y: 0 },
        },
        excludeBorder: true,
        borderMargin: 2,
      });
      const mixedSite = analyzeSite(
        [
          { photoId: 'p1', label: 'ms4x.jpg', included: true, session },
          { photoId: 'p2', label: 'single1x.jpg', included: true, session: session1x },
        ],
        { ...DEFAULT_SITE_OPTIONS, bootstrapReplicates: 50 },
      );
      expect(mixedSite.dCutoffCommonMm).toBeCloseTo(15, 6);
      expect(mixedSite.validGrainCount).toBe(12); // 6 cobbles from each photo
    });

    it('exports overlay PNG at working-mask resolution for upscaled multi-scale photos without shrinking native photos', () => {
      // 451x451 photo analysed with 4x multi-scale -> exports 1804x1804 (scale 4)
      expect(computeViewExportDimensions(451, 451, 4, 40e6)).toEqual({
        width: 1804,
        height: 1804,
        scale: 4,
      });
      // Downscaled working mask (0.25x on 4000x3000 photo) -> stays at native 4000x3000 (scale 1)
      expect(computeViewExportDimensions(4000, 3000, 0.25, 40e6)).toEqual({
        width: 4000,
        height: 3000,
        scale: 1,
      });
      // Respects canvas area limit if upscaled photo would exceed maxArea
      const clamped = computeViewExportDimensions(2000, 2000, 4, 16.7e6);
      expect(clamped.width * clamped.height).toBeLessThanOrEqual(16.8e6);
      expect(clamped.scale).toBeCloseTo(Math.sqrt(16.7e6 / 4e6), 4);
    });
  });
});
