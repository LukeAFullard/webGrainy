import type { ComparedSite } from '../modules/siteComparison.js';
import type { PhotoFilter } from './photoList.js';
import { DEFAULT_SITE_OPTIONS } from '../modules/siteOptions.js';
import type { HelpKey } from './help.js';
import { DEFAULT_POSTPROCESS_OPTIONS } from '../modules/postprocessCore.js';
import { SAFE_MULTI_SCALE_SIDE } from '../modules/multiScaleFusion.js';
import { DEFAULT_RETENTION_DAYS } from '../modules/retention.js';
import { readReportOptions } from './prefs.js';
import type { ReportOptions } from './report.js';
import type {
  AnalysisConfig,
  EngineCapabilities,
  ModelId,
  ModelKind,
  CpsamWeights,
  MultiScaleMode,
  MultiScaleUpscale,
  Point2D,
  ScaleMode,
  SedimentStatsReport,
} from '../types/index.js';
import type { AnalysisSession } from '../modules/pipelineController.js';
import type {
  PhotoProcessStatus,
  PhotoRecord,
  SiteRecord,
} from '../modules/projectStorage.js';
import type {
  SiteAnalysisOptions,
  SiteAnalysisReport,
} from '../modules/siteAnalysis.js';

export type EditorToolMode =
  | 'inspect'
  | 'split'
  | 'merge'
  | 'delete'
  | 'addPolygon'
  | 'roiPoly'
  | 'excludePoly'
  | 'excludeBrush'
  | 'calibrate'
  | 'rectify';

export type DashboardTab = 'psd' | 'adequacy' | 'shape' | 'fabric';
export type WorkflowStepId = 'calibrate' | 'exclude' | 'segment' | 'edit' | 'export';
export type ModalKind = 'models' | 'export' | 'download-results' | 'delete-sites' | 'about' | 'help' | 'shortcuts' | null;
export type SwStatus = 'unsupported' | 'registering' | 'ready' | 'error';

export interface OverlaySettings {
  instanceIds: boolean;
  wentworthColors: boolean;
  ellipses: boolean;
  orientations: boolean;
  borderTruncated: boolean;
  opacity: number;
  loupe: boolean;
  loupeZoom: 2 | 4;
}

export interface UiAnalysisParams {
  model: ModelKind | 'auto';
  /** Cellpose-SAM weight file: auto / fp16 / int8 / fp4. */
  cpsamWeights: CpsamWeights;
  scaleMode: ScaleMode;
  /** Optional multi-scale pyramid analysis (see MultiScaleMode). */
  multiScale: MultiScaleMode;
  /**
   * "Max pass size": the longest side (px) a multi-scale pass may have (one of
   * MULTI_SCALE_MAX_SIDE_CHOICES; above SAFE_MULTI_SCALE_SIDE the sidebar warns).
   */
  multiScaleMaxSide: number;
  /** "Upscaled passes": how passes larger than the photo are made (MultiScaleUpscale). */
  multiScaleUpscale: MultiScaleUpscale;
  applyClahe: boolean;
  claheClipLimit: number;
  excludeBorder: boolean;
  flowThreshold: number;
  cellprobThreshold: number;
  minSize: number;
  maxGrainAreaFraction: number;
  /** Border-touch margin in working-resolution px (next analysis). */
  excludeBorderMargin: number;
  /** Advanced: flow-integration steps. */
  niter: number;
  /** Advanced: minimum converging pixels to seed a grain. */
  minSeedDensity: number;
  /** Skip inference tiles outside the photo's ROI / exclusions. */
  skipTilesOutsideRoi: boolean;
  /** "Tidy outlines" after each analysis: every grain one solid piece (default on). */
  tidyOutlines: boolean;
}

export interface AppState {
  capabilities: EngineCapabilities | null;
  isOnline: boolean;
  swStatus: SwStatus;
  /** A new app version is installed and waits for "Reload to update". */
  updateReady: boolean;
  /**
   * The page is not yet cross-origin isolated (first visit): a reload enables multi-threaded CPU
   * analysis. Done automatically on the landing page; in the workspace a button offers it.
   */
  isolationReloadPending: boolean;
  /** A newer version took over this page from another tab: reload before analysing. */
  staleBuild: boolean;
  /** Days sites are kept in this browser after their last use (0 = until deleted). */
  retentionDays: number;
  /** What the last automatic removal deleted (shown until dismissed). */
  retentionNotice: string | null;
  /**
   * Expired sites kept because their work was never downloaded (or changed since): the user
   * chooses to download, keep (open) or remove them. Site ids.
   */
  retentionHeld: string[];
  /** Browser storage is full: what failed and what to do (shown until dismissed). */
  storageFullNotice: string | null;
  /** Browser storage (IndexedDB) could not be opened at start-up: the error, shown with a retry. */
  storageOpenError: string | null;
  /** "Download results": also include the project file with the photos. */
  downloadIncludeProject: boolean;
  /** Outline / mask exports: only the grains counted in the statistics (default: on; untick for every grain). */
  exportCountedOnly: boolean;
  /** Printable report options (photo overlay, layout, optional sections); remembered in this browser. */
  reportOptions: ReportOptions;
  /** Export dialog choices for outlines / mask / photo (see photoExportChoice). */
  exportWhat: string;
  exportFormat: string;
  exportCoords: string;
  /** A results download is being prepared. */
  downloadingResults: boolean;
  /** Sites ticked in the Download results dialog (the open site when it opens). */
  downloadSiteIds: ReadonlySet<string>;

  sites: SiteRecord[];
  activeSiteId: string | null;
  photos: PhotoRecord[];
  activePhotoId: string | null;

  sessions: Map<string, AnalysisSession>;
  photoStatuses: Map<string, PhotoProcessStatus>;
  photoErrors: Map<string, string>;
  thumbUrls: Map<string, string>;

  siteReport: SiteAnalysisReport | null;
  singlePhotoStats: SedimentStatsReport | null;
  /** Why site pooling failed (e.g. uncalibrated photos), shown in the dashboard. */
  siteReportError: string | null;
  dashboardScope: 'site' | 'photo' | 'compare';
  /** Sites chosen for comparison (null = all sites). */
  compareSiteIds: string[] | null;
  /** Compare sites in pixels (when they are not calibrated). */
  compareInPixels: boolean;
  /** Comparison results for the chosen sites (computed asynchronously). */
  comparison: { loading: boolean; sites: ComparedSite[]; error: string | null } | null;
  dashboardTab: DashboardTab;
  psdXAxis: 'mm' | 'phi';
  histogramStepPhi: 0.5 | 1.0;

  activeTool: EditorToolMode;
  overlays: OverlaySettings;
  selectedGrainIds: Set<number>;
  /** Which photos the photo list shows. */
  photoFilter: PhotoFilter;
  /** Compare sites: order by survey date and show the time-series chart. */
  compareByDate: boolean;
  /** Photo list in select mode (checkboxes for bulk actions). */
  photoSelectMode: boolean;
  selectedPhotoIds: Set<string>;
  /** "Copy scale to photos": the photo whose scale is being copied (select mode is on). */
  scaleCopySourceId: string | null;
  inspectedGrainId: number | null;
  pendingCalibrationPoints: Point2D[];
  pendingRectifyPoints: Point2D[];
  /** Controlled toolbar inputs for Calibrate and 4-Pt Rectify so re-renders never reset them. */
  calibrationPreset: string;
  calibrationLength: number;
  calibrationUnit: 'mm' | 'cm';
  /** Calibrate tool: a known scale typed in, and whether it is mm per pixel or pixels per mm. */
  calibrationScaleValue: number | null;
  calibrationScaleUnit: 'mmPerPx' | 'pxPerMm';
  rectifyWidthMm: number;
  rectifyHeightMm: number;

  analysisParams: UiAnalysisParams;
  siteOptions: SiteAnalysisOptions;

  batchRunning: boolean;
  /** Cancel was pressed: the batch stops once the current step (e.g. a CPU tile) finishes. */
  batchStopping?: boolean;
  /** True while an optional AI enhancement (2× Upscale / Deblur) is running. */
  enhancing?: boolean;
  /** True while Save image is drawing the full-resolution PNG. */
  savingView?: boolean;
  batchProgress: {
    completed: number;
    total: number;
    currentPhotoId: string;
    currentLabel: string;
    stageDetail?: string;
  } | null;

  activeModal: ModalKind;
  /** Sites ticked in the Delete sites dialog. */
  deleteSiteIds: ReadonlySet<string>;
  /** True while the Delete sites dialog is deleting. */
  deletingSites: boolean;
  /** Topic shown first in the help dialog (null = full settings list). */
  helpTopic: HelpKey | null;
  /** Whether the full-page product overview / landing page is currently shown. */
  showLanding: boolean;
  /** Currently selected step in the landing page 5-step workflow walkthrough. */
  landingStep: WorkflowStepId;
  modelDownloads: Map<
    ModelId,
    {
      active: boolean;
      percent: number;
      loadedBytes: number;
      totalBytes: number;
      speedMBps: number;
      error?: string;
    }
  >;
  statusMessage: string;
}

export function createInitialState(): AppState {
  return {
    capabilities: null,
    isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
    swStatus: 'unsupported',
    updateReady: false,
    isolationReloadPending: false,
    staleBuild: false,
    retentionDays: DEFAULT_RETENTION_DAYS,
    retentionNotice: null,
    retentionHeld: [],
    storageFullNotice: null,
    storageOpenError: null,
    downloadIncludeProject: false,
    exportCountedOnly: true,
    reportOptions: readReportOptions(),
    exportWhat: 'outlines',
    exportFormat: 'geojson',
    exportCoords: 'lonlat',
    downloadingResults: false,
    downloadSiteIds: new Set(),

    sites: [],
    activeSiteId: null,
    photos: [],
    activePhotoId: null,

    sessions: new Map(),
    photoStatuses: new Map(),
    photoErrors: new Map(),
    thumbUrls: new Map(),

    siteReport: null,
    singlePhotoStats: null,
    siteReportError: null,
    // Start with the photo being looked at; the user can switch to the whole site.
    dashboardScope: 'photo',
    compareSiteIds: null,
    compareInPixels: false,
    comparison: null,
    dashboardTab: 'psd',
    psdXAxis: 'mm',
    histogramStepPhi: 0.5,

    activeTool: 'inspect',
    overlays: {
      instanceIds: true,
      wentworthColors: false,
      ellipses: false,
      orientations: false,
      borderTruncated: true,
      opacity: 0.45,
      loupe: false,
      loupeZoom: 2,
    },
    selectedGrainIds: new Set(),
    photoFilter: 'all',
    compareByDate: false,
    photoSelectMode: false,
    selectedPhotoIds: new Set(),
    scaleCopySourceId: null,
    inspectedGrainId: null,
    pendingCalibrationPoints: [],
    pendingRectifyPoints: [],
    calibrationPreset: '100|mm',
    calibrationLength: 100,
    calibrationUnit: 'mm',
    calibrationScaleValue: null,
    calibrationScaleUnit: 'mmPerPx',
    rectifyWidthMm: 500,
    rectifyHeightMm: 500,

    analysisParams: defaultAnalysisParams(),
    siteOptions: { ...DEFAULT_SITE_OPTIONS },

    batchRunning: false,
    batchStopping: false,
    enhancing: false,
    batchProgress: null,

    activeModal: null,
    deleteSiteIds: new Set(),
    deletingSites: false,
    helpTopic: null,
    showLanding: false,
    landingStep: 'calibrate',
    modelDownloads: new Map(),
    statusMessage: 'Ready — 100% local browser workspace',
  };
}

export class AppStore {
  private state: AppState;
  private readonly listeners = new Set<(state: AppState) => void>();

  constructor(initial?: AppState) {
    this.state = initial ?? createInitialState();
  }

  getState(): AppState {
    return this.state;
  }

  setState(updater: Partial<AppState> | ((prev: AppState) => AppState)): void {
    if (typeof updater === 'function') {
      this.state = updater(this.state);
    } else {
      this.state = { ...this.state, ...updater };
    }
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  subscribe(listener: (state: AppState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export function toAnalysisConfig(
  params: UiAnalysisParams,
): Omit<AnalysisConfig, 'signal' | 'onProgress' | 'calibration'> {
  return {
    model: params.model,
    cpsamWeights: params.cpsamWeights,
    scaleMode: params.scaleMode,
    multiScale: params.multiScale,
    ...(params.multiScale !== 'off' ? { multiScaleMaxSide: params.multiScaleMaxSide, multiScaleUpscale: params.multiScaleUpscale } : {}),
    applyClahe: params.applyClahe,
    claheClipLimit: params.claheClipLimit,
    excludeBorder: params.excludeBorder,
    skipTilesOutsideRoi: params.skipTilesOutsideRoi,
    tidyOutlines: params.tidyOutlines,
    postProcess: {
      flowThreshold: params.flowThreshold,
      cellprobThreshold: params.cellprobThreshold,
      minSize: params.minSize,
      maxGrainAreaFraction: params.maxGrainAreaFraction,
      excludeBorderMargin: params.excludeBorderMargin,
      niter: params.niter,
      minSeedDensity: params.minSeedDensity,
    },
  };
}

/** Default analysis settings: the engine defaults, i.e. the benchmarked configuration. */
export function defaultAnalysisParams(): UiAnalysisParams {
  return {
  model: 'auto',
  cpsamWeights: 'auto',
  scaleMode: 'auto',
  multiScale: 'off',
  multiScaleMaxSide: SAFE_MULTI_SCALE_SIDE,
  multiScaleUpscale: 'bilinear',
  applyClahe: false,
  claheClipLimit: 2.0,
  excludeBorder: true,
  // Single source of truth: the engine defaults, which match the configuration
  // benchmarked in validation/heldout (flow 0.45, min size 30 px).
  flowThreshold: DEFAULT_POSTPROCESS_OPTIONS.flowThreshold,
  cellprobThreshold: DEFAULT_POSTPROCESS_OPTIONS.cellprobThreshold,
  minSize: DEFAULT_POSTPROCESS_OPTIONS.minSize,
  maxGrainAreaFraction: DEFAULT_POSTPROCESS_OPTIONS.maxGrainAreaFraction,
  excludeBorderMargin: DEFAULT_POSTPROCESS_OPTIONS.excludeBorderMargin,
  niter: DEFAULT_POSTPROCESS_OPTIONS.niter,
  minSeedDensity: DEFAULT_POSTPROCESS_OPTIONS.minSeedDensity,
  skipTilesOutsideRoi: true,
  tidyOutlines: true,
};
}
