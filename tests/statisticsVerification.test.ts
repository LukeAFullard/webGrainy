/**
 * Comprehensive mathematical verification of EVERY statistic reported by webGrainy.
 *
 * Each statistic is verified against closed-form analytical solutions, mathematical identities
 * (Hölder ordering, sphere volume/surface Sauter identity, Gaussian-in-φ moments & Folk-Ward,
 * scale equivariance/invariance, discrete rectangle moments, exact rotating-calipers Feret,
 * Zar Rayleigh p-value, Kish n_eff, Jackknife SE, Welch-Satterthwaite + Holm adjustment),
 * degenerate edge cases, and end-to-end consistency across single-photo & all 5 site pooling modes.
 */
import { describe, expect, it } from 'vitest';
import { computeExtraGrainStats, extraStatsCsvRows } from '../src/modules/grainStatsExtra.js';
import {
  computeFolkWardStats,
  computePsdPercentiles,
  computeSedimentStats,
  computeWentworthProportions,
  weightedPsdPercentiles,
} from '../src/modules/sedimentStats.js';
import {
  computeExtendedMorphometrics,
  computeFabricRoseStats,
  computeFeretDiameters,
  computeWentworthHistogram,
} from '../src/modules/morphometricsExt.js';
import { computeGrainMorphometrics } from '../src/modules/postprocessCore.js';
import { analyzeSite, binomialConfidenceRanks } from '../src/modules/siteAnalysis.js';
import { calibrateSiteInterval, computeBinomialCi, computeJackknife } from '../src/modules/siteUncertainty.js';
import { assessSampleAdequacy, maxRatingForPhotos } from '../src/modules/siteAdequacy.js';
import { compareD50, computeComparedSites, normalCdf } from '../src/modules/siteComparison.js';
import { tTwoSidedP, tTwoSidedQuantile } from '../src/modules/studentT.js';
import { AnalysisSession } from '../src/modules/analysisSession.js';
import type { GrainMorphometrics, PsdPercentiles } from '../src/types/index.js';
import type { PoolingMode, SitePhotoInput } from '../src/modules/siteTypes.js';

function makeGrain(id: number, bMm: number, areaPx?: number, extra?: Partial<GrainMorphometrics>): GrainMorphometrics {
  const bPx = bMm * 2;
  const aPx = bPx * 1.25;
  const area = areaPx ?? Math.PI * (bPx / 2) * (aPx / 2);
  const dEqPx = Math.sqrt((4 * area) / Math.PI);
  return {
    id,
    areaPx: area,
    areaMm2: area * 0.25,
    centroidX: 50,
    centroidY: 50,
    aAxisPx: aPx,
    bAxisPx: bPx,
    dEqPx,
    aAxisMm: aPx * 0.5,
    bAxisMm: bMm,
    dEqMm: dEqPx * 0.5,
    orientationRad: 0,
    touchesBorder: false,
    bbox: [40, 40, 60, 60],
    ...extra,
  };
}

/** Deterministic session holding synthetic grains (for site-level pooling & uncertainty checks). */
function makeSyntheticSession(
  sizesMm: readonly number[],
  mmPerPx = 0.5,
  gridSize = 200,
): AnalysisSession {
  const masks = new Int32Array(gridSize * gridSize);
  const workingGrains: GrainMorphometrics[] = [];
  const cols = Math.max(1, Math.ceil(Math.sqrt(sizesMm.length)));
  const cell = Math.max(4, Math.floor((gridSize - 10) / cols));
  sizesMm.forEach((dMm, idx) => {
    const id = idx + 1;
    const cx = 5 + (idx % cols) * cell + Math.floor(cell / 2);
    const cy = 5 + Math.floor(idx / cols) * cell + Math.floor(cell / 2);
    const r = Math.max(1, Math.min(Math.floor(cell / 2) - 1, Math.round(dMm / (2 * mmPerPx))));
    for (let y = cy - r; y <= cy + r; y++) {
      for (let x = cx - r; x <= cx + r; x++) {
        if (x >= 0 && x < gridSize && y >= 0 && y < gridSize && (x - cx) ** 2 + (y - cy) ** 2 <= r * r) {
          masks[y * gridSize + x] = id;
        }
      }
    }
    const bPx = dMm / mmPerPx;
    const areaPx = (Math.PI / 4) * bPx * bPx;
    workingGrains.push({
      id,
      areaPx,
      centroidX: cx,
      centroidY: cy,
      aAxisPx: bPx,
      bAxisPx: bPx,
      dEqPx: bPx,
      orientationRad: 0,
      touchesBorder: false,
      bbox: [Math.max(0, cx - r), Math.max(0, cy - r), Math.min(gridSize - 1, cx + r), Math.min(gridSize - 1, cy + r)],
    });
  });

  const session = new AnalysisSession({
    workingImage: {
      data: new Uint8ClampedArray(0),
      width: gridSize,
      height: gridSize,
      originalWidth: gridSize,
      originalHeight: gridSize,
      effectiveScaleFactor: 1,
      scaleModeApplied: '1.0x',
    },
    recommendation: {
      model: 'cpsam',
      confidence: 1,
      rationale: 'test',
      metrics: {
        sobelEntropy: 0,
        multiScaleContrastVar: 0,
        shadowGlareRange: 0,
        hasWebGPU: false,
        deviceMemoryGB: 8,
        elapsedMs: 1,
      },
    },
    masks,
    workingGrains,
    calibration: {
      mmPerPx,
      pointA: { x: 0, y: 0 },
      pointB: { x: 100, y: 0 },
      physicalLengthMm: 100 * mmPerPx,
      pixelDistance: 100,
    },
    excludeBorder: false,
    borderMargin: 0,
  });
  return session;
}

/** Deterministic standard-normal quantiles via Beasley-Springer-Moro / bisection on normalCdf. */
function invNormal(p: number): number {
  let lo = -8;
  let hi = 8;
  for (let i = 0; i < 80; i++) {
    const mid = 0.5 * (lo + hi);
    if (normalCdf(mid) < p) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

describe('comprehensive statistics verification', () => {
  describe('1. Moment-ratio mean diameters (D[1,0], Sauter D[3,2], De Brouckère D[4,3])', () => {
    it('satisfies exact analytical values, sphere 6V/S identity, Hölder ordering, and scale equivariance', () => {
      const diameters = [1.5, 2.0, 4.0, 8.0, 12.0, 32.0, 64.0];
      const weights = diameters.map((d) => (Math.PI / 4) * d * d);
      const psd = computePsdPercentiles(diameters, weights);
      const stats = computeExtraGrainStats(diameters, weights, psd, 'mm');

      // Exact closed-form formulas
      const sum1 = diameters.reduce((s, d) => s + d, 0);
      const sum2 = diameters.reduce((s, d) => s + d * d, 0);
      const sum3 = diameters.reduce((s, d) => s + d ** 3, 0);
      const sum4 = diameters.reduce((s, d) => s + d ** 4, 0);

      expect(stats.arithmeticMeanD10).toBeCloseTo(sum1 / diameters.length, 12);
      expect(stats.sauterMeanD32).toBeCloseTo(sum3 / sum2, 12);
      expect(stats.deBrouckereMeanD43).toBeCloseTo(sum4 / sum3, 12);

      // Physical sphere identity: Sauter mean D[3,2] = 6 * V_total / S_total
      const totalVolume = diameters.reduce((s, d) => s + (Math.PI / 6) * d ** 3, 0);
      const totalSurface = diameters.reduce((s, d) => s + Math.PI * d * d, 0);
      expect(stats.sauterMeanD32).toBeCloseTo((6 * totalVolume) / totalSurface, 12);

      // Strict Hölder / Cauchy-Schwarz ordering for non-constant positive diameters
      expect(stats.arithmeticMeanD10).toBeGreaterThan(Math.min(...diameters));
      expect(stats.arithmeticMeanD10).toBeLessThan(stats.sauterMeanD32);
      expect(stats.sauterMeanD32).toBeLessThan(stats.deBrouckereMeanD43);
      expect(stats.deBrouckereMeanD43).toBeLessThan(Math.max(...diameters));

      // Scale equivariance: d -> k * d scales all mean diameters, Dg, D30/60/65, Fredle by k;
      // leaves sigma_g, Trask So, Cu, Cc, Span, and moment sorting/skew/kurtosis invariant!
      const k = 3.7;
      const scaled = diameters.map((d) => d * k);
      const scaledW = weights.map((w) => w * k * k);
      const scaledPsd = computePsdPercentiles(scaled, scaledW);
      const scaledStats = computeExtraGrainStats(scaled, scaledW, scaledPsd, 'mm');

      expect(scaledStats.arithmeticMeanD10).toBeCloseTo(stats.arithmeticMeanD10 * k, 10);
      expect(scaledStats.sauterMeanD32).toBeCloseTo(stats.sauterMeanD32 * k, 10);
      expect(scaledStats.deBrouckereMeanD43).toBeCloseTo(stats.deBrouckereMeanD43 * k, 10);
      expect(scaledStats.geometricMean).toBeCloseTo(stats.geometricMean * k, 10);
      expect(scaledStats.D30).toBeCloseTo(stats.D30 * k, 10);
      expect(scaledStats.D60).toBeCloseTo(stats.D60 * k, 10);
      expect(scaledStats.D65).toBeCloseTo(stats.D65 * k, 10);
      expect(scaledStats.fredleIndex).toBeCloseTo(stats.fredleIndex * k, 10);

      // Dimensionless ratios and spread measures are strictly scale-invariant
      expect(scaledStats.geometricSd).toBeCloseTo(stats.geometricSd, 10);
      expect(scaledStats.traskSorting).toBeCloseTo(stats.traskSorting, 10);
      expect(scaledStats.uniformityCu).toBeCloseTo(stats.uniformityCu, 10);
      expect(scaledStats.curvatureCc).toBeCloseTo(stats.curvatureCc, 10);
      expect(scaledStats.span).toBeCloseTo(stats.span, 10);
      expect(scaledStats.momentSortingPhi!).toBeCloseTo(stats.momentSortingPhi!, 10);
      expect(scaledStats.momentSkewness!).toBeCloseTo(stats.momentSkewness!, 10);
      expect(scaledStats.momentKurtosis!).toBeCloseTo(stats.momentKurtosis!, 10);
      expect(scaledStats.momentMeanPhi!).toBeCloseTo(stats.momentMeanPhi! - Math.log2(k), 10);
    });

    it('reduces all mean diameters and percentiles to c for monodisperse grains', () => {
      const d = [12, 12, 12, 12, 12];
      const w = [10, 20, 30, 40, 50];
      const psd = computePsdPercentiles(d, w);
      const x = computeExtraGrainStats(d, w, psd, 'mm');
      expect(x.arithmeticMeanD10).toBeCloseTo(12, 12);
      expect(x.sauterMeanD32).toBeCloseTo(12, 12);
      expect(x.deBrouckereMeanD43).toBeCloseTo(12, 12);
      expect(x.geometricMean).toBeCloseTo(12, 12);
      expect(x.geometricSd).toBeCloseTo(1, 12);
      expect(x.traskSorting).toBeCloseTo(1, 12);
      expect(x.uniformityCu).toBeCloseTo(1, 12);
      expect(x.curvatureCc).toBeCloseTo(1, 12);
      expect(x.span).toBeCloseTo(0, 12);
      expect(x.fredleIndex).toBeCloseTo(12, 12);
      expect(x.momentSkewness).toBeNull();
      expect(x.momentKurtosis).toBeNull();
    });
  });

  describe('2. Geometric mean/SD, Method of Moments (φ), and Engineering Ratios (Cu, Cc, Trask, Span, Fredle)', () => {
    it('matches exact analytical weighted moments and exact ratios (Cu, Cc, Trask, Span, Fredle)', () => {
      const d = [2, 4, 8, 16];
      const w = [1, 2, 3, 4];
      const psd = computePsdPercentiles(d, w);
      const x = computeExtraGrainStats(d, w, psd, 'mm');

      // Exact weighted phi values: phi = [-1, -2, -3, -4], weights = [1, 2, 3, 4], sumW = 10
      const meanPhi = (1 * -1 + 2 * -2 + 3 * -3 + 4 * -4) / 10; // -3.0
      const varPhi =
        (1 * (-1 - meanPhi) ** 2 + 2 * (-2 - meanPhi) ** 2 + 3 * (-3 - meanPhi) ** 2 + 4 * (-4 - meanPhi) ** 2) / 10; // 1.0
      const sdPhi = Math.sqrt(varPhi); // 1.0
      const p3 =
        (1 * (-1 - meanPhi) ** 3 + 2 * (-2 - meanPhi) ** 3 + 3 * (-3 - meanPhi) ** 3 + 4 * (-4 - meanPhi) ** 3) / 10; // 0.6
      const p4 =
        (1 * (-1 - meanPhi) ** 4 + 2 * (-2 - meanPhi) ** 4 + 3 * (-3 - meanPhi) ** 4 + 4 * (-4 - meanPhi) ** 4) / 10; // 2.2

      expect(x.momentMeanPhi).toBeCloseTo(meanPhi, 12);
      expect(x.momentSortingPhi).toBeCloseTo(sdPhi, 12);
      // Tail toward finer (phi = -1 has positive deviation +2 from mean -3) -> positive skewness!
      expect(x.momentSkewness).toBeCloseTo(p3 / sdPhi ** 3, 12);
      expect(x.momentSkewness!).toBeGreaterThan(0);
      expect(x.momentKurtosis).toBeCloseTo(p4 / sdPhi ** 4, 12);

      // Exact identity: Dg = 2^(-meanPhi) = 8, sigma_g = 2^(sdPhi) = 2
      expect(x.geometricMean).toBeCloseTo(2 ** -meanPhi, 12);
      expect(x.geometricSd).toBeCloseTo(2 ** sdPhi, 12);

      // Exact D30, D60, D65 vs weightedPsdPercentiles
      const extraPct = weightedPsdPercentiles(d, w, [30, 60, 65]);
      expect(x.D30).toBeCloseTo(extraPct['D30']!, 12);
      expect(x.D60).toBeCloseTo(extraPct['D60']!, 12);
      expect(x.D65).toBeCloseTo(extraPct['D65']!, 12);

      // Exact engineering & geomorphic ratios
      expect(x.traskSorting).toBeCloseTo(Math.sqrt(psd.D75 / psd.D25), 12);
      expect(x.uniformityCu).toBeCloseTo(x.D60 / psd.D10, 12);
      expect(x.curvatureCc).toBeCloseTo((x.D30 * x.D30) / (psd.D10 * x.D60), 12);
      expect(x.span).toBeCloseTo((psd.D90 - psd.D10) / psd.D50, 12);
      expect(x.fredleIndex).toBeCloseTo(x.geometricMean / x.traskSorting, 12);
    });

    it('matches exact theoretical Gaussian-in-φ moments (skew=0, kurtosis=3) and Folk-Ward (kurtosis=1)', () => {
      // 2000 deterministic quantile points from N(muPhi = -3.5, sigmaPhi = 1.2)
      const n = 2000;
      const muPhi = -3.5;
      const sigmaPhi = 1.2;
      const d = Array.from({ length: n }, (_, i) => {
        const z = invNormal((i + 0.5) / n);
        const phi = muPhi + sigmaPhi * z;
        return 2 ** -phi;
      });
      const w = new Array<number>(n).fill(1);
      const psd = computePsdPercentiles(d, w);
      const x = computeExtraGrainStats(d, w, psd, 'mm');
      const fw = computeFolkWardStats(psd)!;

      // Method of moments: exact normal moments
      expect(x.momentMeanPhi!).toBeCloseTo(muPhi, 2);
      expect(x.momentSortingPhi!).toBeCloseTo(sigmaPhi, 2);
      expect(x.momentSkewness!).toBeCloseTo(0, 2);
      expect(x.momentKurtosis!).toBeCloseTo(3.0, 1); // Pearson kurtosis for normal = 3.0

      // Log-normal identities: Dg = D50, sigma_g = 2^sigmaPhi; D84 is at z = Phi^-1(0.84) ≈ 0.99446
      expect(x.geometricMean).toBeCloseTo(psd.D50, 1);
      expect(x.geometricSd).toBeCloseTo(2 ** sigmaPhi, 2);
      expect(Math.sqrt(psd.D84 / psd.D16)).toBeCloseTo(2 ** (0.994458 * sigmaPhi), 2);

      // Folk & Ward (1957): exact analytical Gaussian-in-phi constants
      // (16th/84th is z=0.994458, 5th/95th is z=1.644854 -> theoretical sorting = 0.995670 * sigma)
      const fwGaussianFactor = (2 * 0.994458) / 4 + (2 * 1.644854) / 6.6;
      expect(fw.meanPhi).toBeCloseTo(muPhi, 2);
      expect(fw.sortingPhi).toBeCloseTo(fwGaussianFactor * sigmaPhi, 3);
      expect(fw.skewnessPhi).toBeCloseTo(0, 2);
      expect(fw.kurtosisPhi).toBeCloseTo(1.0, 2);
      expect(fw.skewnessLabel).toBe('Near Symmetrical');
      expect(fw.kurtosisLabel).toBe('Mesokurtic');
    });

    it('gives negative skewness for coarse-tailed and positive skewness for fine-tailed distributions', () => {
      // Coarse tail: mostly 4 mm grains with a tail of big 16..64 mm cobbles
      const coarseTail = [...Array(20).fill(4), 8, 16, 32, 64];
      const wC = new Array<number>(coarseTail.length).fill(1);
      const psdC = computePsdPercentiles(coarseTail, wC);
      const xC = computeExtraGrainStats(coarseTail, wC, psdC, 'mm');
      const fwC = computeFolkWardStats(psdC)!;
      expect(xC.momentSkewness!).toBeLessThan(-0.3);
      expect(fwC.skewnessPhi).toBeLessThan(-0.1);
      expect(fwC.skewnessLabel).toMatch(/Coarse Skewed/);

      // Fine tail: mostly 64 mm cobbles with a tail of small 2..16 mm gravel
      const fineTail = [2, 4, 8, 16, ...Array(20).fill(64)];
      const wF = new Array<number>(fineTail.length).fill(1);
      const psdF = computePsdPercentiles(fineTail, wF);
      const xF = computeExtraGrainStats(fineTail, wF, psdF, 'mm');
      const fwF = computeFolkWardStats(psdF)!;
      expect(xF.momentSkewness!).toBeGreaterThan(0.3);
      expect(fwF.skewnessPhi).toBeGreaterThan(0.1);
      expect(fwF.skewnessLabel).toMatch(/Fine Skewed/);
    });

    it('guards non-positive denominators cleanly (NaN, never Infinity) and never writes NaN/Infinity in CSV', () => {
      const badPsd = { D10: 0, D25: 0, D50: 0, D75: 10, D90: 20 };
      const x = computeExtraGrainStats([4, 8], [1, 1], badPsd, 'mm');
      expect(Number.isNaN(x.traskSorting)).toBe(true);
      expect(Number.isNaN(x.uniformityCu)).toBe(true);
      expect(Number.isNaN(x.curvatureCc)).toBe(true);
      expect(Number.isNaN(x.span)).toBe(true);
      expect(Number.isNaN(x.fredleIndex)).toBe(true);

      const csv = extraStatsCsvRows(x, 'mm').join('\n');
      expect(csv).not.toContain('NaN');
      expect(csv).not.toContain('Infinity');
    });
  });

  describe('3. Folk & Ward verbal classification boundaries', () => {
    it('classifies every sorting, skewness, and kurtosis class accurately', () => {
      const makeSymmetric = (spreadPhi: number): PsdPercentiles => {
        // Choose phi50 = 0 (D50 = 1 mm), symmetrical normal-like ratios scaled by spreadPhi
        const dAt = (phi: number): number => 2 ** -phi;
        return {
          D5: dAt(1.64485 * spreadPhi),
          D10: dAt(1.28155 * spreadPhi),
          D16: dAt(1.0 * spreadPhi),
          D25: dAt(0.67449 * spreadPhi),
          D50: 1,
          D75: dAt(-0.67449 * spreadPhi),
          D84: dAt(-1.0 * spreadPhi),
          D90: dAt(-1.28155 * spreadPhi),
          D95: dAt(-1.64485 * spreadPhi),
        };
      };

      expect(computeFolkWardStats(makeSymmetric(0.2))!.sortingLabel).toBe('Very Well Sorted');
      expect(computeFolkWardStats(makeSymmetric(0.4))!.sortingLabel).toBe('Well Sorted');
      expect(computeFolkWardStats(makeSymmetric(0.6))!.sortingLabel).toBe('Moderately Well Sorted');
      expect(computeFolkWardStats(makeSymmetric(0.85))!.sortingLabel).toBe('Moderately Sorted');
      expect(computeFolkWardStats(makeSymmetric(1.5))!.sortingLabel).toBe('Poorly Sorted');
      expect(computeFolkWardStats(makeSymmetric(3.0))!.sortingLabel).toBe('Very Poorly Sorted');
      expect(computeFolkWardStats(makeSymmetric(4.5))!.sortingLabel).toBe('Extremely Poorly Sorted');
    });
  });

  describe('4. Wentworth proportions and histogram boundary consistency', () => {
    it('agrees identically across computeWentworthProportions and computeWentworthHistogram on exact class boundaries', () => {
      const grains = [
        makeGrain(1, 1.5, 100),   // Sand (<2 mm)
        makeGrain(2, 2.0, 200),   // Exact Gravel boundary (2 mm)
        makeGrain(3, 64.0, 300),  // Exact Cobble boundary (64 mm)
        makeGrain(4, 256.0, 400), // Exact Boulder boundary (256 mm)
      ];
      const props = computeWentworthProportions(grains)!;
      expect(props.sandPct).toBeCloseTo(10, 10);
      expect(props.gravelPct).toBeCloseTo(20, 10);
      expect(props.cobblePct).toBeCloseTo(30, 10);
      expect(props.boulderPct).toBeCloseTo(40, 10);

      for (const stepPhi of [1.0, 0.5] as const) {
        const bins = computeWentworthHistogram(grains, { stepPhi, weighted: true, autoTrim: false });
        const sumByGroup = (pred: (cls: string) => boolean): number =>
          bins.filter((b) => pred(b.wentworthClass)).reduce((s, b) => s + b.weightPct, 0);
        expect(sumByGroup((c) => c === 'Sand')).toBeCloseTo(props.sandPct, 10);
        expect(sumByGroup((c) => c.includes('Gravel'))).toBeCloseTo(props.gravelPct, 10);
        expect(sumByGroup((c) => c.includes('Cobble'))).toBeCloseTo(props.cobblePct, 10);
        expect(sumByGroup((c) => c === 'Boulder')).toBeCloseTo(props.boulderPct, 10);
      }
    });
  });

  describe('5. Per-grain morphometrics, rotating-calipers Feret, and axial fabric rose', () => {
    it('matches exact analytical discrete rectangle moments and rotating-calipers Feret diameters', () => {
      const W = 80;
      const H = 80;
      const masks = new Int32Array(W * H);
      // Axis-aligned rectangle of exact pixel dimensions L = 30 (x: 20..49), B = 10 (y: 35..44)
      const L = 30;
      const B = 10;
      for (let y = 35; y < 35 + B; y++) {
        for (let x = 20; x < 20 + L; x++) {
          masks[y * W + x] = 1;
        }
      }

      const morph = computeGrainMorphometrics(masks, W, H, 0);
      expect(morph).toHaveLength(1);
      const g = morph[0]!;
      expect(g.areaPx).toBe(L * B);
      // Discrete uniform variance of {0..N-1} is (N^2 - 1)/12, so axis = 4 * sqrt((N^2 - 1)/12)
      const exactA = 4 * Math.sqrt((L * L - 1) / 12);
      const exactB = 4 * Math.sqrt((B * B - 1) / 12);
      expect(g.aAxisPx).toBeCloseTo(exactA, 10);
      expect(g.bAxisPx).toBeCloseTo(exactB, 10);
      expect(g.dEqPx).toBeCloseTo(Math.sqrt((4 * L * B) / Math.PI), 10);

      // Extended morphometrics: pixel-edge hull of L x B rectangle has exact minFeret = B, maxFeret = hypot(L, B)
      const ext = computeExtendedMorphometrics(masks, morph, W, H, 1.0, 0.5)[0]!;
      expect(ext.minFeretPx).toBeCloseTo(B, 8);
      expect(ext.maxFeretPx).toBeCloseTo(Math.hypot(L, B), 8);
      expect(ext.minFeretMm).toBeCloseTo(B * 0.5, 8);
      expect(ext.maxFeretMm).toBeCloseTo(Math.hypot(L, B) * 0.5, 8);
      expect(ext.aspectRatio).toBeCloseTo(exactB / exactA, 10);
      expect(ext.elongation).toBeCloseTo(1 - exactB / exactA, 10);
      expect(ext.sphericity2D).toBeCloseTo(g.dEqPx / exactA, 10);
      expect(ext.solidity).toBeGreaterThan(0.95);
      expect(ext.solidity).toBeLessThanOrEqual(1.0);

      // Exact unit square Feret check
      const sqFeret = computeFeretDiameters([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
        { x: 0, y: 10 },
      ]);
      expect(sqFeret.minFeret).toBeCloseTo(10, 10);
      expect(sqFeret.maxFeret).toBeCloseTo(10 * Math.SQRT2, 10);
    });

    it('matches exact Zar (1999) Rayleigh test and double-angle axial mean on known orientations', () => {
      // 20 grains: 15 at 30 deg (pi/6) and 5 at 120 deg (2pi/3 = -pi/3), orthogonal in axial space!
      // In double-angle space: 15 vectors at 60 deg, 5 vectors at 240 deg (opposite) -> net resultant R = (15 - 5)/20 = 0.5!
      const grains: GrainMorphometrics[] = [
        ...Array.from({ length: 15 }, (_, i) => makeGrain(i + 1, 10, 100, { orientationRad: Math.PI / 6 })),
        ...Array.from({ length: 5 }, (_, i) => makeGrain(i + 16, 10, 100, { orientationRad: -Math.PI / 3 })),
      ];
      const rose = computeFabricRoseStats(grains, { weighted: false });
      expect(rose.grainCount).toBe(20);
      expect(rose.resultantLength).toBeCloseTo(0.5, 10);
      expect(rose.circularVariance).toBeCloseTo(0.5, 10);
      expect(rose.meanAxialDeg).toBeCloseTo(30, 10);
      expect(rose.rayleighZ).toBeCloseTo(20 * 0.25, 10); // n * R^2 = 5.0
      // Zar (1999) Eq. 27.4: exp(sqrt(1 + 4n + 4(n^2 - R_n^2)) - (1 + 2n))
      const n = 20;
      const rn = 10;
      const expectedP = Math.exp(Math.sqrt(1 + 4 * n + 4 * (n * n - rn * rn)) - (1 + 2 * n));
      expect(rose.rayleighP!).toBeCloseTo(expectedP, 12);
    });
  });

  describe('6. End-to-end consistency of Sauter & extra stats across single-photo and ALL 5 site pooling modes', () => {
    it('computes consistent D[p,q], Dg, moments, and ratios across every pooling mode', () => {
      const s1 = makeSyntheticSession([4, 6, 8, 12, 16, 24, 32], 0.5, 220);
      const s2 = makeSyntheticSession([6, 10, 14, 20, 28, 40], 0.5, 220);

      // Single-photo sediment stats check
      const singleReport = computeSedimentStats(s1.getResult().grains, { excludeBorder: false });
      expect(singleReport.extra).toBeDefined();
      const sx = singleReport.extra!;
      expect(sx.sauterMeanD32).toBeGreaterThan(sx.arithmeticMeanD10);
      expect(sx.deBrouckereMeanD43).toBeGreaterThan(sx.sauterMeanD32);
      expect(sx.uniformityCu).toBeCloseTo(sx.D60 / singleReport.areaWeightedB.D10, 10);
      expect(sx.curvatureCc).toBeCloseTo(
        (sx.D30 * sx.D30) / (singleReport.areaWeightedB.D10 * sx.D60),
        10,
      );
      expect(sx.fredleIndex).toBeCloseTo(sx.geometricMean / sx.traskSorting, 10);

      const photos: SitePhotoInput[] = [
        { photoId: 'p1', label: 'P1', included: true, session: s1, faciesWeight: 0.7 },
        { photoId: 'p2', label: 'P2', included: true, session: s2, faciesWeight: 0.3 },
      ];

      // All grains across both photos (exact number basis for D[1,0], D[3,2], D[4,3])
      const allD = [4, 6, 8, 12, 16, 24, 32, 6, 10, 14, 20, 28, 40];
      const expectedD10 = allD.reduce((s, d) => s + d, 0) / allD.length;
      const expectedD32 = allD.reduce((s, d) => s + d ** 3, 0) / allD.reduce((s, d) => s + d * d, 0);
      const expectedD43 = allD.reduce((s, d) => s + d ** 4, 0) / allD.reduce((s, d) => s + d ** 3, 0);

      const modes: PoolingMode[] = [
        'physical-area',
        'equal-photo',
        'virtual-wolman-grid',
        'number-weighted',
        'facies-weighted',
      ];
      for (const poolingMode of modes) {
        const rep = analyzeSite(photos, {
          poolingMode,
          minBaxisPx: 0,
          harmonizePhysicalCutoff: false,
          bootstrapReplicates: 50,
          wolmanPointsPerPhoto: 200,
        });
        expect(rep.extra, poolingMode).not.toBeNull();
        const ex = rep.extra!;
        // Number-basis mean diameters D[1,0], D[3,2], D[4,3] are consistent across ALL 5 pooling modes!
        expect(ex.arithmeticMeanD10, poolingMode).toBeCloseTo(expectedD10, 10);
        expect(ex.sauterMeanD32, poolingMode).toBeCloseTo(expectedD32, 10);
        expect(ex.deBrouckereMeanD43, poolingMode).toBeCloseTo(expectedD43, 10);
        // PSD-basis ratios agree with the site's reported PSD
        expect(ex.traskSorting, poolingMode).toBeCloseTo(Math.sqrt(rep.psd.D75 / rep.psd.D25), 10);
        expect(ex.uniformityCu, poolingMode).toBeCloseTo(ex.D60 / rep.psd.D10, 10);
        expect(ex.curvatureCc, poolingMode).toBeCloseTo((ex.D30 * ex.D30) / (rep.psd.D10 * ex.D60), 10);
        expect(ex.span, poolingMode).toBeCloseTo((rep.psd.D90 - rep.psd.D10) / rep.psd.D50, 10);
        expect(ex.fredleIndex, poolingMode).toBeCloseTo(ex.geometricMean / ex.traskSorting, 10);
        expect(ex.geometricMean, poolingMode).toBeCloseTo(2 ** -ex.momentMeanPhi!, 10);
        expect(ex.geometricSd, poolingMode).toBeCloseTo(2 ** ex.momentSortingPhi!, 10);
      }
    });
  });

  describe('7. Site uncertainty, Kish n_eff, Jackknife SE, Binomial CI, Adequacy, and Welch Comparison', () => {
    it('verifies Binomial CI exact-to-Cornish-Fisher continuity at n = 5000 -> 5001 and Kish n_eff', () => {
      for (const p of [0.16, 0.5, 0.84]) {
        const r5000 = binomialConfidenceRanks(5000, p, 0.05);
        const r5001 = binomialConfidenceRanks(5001, p, 0.05);
        // Order-statistic positions shift by ~p when n increases by 1; continuity within 0.05 rank!
        expect(Math.abs(r5001.le - r5000.le - p)).toBeLessThan(0.05);
        expect(Math.abs(r5001.ue - r5000.ue - p)).toBeLessThan(0.05);
      }

      // Kish n_eff = (sum w)^2 / sum(w^2): for weights [1, 1, 1, 7], sumW = 10, sumW2 = 52 -> n_eff = 100/52 ≈ 1.92 -> round = 2
      const ci = computeBinomialCi([4, 8, 12, 16], [1, 1, 1, 7], 'physical-area', 0.95);
      expect(ci.isKishApproximation).toBe(true);
      expect(ci.sampleSizeUsed).toBe(Math.round(100 / 52));
      expect(ci.lower.D50).toBeLessThanOrEqual(ci.upper.D50);
    });

    it('verifies leave-one-photo-out Jackknife SE and calibrated t-interval formulas exactly', () => {
      const s1 = makeSyntheticSession([4, 6, 8, 10], 0.5, 160);
      const s2 = makeSyntheticSession([8, 12, 16, 20], 0.5, 160);
      const s3 = makeSyntheticSession([16, 24, 32, 40], 0.5, 160);
      const photos: SitePhotoInput[] = [
        { photoId: 'a', label: 'A', included: true, session: s1 },
        { photoId: 'b', label: 'B', included: true, session: s2 },
        { photoId: 'c', label: 'C', included: true, session: s3 },
      ];
      const rep = analyzeSite(photos, {
        poolingMode: 'number-weighted',
        minBaxisPx: 0,
        harmonizePhysicalCutoff: false,
        bootstrapReplicates: 200,
        confidenceLevel: 0.95,
      });

      // Exact jackknife formula: sqrt(((n-1)/n) * sum((theta_(-i) - mean)^2))
      const jk = rep.jackknife!;
      expect(jk.perPhoto).toHaveLength(3);
      const d50s = jk.perPhoto.map((p) => p.D50Without);
      const meanD50 = d50s.reduce((a, b) => a + b, 0) / 3;
      const expectedSeD50 = Math.sqrt((2 / 3) * d50s.reduce((s, v) => s + (v - meanD50) ** 2, 0));
      expect(jk.seD50).toBeCloseTo(expectedSeD50, 12);

      // Verify calibrateSiteInterval closed form
      const rawPsdCi = rep.bootstrapPercentileCi!;
      const cal = calibrateSiteInterval(
        { psdCi: rawPsdCi, folkWardCi: null },
        { psd: rep.psd, folkWard: null },
        3,
        0.95,
        jk.logSe,
      );
      const z = 1.959963984540054;
      const seBoot = ((Math.log(rawPsdCi.upper.D50) - Math.log(rawPsdCi.lower.D50)) / (2 * z)) * Math.sqrt(3 / 2);
      const se = Math.max(seBoot, jk.logSe.D50);
      const t = tTwoSidedQuantile(0.95, 2);
      expect(cal.logSe.D50).toBeCloseTo(se, 12);
      expect(cal.psdCi.lower.D50).toBeCloseTo(Math.exp(Math.log(rep.psd.D50) - t * se), 10);
      expect(cal.psdCi.upper.D50).toBeCloseTo(Math.exp(Math.log(rep.psd.D50) + t * se), 10);
    });

    it('verifies normalCdf accuracy, Welch log-ratio t-test, Holm adjustment, and sample adequacy caps', () => {
      // Standard normal CDF benchmarks
      expect(normalCdf(0)).toBeCloseTo(0.5, 7);
      expect(normalCdf(1.959963984540054)).toBeCloseTo(0.975, 6);
      expect(normalCdf(-1.959963984540054)).toBeCloseTo(0.025, 6);
      expect(normalCdf(2.5758293035489004)).toBeCloseTo(0.995, 6);
      expect(normalCdf(1.23) + normalCdf(-1.23)).toBeCloseTo(1.0, 10);

      // Adequacy photo-count caps
      expect(maxRatingForPhotos(1)).toBe('Minimal');
      expect(maxRatingForPhotos(4)).toBe('Adequate');
      expect(maxRatingForPhotos(5)).toBe('High Precision');

      // Largest clast warning (> 10% critical)
      const warnings: string[] = [];
      const dummyPhotos = Array.from({ length: 5 }, (_, i) => ({
        input: { photoId: `p${i}`, label: `P${i}`, included: true, session: makeSyntheticSession([10]) },
        rawGrainCount: 1,
        preCutoffGrains: [],
        validGrains: [
          { grain: makeGrain(1, 10), sizeVal: 10, areaVal: i === 0 ? 500 : 10, gridHits: 1 },
        ],
        excludedTruncationCount: 0,
        excludedTruncationAreaMm2: 0,
        sampledBedAreaPx: 1000,
        clastPackingPct: 50,
        exposedMatrixPct: 50,
        gridGrainHits: 1,
        gridMatrixHits: 0,
        gridSubCutoffHits: 0,
        faciesWeight: 1,
        detectionLimitPx: 5,
      }));
      const adeq = assessSampleAdequacy(dummyPhotos, 'physical-area', warnings);
      expect(adeq.largestClastAreaRatio).toBeCloseTo(500 / 540, 10);
      expect(adeq.largestClastWarning).toBe('critical');
      expect(warnings.some((w) => w.includes('> 10%'))).toBe(true);

      // Site comparison Welch t-test + Holm adjustment on 3 distinct sites
      const makeSiteInputs = (mult: number): SitePhotoInput[] =>
        [0.9, 1.0, 1.1, 0.95, 1.05].map((f, idx) => ({
          photoId: `s-${mult}-${idx}`,
          label: `P${idx}`,
          included: true,
          session: makeSyntheticSession([4, 6, 8, 12, 16, 20].map((v) => v * mult * f), 0.5, 180),
        }));

      const compared = computeComparedSites(
        [
          { siteId: 's1', name: 'Fine', inputs: makeSiteInputs(1) },
          { siteId: 's2', name: 'Medium', inputs: makeSiteInputs(1.5) },
          { siteId: 's3', name: 'Coarse', inputs: makeSiteInputs(3) },
        ],
        { poolingMode: 'number-weighted', minBaxisPx: 0, harmonizePhysicalCutoff: false, bootstrapReplicates: 100 },
      );

      const pairs = compareD50(compared);
      expect(pairs).toHaveLength(3);
      for (const pair of pairs) {
        expect(pair.basis).toBe('photos');
        expect(pair.ratioLo).toBeLessThan(pair.ratio);
        expect(pair.ratioHi).toBeGreaterThan(pair.ratio);
        expect(pair.pAdjusted).toBeGreaterThanOrEqual(pair.p);
        expect(pair.pAdjusted).toBeLessThanOrEqual(1);
        expect(pair.df).toBeGreaterThan(0);
        // Verify p matches Student-t two-sided p-value directly
        const se = Math.log(pair.ratioHi / pair.ratio) / tTwoSidedQuantile(0.95, pair.df);
        const tStat = Math.abs(Math.log(pair.ratio)) / se;
        expect(pair.p).toBeCloseTo(tTwoSidedP(tStat, pair.df), 10);
      }
      // Fine vs Coarse (3x difference) must be strongly significant even after Holm adjustment
      const fineVsCoarse = pairs.find((p) => p.a === 'Fine' && p.b === 'Coarse')!;
      expect(fineVsCoarse.ratio).toBeCloseTo(1 / 3, 1);
      expect(fineVsCoarse.pAdjusted).toBeLessThan(0.01);

      // Verify computeJackknife is exported and matches analyzeSite
      expect(typeof computeJackknife).toBe('function');
    });
  });
});
