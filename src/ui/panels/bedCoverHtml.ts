import type { BedCover } from '../../modules/bedCover.js';
import { helpButton } from '../help.js';

/** Analysed area for display: m² or mm² when calibrated, else megapixels / px². */
export function formatAnalysedArea(c: BedCover): string {
  if (c.analysedAreaMm2 !== undefined) {
    const m2 = c.analysedAreaMm2 / 1e6;
    return m2 >= 0.01 ? `${m2 >= 10 ? m2.toFixed(1) : m2.toFixed(2)} m²` : `${Math.round(c.analysedAreaMm2).toLocaleString('en-US')} mm²`;
  }
  return c.analysedAreaPx >= 1e5 ? `${(c.analysedAreaPx / 1e6).toFixed(2)} MP` : `${Math.round(c.analysedAreaPx).toLocaleString('en-US')} px²`;
}

const PARTS: ReadonlyArray<{
  key: keyof Pick<BedCover, 'countedPct' | 'belowCutoffPct' | 'edgeGrainsPct' | 'outsideRoiGrainsPct' | 'noGrainPct'>;
  label: string;
  color: string;
}> = [
  { key: 'countedPct', label: 'Counted grains', color: 'var(--accent)' },
  { key: 'belowCutoffPct', label: 'Grains below the size cutoff', color: 'var(--warning)' },
  { key: 'edgeGrainsPct', label: 'Grains touching the photo edge (not counted)', color: 'var(--border-strong)' },
  { key: 'outsideRoiGrainsPct', label: 'Grains mostly outside the ROI (not counted)', color: 'var(--text-secondary)' },
  { key: 'noGrainPct', label: 'No grain detected (left over)', color: 'repeating-linear-gradient(45deg, transparent 0 2px, var(--border-strong) 2px 3px)' },
];

/**
 * "Bed cover" block for the dashboard: a stacked bar and the four shares of the analysed area
 * (inside the ROI, outside exclusions). `scope` words the heading for a photo or a whole site.
 */
export function renderBedCoverHtml(c: BedCover | null | undefined, scope: 'photo' | 'site'): string {
  if (!c || !(c.analysedAreaPx > 0)) return '';
  const pct = (v: number): string => `${v.toFixed(1)}%`;
  const bar = PARTS.filter((p) => c[p.key] > 0)
    .map((p) => `<span style="width:${c[p.key].toFixed(3)}%;background:${p.color};" title="${p.label}: ${pct(c[p.key])}"></span>`)
    .join('');
  const rows = PARTS.map(
    (p) =>
      `<tr><th scope="row"><span class="bed-cover-swatch" style="background:${p.color};"></span>${p.label}</th><td>${pct(c[p.key])}</td></tr>`,
  ).join('');
  const fineShare = c.belowCutoffPct + c.noGrainPct;
  return `<div class="bed-cover" data-bed-cover>
    <div class="row-between"><strong>Bed cover ${helpButton('bedCover')}</strong><span class="field-hint">${scope === 'site' ? 'all included photos, ' : ''}analysed area ${formatAnalysedArea(c)}</span></div>
    <div class="bed-cover-bar" role="img" aria-label="Counted grains ${pct(c.countedPct)}, below cutoff ${pct(c.belowCutoffPct)}, touching the photo edge ${pct(c.edgeGrainsPct)}, mostly outside the ROI ${pct(c.outsideRoiGrainsPct)}, no grain detected ${pct(c.noGrainPct)}">${bar}</div>
    <table class="stats-table"><tbody>${rows}</tbody></table>
    <p class="field-hint">Share of the analysed area (inside the ROI, outside exclusions). No grain detected is sand and fines, grains too small to resolve, gaps and shadows between grains, and any grain the model missed. Below the cutoff + no grain detected = <strong>${pct(fineShare)}</strong>: an upper estimate of the bed surface finer than the cutoff (by visible area, not by count or weight).</p>
  </div>`;
}
