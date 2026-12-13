import { afterEach, describe, expect, it } from 'vitest';
import { decodeLabelRle, encodeLabelRle } from '../src/modules/maskRle.js';
import { AnalysisSession } from '../src/modules/analysisSession.js';
import { computeGrainMorphometrics } from '../src/modules/postprocessCore.js';

describe('label mask run-length encoding', () => {
  it('round-trips masks exactly, including edge runs and large ids', () => {
    const cases: number[][] = [[], [0], [5], [0, 0, 0], [1, 2, 3], [0, 7, 7, 7, 0, 70000, 70000, 0], [9, 9, 0, 0, 9]];
    for (const c of cases) {
      const m = Int32Array.from(c);
      const rle = encodeLabelRle(m);
      expect(rle.length % 2).toBe(0);
      expect(Array.from(decodeLabelRle(rle, m.length))).toEqual(c);
    }
    // A pseudo-random mask with grains as blocks.
    const w = 97, h = 61;
    const m = new Int32Array(w * h);
    let seed = 1;
    for (let k = 1; k <= 40; k++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      const x0 = seed % (w - 10), y0 = (seed >>> 8) % (h - 10);
      for (let y = y0; y < y0 + 8; y++) for (let x = x0; x < x0 + 9; x++) m[y * w + x] = k;
    }
    expect(Array.from(decodeLabelRle(encodeLabelRle(m), m.length))).toEqual(Array.from(m));
    expect(encodeLabelRle(m).byteLength).toBeLessThan(m.byteLength / 3);
  });

  it('rejects malformed pairs before allocating the mask', () => {
    expect(() => decodeLabelRle(Int32Array.from([1]), 1)).toThrow(/odd number/);
    expect(() => decodeLabelRle(Int32Array.from([1, 0]), 0)).toThrow(/length <= 0/);
    expect(() => decodeLabelRle(Int32Array.from([-1, 2]), 2)).toThrow(/negative/);
    expect(() => decodeLabelRle(Int32Array.from([1, 2]), 3)).toThrow(/covers 2 pixels, expected 3/);
    // A run far larger than the mask stops early instead of being trusted.
    expect(() => decodeLabelRle(Int32Array.from([1, 2_000_000_000, 0, 5]), 4)).toThrow(/expected 4/);
  });
});

describe('decoded masks kept within a memory budget', () => {
  const w = 60, h = 40;
  let restore: { budgetBytes: number; minSessions: number } | null = null;
  afterEach(() => {
    if (restore) AnalysisSession.configureMaskResidency(restore);
    restore = null;
  });

  function session(seed: number): AnalysisSession {
    const masks = new Int32Array(w * h);
    for (let y = 5; y < 20; y++) for (let x = 5 + seed; x < 25 + seed; x++) masks[y * w + x] = 1;
    for (let y = 22; y < 35; y++) for (let x = 30; x < 50; x++) masks[y * w + x] = 2;
    return new AnalysisSession({
      workingImage: { data: new Uint8ClampedArray(0), width: w, height: h, originalWidth: w, originalHeight: h, effectiveScaleFactor: 1, scaleModeApplied: '1.0x' },
      recommendation: { model: 'unet', confidence: 1, reason: 't', metrics: {} } as never,
      masks,
      workingGrains: computeGrainMorphometrics(masks, w, h, 2),
    });
  }

  it('sets least recently used masks aside and decodes them again on use, keeping edits', () => {
    // Room for two decoded masks only.
    restore = AnalysisSession.configureMaskResidency({ budgetBytes: 2 * w * h * 4, minSessions: 1 });
    const a = session(0);
    const before = Array.from(a.getWorkingMasks());
    expect(a.deleteGrain(2)).toBe(true);
    const edited = Array.from(a.getWorkingMasks());
    expect(edited).not.toEqual(before);
    const b = session(1);
    const c = session(2);
    // a was used least recently: set aside when c arrived.
    expect(a.hasDecodedMasks()).toBe(false);
    expect(b.hasDecodedMasks()).toBe(true);
    expect(c.hasDecodedMasks()).toBe(true);
    // Grains, statistics and serialising need no decoded mask.
    expect(a.getResult().grains.map((g) => g.id)).toEqual([1]);
    const ser = a.toSerialized();
    expect(a.hasDecodedMasks()).toBe(false);
    expect(ser.workingMasks.length).toBe(0);
    expect(Array.from(decodeLabelRle(ser.workingMasksRle!, w * h))).toEqual(edited);
    // Using it decodes it (with the edit) and sets the now least recently used one (b) aside.
    expect(Array.from(a.getWorkingMasks())).toEqual(edited);
    expect(a.hasDecodedMasks()).toBe(true);
    expect(b.hasDecodedMasks()).toBe(false);
    // Undo still works across a set-aside.
    expect(a.undo()).toBe(true);
    expect(Array.from(a.getWorkingMasks())).toEqual(before);
    // A restored session round-trips through the encoded form.
    expect(Array.from(AnalysisSession.fromSerialized(b.toSerialized()).getWorkingMasks())).toEqual(Array.from(session(1).getWorkingMasks()));
  });

  it('keeps every mask decoded while within the default budget', () => {
    const s = [session(0), session(1), session(2), session(3)];
    expect(s.every((x) => x.hasDecodedMasks())).toBe(true);
  });

  it('reads legacy results stored as raw Int32 masks', () => {
    const ser = session(3).toSerialized();
    const raw = decodeLabelRle(ser.workingMasksRle!, w * h);
    const legacy = { ...ser, workingMasks: raw } as typeof ser;
    delete (legacy as { workingMasksRle?: Int32Array }).workingMasksRle;
    expect(Array.from(AnalysisSession.fromSerialized(legacy).getWorkingMasks())).toEqual(Array.from(raw));
    expect(() => AnalysisSession.fromSerialized({ ...legacy, workingMasks: new Int32Array(5) })).toThrow(/does not match/);
  });
});
