/** Left panel & landing page events: sites, photos, the guide, landing workflow tabs, batch buttons and analysis settings. */
import { parseRetentionDays } from '../../modules/retention.js';
import { MULTI_SCALE_MAX_SIDE_CHOICES, SAFE_MULTI_SCALE_SIDE } from '../../modules/multiScaleFusion.js';
import { backupStatus, markSiteUsed, readBackupRecords } from '../backup.js';
import { RETENTION_EXPLAINED_KEY, writeFlag, writeRetentionDays } from '../prefs.js';
import type { PhotoRecord, SiteRecord } from '../../modules/projectStorage.js';
import { parseParamInput } from '../savedSettings.js';
import { defaultAnalysisParams, type EditorToolMode } from '../state.js';
import { isIsoDate } from '../../modules/surveyDate.js';
import { placeName, surveysOfSamePlace } from '../../modules/sitePlaces.js';
import { isWorkflowStepId, nextWorkflowStepForKey } from '../panels/landing.js';
import { workingScaleFactorFor } from '../panels/sidebar.js';
import { visiblePhotos, type PhotoFilter } from '../photoList.js';
import { getActivePhoto, getActiveSite } from '../workspaceActions.js';
import { sanitizeReportOptions } from '../report.js';
import { writeReportOptions } from '../prefs.js';
import { confirmDiscardEdits, isInput, isSelect, type ActionHandler, type ControlLike, type ElementLike, type EventContext } from './context.js';

export const sidebarActions: Record<string, ActionHandler> = {
  'add-photos': (_el, ctx) => ctx.ui.openPhotoPicker(),
  'import-archive': (_el, ctx) => ctx.ui.openArchivePicker(),
  'enter-workspace': (el, ctx) => {
    const tool = el.dataset['launchTool'] as EditorToolMode | undefined;
    if (ctx.ui.enterWorkspace) {
      ctx.ui.enterWorkspace(tool);
    } else {
      ctx.store.setState({
        showLanding: false,
        ...(tool ? { activeTool: tool } : {}),
      });
    }
  },
  'show-landing': (_el, ctx) => {
    if (ctx.ui.showLanding) {
      ctx.ui.showLanding();
    } else {
      ctx.store.setState({ showLanding: true });
    }
  },
  'workflow-step': (el, ctx) => {
    const step = el.dataset['step'];
    if (step && isWorkflowStepId(step)) {
      ctx.store.setState({ landingStep: step });
      ctx.ui.focusWorkflowTab?.(step);
    }
  },
  'hide-guide': (_el, ctx) => {
    ctx.prefs.setGuideHidden(true);
    ctx.ui.renderSidebar();
  },
  'show-guide': (_el, ctx) => {
    ctx.prefs.setGuideHidden(false);
    ctx.store.setState({ activeModal: null });
    ctx.ui.renderSidebar();
    ctx.ui.scrollSidebarToTop();
  },
  'reset-analysis-params': (_el, ctx) => {
    ctx.store.setState({ analysisParams: defaultAnalysisParams(), statusMessage: 'Analysis settings reset to the tested defaults.' });
  },
  'new-site': (_el, ctx) => {
    const state = ctx.store.getState();
    const name = ctx.ui.askSiteName('Name for the new site (e.g. river and reach):', `Field Site ${state.sites.length + 1}`);
    if (name === null) return;
    const newSite: SiteRecord = {
      siteId: ctx.makeId('site'),
      name,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      options: state.siteOptions,
      photoOrder: [],
    };
    void ctx.storage.saveSite(newSite).then(async () => {
      const sites = await ctx.storage.listSites();
      ctx.store.setState({ sites });
      await ctx.actions.loadSiteData(newSite.siteId);
    });
  },
  'new-survey': (_el, ctx) => {
    const state = ctx.store.getState();
    const site = getActiveSite(state);
    const place = placeName(site?.place);
    if (!site || place === null) return;
    const n = surveysOfSamePlace(state.sites, site.siteId).length + 1;
    const name = ctx.ui.askSiteName(`Name for the new survey of ${place}:`, `${place} – survey ${n}`);
    if (name === null) return;
    const newSite: SiteRecord = {
      siteId: ctx.makeId('site'),
      name,
      place,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      // Same statistics settings, so the surveys are comparable.
      options: site.options,
      photoOrder: [],
    };
    void ctx.storage.saveSite(newSite).then(async () => {
      const sites = await ctx.storage.listSites();
      ctx.store.setState({
        sites,
        statusMessage: `New survey of ${place}: add its photos, then set its survey date (or it is taken from the photos).`,
      });
      await ctx.actions.loadSiteData(newSite.siteId);
    });
  },
  'compare-place': (_el, ctx) => {
    const state = ctx.store.getState();
    const site = getActiveSite(state);
    if (!site) return;
    ctx.store.setState({
      compareSiteIds: surveysOfSamePlace(state.sites, site.siteId),
      dashboardScope: 'compare',
      compareByDate: true,
    });
    void ctx.actions.refreshComparison();
  },
  'rename-site': (_el, ctx) => {
    const site = getActiveSite(ctx.store.getState());
    if (!site) return;
    const name = ctx.ui.askSiteName('New name for this site:', site.name);
    if (name === null || name === site.name) return;
    const renamed: SiteRecord = { ...site, name, updatedAt: Date.now() };
    void ctx.storage.saveSite(renamed).then(async () => {
      ctx.store.setState({ sites: await ctx.storage.listSites(), statusMessage: `Site renamed to "${name}".` });
      if (ctx.store.getState().dashboardScope === 'compare') void ctx.actions.refreshComparison();
    });
  },
  'run-batch': (_el, ctx) => void ctx.actions.runBatch(),
  'cancel-batch': (_el, ctx) => ctx.actions.cancelBatch(),
  'open-download-results': (el, ctx) => {
    const st = ctx.store.getState();
    // The open site by default; "all" (e.g. Download all sites) ticks every site with photos.
    const all = el.dataset['sites'] === 'all';
    const ids = all
      ? st.sites.filter((s) => (s.siteId === st.activeSiteId ? st.photos.length : s.photoOrder.length) > 0).map((s) => s.siteId)
      : st.activeSiteId !== null
        ? [st.activeSiteId]
        : [];
    ctx.store.setState({ activeModal: 'download-results', downloadSiteIds: new Set(ids) });
  },
  'download-results': (_el, ctx) => {
    const st = ctx.store.getState();
    if (st.downloadingResults) return;
    void ctx.ui.downloadResults?.(st.downloadIncludeProject, [...st.downloadSiteIds]);
  },
  'keep-site-longer': (_el, ctx) => {
    const st = ctx.store.getState();
    const site = getActiveSite(st);
    if (!site) return;
    markSiteUsed(site.siteId);
    ctx.ui.renderSidebar();
    ctx.store.setState({
      statusMessage: st.retentionDays > 0 ? `${site.name} will be kept for another ${st.retentionDays} days from today.` : `${site.name} is kept until you delete it.`,
    });
  },
  'dismiss-retention-notice': (_el, ctx) => ctx.store.setState({ retentionNotice: null }),
  'remove-held-site': (el, ctx) => {
    const st = ctx.store.getState();
    const siteId = el.dataset['siteId'];
    const site = st.sites.find((s) => s.siteId === siteId);
    if (!site || st.batchRunning) return;
    if (!ctx.ui.confirm(`Remove "${site.name}" from this browser? Its photos, scales, regions and outline edits were never downloaded (or changed since the last download), and this cannot be undone.`)) return;
    void ctx.actions.removeHeldSite(site.siteId);
  },
  'dismiss-storage-full': (_el, ctx) => ctx.store.setState({ storageFullNotice: null }),
  'retry-storage': (_el, ctx) => void ctx.actions.createDefaultOrLoadSites(),
  'free-space': (_el, ctx) => {
    const st = ctx.store.getState();
    if (st.batchRunning) return;
    const records = readBackupRecords();
    // Only sites whose results were downloaded and have not changed since (nothing is lost).
    const safe = st.sites.filter((s) => s.siteId !== st.activeSiteId && records[s.siteId]?.backedUpAt !== undefined && !backupStatus(records[s.siteId], true).needsBackup);
    if (safe.length === 0) {
      ctx.store.setState({
        statusMessage: 'No other site has downloaded, unchanged results to remove. Open a site and use Download results… first, or choose a shorter storage period.',
      });
      return;
    }
    const names = safe.map((s) => `• ${s.name}`).join('\n');
    if (!ctx.ui.confirm(`Remove these ${safe.length} site${safe.length === 1 ? '' : 's'} from this browser? Their results were downloaded and have not changed since.\n\n${names}`)) return;
    void ctx.actions.removeSites(safe, 'Removed to free space').then(() => ctx.store.setState({ storageFullNotice: null }));
  },
  'dismiss-retention-explained': (_el, ctx) => {
    writeFlag(RETENTION_EXPLAINED_KEY, true);
    ctx.ui.renderSidebar();
  },
  'reload-isolation': (_el, ctx) => {
    const st = ctx.store.getState();
    if (st.batchRunning || st.enhancing === true) return;
    ctx.ui.reloadForIsolation?.();
  },
  'reload-stale': (_el, ctx) => {
    if (ctx.store.getState().batchRunning) return;
    ctx.ui.reloadPage?.();
  },
  'apply-update': (_el, ctx) => {
    if (ctx.ui.applyUpdate?.()) ctx.store.setState({ statusMessage: 'Updating webGrainy…' });
    else ctx.store.setState({ statusMessage: 'The update will be available when the current analysis finishes.' });
  },
  'run-active': (_el, ctx) => {
    const id = ctx.store.getState().activePhotoId;
    if (id && confirmDiscardEdits(ctx, [id])) void ctx.actions.runBatch([id]);
  },
  'analyse-all-sites': (_el, ctx) => void ctx.actions.runAllSites(),
  'photo-filter': (el, ctx) => {
    const f = el.dataset['filter'] as PhotoFilter | undefined;
    if (f) ctx.store.setState({ photoFilter: f });
  },
  'photo-select-mode': (_el, ctx) => {
    const on = !ctx.store.getState().photoSelectMode;
    ctx.store.setState({ photoSelectMode: on, selectedPhotoIds: new Set(), scaleCopySourceId: null });
  },
  'photo-select-all': (_el, ctx) => {
    const st = ctx.store.getState();
    const shown = visiblePhotos(st).map((p) => p.photoId);
    const all = st.selectedPhotoIds.size > 0 && st.selectedPhotoIds.size === shown.length;
    ctx.store.setState({ selectedPhotoIds: new Set(all ? [] : shown) });
  },
  'photo-bulk': (el, ctx) => {
    const st = ctx.store.getState();
    const ids = st.photos.filter((p) => st.selectedPhotoIds.has(p.photoId)).map((p) => p.photoId);
    if (ids.length === 0 || st.batchRunning || st.enhancing) return;
    const what = el.dataset['bulk'];
    const n = `${ids.length} photo${ids.length === 1 ? '' : 's'}`;
    if (what === 'include' || what === 'exclude') {
      void ctx.actions.setPhotosIncluded(ids, what === 'include');
    } else if (what === 'tidy') {
      void ctx.actions.tidyOutlines(ids);
    } else if (what === 'reanalyse') {
      if (confirmDiscardEdits(ctx, ids)) void ctx.actions.runBatch(ids);
    } else if (what === 'delete') {
      if (!ctx.ui.confirm(`Delete ${n} and their results from this site? This cannot be undone (unless you have a backup).`)) return;
      void ctx.actions.deletePhotos(ids).then(() => ctx.store.setState({ photoSelectMode: false }));
    }
  },
  'delete-photo': (el, ctx) => {
    const id = el.dataset['photoId'];
    if (!id) return;
    const ph = ctx.store.getState().photos.find((p) => p.photoId === id);
    const label = ph?.label ?? 'this photo';
    if (!ctx.ui.confirm(`Remove "${label}" and its results from this site? This cannot be undone (unless you have a backup).`)) return;
    void ctx.actions.deletePhotos([id]);
  },
};

/** Clicks outside `data-action` buttons: the drop zone and photo rows. */
export function handleSidebarClick(target: ElementLike, ctx: EventContext): boolean {
  if (target.closest('#photo-dropzone')) {
    ctx.ui.openPhotoPicker();
    return true;
  }
  const photoRow = target.closest('[data-photo-id]');
  if (photoRow && !isInput(target)) {
    const pid = photoRow.dataset['photoId'];
    if (pid && pid !== ctx.store.getState().activePhotoId) {
      ctx.store.setState({
        activePhotoId: pid,
        selectedGrainIds: new Set(),
        inspectedGrainId: null,
        pendingCalibrationPoints: [],
        pendingRectifyPoints: [],
      });
      ctx.actions.recomputeReports();
      void ctx.ui.syncViewport(true);
    }
    return true;
  }
  return false;
}

function updatePhoto(ctx: EventContext, pid: string, change: Partial<PhotoRecord>): void {
  const st = ctx.store.getState();
  const ph = st.photos.find((p) => p.photoId === pid);
  if (!ph) return;
  const updated: PhotoRecord = { ...ph, ...change };
  void ctx.actions.savePhoto(updated);
  ctx.store.setState({ photos: st.photos.map((p) => (p.photoId === pid ? updated : p)) });
  ctx.actions.recomputeReports();
}

/** Form changes in the left panel; returns true when handled. */
export function handleSidebarChange(target: ControlLike, ctx: EventContext): boolean {
  if (target.id === 'site-select') {
    void ctx.actions.loadSiteData(target.value);
    return true;
  }
  if (target.id === 'retention-days') {
    const days = parseRetentionDays(target.value);
    writeRetentionDays(days);
    ctx.store.setState({
      retentionDays: days,
      statusMessage: days > 0 ? `Sites are now kept in this browser for ${days} days after their last use.` : 'Sites are now kept in this browser until you delete them.',
    });
    return true;
  }
  if (target.id === 'download-include-project' && isInput(target)) {
    ctx.store.setState({ downloadIncludeProject: target.checked === true });
    return true;
  }
  const exportOpt = (target as { dataset?: Record<string, string | undefined> }).dataset?.['exportOpt'];
  if (exportOpt === 'what' || exportOpt === 'format' || exportOpt === 'coords') {
    const key = exportOpt === 'what' ? 'exportWhat' : exportOpt === 'format' ? 'exportFormat' : 'exportCoords';
    ctx.store.setState({ [key]: (target as { value: string }).value } as never);
    return true;
  }
  const reportOpt = (target as { dataset?: Record<string, string | undefined> }).dataset?.['reportOpt'];
  if (reportOpt) {
    const st = ctx.store.getState();
    const raw: Record<string, unknown> = { ...st.reportOptions };
    raw[reportOpt] = isInput(target) && target.type === 'checkbox' ? target.checked === true : reportOpt === 'photosPerRow' ? Number((target as { value: string }).value) : (target as { value: string }).value;
    const reportOptions = sanitizeReportOptions(raw);
    writeReportOptions(reportOptions);
    ctx.store.setState({ reportOptions });
    return true;
  }
  if ((target.id === 'export-counted-only' || target.id === 'download-counted-only') && isInput(target)) {
    ctx.store.setState({ exportCountedOnly: target.checked === true });
    return true;
  }
  if (isInput(target) && target.dataset['photoFacies']) {
    const raw = target.value.trim();
    const w = raw === '' ? Number.NaN : Number(raw);
    if (Number.isFinite(w) && w >= 0) updatePhoto(ctx, target.dataset['photoFacies'], { faciesWeight: w });
    else ctx.store.setState({ statusMessage: 'Not changed: a facies weight must be a number of 0 or more.' });
    return true;
  }
  if (isInput(target) && target.dataset['sitePlace'] !== undefined) {
    const st = ctx.store.getState();
    const site = getActiveSite(st);
    if (!site) return true;
    const { place: _old, ...rest } = site;
    const place = placeName(target.value);
    // Reuse an existing place's spelling, so "rakaia reach 3" joins "Rakaia reach 3".
    const existing = st.sites.map((s) => placeName(s.place)).find((p) => p !== null && place !== null && p.toLowerCase() === place.toLowerCase());
    const updated: SiteRecord = place !== null ? { ...rest, place: existing ?? place, updatedAt: Date.now() } : { ...rest, updatedAt: Date.now() };
    void ctx.storage.saveSite(updated).then(async () => {
      ctx.store.setState({ sites: await ctx.storage.listSites(), statusMessage: updated.place ? `Place set to ${updated.place}.` : 'Place cleared.' });
      if (ctx.store.getState().dashboardScope === 'compare') void ctx.actions.refreshComparison();
    });
    return true;
  }
  if (isInput(target) && target.dataset['siteDate'] !== undefined) {
    const st = ctx.store.getState();
    const site = getActiveSite(st);
    if (!site) return true;
    const { surveyDate: _old, ...rest } = site;
    const updated: SiteRecord = isIsoDate(target.value) ? { ...rest, surveyDate: target.value, updatedAt: Date.now() } : { ...rest, updatedAt: Date.now() };
    void ctx.storage.saveSite(updated).then(async () => {
      ctx.store.setState({ sites: await ctx.storage.listSites(), statusMessage: updated.surveyDate ? `Survey date set to ${updated.surveyDate}.` : 'Survey date cleared.' });
      if (ctx.store.getState().dashboardScope === 'compare') void ctx.actions.refreshComparison();
    });
    return true;
  }
  if (isInput(target) && target.dataset['selectPhoto']) {
    const next = new Set(ctx.store.getState().selectedPhotoIds);
    if (target.checked) next.add(target.dataset['selectPhoto']);
    else next.delete(target.dataset['selectPhoto']);
    ctx.store.setState({ selectedPhotoIds: next });
    return true;
  }
  if (isInput(target) && target.dataset['toggleInclude']) {
    updatePhoto(ctx, target.dataset['toggleInclude'], { included: target.checked === true });
    return true;
  }
  if (isInput(target) && target.dataset['notifyDone'] !== undefined) {
    if (!target.checked) {
      ctx.prefs.setNotifyWhenDone(false);
      return true;
    }
    void ctx.prefs.requestNotifyPermission().then((ok) => {
      ctx.prefs.setNotifyWhenDone(ok);
      target.checked = ok;
      ctx.store.setState({
        statusMessage: ok
          ? 'You will be notified when an analysis longer than a minute finishes while this tab is in the background.'
          : 'Notifications are blocked for this site in the browser settings.',
      });
    });
    return true;
  }
  if (isSelect(target) && target.dataset['cpuThreads'] !== undefined) {
    ctx.prefs.saveCpuThreads(target.value);
    ctx.store.setState({ statusMessage: 'CPU threads saved. Reload the page to apply (the CPU runtime fixes its thread count when it starts).' });
    return true;
  }
  if (isInput(target) && target.dataset['landingSkip'] !== undefined) {
    ctx.prefs.setSkipLanding?.(target.checked === true);
    return true;
  }
  if (isInput(target) && target.dataset['minSizeMm2'] !== undefined) {
    const mm2 = Number(target.value);
    const st = ctx.store.getState();
    const activePhoto = getActivePhoto(st);
    const mmPerPx = activePhoto?.calibration?.mmPerPx;
    if (activePhoto && mmPerPx && Number.isFinite(mmPerPx) && mmPerPx > 0 && Number.isFinite(mm2) && mm2 > 0) {
      const wScale = workingScaleFactorFor(activePhoto.width, activePhoto.height, st.analysisParams.scaleMode, activePhoto.analysisConfig?.fineGrainUpscale, st.analysisParams.multiScale, st.analysisParams.multiScaleMaxSide);
      const mmPerWorkPx = mmPerPx / wScale;
      const px2 = Math.max(4, Math.min(500, Math.round(mm2 / (mmPerWorkPx * mmPerWorkPx))));
      ctx.store.setState({ analysisParams: { ...st.analysisParams, minSize: px2 } });
    }
    return true;
  }
  const paramKey = target.dataset['param'];
  if (paramKey) {
    const st = ctx.store.getState();
    const next = { ...st.analysisParams } as Record<string, unknown>;
    if (isInput(target) && target.type === 'checkbox') next[paramKey] = target.checked;
    else if (isInput(target) && target.type === 'number') {
      const parsed = parseParamInput(paramKey, target.value);
      if ('error' in parsed) {
        // Keep the previous value (the re-render puts it back in the field).
        ctx.store.setState({
          analysisParams: { ...st.analysisParams },
          statusMessage: `${parsed.error}; the setting was not changed (still ${String(next[paramKey])}).`,
        });
        return true;
      }
      next[paramKey] = parsed.value;
    } else if (isSelect(target)) {
      if (paramKey === 'multiScaleMaxSide') {
        const side = Number(target.value);
        if (!MULTI_SCALE_MAX_SIDE_CHOICES.includes(side)) return true;
        next[paramKey] = side;
      } else next[paramKey] = target.value;
    }
    ctx.store.setState({
      analysisParams: next as unknown as typeof st.analysisParams,
      ...(paramKey === 'multiScaleMaxSide' && (next[paramKey] as number) > SAFE_MULTI_SCALE_SIDE
        ? { statusMessage: `Max pass size ${String(next[paramKey])} px: needs much more memory and time. Not for phones or tablets (see the warning under Multi-scale).` }
        : {}),
    });
    if (paramKey === 'excludeBorder' && isInput(target)) {
      // Border exclusion only filters statistics, so apply it to analysed photos now and persist.
      const checked = target.checked === true;
      for (const [photoId, sess] of st.sessions.entries()) {
        sess.setExcludeBorder(checked);
        void ctx.actions.persistActiveSession(photoId, sess).catch((err: unknown) => ctx.actions.reportSaveFailure(err, 'the border setting'));
      }
      ctx.actions.recomputeReports();
      void ctx.ui.syncViewport(false);
    }
    return true;
  }
  return false;
}

/** Keyboard navigation on the landing page (workflow tabs and dropzone activation). */
export function handleLandingKey(target: ElementLike | null, e: { key: string; preventDefault(): void }, ctx: EventContext): void {
  const dropzone = target?.closest('#landing-dropzone');
  if (dropzone && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    ctx.ui.openPhotoPicker();
    return;
  }
  const tab = target?.closest('[role="tab"][data-step]');
  if (!tab) return;
  const current = tab.dataset['step'] ?? '';
  if (!isWorkflowStepId(current)) return;
  const next = nextWorkflowStepForKey(current, e.key);
  if (next === null) return;
  e.preventDefault();
  ctx.store.setState({ landingStep: next });
  ctx.ui.focusWorkflowTab?.(next);
}

