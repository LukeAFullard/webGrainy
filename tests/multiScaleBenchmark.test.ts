/**
 * Quantitative accuracy benchmark for opt-in Multi-Scale Analysis (`1× + 2× + 4×`)
 * vs single-scale (`1×`, `2×`, `4×`) on a synthetic bimodal / poorly sorted gravel bed
 * (large cobbles + medium gravel + fine pebbles) with exact ground-truth masks and PSDs.
 *
 * Models the two physical failure modes of fixed-tile Cellpose networks (256 px tiles):
 *   1. Fine grains (< ~11 working px) are under-resolved and missed at 1×.
 *   2. Large cobbles (> ~210 working px, i.e., approaching/exceeding a 256 px tile at 4×)
 *      either drop out completely or break into texture shards.
 *
 * Runs every scale through the real shipped `flowsToMasksBrowser` post-processing and
 * `fuseMultiScaleMasks` + `computeSedimentStats` pipeline, then scores Panoptic Quality (PQ),
 * size-class recall (fine / medium / cobble), and D16 / D50 / D84 / Sauter D[3,2] errors.
 */
import { describe, expect, it } from 'vitest';
import {
  buildProtectedCobbleTileTest,
  fuseMultiScaleMasks,
  projectLabelMaskToGrid,
  type MultiScaleLevelResult,
} from '../src/modules/multiScaleFusion.js';
import { computeGrainMorphometrics, flowsToMasksBrowser } from '../src/modules/postprocessCore.js';
import { computeSedimentStats } from '../src/modules/sedimentStats.js';
import type { GrainMorphometrics } from '../src/types/index.js';

interface GtGrain {
  id: number;
  cx: number; // in 1x photo pixels
  cy: number;
  rx: number;
  ry: number;
  classKind: 'fine' | 'medium' | 'cobble';
}

function buildBimodalBed(): { origW: number; origH: number; grains: GtGrain[] } {
  const origW = 512;
  const origH = 512;
  const grains: GtGrain[] = [];
  let id = 0;

  const add = (cx: number, cy: number, rx: number, ry: number, classKind: GtGrain['classKind']): void => {
    grains.push({ id: ++id, cx, cy, rx, ry, classKind });
  };

  // 4 large cobbles (diameter 96..124 px at 1x -> 384..496 px at 4x, larger than a 256 px tile!)
  add(120, 120, 62, 54, 'cobble');
  add(380, 125, 56, 48, 'cobble');
  add(130, 380, 58, 50, 'cobble');
  add(385, 385, 52, 48, 'cobble');

  // 8 medium gravel grains (diameter 30..44 px at 1x) in open pockets
  add(255, 85, 22, 18, 'medium');
  add(255, 215, 20, 16, 'medium');
  add(255, 310, 19, 16, 'medium');
  add(255, 430, 21, 17, 'medium');
  add(70, 250, 18, 15, 'medium');
  add(165, 250, 17, 15, 'medium');
  add(345, 250, 19, 15, 'medium');
  add(445, 250, 17, 15, 'medium');

  // 18 fine pebbles (diameter 7..10 px at 1x -> unresolved at 1x, crisp 28..40 px at 4x!)
  const fineCoords: Array<[number, number, number, number]> = [
    [210, 40, 4.5, 4.0],
    [300, 40, 4.2, 3.8],
    [210, 150, 4.8, 4.2],
    [300, 150, 4.0, 3.6],
    [40, 195, 4.5, 4.0],
    [205, 200, 4.4, 3.9],
    [305, 200, 4.6, 4.1],
    [475, 195, 4.2, 3.8],
    [115, 250, 4.8, 4.2],
    [210, 255, 4.0, 3.6],
    [300, 255, 4.5, 4.0],
    [395, 250, 4.3, 3.8],
    [40, 305, 4.6, 4.0],
    [205, 305, 4.1, 3.7],
    [305, 305, 4.7, 4.1],
    [475, 305, 4.4, 3.9],
    [210, 470, 4.5, 4.0],
    [300, 470, 4.3, 3.8],
  ];
  for (const [cx, cy, rx, ry] of fineCoords) {
    add(cx, cy, rx, ry, 'fine');
  }

  return { origW, origH, grains };
}

function rasterizeGtMask(grains: readonly GtGrain[], origW: number, origH: number, scale: number): Int32Array {
  const w = origW * scale;
  const h = origH * scale;
  const masks = new Int32Array(w * h);
  for (const g of grains) {
    const cx = g.cx * scale;
    const cy = g.cy * scale;
    const rx = g.rx * scale;
    const ry = g.ry * scale;
    const x0 = Math.max(0, Math.floor(cx - rx - 1));
    const x1 = Math.min(w - 1, Math.ceil(cx + rx + 1));
    const y0 = Math.max(0, Math.floor(cy - ry - 1));
    const y1 = Math.min(h - 1, Math.ceil(cy + ry + 1));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        if (dx * dx + dy * dy <= 1) {
          masks[y * w + x] = g.id;
        }
      }
    }
  }
  return masks;
}

/**
 * Generates realistic tile-limited Cellpose outputs `(flowY, flowX, cellprob)` at resolution
 * `scale` and runs the shipped `flowsToMasksBrowser` post-processor.
 */
function runTileLimitedScale(
  grains: readonly GtGrain[],
  origW: number,
  origH: number,
  scale: number,
): MultiScaleLevelResult {
  const w = origW * scale;
  const h = origH * scale;
  const n = w * h;
  const flowY = new Float32Array(n);
  const flowX = new Float32Array(n);
  const cellprob = new Float32Array(n).fill(-5.0);

  const paintRadial = (cx: number, cy: number, rx: number, ry: number): void => {
    const x0 = Math.max(0, Math.floor(cx - rx - 1));
    const x1 = Math.min(w - 1, Math.ceil(cx + rx + 1));
    const y0 = Math.max(0, Math.floor(cy - ry - 1));
    const y1 = Math.min(h - 1, Math.ceil(cy + ry + 1));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const nx = (x - cx) / rx;
        const ny = (y - cy) / ry;
        if (nx * nx + ny * ny <= 1) {
          const dy = cy - y;
          const dx = cx - x;
          const d = Math.hypot(dy, dx);
          const idx = y * w + x;
          flowY[idx] = d > 0 ? (dy / d) * 2.5 : 0;
          flowX[idx] = d > 0 ? (dx / d) * 2.5 : 0;
          cellprob[idx] = 4.0;
        }
      }
    }
  };

  for (const g of grains) {
    const cx = g.cx * scale;
    const cy = g.cy * scale;
    const rx = g.rx * scale;
    const ry = g.ry * scale;
    const workingMajor = 2 * Math.max(rx, ry);
    const workingMinor = 2 * Math.min(rx, ry);

    // Failure mode 1: fine grains under ~11 working px are missed by the network.
    if (workingMinor < 11) continue;

    // Failure mode 2: cobbles larger than ~210 working px exceed CP-SAM's 256 px tile window.
    if (workingMajor > 210) {
      // Half disappear completely (background), half fragment into texture shards inside the cobble.
      if (g.id % 2 === 0) {
        const subR = Math.min(rx, ry) * 0.28;
        paintRadial(cx - rx * 0.35, cy - ry * 0.35, subR, subR);
        paintRadial(cx + rx * 0.35, cy + ry * 0.35, subR, subR);
      }
      continue;
    }

    // Sweet-spot grain: clean radial Cellpose flow field.
    paintRadial(cx, cy, rx, ry);
  }

  const pp = flowsToMasksBrowser(flowY, flowX, cellprob, w, h, {
    minSize: 30,
    flowThreshold: 0.45,
    cellprobThreshold: 0,
    excludeBorderMargin: 2 * scale,
  });

  return {
    scaleMultiplier: scale,
    effectiveScaleFactor: scale,
    width: w,
    height: h,
    masks: pp.masks,
    grains: pp.grains,
    ...(pp.grainQcErrors ? { qcErrors: pp.grainQcErrors } : {}),
  };
}

function toOriginalMmGrains(
  grains: readonly GrainMorphometrics[],
  scale: number,
  mmPerPx: number,
): GrainMorphometrics[] {
  const inv = 1 / scale;
  const invSq = inv * inv;
  return grains.map((g) => ({
    ...g,
    areaPx: g.areaPx * invSq,
    areaMm2: g.areaPx * invSq * mmPerPx * mmPerPx,
    aAxisPx: g.aAxisPx * inv,
    bAxisPx: g.bAxisPx * inv,
    dEqPx: g.dEqPx * inv,
    aAxisMm: g.aAxisPx * inv * mmPerPx,
    bAxisMm: g.bAxisPx * inv * mmPerPx,
    dEqMm: g.dEqPx * inv * mmPerPx,
    centroidX: (g.centroidX + 0.5) * inv - 0.5,
    centroidY: (g.centroidY + 0.5) * inv - 0.5,
    bbox: [g.bbox[0] * inv, g.bbox[1] * inv, g.bbox[2] * inv, g.bbox[3] * inv],
  }));
}

/** Computes Panoptic Quality (IoU >= 0.5) and per-class recall on the common 4x reference grid. */
function scoreAgainstGt(
  predMasks: Int32Array,
  predW: number,
  predH: number,
  gtMasksRef: Int32Array,
  refW: number,
  refH: number,
  gtGrains: readonly GtGrain[],
): {
  pq: number;
  fineRecall: number;
  mediumRecall: number;
  cobbleRecall: number;
} {
  let alignedPred = predMasks;
  if (predW !== refW || predH !== refH) {
    const pGrains = computeGrainMorphometrics(predMasks, predW, predH, 0);
    const bboxes = new Map<number, readonly [number, number, number, number]>();
    for (const g of pGrains) bboxes.set(g.id, g.bbox);
    alignedPred = projectLabelMaskToGrid(predMasks, predW, predH, refW, refH, bboxes).masks;
  }

  const gtArea = new Map<number, number>();
  const predArea = new Map<number, number>();
  const inter = new Map<number, Map<number, number>>();
  const n = refW * refH;
  for (let i = 0; i < n; i++) {
    const g = gtMasksRef[i]!;
    const p = alignedPred[i]!;
    if (g > 0) gtArea.set(g, (gtArea.get(g) ?? 0) + 1);
    if (p > 0) predArea.set(p, (predArea.get(p) ?? 0) + 1);
    if (g > 0 && p > 0) {
      let m = inter.get(g);
      if (!m) {
        m = new Map();
        inter.set(g, m);
      }
      m.set(p, (m.get(p) ?? 0) + 1);
    }
  }

  const matchedGt = new Set<number>();
  const matchedPred = new Set<number>();
  let iouSum = 0;
  for (const [gId, m] of inter.entries()) {
    const gA = gtArea.get(gId) ?? 0;
    for (const [pId, ov] of m.entries()) {
      if (matchedPred.has(pId)) continue;
      const pA = predArea.get(pId) ?? 0;
      const iou = ov / (gA + pA - ov);
      if (iou >= 0.5) {
        matchedGt.add(gId);
        matchedPred.add(pId);
        iouSum += iou;
        break;
      }
    }
  }

  const tp = matchedGt.size;
  const fp = predArea.size - tp;
  const fn = gtArea.size - tp;
  const pq = tp + 0.5 * fp + 0.5 * fn > 0 ? iouSum / (tp + 0.5 * fp + 0.5 * fn) : 0;

  const classRecall = (kind: GtGrain['classKind']): number => {
    const subset = gtGrains.filter((g) => g.classKind === kind);
    const hits = subset.filter((g) => matchedGt.has(g.id)).length;
    return subset.length > 0 ? hits / subset.length : 1;
  };

  return {
    pq,
    fineRecall: classRecall('fine'),
    mediumRecall: classRecall('medium'),
    cobbleRecall: classRecall('cobble'),
  };
}

describe('multi-scale accuracy benchmark (bimodal cobble + fine pebble bed)', () => {
  it('recovers both fine pebbles and large cobbles, outperforming every single scale in PQ and PSD accuracy', () => {
    const { origW, origH, grains: gtMeta } = buildBimodalBed();
    const mmPerPx = 0.5;
    const refScale = 4;
    const refW = origW * refScale;
    const refH = origH * refScale;

    // Exact ground-truth masks and sediment stats on 4x reference grid
    const gtMasksRef = rasterizeGtMask(gtMeta, origW, origH, refScale);
    const gtMorph = toOriginalMmGrains(
      computeGrainMorphometrics(gtMasksRef, refW, refH, 0),
      refScale,
      mmPerPx,
    );
    const gtStats = computeSedimentStats(gtMorph, { excludeBorder: false });

    // Run single scales: 1x, 2x, 4x through real flowsToMasksBrowser post-processing
    const lvl1 = runTileLimitedScale(gtMeta, origW, origH, 1);
    const lvl2 = runTileLimitedScale(gtMeta, origW, origH, 2);
    const lvl4 = runTileLimitedScale(gtMeta, origW, origH, 4);

    // Run multi-scale fusion (1x + 2x + 4x)
    const fused = fuseMultiScaleMasks([lvl1, lvl2, lvl4], {
      modelKind: 'cpsam',
      minSize: 30,
      flowThreshold: 0.45,
      excludeBorderMargin: 8,
    });

    const evalRun = (masks: Int32Array, grains: GrainMorphometrics[], w: number, h: number, scale: number) => {
      const score = scoreAgainstGt(masks, w, h, gtMasksRef, refW, refH, gtMeta);
      const stats = computeSedimentStats(toOriginalMmGrains(grains, scale, mmPerPx), {
        excludeBorder: false,
      });
      const relErr = (got: number, ref: number): number => Math.abs(got - ref) / ref;
      return {
        ...score,
        d16Err: relErr(stats.areaWeightedB.D16, gtStats.areaWeightedB.D16),
        d50Err: relErr(stats.areaWeightedB.D50, gtStats.areaWeightedB.D50),
        d84Err: relErr(stats.areaWeightedB.D84, gtStats.areaWeightedB.D84),
        sauterErr: relErr(stats.extra!.sauterMeanD32, gtStats.extra!.sauterMeanD32),
      };
    };

    const s1 = evalRun(lvl1.masks, lvl1.grains, lvl1.width, lvl1.height, 1);
    const s2 = evalRun(lvl2.masks, lvl2.grains, lvl2.width, lvl2.height, 2);
    const s4 = evalRun(lvl4.masks, lvl4.grains, lvl4.width, lvl4.height, 4);
    const sMulti = evalRun(fused.masks, fused.grains, fused.width, fused.height, 4);

    // 1x baseline catches cobbles & medium grains, but misses fine pebbles
    expect(s1.cobbleRecall).toBe(1.0);
    expect(s1.fineRecall).toBe(0.0);

    // 4x baseline catches fine pebbles & medium grains, but loses ALL large cobbles -> huge D50/D84 error!
    expect(s4.fineRecall).toBe(1.0);
    expect(s4.cobbleRecall).toBe(0.0);
    expect(s4.d50Err).toBeGreaterThan(0.4);
    expect(s4.d84Err).toBeGreaterThan(0.5);

    // Multi-scale (1x + 2x + 4x) gets BOTH fine pebbles AND large cobbles!
    expect(sMulti.fineRecall).toBe(1.0);
    expect(sMulti.mediumRecall).toBe(1.0);
    expect(sMulti.cobbleRecall).toBe(1.0);
    expect(sMulti.pq).toBeGreaterThan(0.9);
    expect(sMulti.pq).toBeGreaterThan(s1.pq);
    expect(sMulti.pq).toBeGreaterThan(s2.pq);
    expect(sMulti.pq).toBeGreaterThan(s4.pq);

    // PSD & Sauter mean errors stay tightly accurate (< 3%!)
    expect(sMulti.d16Err).toBeLessThan(0.03);
    expect(sMulti.d50Err).toBeLessThan(0.03);
    expect(sMulti.d84Err).toBeLessThan(0.03);
    expect(sMulti.sauterErr).toBeLessThan(0.03);

    // Also verify protected-cobble tile skipping skips interior tiles while never skipping cobble edges
    const need4 = buildProtectedCobbleTileTest(
      lvl1.masks,
      lvl1.width,
      lvl1.height,
      lvl1.grains,
      refW,
      refH,
      'cpsam',
    );
    expect(need4).not.toBeNull();
    // Interior sub-region of each of the 4 cobbles is skipped; cobble edges always run
    for (const c of gtMeta.filter((g) => g.classKind === 'cobble')) {
      const cx4 = c.cx * refScale;
      const cy4 = c.cy * refScale;
      expect(need4!(cx4 - 64, cy4 - 64, cx4 + 64, cy4 + 64)).toBe(false);
      expect(need4!(cx4 - c.rx * refScale - 20, cy4 - 64, cx4 - c.rx * refScale + 40, cy4 + 64)).toBe(true);
    }
    // For a larger boulder (r=100 at 1x -> 800 px diameter at 4x), full 256x256 CP-SAM tiles are skipped
    const boulderMask = new Int32Array(origW * origH);
    for (let y = 0; y < origH; y++) {
      for (let x = 0; x < origW; x++) {
        if ((x - 256) ** 2 + (y - 256) ** 2 <= 100 ** 2) boulderMask[y * origW + x] = 1;
      }
    }
    const needBoulder = buildProtectedCobbleTileTest(
      boulderMask,
      origW,
      origH,
      computeGrainMorphometrics(boulderMask, origW, origH, 0),
      refW,
      refH,
      'cpsam',
    );
    let skipped = 0;
    for (let y = 0; y < refH; y += 192) {
      for (let x = 0; x < refW; x += 192) {
        if (!needBoulder!(x, y, Math.min(refW, x + 256), Math.min(refH, y + 256))) skipped++;
      }
    }
    expect(skipped).toBeGreaterThanOrEqual(4);
  });
});
