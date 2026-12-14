import { describe, expect, it } from 'vitest';
import { bedCoverCsvRows, computeBedCover, poolBedCover, type BedCover } from '../src/modules/bedCover.js';
import { AnalysisSession } from '../src/modules/analysisSession.js';
import { computeGrainMorphometrics } from '../src/modules/postprocessCore.js';
import { analyzeSite } from '../src/modules/siteAnalysis.js';
import { exportSiteSummaryCsv } from '../src/modules/siteExportFormats.js';
import type { SitePhotoInput } from '../src/modules/siteTypes.js';
import { renderBedCoverHtml } from '../src/ui/panels/bedCoverHtml.js';

const w = 200;
const h = 200;

function makeSession(): AnalysisSession {
  const masks = new Int32Array(w * h);
  const square = (id: number, x0: number, y0: number, side: number): void => {
    for (let y = y0; y < y0 + side; y++) for (let x = x0; x < x0 + side; x++) masks[y * w + x] = id;
  };
  square(1, 20, 20, 40); // counted
  square(2, 80, 80, 50); // counted
  square(3, 100, 20, 8); // below a 20 px cutoff
  square(4, 0, 170, 30); // touches the photo edge
  square(5, 140, 140, 30); // straddles the exclusion below: centre inside it
  return new AnalysisSession({
    workingImage: { data: new Uint8ClampedArray(0), width: w, height: h, originalWidth: w, originalHeight: h, effectiveScaleFactor: 1, scaleModeApplied: 'full' } as never,
    recommendation: { model: 'unet', confidence: 1, reason: 't', metrics: {} } as never,
    masks,
    workingGrains: computeGrainMorphometrics(masks, w, h, 2),
  });
}

const sum = (c: BedCover): number => c.countedPct + c.belowCutoffPct + c.edgeGrainsPct + c.outsideRoiGrainsPct + c.noGrainPct;

describe('bed cover', () => {
  it('splits the whole photo pixel by pixel without an ROI', () => {
    const s = makeSession();
    const c = s.getBedCover('bAxis', { minBaxisPx: 20 });
    expect(c.analysedAreaPx).toBe(40000);
    expect(c.countedPct).toBeCloseTo(((1600 + 2500 + 900) / 40000) * 100, 9); // grain 5 is counted without an ROI
    expect(c.belowCutoffPct).toBeCloseTo((64 / 40000) * 100, 9);
    expect(c.edgeGrainsPct).toBeCloseTo((900 / 40000) * 100, 9); // grain 4 at the edge
    expect(c.outsideRoiGrainsPct).toBe(0);
    expect(c.noGrainPct).toBeCloseTo(((40000 - 1600 - 2500 - 64 - 900 - 900) / 40000) * 100, 9);
    expect(sum(c)).toBeCloseTo(100, 9);
    // No cutoff: the small grain counts.
    expect(s.getBedCover('bAxis').belowCutoffPct).toBe(0);
    // Statistics carry it, and the summary CSV writes it.
    const stats = s.getStats('bAxis', { minBaxisPx: 20 });
    expect(stats.bedCover).toEqual(c);
    const csv = s.exportSummaryCsv('bAxis', { minBaxisPx: 20 });
    expect(csv).toContain('bed_cover,no_grain_detected_pct,');
    expect(csv).toMatch(/bed_cover,below_cutoff_or_no_grain_pct,(\d+\.?\d*),%/);
  });

  it('counts only analysed pixels with an exclusion, including the inside parts of left-out grains', () => {
    const s = makeSession();
    // Excludes x >= 150, y >= 150: grain 5 (140..169) has its centre inside, so it is left out,
    // but its 10-px strips outside the exclusion are still grain, not "no grain".
    const roi = { exclusionPolygons: [[{ x: 150, y: 150 }, { x: 200, y: 150 }, { x: 200, y: 200 }, { x: 150, y: 200 }]], exclusionStrokes: [] };
    s.setRoiConfig(roi);
    const c = s.getBedCover('bAxis', { minBaxisPx: 20 });
    const analysed = 40000 - 2500;
    expect(c.analysedAreaPx).toBeCloseTo(analysed, -1);
    const grain5Inside = 900 - 400;
    expect(c.edgeGrainsPct).toBeCloseTo((900 / c.analysedAreaPx) * 100, 1);
    expect(c.outsideRoiGrainsPct).toBeCloseTo((grain5Inside / c.analysedAreaPx) * 100, 1);
    expect(c.countedPct).toBeCloseTo(((1600 + 2500) / c.analysedAreaPx) * 100, 1);
    expect(sum(c)).toBeCloseTo(100, 9);
    // Calibrated: the area in mm² too.
    s.setCalibration({ mmPerPx: 0.5, pointA: { x: 0, y: 0 }, pointB: { x: 10, y: 0 }, physicalLengthMm: 5, pixelDistance: 10 });
    expect(s.getBedCover('bAxis', { minBaxisPx: 20 }).analysedAreaMm2).toBeCloseTo(c.analysedAreaPx * 0.25, 6);

    // The site report gives the same split with the same cutoff, per photo and pooled.
    const report = analyzeSite([{ photoId: 'a', label: 'a', included: true, session: s, roiConfig: roi }] as SitePhotoInput[], {
      poolingMode: 'number-weighted', unit: 'px', minBaxisPx: 20, bootstrapReplicates: 20,
    });
    const site = report.perPhoto[0]!.bedCover!;
    expect(site.countedPct).toBeCloseTo(c.countedPct, 9);
    expect(site.belowCutoffPct).toBeCloseTo(c.belowCutoffPct, 9);
    expect(site.noGrainPct).toBeCloseTo(c.noGrainPct, 9);
    expect(site.edgeGrainsPct).toBeCloseTo(c.edgeGrainsPct, 9);
    expect(site.outsideRoiGrainsPct).toBeCloseTo(c.outsideRoiGrainsPct, 9);
    expect(report.bedCover!.noGrainPct).toBeCloseTo(c.noGrainPct, 9);
    return exportSiteSummaryCsv(report).text().then((csv) => {
      expect(csv).toContain('site_bed_cover,no_grain_detected_pct,');
      expect(csv).toContain('a|bed_cover_no_grain_detected_pct');
    });
  });

  it('pools photos weighted by analysed area', () => {
    const a: BedCover = { analysedAreaPx: 100, analysedAreaMm2: 300, countedPct: 50, belowCutoffPct: 10, edgeGrainsPct: 0, outsideRoiGrainsPct: 0, noGrainPct: 40 };
    const b: BedCover = { analysedAreaPx: 900, analysedAreaMm2: 100, countedPct: 90, belowCutoffPct: 0, edgeGrainsPct: 0, outsideRoiGrainsPct: 0, noGrainPct: 10 };
    const p = poolBedCover([a, b])!;
    // Weighted by mm² (both calibrated): 300 vs 100.
    expect(p.noGrainPct).toBeCloseTo((40 * 300 + 10 * 100) / 400, 9);
    expect(p.analysedAreaMm2).toBe(400);
    // Not all calibrated: weighted by px².
    const { analysedAreaMm2: _x, ...bPx } = b;
    expect(poolBedCover([a, bPx])!.noGrainPct).toBeCloseTo((40 * 100 + 10 * 900) / 1000, 9);
    expect(poolBedCover([])).toBeNull();
    expect(bedCoverCsvRows(a)).toContain('bed_cover,below_cutoff_or_no_grain_pct,50,%');
  });

  it('rejects masks of the wrong size', () => {
    expect(() => computeBedCover(new Int32Array(3), 2, 2, null, new Set(), new Set(), new Set(), 1)).toThrow(RangeError);
  });

  it('renders the dashboard block', () => {
    const c: BedCover = { analysedAreaPx: 1e6, analysedAreaMm2: 2.5e6, countedPct: 61.25, belowCutoffPct: 3.5, edgeGrainsPct: 3, outsideRoiGrainsPct: 2, noGrainPct: 30.25 };
    const html = renderBedCoverHtml(c, 'site');
    expect(html).toContain('2.50 m²');
    expect(html).toContain('No grain detected (left over)');
    expect(html).toContain('Grains touching the photo edge (not counted)</th><td>3.0%');
    expect(html).toContain('Grains mostly outside the ROI (not counted)</th><td>2.0%');
    expect(html).toContain('30.3%');
    expect(html).toContain('<strong>33.8%</strong>');
    expect(renderBedCoverHtml(null, 'photo')).toBe('');
  });
});
