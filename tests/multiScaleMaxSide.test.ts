import { describe, expect, it } from 'vitest';
import {
  MAX_MULTI_SCALE_SIDE,
  MULTI_SCALE_MAX_SIDE_CHOICES,
  multiScaleSideCap,
  planMultiScaleLevels,
  SAFE_MULTI_SCALE_SIDE,
} from '../src/modules/multiScaleFusion.js';
import { sanitizeProvenance } from '../src/modules/archiveSanitize.js';
import { buildAnalysisProvenance } from '../src/modules/provenance.js';
import { analysisWorkingScale } from '../src/modules/siteBatch.js';
import { multiScaleSettingLabel } from '../src/modules/siteProvenance.js';
import { sanitizeAnalysisParams } from '../src/ui/savedSettings.js';
import { defaultAnalysisParams, toAnalysisConfig } from '../src/ui/state.js';
import { largePassWarning } from '../src/ui/panels/sidebar.js';
import { MAX_OVERLAY_CANVAS_PIXELS, overlayRasterSize, paintLabelOverlay } from '../src/ui/overlayRaster.js';

describe('Max pass size (multi-scale side cap)', () => {
  it('defaults to 4096 and can be raised to 6144 or 8192, never beyond', () => {
    expect(SAFE_MULTI_SCALE_SIDE).toBe(4096);
    expect(MAX_MULTI_SCALE_SIDE).toBe(8192);
    expect(MULTI_SCALE_MAX_SIDE_CHOICES).toEqual([4096, 6144, 8192]);
    expect(multiScaleSideCap('1x-2x-4x')).toBe(4096);
    expect(multiScaleSideCap('1x-2x-4x', 6144)).toBe(6144);
    expect(multiScaleSideCap('1x-2x-4x', 100_000)).toBe(8192);
    expect(multiScaleSideCap('1x-2x-4x', Number.NaN)).toBe(4096);
  });

  it('plans finer passes up to the chosen cap', () => {
    // 1.0x Full on 3000x2000: 2x = 6000, 4x = 12000.
    const at = (cap?: number) => planMultiScaleLevels(3000, 2000, 3000, 2000, '1.0x', '0.5x-1x-2x-4x', cap).map((l) => l.width);
    expect(at()).toEqual([1500, 3000, 4096]);
    expect(at(6144)).toEqual([1500, 3000, 6000]); // 4x clamped to 6144 adds < 25% over 6000: left out
    expect(at(8192)).toEqual([1500, 3000, 6000, 8192]);
    // The cap never shrinks the 1x base itself.
    expect(planMultiScaleLevels(10000, 5000, 10000, 5000, '1.0x', '1x-2x', 4096).map((l) => l.width)).toEqual([2500, 5000, 10000]);
  });

  it('converts Min size with the cap (the finest pass sets the working scale)', () => {
    expect(analysisWorkingScale(3000, 2000, '1.0x', undefined, '1x-2x-4x')).toBeCloseTo(4096 / 3000, 6);
    expect(analysisWorkingScale(3000, 2000, '1.0x', undefined, '1x-2x-4x', 8192)).toBeCloseTo(8192 / 3000, 6);
  });

  it('is remembered between visits only as one of the offered sizes', () => {
    expect(sanitizeAnalysisParams({}).multiScaleMaxSide).toBe(4096);
    expect(sanitizeAnalysisParams({ multiScaleMaxSide: 8192 }).multiScaleMaxSide).toBe(8192);
    expect(sanitizeAnalysisParams({ multiScaleMaxSide: 5000 }).multiScaleMaxSide).toBe(4096);
    expect(sanitizeAnalysisParams({ multiScaleMaxSide: '8192' }).multiScaleMaxSide).toBe(4096);
  });

  it('is passed to the analysis only with multi-scale on', () => {
    const p = { ...defaultAnalysisParams(), multiScaleMaxSide: 6144 };
    expect(toAnalysisConfig(p).multiScaleMaxSide).toBeUndefined();
    expect(toAnalysisConfig({ ...p, multiScale: '1x-2x' }).multiScaleMaxSide).toBe(6144);
  });

  it('is recorded in provenance, kept by the archive importer and shown in site settings', () => {
    const prov = buildAnalysisProvenance({ modelId: 'ig2_cpsam_fp16', multiScale: '1x-2x', multiScaleScales: [1, 2], multiScaleMaxSide: 8192 });
    expect(prov.multiScaleMaxSide).toBe(8192);
    expect(sanitizeProvenance(prov, 1)!.multiScaleMaxSide).toBe(8192);
    expect(sanitizeProvenance({ ...prov, multiScaleMaxSide: 9000 }, 1)!.multiScaleMaxSide).toBeUndefined();
    expect(sanitizeProvenance({ ...prov, multiScaleMaxSide: 6144.5 }, 1)!.multiScaleMaxSide).toBeUndefined();
    expect(multiScaleSettingLabel(prov)).toBe('1x-2x (max pass 8192 px)');
    // Analyses from before the setting existed always used 4096.
    const { multiScaleMaxSide: _drop, ...old } = prov;
    expect(multiScaleSettingLabel(old)).toBe('1x-2x (max pass 4096 px)');
    expect(multiScaleSettingLabel(undefined)).toBe('off');
  });

  it('warns with memory figures for the larger sizes', () => {
    expect(largePassWarning(8192)).toMatch(/about 3\.0 GB .*about 0\.8 GB at 4096 px/);
    expect(largePassWarning(8192)).toMatch(/Phones and tablets/);
  });
});

describe('grain overlay above the browser canvas limit', () => {
  it('keeps small overlays full size and shrinks large ones under the limit', () => {
    expect(overlayRasterSize(4096, 3072)).toEqual({ width: 4096, height: 3072 });
    const big = overlayRasterSize(8192, 6144);
    expect(big.width * big.height).toBeLessThanOrEqual(MAX_OVERLAY_CANVAS_PIXELS);
    expect(big.width / big.height).toBeCloseTo(8192 / 6144, 2);
    const strip = overlayRasterSize(40000, 100);
    expect(strip.width).toBeLessThanOrEqual(16384);
  });

  it('paints nearest mask pixels, hatching excluded grains', () => {
    // 4x2 mask -> 2x1 overlay.
    const masks = Int32Array.from([1, 1, 2, 2, 1, 1, 0, 0]);
    const out = new Uint8ClampedArray(2 * 1 * 4);
    paintLabelOverlay(masks, 4, 2, out, 2, 1, (id) => (id === 1 ? [10, 20, 30] : null));
    // Pixel (0,0) samples mask (1,1)=1; pixel (1,0) samples mask (3,1)=0 -> transparent.
    expect(Array.from(out)).toEqual([10, 20, 30, 255, 0, 0, 0, 0]);
    const same = new Uint8ClampedArray(4 * 2 * 4);
    paintLabelOverlay(masks, 4, 2, same, 4, 2, (id) => (id === 1 ? [10, 20, 30] : null));
    expect(same[2 * 4 + 0]).toBe(140); // grain 2 excluded: grey
    expect(same[0 * 4 + 3]).toBe(255);
    expect(same[6 * 4 + 3]).toBe(0);
  });
});
