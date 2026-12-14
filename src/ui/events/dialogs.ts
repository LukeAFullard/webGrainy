/** Dialog events: help, opening and closing dialogs, exports, and model downloads (Models dialog). */
import type { ModelId } from '../../types/index.js';
import { clearModelCache, deleteCachedModel, downloadModel } from '../../modules/modelCache.js';
import { isHelpKey } from '../help.js';
import type { AppState } from '../state.js';
import type { ActionHandler, ElementLike, EventContext } from './context.js';

const modelAbortControllers = new Map<ModelId, AbortController>();

function setDownload(ctx: EventContext, modelId: ModelId, value: AppState['modelDownloads'] extends Map<ModelId, infer V> ? V | null : never): void {
  const m = new Map(ctx.store.getState().modelDownloads);
  if (value === null) m.delete(modelId);
  else m.set(modelId, value);
  ctx.store.setState({ modelDownloads: m });
}

export const dialogActions: Record<string, ActionHandler> = {
  'download-model': (el, ctx) => {
    const modelId = el.dataset['modelId'] as ModelId;
    const ctrl = new AbortController();
    modelAbortControllers.set(modelId, ctrl);
    setDownload(ctx, modelId, { active: true, percent: 0, loadedBytes: 0, totalBytes: 0, speedMBps: 0 });
    void downloadModel(modelId, {
      signal: ctrl.signal,
      requireCache: true,
      onProgress: (prog) => setDownload(ctx, modelId, { active: true, ...prog }),
    })
      .then(async () => {
        setDownload(ctx, modelId, null);
        await ctx.actions.refreshCapabilities();
      })
      .catch((err) => {
        setDownload(ctx, modelId, {
          active: false,
          percent: 0,
          loadedBytes: 0,
          totalBytes: 0,
          speedMBps: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        modelAbortControllers.delete(modelId);
      });
  },
  'cancel-model-dl': (el) => {
    modelAbortControllers.get(el.dataset['modelId'] as ModelId)?.abort();
  },
  'delete-model': (el, ctx) => {
    void deleteCachedModel(el.dataset['modelId'] as ModelId)
      .then(() => ctx.actions.refreshCapabilities())
      .catch((err: unknown) => ctx.store.setState({ statusMessage: `Could not remove the model: ${err instanceof Error ? err.message : String(err)}` }));
  },
  'open-delete-sites': (_el, ctx) => {
    const st = ctx.store.getState();
    // Start with the open site ticked: deleting the site you are done with is the common case.
    ctx.store.setState({ activeModal: 'delete-sites', deleteSiteIds: new Set(st.activeSiteId !== null ? [st.activeSiteId] : []) });
  },
  'delete-sites-select': (el, ctx) => {
    const st = ctx.store.getState();
    const what = el.dataset['select'] ?? '';
    if (what === 'all') ctx.store.setState({ deleteSiteIds: new Set(st.sites.map((s) => s.siteId)) });
    else if (what === 'none') ctx.store.setState({ deleteSiteIds: new Set() });
    else {
      // A place's surveys (space-separated site ids): tick them all, keeping other ticks.
      const known = new Set(st.sites.map((s) => s.siteId));
      const ids = what.split(' ').filter((id) => known.has(id));
      ctx.store.setState({ deleteSiteIds: new Set([...st.deleteSiteIds, ...ids]) });
    }
  },
  'download-sites-select': (el, ctx) => {
    const st = ctx.store.getState();
    const what = el.dataset['select'] ?? '';
    // Sites without photos have nothing to download.
    const hasPhotos = (s: (typeof st.sites)[number]): boolean => (s.siteId === st.activeSiteId ? st.photos.length : s.photoOrder.length) > 0;
    if (what === 'all') ctx.store.setState({ downloadSiteIds: new Set(st.sites.filter(hasPhotos).map((s) => s.siteId)) });
    else if (what === 'open') ctx.store.setState({ downloadSiteIds: new Set(st.activeSiteId !== null ? [st.activeSiteId] : []) });
    else {
      // A place's surveys (space-separated site ids): tick them all, keeping other ticks.
      const ids = new Set(what.split(' '));
      const add = st.sites.filter((s) => ids.has(s.siteId) && hasPhotos(s)).map((s) => s.siteId);
      ctx.store.setState({ downloadSiteIds: new Set([...st.downloadSiteIds, ...add]) });
    }
  },
  'delete-sites-confirm': (_el, ctx) => {
    const st = ctx.store.getState();
    const chosen = st.sites.filter((s) => st.deleteSiteIds.has(s.siteId));
    if (chosen.length === 0 || st.batchRunning || st.enhancing || st.deletingSites) return;
    const photos = chosen.reduce((n, s) => n + s.photoOrder.length, 0);
    const what =
      chosen.length === 1
        ? `"${chosen[0]!.name}" (${photos} photo${photos === 1 ? '' : 's'})`
        : `${chosen.length} sites (${photos} photo${photos === 1 ? '' : 's'})`;
    const all = chosen.length === st.sites.length ? ' This is every site: a new empty site will be created.' : '';
    if (!ctx.ui.confirm(`Delete ${what} and all their results from this browser? This cannot be undone.${all}`)) return;
    ctx.store.setState({ deletingSites: true });
    void ctx.actions
      .deleteSites(chosen.map((s) => s.siteId))
      .then(({ kept }) => {
        // Close the dialog when everything went, unless the user already left it (e.g. for Help).
        const stillOpen = ctx.store.getState().activeModal === 'delete-sites';
        ctx.store.setState({ deletingSites: false, deleteSiteIds: new Set(kept), ...(kept.length === 0 && stillOpen ? { activeModal: null } : {}) });
      })
      .catch((err: unknown) => {
        ctx.store.setState({ deletingSites: false, statusMessage: `Could not delete: ${err instanceof Error ? err.message : String(err)}` });
      });
  },
  'printable-report': (_el, ctx) => ctx.ui.openReport(),
  'clear-model-cache': (_el, ctx) => {
    void clearModelCache()
      .then(() => ctx.actions.refreshCapabilities())
      .catch((err: unknown) => ctx.store.setState({ statusMessage: `Could not clear the model cache: ${err instanceof Error ? err.message : String(err)}` }));
  },
};

/** Help buttons and opening/closing dialogs (checked before any other click handler). */
export function handleDialogClick(target: ElementLike, preventDefault: () => void, ctx: EventContext): boolean {
  const helpBtn = target.closest('[data-help], [data-open-help]');
  if (helpBtn) {
    // Help buttons sit inside <label>s: don't let the click toggle the control.
    preventDefault();
    const key = helpBtn.dataset['help'];
    ctx.store.setState({ activeModal: 'help', helpTopic: key && isHelpKey(key) ? key : null });
    return true;
  }
  const modalBtn = target.closest('[data-open-modal]');
  if (modalBtn) {
    const m = modalBtn.dataset['openModal'] as AppState['activeModal'];
    ctx.store.setState({ activeModal: m });
    if (m === 'export') ctx.prefs.noteExportOpened();
    return true;
  }
  if (target.closest('[data-action="close-modal"]')) {
    ctx.store.setState({ activeModal: null });
    return true;
  }
  return false;
}

/** Ticking a site in the Delete sites or Download results dialog; returns true when handled. */
export function handleDialogChange(target: ElementLike & { checked?: boolean }, ctx: EventContext): boolean {
  const downloadId = target.dataset['downloadSiteId'];
  if (downloadId !== undefined) {
    const next = new Set(ctx.store.getState().downloadSiteIds);
    if (target.checked) next.add(downloadId);
    else next.delete(downloadId);
    ctx.store.setState({ downloadSiteIds: next });
    return true;
  }
  const siteId = target.dataset['deleteSiteId'];
  if (siteId === undefined) return false;
  const next = new Set(ctx.store.getState().deleteSiteIds);
  if (target.checked) next.add(siteId);
  else next.delete(siteId);
  ctx.store.setState({ deleteSiteIds: next });
  return true;
}

/** Export buttons (Export dialog, Back up now); returns true when handled. */
export function handleExportClick(target: ElementLike, ctx: EventContext): boolean {
  const exportBtn = target.closest('[data-export]');
  if (!exportBtn) return false;
  const kind = exportBtn.dataset['export'];
  if (kind) ctx.ui.runExport(kind);
  return true;
}
