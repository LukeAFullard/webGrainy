/** Left panel: getting-started guide, site, photo list and analysis settings. */
import { analysisWorkingScale } from '../../modules/siteBatch.js';
import { MULTI_SCALE_MAX_SIDE_CHOICES, multiScaleModeUpscales, PULSE_MIN_UPSCALE, SAFE_MULTI_SCALE_SIDE } from '../../modules/multiScaleFusion.js';
import { logicalCores, wasmThreadsFor } from '../../modules/onnxInference.js';
import { backupStatus, readBackupRecords } from '../backup.js';
import { RETENTION_CHOICES, siteExpiry, siteLastUsed, siteRetention } from '../../modules/retention.js';
import { RETENTION_EXPLAINED_KEY, readFlag, readRetentionSince } from '../prefs.js';
import type { readCpuThreadPref } from '../cpuThreads.js';
import { helpButton } from '../help.js';
import { defaultAnalysisParams, type AppState } from '../state.js';
import type { MultiScaleMode, ScaleMode } from '../../types/index.js';
import { getActivePhoto, getActiveSite } from '../workspaceActions.js';
import { earliestPhotoDate } from '../../modules/surveyDate.js';
import { groupSitesByPlace, placeName, surveysOfSamePlace } from '../../modules/sitePlaces.js';
import { getPhotoQualityWarnings } from '../../modules/photoQuality.js';
import { photoSummary, visiblePhotos } from '../photoList.js';
import { esc } from './html.js';

/**
 * Effective working-resolution scale factor for a photo under the selected Scale Mode: the
 * analysis's own rule, including the decode limit for very large photos and the photo's
 * fine-grain upscale or multi-scale finest pass (siteBatch.analysisWorkingScale).
 */
export function workingScaleFactorFor(
  width: number,
  height: number,
  scaleMode: ScaleMode,
  fineGrainUpscale?: number,
  multiScale?: MultiScaleMode,
  multiScaleMaxSide?: number,
): number {
  return analysisWorkingScale(width, height, scaleMode, fineGrainUpscale, multiScale, multiScaleMaxSide);
}

/**
 * Warning shown while "Max pass size" is above SAFE_MULTI_SCALE_SIDE. Peak memory measured at
 * roughly 57–66 bytes per pixel of the finest pass (0.8 GB at 4096 × 3072, 1.8 GB at 6144 × 4608,
 * 2.9 GB at 8192 × 6144); a 4:3 photo filling the cap is quoted.
 */
export function largePassWarning(side: number): string {
  const gb = (s: number): string => ((s * Math.round((s * 3) / 4) * 60) / 1e9).toFixed(1);
  return (
    `Passes up to ${side} px a side can need about ${gb(side)} GB of memory for a 4:3 photo (about ${gb(SAFE_MULTI_SCALE_SIDE)} GB at ${SAFE_MULTI_SCALE_SIDE} px), ` +
    'take several times longer and store larger results. Phones and tablets may run out of memory and reload the page: use a desktop browser. ' +
    `Only photos whose finest pass would be over ${SAFE_MULTI_SCALE_SIDE} px are affected.`
  );
}

export interface StorageInfo {
  usage: number;
  quota: number;
  persisted: boolean;
}

export interface SidebarView {
  /** Getting-started guide HTML ('' when hidden). */
  guideHtml: string;
  /** Whether the Analysis settings block was open before this render. */
  settingsOpen: boolean;
  cpuThreadPref: ReturnType<typeof readCpuThreadPref>;
  cpuThreads: number | undefined;
  crossOriginIsolated: boolean;
  /** Notifications are available in this browser. */
  canNotify: boolean;
  /** The "notify me when done" option is on and permitted. */
  notifyWhenDone: boolean;
  storageInfo: StorageInfo | null;
}

/** Text shown for a photo's recommended model (only these two values are ever displayed). */
const MODEL_LABELS: ReadonlyMap<string, string> = new Map([
  ['unet', 'unet'],
  ['cpsam', 'cpsam'],
]);

/**
 * The photo's share of the site in facies-weighted pooling: its weight over the total of the
 * included photos' weights (null when the photo is excluded). A facies' share is the sum over its
 * photos, so a facies with more photos needs a smaller weight per photo.
 */
export function faciesSharePct(
  photos: ReadonlyArray<{ photoId: string; included: boolean; faciesWeight?: number }>,
  photo: { photoId: string; included: boolean; faciesWeight?: number },
): number | null {
  if (!photo.included) return null;
  const w = (p: { faciesWeight?: number }): number => (Number.isFinite(p.faciesWeight) && p.faciesWeight! >= 0 ? p.faciesWeight! : 1);
  const total = photos.filter((p) => p.included).reduce((acc, p) => acc + w(p), 0);
  return total > 0 ? (100 * w(photo)) / total : 0;
}

export function renderSidebarHtml(state: AppState, view: SidebarView): string {
  const activeSite = getActiveSite(state);
  const p = state.analysisParams;
  const pendingCount = state.photos.filter((ph) => {
    const st = state.photoStatuses.get(ph.photoId);
    return !st || st === 'pending' || st === 'error';
  }).length;
  // Settings start collapsed (progressive disclosure); the summary says what is in use.
  const prevDetailsOpen = view.settingsOpen;
  const defaults = defaultAnalysisParams();
  const changedCount = (Object.keys(defaults) as Array<keyof typeof defaults>).filter((k) => p[k] !== defaults[k]).length;
  const modelSummary =
    p.model === 'auto' ? 'Auto model' : p.model === 'unet' ? 'U-Net' : `CP-SAM${p.cpsamWeights === 'auto' ? '' : ` ${p.cpsamWeights.toUpperCase()}`}`;
  const settingsSummary = `${modelSummary} · ${changedCount === 0 ? 'tested defaults' : `${changedCount} setting${changedCount === 1 ? '' : 's'} changed`}`;
  const analysedCount = state.photos.filter((ph) => state.photoStatuses.get(ph.photoId) === 'done').length;

  const guide = view.guideHtml;
  return `
    ${retentionBannerHtml(state)}
    ${guide ? `<div class="panel-section">${guide}</div>` : ''}
    <div class="panel-section">
      <div class="panel-header">
        <span class="panel-title">Site</span>
        <div class="row">
          <button type="button" class="btn btn-sm" data-action="rename-site" title="Rename this site" ${activeSite ? '' : 'disabled'}>Rename</button>
          <button type="button" class="btn btn-sm" data-action="new-site" title="Create a new site">+ New</button>
          <button type="button" class="btn btn-sm" data-action="open-delete-sites" title="Delete this site, or several sites you are done with, from this browser" ${activeSite && !state.batchRunning && !state.enhancing ? '' : 'disabled'}>Delete…</button>
          <button type="button" class="btn btn-sm" data-action="import-archive" title="Open a saved .webgrainy project">Open</button>
        </div>
      </div>
      <select class="select" id="site-select" aria-label="Select active field site (surveys grouped by place)">
        ${siteOptionsHtml(state)}
      </select>
      ${placeHtml(state)}
      ${surveyDateHtml(state)}
      ${backupLineHtml(state, analysedCount, view.storageInfo)}
      ${
        state.sites.length > 1
          ? `<div class="row" style="margin-top:6px;gap:6px;">
              <button type="button" class="btn btn-sm" style="flex:1;" data-action="analyse-all-sites" title="Analyse every photo that is not analysed yet, in all ${state.sites.length} sites" ${state.batchRunning || state.enhancing ? 'disabled' : ''}>Analyse all sites (${state.sites.length})</button>
              <button type="button" class="btn btn-sm" style="flex:1;" data-action="open-download-results" data-sites="all" title="Download the results of every site (or the ones you tick) as one .zip: a folder per site, and a comparison between them">Download all sites…</button>
            </div>`
          : ''
      }
    </div>

    <div class="panel-section">
      <div class="panel-header">
        <span class="panel-title">Photos (${state.photos.length}${analysedCount > 0 ? ` · ${analysedCount} analysed` : ''})</span>
        <div class="row">
          ${
            state.photos.length > 1 && !state.batchRunning && !state.enhancing
              ? `<button type="button" class="btn btn-sm ${state.photoSelectMode ? 'active' : ''}" data-action="photo-select-mode" aria-pressed="${state.photoSelectMode ? 'true' : 'false'}" title="Select several photos to include, leave out, re-analyse or delete">${state.photoSelectMode ? 'Done' : 'Select'}</button>`
              : ''
          }
          ${
            state.batchRunning
              ? state.batchStopping
                ? `<button type="button" class="btn btn-sm btn-danger" disabled title="The current step finishes first">Stopping…</button>`
                : `<button type="button" class="btn btn-sm btn-danger" data-action="cancel-batch">Cancel</button>`
              : pendingCount > 0
                ? `<button type="button" class="btn btn-sm btn-primary" data-action="run-batch" ${state.enhancing ? 'disabled' : ''}>Analyse ${pendingCount === state.photos.length ? (pendingCount === 1 ? 'photo' : `all ${pendingCount}`) : `${pendingCount} new`}</button>`
                : ''
          }
        </div>
      </div>

      <button type="button" class="dropzone" id="photo-dropzone">
        <span class="dropzone-text">${state.photos.length === 0 ? '<strong>Add photos</strong> — tap to choose, or drop them here' : 'Add more photos — tap or drop here'}</span>
        <span style="display:block;font-size:0.65rem;color:var(--text-muted);margin-top:2px;">Photos stay on your device</span>
      </button>


      ${photoSummaryHtml(state)}
      ${state.photoSelectMode ? bulkBarHtml(state) : ''}
      <div class="photo-list" style="margin-top:8px;">
        ${
          state.photos.length === 0
            ? ''
            : visiblePhotos(state)
                .map((ph) => {
                  const status = state.photoStatuses.get(ph.photoId) ?? 'pending';
                  const sess = state.sessions.get(ph.photoId);
                  // A fixed label, never the stored text (results can come from an imported project file).
                  const recModel = MODEL_LABELS.get(sess?.recommendation.model ?? '');
                  const thumb = state.thumbUrls.get(ph.photoId) ?? '';
                  const isActive = ph.photoId === state.activePhotoId;
                  const errMsg = status === 'error' ? state.photoErrors.get(ph.photoId) ?? 'Analysis failed (no details reported).' : '';
                  const qualityWarnings = getPhotoQualityWarnings(ph.metadata);
                  const faciesShare = faciesSharePct(state.photos, ph);
                  return `
                    <div class="photo-item ${isActive ? 'active' : ''} ${state.photoSelectMode && state.selectedPhotoIds.has(ph.photoId) ? 'selected' : ''}">
                      ${
                        state.photoSelectMode
                          ? `<input type="checkbox" class="photo-select-box" data-select-photo="${esc(ph.photoId)}" ${state.selectedPhotoIds.has(ph.photoId) ? 'checked' : ''} aria-label="Select ${esc(ph.label)}" title="Select for a bulk action" />`
                          : `<input type="checkbox" data-toggle-include="${esc(ph.photoId)}" ${ph.included ? 'checked' : ''} aria-label="Include ${esc(ph.label)} in site aggregate" title="Include in site aggregate" />`
                      }
                      <button type="button" class="photo-select-btn" data-photo-id="${esc(ph.photoId)}" aria-current="${isActive ? 'true' : 'false'}">
                        <img class="photo-thumb" src="${thumb}" alt="" />
                        <span class="photo-meta">
                          <span class="photo-name" title="${esc(ph.label)}">${esc(ph.label)}</span>
                          <span class="photo-sub">
                            ${ph.width}×${ph.height}${ph.calibration ? ` · ${ph.calibration.mmPerPx.toFixed(3)}mm/px` : ' · uncal'}
                            ${recModel ? ` · ${esc(recModel)}` : ''}
                            ${ph.metadata?.enhancement ? ` · <span title="${esc(ph.metadata.enhancement.modelName)}">${ph.metadata.enhancement.kind === 'upscale-2x' ? '2×' : 'deblur'}</span>` : ''}
                            ${qualityWarnings.length > 0 ? ` · <span style="color:var(--warning);font-weight:500;" title="${esc(qualityWarnings.map((w) => w.message).join(' '))}">⚠ ${esc(qualityWarnings.map((w) => w.shortLabel).join(', '))}</span>` : ''}
                          </span>
                        </span>
                        <span class="badge ${status}"${errMsg ? ` title="${esc(errMsg)}"` : ''}>${status}</span>
                      </button>
                      ${
                        !state.photoSelectMode && !state.batchRunning
                          ? `<button type="button" class="photo-remove-btn" data-action="delete-photo" data-photo-id="${esc(ph.photoId)}" aria-label="Remove ${esc(ph.label)}" title="Remove photo from this site">×</button>`
                          : ''
                      }
                      ${errMsg ? `<div class="photo-error" role="alert">${esc(errMsg)}</div>` : ''}
                      ${
                        state.siteOptions.poolingMode === 'facies-weighted'
                          ? `<label class="photo-facies">Facies weight ${helpButton('faciesWeight')}
                              <input class="input" type="number" step="0.05" min="0" max="100" value="${ph.faciesWeight ?? 1}" data-photo-facies="${esc(ph.photoId)}" aria-label="Facies weight for ${esc(ph.label)}" />
                              <span class="field-hint" data-facies-share>${faciesShare === null ? 'not in the site' : `${faciesShare.toFixed(1)}% of the site`}</span>
                            </label>`
                          : ''
                      }
                    </div>
                  `;
                })
                .join('')
        }
      </div>
    </div>

    <div class="panel-section">
      <details class="settings-block" ${prevDetailsOpen ? 'open' : ''}>
        <summary>Analysis settings <span class="summary-note">${esc(settingsSummary)}</span></summary>
        <div class="row-between" style="margin-top:6px;">
          <span class="field-hint">The defaults are the tested settings. Changes apply to the next analysis.</span>
          <button type="button" class="btn btn-sm" data-open-help="">Settings help</button>
        </div>
        <div class="grid-2" style="margin-top:8px;">
          <label class="field-label">
            <span class="label-row">Model ${helpButton('model')}</span>
            <select class="select" data-param="model">
              <option value="auto" ${p.model === 'auto' ? 'selected' : ''}>Auto</option>
              <option value="unet" ${p.model === 'unet' ? 'selected' : ''}>U-Net (fast)</option>
              <option value="cpsam" ${p.model === 'cpsam' ? 'selected' : ''}>CP-SAM (accurate)${state.capabilities?.isMobile ? ' – not for phones' : ''}</option>
            </select>
          </label>
          ${
            p.model === 'unet'
              ? ''
              : `<label class="field-label">
            <span class="label-row">CP-SAM weights ${helpButton('cpsamWeights')}</span>
            <select class="select" data-param="cpsamWeights">
              <option value="auto" ${p.cpsamWeights === 'auto' ? 'selected' : ''}>Auto</option>
              <option value="fp16" ${p.cpsamWeights === 'fp16' ? 'selected' : ''}>FP16 (617 MB)</option>
              <option value="int8" ${p.cpsamWeights === 'int8' ? 'selected' : ''}>INT8 (316 MB)</option>
              <option value="fp4" ${p.cpsamWeights === 'fp4' ? 'selected' : ''}>FP4 (183 MB)</option>
            </select>
          </label>`
          }
          <label class="field-label">
            <span class="label-row">Scale Mode ${helpButton('scaleMode')}</span>
            <select class="select" data-param="scaleMode">
              <option value="auto" ${p.scaleMode === 'auto' ? 'selected' : ''}>Auto (≤1024px)</option>
              <option value="1.0x" ${p.scaleMode === '1.0x' ? 'selected' : ''}>1.0x Full</option>
              <option value="0.5x" ${p.scaleMode === '0.5x' ? 'selected' : ''}>0.5x</option>
              <option value="0.25x" ${p.scaleMode === '0.25x' ? 'selected' : ''}>0.25x</option>
            </select>
          </label>
          <label class="field-label">
            <span class="label-row">Multi-scale ${helpButton('multiScale')}</span>
            <select class="select" data-param="multiScale">
              <option value="off" ${p.multiScale === 'off' ? 'selected' : ''}>Off (single scale)</option>
              <optgroup label="Upscaled (fine gravel)">
                <option value="1x-2x" ${p.multiScale === '1x-2x' ? 'selected' : ''}>1× + 2× (≤${p.multiScaleMaxSide}px)</option>
                <option value="1x-2x-4x" ${p.multiScale === '1x-2x-4x' ? 'selected' : ''}>1× + 2× + 4× (≤${p.multiScaleMaxSide}px)</option>
              </optgroup>
              <optgroup label="Downscaled (high-res, large cobbles)">
                <option value="0.5x-1x" ${p.multiScale === '0.5x-1x' ? 'selected' : ''}>0.5× + 1×</option>
                <option value="0.25x-0.5x-1x" ${p.multiScale === '0.25x-0.5x-1x' ? 'selected' : ''}>0.25× + 0.5× + 1×</option>
              </optgroup>
              <optgroup label="Mixed (poorly sorted beds)">
                <option value="0.5x-1x-2x" ${p.multiScale === '0.5x-1x-2x' ? 'selected' : ''}>0.5× + 1× + 2× (≤${p.multiScaleMaxSide}px)</option>
                <option value="0.5x-1x-2x-4x" ${p.multiScale === '0.5x-1x-2x-4x' ? 'selected' : ''}>0.5× + 1× + 2× + 4× (≤${p.multiScaleMaxSide}px)</option>
              </optgroup>
            </select>
          </label>
          ${
            p.multiScale === 'off'
              ? ''
              : `<label class="field-label">
            <span class="label-row">Max pass size ${helpButton('multiScaleMaxSide')}</span>
            <select class="select" data-param="multiScaleMaxSide">
              ${MULTI_SCALE_MAX_SIDE_CHOICES.map(
                (side) =>
                  `<option value="${side}" ${p.multiScaleMaxSide === side ? 'selected' : ''}>≤${side}px${side === SAFE_MULTI_SCALE_SIDE ? ' (default)' : ' (large)'}</option>`,
              ).join('')}
            </select>
          </label>`
          }
          ${
            multiScaleModeUpscales(p.multiScale)
              ? `<label class="field-label">
            <span class="label-row">Upscaled passes ${helpButton('multiScaleUpscale')}</span>
            <select class="select" data-param="multiScaleUpscale">
              <option value="bilinear" ${p.multiScaleUpscale === 'bilinear' ? 'selected' : ''}>Bilinear (default, tested)</option>
              <option value="pulse" ${p.multiScaleUpscale === 'pulse' ? 'selected' : ''}>PULSE 2×, twice for 4× (experimental)</option>
              <option value="pulse-bilinear" ${p.multiScaleUpscale === 'pulse-bilinear' ? 'selected' : ''}>PULSE 2×, then bilinear (experimental)</option>
            </select>
          </label>`
              : ''
          }
        </div>
        ${
          p.multiScale !== 'off' && p.multiScaleMaxSide > SAFE_MULTI_SCALE_SIDE
            ? `<div class="warning-banner" data-max-pass-warning>${esc(largePassWarning(p.multiScaleMaxSide))}</div>`
            : ''
        }
        ${
          multiScaleModeUpscales(p.multiScale) && p.multiScaleUpscale !== 'bilinear'
            ? `<div class="field-hint" style="margin-top:6px;" data-pulse-hint>PULSE (AI upscaling, 1.4 MB download once) makes the passes larger than the photo's own pixels${
                p.multiScaleUpscale === 'pulse' ? ', running again for passes beyond 2×' : ', with bilinear for any enlargement beyond 2×'
              }. Passes at most ${PULSE_MIN_UPSCALE}× the photo stay bilinear, and smaller passes are unchanged. Slower, and not yet benchmarked for grain outlines: check them.</div>`
            : ''
        }
        <label class="checkbox-label" style="margin-top:8px;">
          <input type="checkbox" data-param="excludeBorder" ${p.excludeBorder ? 'checked' : ''} /> Exclude border grains ${helpButton('excludeBorder')}
        </label>
        <label class="checkbox-label" style="margin-top:4px;">
          <input type="checkbox" data-param="tidyOutlines" ${p.tidyOutlines ? 'checked' : ''} /> Tidy outlines after analysis ${helpButton('tidyOutlines')}
        </label>
        <details class="advanced-block" style="margin-top:8px;" data-keep-open="fine-tuning">
          <summary>Fine-tuning</summary>
          <div class="grid-2" style="margin-top:6px;">
          <label class="field-label">
            <span class="label-row">Flow Threshold ${helpButton('flowThreshold')}</span>
            <input class="input" type="number" step="0.05" min="0.05" max="1" value="${p.flowThreshold}" data-param="flowThreshold" />
          </label>
          <label class="field-label">
            <span class="label-row">Cellprob Thresh ${helpButton('cellprobThreshold')}</span>
            <input class="input" type="number" step="0.1" min="-4" max="4" value="${p.cellprobThreshold}" data-param="cellprobThreshold" />
          </label>
          <label class="field-label">
            <span class="label-row">Min Size (px²) ${helpButton('minSize')}</span>
            <input class="input" type="number" step="1" min="4" max="500" value="${p.minSize}" data-param="minSize" />
          </label>
          ${(() => {
            const activePhoto = getActivePhoto(state);
            const cal = activePhoto?.calibration;
            if (!activePhoto || !cal || !Number.isFinite(cal.mmPerPx) || cal.mmPerPx <= 0) return '';
            const wScale = workingScaleFactorFor(activePhoto.width, activePhoto.height, p.scaleMode, activePhoto.analysisConfig?.fineGrainUpscale, p.multiScale, p.multiScaleMaxSide);
            const mmPerWorkPx = cal.mmPerPx / wScale;
            const minSizeMm2 = p.minSize * mmPerWorkPx * mmPerWorkPx;
            const eqDiamMm = 2 * Math.sqrt(minSizeMm2 / Math.PI);
            const stepMm2 = minSizeMm2 < 1 ? 0.05 : minSizeMm2 < 10 ? 0.5 : minSizeMm2 < 100 ? 1 : 5;
            const fmtMm2 = minSizeMm2 < 1 ? minSizeMm2.toFixed(2) : minSizeMm2 < 10 ? minSizeMm2.toFixed(1) : String(Math.round(minSizeMm2));
            return `<label class="field-label">
              <span class="label-row">Min Size (mm²)</span>
              <input class="input" type="number" step="${stepMm2}" min="0.01" value="${fmtMm2}" data-min-size-mm2="" title="Converted to working-resolution px² using the active photo's scale (${cal.mmPerPx.toFixed(3)} mm/px)" />
              <span class="field-hint">≈ Ø ${eqDiamMm.toFixed(1)} mm</span>
            </label>`;
          })()}
          <label class="field-label">
            <span class="label-row">Max Area Frac ${helpButton('maxGrainAreaFraction')}</span>
            <input class="input" type="number" step="0.01" min="0.01" max="1" value="${p.maxGrainAreaFraction}" data-param="maxGrainAreaFraction" />
          </label>
          <label class="field-label">
            <span class="label-row">Border margin (px) ${helpButton('excludeBorderMargin')}</span>
            <input class="input" type="number" step="1" min="0" max="100" value="${p.excludeBorderMargin}" data-param="excludeBorderMargin" />
          </label>
          </div>
          <p class="field-hint" style="margin-top:6px;">Min Size removes tiny noise blobs during segmentation (re-analyse to apply). To filter small grains from the PSD live, use Results → Statistics settings.</p>
        </details>
        <details class="advanced-block" style="margin-top:8px;" data-keep-open="advanced-analysis">
          <summary>Advanced (rarely needed)</summary>
          <div class="grid-2" style="margin-top:6px;">
            <label class="field-label">
              <span class="label-row">Flow steps ${helpButton('niter')}</span>
              <input class="input" type="number" step="10" min="50" max="1000" value="${p.niter}" data-param="niter" />
            </label>
            <label class="field-label">
              <span class="label-row">Seed density ${helpButton('minSeedDensity')}</span>
              <input class="input" type="number" step="1" min="1" max="20" value="${p.minSeedDensity}" data-param="minSeedDensity" />
            </label>
          </div>
          ${(() => {
            const cores = logicalCores();
            const auto = wasmThreadsFor('auto');
            const opts = cores === undefined ? [] : Array.from({ length: cores }, (_, i) => i + 1);
            return `<label class="field-label" style="margin-top:6px;">
              <span class="label-row">CPU threads ${helpButton('cpuThreads')}</span>
              <select class="select" data-cpu-threads="">
                <option value="auto" ${view.cpuThreadPref === 'auto' ? 'selected' : ''}>Auto${auto !== undefined ? ` (${auto} of ${cores})` : ''}</option>
                ${opts.map((n) => `<option value="${n}" ${view.cpuThreadPref === n ? 'selected' : ''}>${n}</option>`).join('')}
              </select>
              ${view.crossOriginIsolated ? '' : '<span class="field-hint">Multi-threading is unavailable on this page (not cross-origin isolated): the CPU uses 1 thread. Reloading the page once usually enables it.</span>'}
            </label>`;
          })()}
          ${
            view.canNotify
              ? `<label class="checkbox-label" style="margin-top:6px;">
                  <input type="checkbox" data-notify-done="" ${view.notifyWhenDone ? 'checked' : ''} /> Notify me when a long analysis finishes ${helpButton('notifyWhenDone')}
                </label>`
              : ''
          }
          <label class="checkbox-label" style="margin-top:6px;">
            <input type="checkbox" data-param="skipTilesOutsideRoi" ${p.skipTilesOutsideRoi ? 'checked' : ''} /> Skip areas outside the ROI (faster) ${helpButton('skipTilesOutsideRoi')}
          </label>
          <div class="clahe-block" style="margin-top:8px;">
            <label class="checkbox-label">
              <input type="checkbox" data-param="applyClahe" ${p.applyClahe ? 'checked' : ''} /> Apply CLAHE (contrast boost) ${helpButton('applyClahe')}
            </label>
            <span class="field-hint">Not recommended: it lowered accuracy with both models in testing.</span>
            ${
              p.applyClahe
                ? `<label class="field-label" style="margin-top:4px;">
                    <span class="label-row">CLAHE clip ${helpButton('claheClipLimit')}</span>
                    <input class="input" type="number" step="0.5" min="1" max="8" value="${p.claheClipLimit}" data-param="claheClipLimit" />
                  </label>`
                : ''
            }
          </div>
          <span class="field-hint" style="margin-top:6px;">Settings are remembered in this browser for your next visit.</span>
          <button type="button" class="btn btn-sm" data-action="reset-analysis-params" style="margin-top:6px;">Reset analysis settings to defaults</button>
        </details>
        <button type="button" class="btn btn-sm" data-action="run-active" style="margin-top:8px;" ${!state.activePhotoId || state.batchRunning || state.enhancing ? 'disabled' : ''} title="Re-analyse the photo shown in the middle with these settings">Re-analyse this photo</button>
      </details>
    </div>
  `;
}

export function formatBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
  return `${Math.round(n / 1e3)} kB`;
}

const fmtDate = (ms: number): string => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/**
 * Site storage line: when results were last downloaded (with "Download results…"), until when
 * the site stays in this browser (with "Keep longer"), how long sites are kept, and the
 * browser storage status.
 */
export function backupLineHtml(state: AppState, analysedCount: number, storageInfo: StorageInfo | null): string {
  const site = getActiveSite(state);
  if (!site) return '';
  const info = readBackupRecords()[site.siteId];
  const status = backupStatus(info, analysedCount > 0);
  const days = state.retentionDays;
  const expiresAt = siteExpiry(siteLastUsed(site, info, readRetentionSince()), days);
  const storage = storageInfo
    ? `<span class="field-hint">Browser storage: ${formatBytes(storageInfo.usage)} used${storageInfo.quota > 0 ? ` of ${formatBytes(storageInfo.quota)}` : ''} · ${
        storageInfo.persisted ? 'the browser will not clear it on its own' : 'the browser may clear it if space runs low'
      }</span>`
    : '';
  const keepFor = `<label class="field-hint row" style="gap:6px;align-items:center;">Keep sites in this browser for
      <select class="select select-xs" id="retention-days" aria-label="How long sites stay in this browser after their last use">
        ${RETENTION_CHOICES.map((d) => `<option value="${d}" ${d === days ? 'selected' : ''}>${d === 0 ? 'until I delete them' : `${d} days`}</option>`).join('')}
      </select> after last use ${helpButton('backup')}</label>`;
  // A site without results yet: only the storage choice and status.
  if (analysedCount === 0 && status.backedUpAt === null) return `<div class="backup-line">${keepFor}${storage}</div>`;
  return `<div class="backup-line ${status.needsBackup ? 'needs-backup' : ''}">
    <div class="row" style="justify-content:space-between;gap:6px;">
      <span>${status.needsBackup ? '⚠ ' : ''}Results downloaded: ${esc(status.ago)}${status.needsBackup && status.backedUpAt !== null ? ' (changed since)' : ''}</span>
      <button type="button" class="btn btn-sm ${status.needsBackup ? 'btn-primary' : ''}" data-action="open-download-results" title="Download every result file of this site (or of several sites) as one .zip" ${analysedCount > 0 ? '' : 'disabled'}>Download results…</button>
    </div>
    ${
      expiresAt !== null
        ? `<div class="row" style="justify-content:space-between;gap:6px;">
            <span class="field-hint">Stored in this browser until ${esc(fmtDate(expiresAt))}</span>
            <button type="button" class="btn btn-xs" data-action="keep-site-longer" title="Keep this site for another ${days} days from today">Keep longer</button>
          </div>`
        : '<span class="field-hint">Kept in this browser until you delete it.</span>'
    }
    ${status.needsBackup ? '<span class="field-hint">This browser is a working space, not an archive: download your results to keep them.</span>' : ''}
    ${keepFor}
    ${storage}
  </div>`;
}

/**
 * Top-of-panel notices: how storage works (until dismissed), what was just removed, and the
 * sites to be removed within a few days.
 */
export function retentionBannerHtml(state: AppState, now = Date.now(), since = readRetentionSince(now)): string {
  const parts: string[] = [];
  const days = state.retentionDays;
  if (!readFlag(RETENTION_EXPLAINED_KEY)) {
    parts.push(`<div class="basis-banner" role="note">
      <strong>Your photos and results are kept in this browser for up to ${days > 0 ? `${days} days` : 'as long as you keep them'} after you last use a site.</strong>
      ${days > 0 ? 'After that the site is removed from this browser. ' : ''}Use <em>Download results</em> (Site panel) to keep your results on your computer. The browser may also clear its storage sooner on its own (Safari after 7 days without a visit, unless the app is installed).
      <div class="row" style="margin-top:6px;"><button type="button" class="btn btn-xs" data-action="dismiss-retention-explained">Got it</button> ${helpButton('backup')}</div>
    </div>`);
  }
  if (state.storageOpenError) {
    parts.push(`<div class="warning-banner" role="alert"><strong>Browser storage could not be opened, so your sites cannot be loaded or saved.</strong>
      This happens in private / incognito windows, when the browser or an organisation policy blocks site storage, when the disk is full, or when the stored data is damaged.
      Try a normal window, check the browser's site-data settings and free disk space, then try again. <span class="summary-note">(${esc(state.storageOpenError)})</span>
      <div class="row" style="margin-top:6px;"><button type="button" class="btn btn-xs btn-primary" data-action="retry-storage">Try again</button></div></div>`);
  }
  if (state.storageFullNotice) {
    parts.push(`<div class="warning-banner" role="alert"><strong>Browser storage is full.</strong> ${esc(state.storageFullNotice)}
      <div class="row" style="margin-top:6px;gap:4px;flex-wrap:wrap;">
        <button type="button" class="btn btn-xs btn-primary" data-action="open-download-results">Download results…</button>
        <button type="button" class="btn btn-xs" data-action="free-space" title="Remove other sites whose results were downloaded and have not changed since">Free space…</button>
        <button type="button" class="btn btn-xs" data-action="dismiss-storage-full">OK</button>
      </div></div>`);
  }
  if (state.retentionNotice) {
    parts.push(`<div class="warning-banner" role="status">${esc(state.retentionNotice)}
      <div class="row" style="margin-top:6px;"><button type="button" class="btn btn-xs" data-action="dismiss-retention-notice">OK</button></div></div>`);
  }
  const held = state.retentionHeld.map((id) => state.sites.find((s) => s.siteId === id)).filter((s): s is NonNullable<typeof s> => s !== undefined);
  if (held.length > 0) {
    parts.push(`<div class="warning-banner" role="alert"><strong>Not used for ${days} days, but their results were never downloaded (or changed since):</strong> kept until you decide. Open a site to download its results or keep it (opening restarts its ${days}-day period).
      ${held
        .map((site) => `<div class="row" style="justify-content:space-between;gap:6px;margin-top:4px;">
          <span>${esc(site.name)}</span>
          <span class="row" style="gap:4px;">
            <button type="button" class="btn btn-xs btn-primary" data-action="open-site" data-site-id="${esc(site.siteId)}">Open</button>
            <button type="button" class="btn btn-xs" data-action="remove-held-site" data-site-id="${esc(site.siteId)}" title="Remove this site's photos and results from this browser">Remove…</button>
          </span>
        </div>`)
        .join('')}</div>`);
  }
  if (days > 0) {
    const { soon } = siteRetention(state.sites, readBackupRecords(), days, now, since);
    if (soon.length > 0) {
      parts.push(`<div class="warning-banner" role="alert"><strong>To be removed from this browser soon:</strong>
        ${soon
          .map(({ site, expiresAt, daysLeft }) => `<div class="row" style="justify-content:space-between;gap:6px;margin-top:4px;">
            <span>${esc(site.name)}: ${esc(fmtDate(expiresAt))} (${daysLeft <= 1 ? 'within a day' : `in ${daysLeft} days`})</span>
            ${
              site.siteId === state.activeSiteId
                ? '<span class="row" style="gap:4px;"><button type="button" class="btn btn-xs btn-primary" data-action="open-download-results">Download results…</button><button type="button" class="btn btn-xs" data-action="keep-site-longer">Keep longer</button></span>'
                : `<button type="button" class="btn btn-xs" data-action="open-site" data-site-id="${esc(site.siteId)}" title="Open it to download its results or keep it longer">Open</button>`
            }
          </div>`)
          .join('')}</div>`);
    }
  }
  return parts.length > 0 ? `<div class="panel-section">${parts.join('')}</div>` : '';
}

/** "8 photos · 6 analysed · 2 not calibrated · 1 failed": each part filters the list. */
export function photoSummaryHtml(state: AppState): string {
  if (state.photos.length < 2) return '';
  const parts = photoSummary(state);
  const shown = visiblePhotos(state).length;
  return `<div class="photo-summary" role="group" aria-label="Filter photos">
    ${parts
      .map(
        (p) =>
          `<button type="button" class="link-btn ${state.photoFilter === p.filter ? 'active' : ''} ${p.filter === 'failed' ? 'danger' : ''}" data-action="photo-filter" data-filter="${p.filter}" aria-pressed="${state.photoFilter === p.filter ? 'true' : 'false'}" title="${p.filter === 'all' ? 'Show all photos' : `Show only these photos`}">${esc(p.label)}</button>`,
      )
      .join('<span aria-hidden="true"> · </span>')}
    ${state.photoFilter !== 'all' ? `<span class="summary-note">Showing ${shown} — <button type="button" class="link-btn" data-action="photo-filter" data-filter="all">show all</button></span>` : ''}
  </div>`;
}

/** Bulk actions for the photos selected in select mode. */
export function bulkBarHtml(state: AppState): string {
  const n = state.selectedPhotoIds.size;
  const dis = n === 0 || state.batchRunning || state.enhancing ? 'disabled' : '';
  const scaleSource = state.scaleCopySourceId ? state.photos.find((p) => p.photoId === state.scaleCopySourceId) : undefined;
  if (scaleSource?.calibration) {
    return `<div class="bulk-bar" role="group" aria-label="Copy scale to selected photos">
    <span>Copy the scale of <strong>${esc(scaleSource.label)}</strong> (${scaleSource.calibration.mmPerPx.toPrecision(4)} mm/px) to ${n} selected photo${n === 1 ? '' : 's'}. Pre-selected: same pixel size, no scale yet. Only use it for photos taken with the same camera, zoom and height.</span>
    <button type="button" class="btn btn-xs btn-primary" data-action="copy-scale-apply" ${dis}>Copy scale</button>
    <button type="button" class="btn btn-xs" data-action="photo-select-mode">Cancel</button>
  </div>`;
  }
  return `<div class="bulk-bar" role="group" aria-label="Actions for selected photos">
    <span>${n} selected</span>
    <button type="button" class="btn btn-xs" data-action="photo-select-all">${n > 0 && n === visiblePhotos(state).length ? 'Select none' : 'Select all shown'}</button>
    <button type="button" class="btn btn-xs" data-action="photo-bulk" data-bulk="include" ${dis}>Include</button>
    <button type="button" class="btn btn-xs" data-action="photo-bulk" data-bulk="exclude" ${dis}>Leave out</button>
    <button type="button" class="btn btn-xs" data-action="photo-bulk" data-bulk="reanalyse" ${dis}>Re-analyse</button>
    <button type="button" class="btn btn-xs" data-action="photo-bulk" data-bulk="tidy" ${dis} title="Make every grain one solid piece in the selected analysed photos (detached specks reassigned or removed, holes inside a grain filled). Done after every analysis while Analysis settings → Tidy outlines after analysis is ticked; use this for photos analysed without it. Undo restores each photo.">Tidy outlines</button>
    <button type="button" class="btn btn-xs btn-danger" data-action="photo-bulk" data-bulk="delete" ${dis}>Delete…</button>
  </div>`;
}

/** Site picker options: surveys grouped by place (oldest first), then sites without a place. */
export function siteOptionsHtml(state: AppState): string {
  const active = getActiveSite(state);
  const byId = new Map(state.sites.map((s) => [s.siteId, s]));
  const groups = groupSitesByPlace(state.sites);
  const option = (id: string, label: string): string =>
    `<option value="${esc(id)}" ${id === active?.siteId ? 'selected' : ''}>${esc(label)} (${byId.get(id)?.photoOrder.length ?? 0})</option>`;
  const anyPlace = groups.some((g) => g.place !== null);
  return groups
    .map((g) => {
      const opts = g.surveys.map((s) => option(s.siteId, g.place !== null && s.date ? `${s.date} · ${s.name}` : s.name)).join('');
      if (!anyPlace) return opts;
      return `<optgroup label="${esc(g.place ?? 'Other sites')}">${opts}</optgroup>`;
    })
    .join('');
}

/** Place of the open survey, plus "new survey" and "compare over time" for that place. */
export function placeHtml(state: AppState): string {
  const site = getActiveSite(state);
  if (!site) return '';
  const places = [...new Set(state.sites.map((s) => placeName(s.place)).filter((p): p is string => p !== null))].sort();
  const place = placeName(site.place);
  const surveys = surveysOfSamePlace(state.sites, site.siteId);
  return `<label class="field-label site-place" style="margin-top:6px;">
    <span class="label-row">Place ${helpButton('sitePlace')}</span>
    <input class="input" type="text" list="place-list" maxlength="120" data-site-place="" value="${esc(place ?? '')}" placeholder="e.g. Rakaia reach 3 (same name for repeat surveys)" aria-label="Place of this survey" />
    <datalist id="place-list">${places.map((p) => `<option value="${esc(p)}"></option>`).join('')}</datalist>
  </label>
  ${
    place !== null
      ? `<div class="row" style="margin-top:4px;gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn btn-sm" data-action="new-survey" title="Start the next survey of ${esc(place)} (same statistics settings, new photos)">+ New survey of this place</button>
          ${surveys.length > 1 ? `<button type="button" class="btn btn-sm" data-action="compare-place" title="Compare the ${surveys.length} surveys of ${esc(place)} over time">Compare ${surveys.length} surveys over time</button>` : ''}
        </div>`
      : ''
  }`;
}

/** Survey date of the open site: entered, or the earliest photo date as a placeholder. */
export function surveyDateHtml(state: AppState): string {
  const site = getActiveSite(state);
  if (!site) return '';
  const fromPhotos = earliestPhotoDate(state.photos.filter((p) => p.included).map((p) => p.metadata?.timestamp));
  return `<label class="field-label survey-date" style="margin-top:6px;">
    <span class="label-row">Survey date ${helpButton('surveyDate')}</span>
    <input class="input" type="date" data-site-date="" value="${esc(site.surveyDate ?? '')}" aria-label="Survey date of this site" />
    <span class="field-hint">${site.surveyDate ? 'Entered by you.' : fromPhotos ? `Not set: the photos' date (${esc(fromPhotos)}) is used.` : 'Not set (the photos have no camera date).'}</span>
  </label>`;
}
