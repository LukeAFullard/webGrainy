/**
 * Bed cover: how the analysed area of a photo (inside the ROI, outside exclusions; the whole
 * photo without an ROI) splits between grains and the rest, counted pixel by pixel on the label
 * mask. The share where no grain was found is sand and fines, grains too small to resolve, gaps
 * and shadows between grains, and any grain the model missed. With the grains below the size
 * cutoff it gives an upper estimate of how much of the bed surface is finer than the cutoff
 * (by area of the visible surface, not by count or weight).
 */

export interface BedCover {
  /** Analysed area in original-photo px². */
  analysedAreaPx: number;
  /** Analysed area in mm² (calibrated photos). */
  analysedAreaMm2?: number;
  /** % of the analysed area covered by grains that count in the statistics. */
  countedPct: number;
  /** % covered by detected grains below the size cutoff. */
  belowCutoffPct: number;
  /** % covered by grains touching the photo edge, left out of the statistics (size unknown: cut off by the frame). */
  edgeGrainsPct: number;
  /** % covered by the inside parts of grains left out as mostly outside the ROI or in an exclusion. */
  outsideRoiGrainsPct: number;
  /** % where no grain was detected. */
  noGrainPct: number;
}

/**
 * Splits the analysed area of a `width` × `height` working label mask. `valid` (1 = analysed
 * pixel; null = every pixel) is on the same grid. Grain ids in `counted` / `belowCutoff` /
 * `edge` take those categories; any other grain id was left out by the ROI or an exclusion. `effectiveScaleFactor` converts working px to
 * original-photo px; `mmPerPx` (original photo) adds the area in mm².
 */
export function computeBedCover(
  masks: Int32Array,
  width: number,
  height: number,
  valid: Uint8Array | null,
  counted: ReadonlySet<number>,
  belowCutoff: ReadonlySet<number>,
  edge: ReadonlySet<number>,
  effectiveScaleFactor: number,
  mmPerPx?: number,
): BedCover {
  const n = width * height;
  if (masks.length !== n) throw new RangeError(`Mask length ${masks.length} does not match ${width}x${height}.`);
  if (valid !== null && valid.length !== n) throw new RangeError(`Analysed-area mask length ${valid.length} does not match ${width}x${height}.`);
  // Category per grain id (0 = outside the ROI, 1 = counted, 2 = below cutoff, 3 = photo edge),
  // as an array for speed.
  let maxId = 0;
  for (const set of [counted, belowCutoff, edge]) for (const id of set) if (id > maxId) maxId = id;
  const cat = new Uint8Array(maxId + 1);
  for (const id of edge) if (id > 0) cat[id] = 3;
  for (const id of belowCutoff) if (id > 0) cat[id] = 2;
  for (const id of counted) if (id > 0) cat[id] = 1;

  let total = 0;
  let nCounted = 0;
  let nBelow = 0;
  let nEdge = 0;
  let nOutside = 0;
  for (let i = 0; i < n; i++) {
    if (valid !== null && valid[i] === 0) continue;
    total++;
    const id = masks[i]!;
    if (id <= 0) continue;
    const c = id <= maxId ? cat[id]! : 0;
    if (c === 1) nCounted++;
    else if (c === 2) nBelow++;
    else if (c === 3) nEdge++;
    else nOutside++;
  }
  const s = effectiveScaleFactor > 0 && Number.isFinite(effectiveScaleFactor) ? effectiveScaleFactor : 1;
  const analysedAreaPx = total / (s * s);
  const pct = (k: number): number => (total > 0 ? (k / total) * 100 : 0);
  return {
    analysedAreaPx,
    ...(mmPerPx !== undefined && Number.isFinite(mmPerPx) && mmPerPx > 0 ? { analysedAreaMm2: analysedAreaPx * mmPerPx * mmPerPx } : {}),
    countedPct: pct(nCounted),
    belowCutoffPct: pct(nBelow),
    edgeGrainsPct: pct(nEdge),
    outsideRoiGrainsPct: pct(nOutside),
    noGrainPct: total > 0 ? pct(total - nCounted - nBelow - nEdge - nOutside) : 0,
  };
}

/**
 * Bed cover of several photos together: each photo weighted by its analysed area (in mm² when
 * every photo has one, else in photo px²). Null without photos or analysed area.
 */
export function poolBedCover(covers: readonly BedCover[]): BedCover | null {
  if (covers.length === 0) return null;
  const inMm = covers.every((c) => c.analysedAreaMm2 !== undefined);
  const area = (c: BedCover): number => (inMm ? c.analysedAreaMm2! : c.analysedAreaPx);
  const total = covers.reduce((s, c) => s + area(c), 0);
  if (!(total > 0)) return null;
  const mean = (f: (c: BedCover) => number): number => covers.reduce((s, c) => s + f(c) * area(c), 0) / total;
  return {
    analysedAreaPx: covers.reduce((s, c) => s + c.analysedAreaPx, 0),
    ...(inMm ? { analysedAreaMm2: total } : {}),
    countedPct: mean((c) => c.countedPct),
    belowCutoffPct: mean((c) => c.belowCutoffPct),
    edgeGrainsPct: mean((c) => c.edgeGrainsPct),
    outsideRoiGrainsPct: mean((c) => c.outsideRoiGrainsPct),
    noGrainPct: mean((c) => c.noGrainPct),
  };
}

/** Summary CSV rows (`section,metric,value,unit`) for a bed cover. */
export function bedCoverCsvRows(c: BedCover, section = 'bed_cover'): string[] {
  const num = (v: number): string => (Number.isFinite(v) ? String(v) : '');
  return [
    `${section},analysed_area_px2,${num(c.analysedAreaPx)},px2`,
    ...(c.analysedAreaMm2 !== undefined ? [`${section},analysed_area_mm2,${num(c.analysedAreaMm2)},mm2`] : []),
    `${section},counted_grains_pct,${num(c.countedPct)},%`,
    `${section},below_cutoff_grains_pct,${num(c.belowCutoffPct)},%`,
    `${section},edge_grains_pct,${num(c.edgeGrainsPct)},%`,
    `${section},outside_roi_grains_pct,${num(c.outsideRoiGrainsPct)},%`,
    `${section},no_grain_detected_pct,${num(c.noGrainPct)},%`,
    `${section},below_cutoff_or_no_grain_pct,${num(c.belowCutoffPct + c.noGrainPct)},%`,
  ];
}
