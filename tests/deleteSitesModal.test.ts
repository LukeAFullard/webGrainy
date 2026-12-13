import { describe, expect, it } from 'vitest';
import type { SiteRecord } from '../src/modules/projectStorage.js';
import { renderDeleteSitesModalHtml } from '../src/ui/modals.js';
import { createInitialState } from '../src/ui/state.js';

const mk = (siteId: string, name: string, photos: number, place?: string): SiteRecord =>
  ({
    siteId,
    name,
    createdAt: 0,
    updatedAt: 0,
    options: { poolingMode: 'physical-area' },
    photoOrder: Array.from({ length: photos }, (_, i) => `${siteId}p${i}`),
    ...(place ? { place } : {}),
  }) as SiteRecord;

describe('Delete sites dialog HTML', () => {
  const sites = [mk('a', 'Reach <1>', 2, 'Upper'), mk('b', 'Reach 2', 1, 'Upper'), mk('c', 'Loose', 0)];
  const now = 10 * 86_400_000;
  const records = { a: { backedUpAt: now - 86_400_000 * 3, changedAt: now - 86_400_000 * 4 }, b: { changedAt: now - 1000 } };

  it('lists sites by place with photo counts and download status, escaping names', () => {
    const state = { ...createInitialState(), sites, activeSiteId: 'a', deleteSiteIds: new Set(['a']) };
    const html = renderDeleteSitesModalHtml(state, records, now);
    expect(html).toContain('Reach &lt;1&gt;');
    expect(html).not.toContain('Reach <1>');
    expect(html).toContain('<strong>Upper</strong>');
    expect(html).toContain('<strong>Other sites</strong>');
    expect(html).toMatch(/2 photos · results downloaded 3 days ago/);
    expect(html).toMatch(/1 photo · <span[^>]*>results never downloaded/);
    expect(html).toContain('<span class="field-hint">no photos</span>');
    expect(html).toContain('<em>(open)</em>');
    expect(html).toContain('data-select="a b"');
    expect(html).toContain('Delete 1 site (2 photos)');
    expect(html).not.toContain('will be lost');
  });

  it('warns about results never downloaded and disables deleting while busy or with nothing ticked', () => {
    const base = { ...createInitialState(), sites, activeSiteId: 'a' };
    const ticked = renderDeleteSitesModalHtml({ ...base, deleteSiteIds: new Set(['a', 'b']) }, records, now);
    expect(ticked).toContain('"Reach 2" has results that were never downloaded');
    expect(ticked).toContain('Delete 2 sites (3 photos)');
    const none = renderDeleteSitesModalHtml({ ...base, deleteSiteIds: new Set() }, records, now);
    expect(none).toMatch(/data-action="delete-sites-confirm" disabled/);
    const busy = renderDeleteSitesModalHtml({ ...base, deleteSiteIds: new Set(['a']), batchRunning: true }, records, now);
    expect(busy).toMatch(/data-action="delete-sites-confirm" disabled/);
    expect(busy).toContain('Wait for the analysis');
  });
});
