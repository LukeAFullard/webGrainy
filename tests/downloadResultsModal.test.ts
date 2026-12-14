import { describe, expect, it } from 'vitest';
import type { SiteRecord } from '../src/modules/projectStorage.js';
import { renderDownloadResultsModalHtml } from '../src/ui/modals.js';
import { createInitialState } from '../src/ui/state.js';
import { renderSidebarHtml, type SidebarView } from '../src/ui/panels/sidebar.js';

const sidebarView: SidebarView = {
  guideHtml: '',
  settingsOpen: false,
  cpuThreadPref: 'auto',
  cpuThreads: 3,
  crossOriginIsolated: true,
  canNotify: false,
  notifyWhenDone: false,
  storageInfo: null,
};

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

describe('Download results dialog HTML', () => {
  const now = 10 * 86_400_000;
  const sites = [mk('a', 'Reach <1>', 2, 'Upper'), mk('b', 'Reach 2', 3, 'Upper'), mk('c', 'Loose', 0)];

  it('one site: no site list, the single-site download as before', () => {
    const html = renderDownloadResultsModalHtml({ ...createInitialState(), sites: [sites[0]!], activeSiteId: 'a', downloadSiteIds: new Set(['a']) }, {}, now);
    expect(html).not.toContain('data-download-site-id');
    expect(html).toContain('Download results: Reach &lt;1&gt;');
    expect(html).toContain('One .zip with every result file of this site');
  });

  it('several sites: a list by place, the open site ticked by default, sites without photos not tickable', () => {
    const html = renderDownloadResultsModalHtml({ ...createInitialState(), sites, activeSiteId: 'a', downloadSiteIds: new Set(['a']) }, {}, now);
    expect(html).toContain('data-download-site-id="a" checked');
    expect(html).toMatch(/data-download-site-id="c"\s+disabled/);
    expect(html).toContain('<em>(open)</em>');
    expect(html).toContain('data-select="a b"');
    expect(html).toContain('One .zip with every result file of this site');
    // The open site has no analysed photos in this state: nothing to download.
    expect(html).toMatch(/data-action="download-results"\s+disabled/);
  });

  it('several ticked: a folder per site and the comparison; nothing ticked disables the download', () => {
    const base = { ...createInitialState(), sites, activeSiteId: 'a' };
    const two = renderDownloadResultsModalHtml({ ...base, downloadSiteIds: new Set(['a', 'b']) }, {}, now);
    expect(two).toContain('a folder per site (2 sites)');
    expect(two).toContain('sites_comparison.csv');
    expect(two).toContain('Download .zip (2 sites)');
    expect(two).toMatch(/<details class="settings-block" open>/);
    const other = renderDownloadResultsModalHtml({ ...base, downloadSiteIds: new Set(['b']) }, {}, now);
    expect(other).toContain('every result file of "Reach 2"');
    expect(other).not.toMatch(/data-action="download-results"\s+disabled/);
    const none = renderDownloadResultsModalHtml({ ...base, downloadSiteIds: new Set() }, {}, now);
    expect(none).toMatch(/data-action="download-results"\s+disabled/);
  });

  it('the Site panel offers "Download all sites…" when there are several sites', () => {
    const one = renderSidebarHtml({ ...createInitialState(), sites: [sites[0]!], activeSiteId: 'a' }, sidebarView);
    expect(one).not.toContain('data-sites="all"');
    const several = renderSidebarHtml({ ...createInitialState(), sites, activeSiteId: 'a' }, sidebarView);
    expect(several).toMatch(/data-action="open-download-results" data-sites="all"[^>]*>Download all sites…/);
  });
});
