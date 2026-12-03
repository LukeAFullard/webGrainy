import { describe, expect, it } from 'vitest';
import {
  buildProtectedCobbleTileTest,
  buildScaleWorkingImage,
  fuseMultiScaleMasks,
  planMultiScaleLevels,
  projectLabelMaskToGrid,
  type MultiScaleLevelResult,
} from '../src/modules/multiScaleFusion.js';
import { computeGrainMorphometrics } from '../src/modules/postprocessCore.js';
import { ImageGrainsEngine, type InferenceSessionLike } from '../src/modules/engine.js';
import { sanitizeProvenance } from '../src/modules/archiveSanitize.js';
import { withinSiteSettingDifferences } from '../src/modules/siteProvenance.js';
import { applyEvent, describeActivity, newActivity, startPhoto } from '../src/ui/progress.js';
import { sanitizeAnalysisParams } from '../src/ui/savedSettings.js';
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
      expect(levels[0]!.label).toBe('0.3×'); // 0.25 rounded to 1 decimal
      expect(levels[1]!.label).toBe('0.5×');
      expect(levels[2]!.label).toBe('1×');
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
  });
});
