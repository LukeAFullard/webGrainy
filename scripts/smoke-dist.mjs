#!/usr/bin/env node
// Browser smoke test of the BUILT app (dist/): the integration check that unit tests cannot
// replace (asset paths, service worker, ONNX Runtime loading, workers).
//
//   1. Serves dist/ on a local port and checks every service-worker precache asset is 200.
//   2. Loads the app headless and fails on any console error / HTTP >= 400 / CSP violation.
//   3. Unless SMOKE_SKIP_INFERENCE=1: obtains the pinned U-Net weights (MODEL_PATH, or
//      downloads the pinned revision and verifies SHA-256), serves them in place of the
//      Hugging Face URL, analyses a generated test image with the WASM backend, and
//      requires the photo to finish "done" with > 0 grains.
//   5. Imports a hostile project file (markup in every stored text field) into a fresh page
//      and fails if the page navigates away or any injected element appears.
//   4. Records main-thread long tasks during the analysis and fails if any is longer than
//      SMOKE_MAX_LONGTASK_MS (default 5000): CPU inference must run in the worker.
//
// SMOKE_MODEL=cpsam runs Cellpose-SAM (INT8 weights, 316 MB) on a small image instead of
// U-Net. Weights are served by the local server (a 302 from the Hugging Face URL), because
// passing a body that large through Playwright's protocol crashes the browser.
//
// Usage: npm run build && npm run test:e2e:browser
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { chromium } from 'playwright';

const DIST = resolve('dist');
const MODEL_REVISION = '98e76b1374dc22cfff8193aca71c308f2b4dd3b3';
const MODELS = {
  unet: { file: 'ig2_unet_fp32.onnx', sha256: '5e692c5593ac15e614b77602e1d4f8c2f84dd939f4386b1f7e5641dbcd62053c', select: 'unet' },
  cpsam: { file: 'ig2_cpsam_int8_wo_fp32scale.onnx', sha256: '2cda0be5b81f1d0c0ac36998beb9f741e11833aacd089c4f5cee92488bab6f43', select: 'cpsam', weights: 'int8' },
};
const SMOKE_MODEL = process.env.SMOKE_MODEL === 'cpsam' ? 'cpsam' : 'unet';
const M = MODELS[SMOKE_MODEL];
const MODEL_URL = `https://huggingface.co/inYourOwnBrowser/imagegrains-2.0-onnx/resolve/${MODEL_REVISION}/${M.file}`;
const MAX_LONGTASK_MS = Number(process.env.SMOKE_MAX_LONGTASK_MS ?? 5000);
// Smaller image for Cellpose-SAM (several seconds per tile on a CPU).
const IMG = SMOKE_MODEL === 'cpsam' ? { w: 400, h: 300, n: 60, r0: 10, dr: 16 } : { w: 384, h: 288, n: 70, r0: 8, dr: 16 };
let modelFile = null;
const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS ?? 15 * 60 * 1000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.map': 'application/json',
};

function fail(msg) {
  console.error(`SMOKE FAIL: ${msg}`);
  process.exit(1);
}

if (!existsSync(join(DIST, 'index.html'))) fail('dist/ not built; run `npm run build` first.');

const server = createServer((req, res) => {
  if (req.url.startsWith('/__smoke_model') && modelFile) {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(statSync(modelFile).size),
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    createReadStream(modelFile).pipe(res);
    return;
  }
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = normalize(join(DIST, urlPath));
  if (!file.startsWith(DIST)) {
    res.writeHead(403).end();
    return;
  }
  if (urlPath.endsWith('/')) file = join(file, 'index.html');
  if (!existsSync(file)) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;
console.log(`serving dist/ at ${base}`);

// 1. Precache assets declared by the stamped service worker must all exist.
const sw = readFileSync(join(DIST, 'sw.js'), 'utf8');
if (sw.includes('__WEBGRAINY_')) fail('dist/sw.js has unreplaced placeholders.');
const lists = [...sw.matchAll(/const (?:SHELL|ORT)_ASSETS = (\[[^\]]*\]);/g)].map((m) => JSON.parse(m[1]));
for (const asset of lists.flat()) {
  const r = await fetch(new URL(asset, base));
  if (!r.ok) fail(`precache asset ${asset} -> HTTP ${r.status}`);
}
console.log(`ok: ${lists.flat().length} precache assets reachable`);

// 1b. The build must stamp the source commit (every export records it as appCommit).
const mainJs = readFileSync(join(DIST, 'ui', 'main.js'), 'utf8');
// The bundle is minified (variable names change): read the commit from the build banner, and
// check that the same commit string is compiled into the code (BUILD_COMMIT).
const commit = mainJs.match(/^\/\*! webGrainy \S+ build (\S+) \*\//)?.[1] ?? null;
if (commit !== null && mainJs.indexOf(JSON.stringify(commit), 40) === -1) {
  fail(`build banner names commit ${commit}, but the code does not contain it`);
}
if (mainJs.includes('__BUILD_COMMIT__') || commit === null || !/^[0-9a-f]{7,40}(-modified)?$/.test(commit)) {
  fail(`build commit not stamped into dist/ui/main.js (found ${commit})`);
}
console.log(`ok: build stamped with commit ${commit}`);

/** Path of the SHA-256-verified pinned weights (MODEL_PATH, or downloaded into .cache/). */
async function getModelFile() {
  let path = process.env.MODEL_PATH;
  if (!path) {
    const cacheDir = resolve('.cache');
    path = join(cacheDir, `${M.file.replace(/\.onnx$/, '')}.${MODEL_REVISION.slice(0, 8)}.onnx`);
    if (!existsSync(path)) {
      console.log(`downloading pinned ${SMOKE_MODEL} (${MODEL_REVISION.slice(0, 8)})...`);
      const r = await fetch(MODEL_URL);
      if (!r.ok) fail(`model download HTTP ${r.status}`);
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(path, Buffer.from(await r.arrayBuffer()));
    }
  }
  const sha = createHash('sha256').update(readFileSync(path)).digest('hex');
  if (sha !== M.sha256) fail(`${SMOKE_MODEL} SHA-256 mismatch: ${sha}`);
  return path;
}

/** A tiny valid RGB PNG (for project files built here). */
function tinyPng(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    td.copy(out, 4);
    out.writeUInt32BE(crc(td), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h, 120);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * A v1 (JSON) project file whose stored texts all carry markup: a meta refresh that would
 * navigate away and an element that must never appear in the page.
 */
function hostileProjectJson() {
  const X = '<meta http-equiv="refresh" content="0;url=https://example.com/smoke-phish"><b class="smoke-xss">x</b>';
  const w = 64;
  const masks = new Int32Array(w * w);
  for (let y = 10; y < 40; y++) for (let x = 10; x < 40; x++) masks[y * w + x] = 1;
  return JSON.stringify({
    format: 'webgrainy-project',
    version: 1,
    exportedAt: X,
    site: { siteId: 'smoke-hostile', name: `Site ${X}`, place: `Place ${X}`, photoOrder: ['h1'], options: { poolingMode: 'physical-area' }, createdAt: 1, updatedAt: Date.now() },
    photos: [{
      photoId: 'h1', siteId: 'smoke-hostile', label: `photo ${X}.png`, width: w, height: w, addedAt: 1, included: true,
      imageBase64: tinyPng(w, w).toString('base64'), imageMimeType: 'image/png',
      calibration: { mmPerPx: 0.5, pointA: { x: 0, y: 0 }, pointB: { x: 10, y: 0 }, physicalLengthMm: 5, pixelDistance: 10, source: 'copied', copiedFrom: X },
      metadata: { cameraMake: X, cameraModel: X, notes: X, timestamp: X, processingHistory: [{ step: 'enhancement', kind: 'upscale-2x', modelId: X, modelName: X, modelSha256: X, scaleFactor: 2, appliedAt: X }] },
    }],
    results: [{
      photoId: 'h1', status: 'done', updatedAt: 1,
      serializedSession: {
        version: 1,
        workingMasksBase64: Buffer.from(masks.buffer).toString('base64'),
        workingImage: { width: w, height: w, originalWidth: w, originalHeight: w, effectiveScaleFactor: 1, scaleModeApplied: '1.0x', dataBase64: '' },
        recommendation: { model: X, confidence: 1, rationale: X, metrics: {} },
        excludeBorder: true,
        borderMargin: 2,
        provenance: { appVersion: X, ortVersion: X, analyzedAt: X, modelId: 'ig2_unet_fp32', modelFile: X, modelRevision: X, modelSha256: X, executionProvider: X, inferencePipeline: X, scaleMode: X },
      },
    }],
  });
}

/** Step 5: a hostile project file must not navigate the page or inject markup. */
async function checkHostileProject(browser) {
  const context = await browser.newContext();
  const p = await context.newPage();
  const navigations = [];
  p.on('framenavigated', (f) => {
    if (f === p.mainFrame()) navigations.push(f.url());
  });
  await context.route('https://example.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: 'navigated away' }));
  await p.goto(base, { waitUntil: 'networkidle' });
  await p.waitForSelector('#archive-file-input', { state: 'attached', timeout: 30000 });
  await p.setInputFiles('#archive-file-input', { name: 'hostile.webgrainy.json', mimeType: 'application/json', buffer: Buffer.from(hostileProjectJson()) });
  await p.waitForFunction(() => /Imported project archive|Failed to import/.test(document.body.innerText), null, { timeout: 30000 });
  await p.waitForTimeout(2500);
  const left = navigations.filter((u) => !u.startsWith(base));
  if (left.length > 0) fail(`hostile project file navigated the page to ${left.join(', ')}`);
  const injected = await p.evaluate(() => document.querySelectorAll('.smoke-xss, body meta[http-equiv]').length);
  if (injected > 0) fail(`hostile project file injected ${injected} element(s) into the page`);
  if (!(await p.evaluate(() => document.body.innerText.includes('Imported project archive')))) fail('hostile project file was not imported (expected it to import with its texts shown as plain text)');
  await context.close();
  console.log('ok: hostile project file imported without navigation or injected markup');
}

const browser = await chromium.launch({ args: ['--disable-features=WebGPU'] });
const page = await browser.newPage();
await page.addInitScript(() => {
  window.__longTasks = [];
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) window.__longTasks.push(e.duration);
  }).observe({ type: 'longtask', buffered: true });
});
const problems = [];
page.on('console', (m) => {
  if (m.type() === 'error') problems.push(`console.error: ${m.text()}`);
});
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
page.on('response', (r) => {
  if (r.status() >= 400) problems.push(`HTTP ${r.status()} ${r.url()}`);
});

try {
  const skipInference = process.env.SMOKE_SKIP_INFERENCE === '1';
  if (!skipInference) {
    modelFile = await getModelFile();
    await page.route('https://huggingface.co/**', (route) => {
      if (route.request().url() !== MODEL_URL) {
        problems.push(`unexpected model URL (not pinned): ${route.request().url()}`);
      }
      return route.fulfill({
        status: 302,
        headers: { location: `${base}__smoke_model`, 'access-control-allow-origin': '*' },
      });
    });
  }

  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForSelector('#photo-file-input', { state: 'attached', timeout: 30000 });
  if (problems.length) fail(`page load: ${problems.join(' | ')}`);
  console.log('ok: app loaded without console errors');
  await checkHostileProject(browser);

  // Small synthetic "gravel" image drawn in the browser (PNG, base64).
  const drawGravel = (img) => page.evaluate(async (img) => {
    const c = new OffscreenCanvas(img.w, img.h);
    const g = c.getContext('2d');
    g.fillStyle = '#3a3630';
    g.fillRect(0, 0, img.w, img.h);
    let seed = img.seed ?? 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < img.n; i++) {
      const r = img.r0 + rnd() * img.dr;
      const x = r + rnd() * (img.w - 2 * r);
      const y = r + rnd() * (img.h - 2 * r);
      const grad = g.createRadialGradient(x - r / 3, y - r / 3, 1, x, y, r);
      const v = 150 + Math.floor(rnd() * 90);
      grad.addColorStop(0, `rgb(${v},${v - 8},${v - 20})`);
      grad.addColorStop(1, `rgb(${v - 70},${v - 76},${v - 86})`);
      g.fillStyle = grad;
      g.beginPath();
      g.ellipse(x, y, r, r * (0.6 + rnd() * 0.35), rnd() * Math.PI, 0, Math.PI * 2);
      g.fill();
    }
    const blob = await c.convertToBlob({ type: 'image/png' });
    const buf = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (const b of buf) s += String.fromCharCode(b);
    return btoa(s);
  }, img);

  if (skipInference) {
    console.log('SMOKE PASS (inference skipped)');
  } else {
    const pngB64 = await drawGravel(IMG);
    await page.setInputFiles('#photo-file-input', {
      name: 'smoke.png',
      mimeType: 'image/png',
      buffer: Buffer.from(pngB64, 'base64'),
    });
    await page.waitForSelector('.photo-item', { timeout: 30000 });
    // Settings are collapsed by default: open them to choose the model.
    await page.click('details.settings-block > summary');
    await page.selectOption('select[data-param="model"]', M.select);
    if (M.weights) await page.selectOption('select[data-param="cpsamWeights"]', M.weights);
    if (SMOKE_MODEL === 'cpsam') {
      // Cancel during a CPU tile (seconds long, so this is deterministic): the page must say at
      // once that it is stopping, and afterwards the photo is pending, not "running"
      // (production readiness review m1, m2).
      await page.click('button[data-action="run-active"]');
      // Wait for the tile loop itself ("tile N of M"): plain "Finding grains…" already shows before
      // the model download, which Cancel stops at once (no "Stopping…" phase to check).
      await page.waitForFunction(() => /Finding grains: tile \d+ of \d+/.test(document.getElementById('activity-bar')?.innerText ?? ''), null, { timeout: TIMEOUT_MS, polling: 250 });
      await page.locator('[data-action="cancel-batch"]:visible').first().click();
      const stoppingShown = await page
        .waitForFunction(
          () =>
            document.querySelectorAll('[data-action="cancel-batch"]').length === 0 &&
            [...document.querySelectorAll('button')].some((b) => b.disabled && b.textContent.trim() === 'Stopping…') &&
            /Stopping: the current step finishes first/.test(document.getElementById('activity-bar')?.innerText ?? ''),
          null,
          { timeout: 2000, polling: 50 },
        )
        .then(() => true, () => false);
      if (!stoppingShown) fail('Cancel did not switch the page to "Stopping…" at once');
      await page.waitForFunction(() => /Batch cancelled/.test(document.getElementById('viewport-footer')?.innerText ?? ''), null, { timeout: TIMEOUT_MS, polling: 500 });
      const item = await page.evaluate(() => document.querySelector('.photo-item')?.innerText ?? '');
      if (!/\bpending\b/.test(item) || /\brunning\b/.test(item)) fail(`after Cancel the photo should be pending, not running: ${item.replace(/\s+/g, ' ')}`);
      console.log('ok: Cancel shows "Stopping…" at once; the photo is pending afterwards');
    }
    await page.click('button[data-action="run-active"]');
    // Read the visible status line (#viewport-footer): the screen-reader announcer keeps the
    // previous batch's result while a batch runs, and an earlier (cancelled) batch's status must
    // not count as the end of this one.
    await page.waitForFunction(() => !/Batch (complete|error|cancelled)/.test(document.getElementById('viewport-footer')?.innerText ?? ''), null, { timeout: 30000, polling: 100 });

    const t0 = Date.now();
    await page.waitForFunction(
      () => /Batch complete|Batch error|Batch cancelled/.test(document.getElementById('viewport-footer')?.innerText ?? ''),
      null,
      { timeout: TIMEOUT_MS, polling: 2000 },
    );
    const footer = await page.evaluate(() => (document.getElementById('viewport-footer')?.innerText ?? '').match(/Batch[^\n]*/)?.[0] ?? '');
    console.log(`analysis finished in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${footer}`);
    if (!/1 done, 0 failed/.test(footer)) fail(`analysis did not succeed: ${footer}`);
    const longTasks = await page.evaluate(() => window.__longTasks.slice());
    const longest = Math.max(0, ...longTasks);
    console.log(`main thread: ${longTasks.length} long tasks, longest ${(longest / 1000).toFixed(2)} s`);
    if (longest > MAX_LONGTASK_MS) {
      fail(`the page froze for ${(longest / 1000).toFixed(1)} s (limit ${MAX_LONGTASK_MS / 1000} s): CPU inference must run in its worker`);
    }
    // Switch to the single-photo view and require a numeric D50.
    await page.click('[data-scope="photo"]');
    await page.waitForTimeout(500);
    const nText = await page.evaluate(() => document.body.innerText.match(/n = (\d+)/)?.[1] ?? '0');
    if (Number(nText) <= 0) fail('no grains reported after analysis');
    // ROI tool: a small triangle in one corner leaves most grains outside it.
    await page.click('button[data-tool="roiPoly"]');
    const stage = await page.locator('#canvas-stage').boundingBox();
    if (!stage) fail('no photo canvas');
    for (const [fx, fy] of [[0.3, 0.3], [0.45, 0.3], [0.3, 0.45]]) {
      await page.mouse.click(stage.x + stage.width * fx, stage.y + stage.height * fy);
    }
    await page.click('button[data-action="finish-shape"]');
    await page.waitForTimeout(500);
    const roiText = await page.evaluate(() => document.body.innerText);
    if (!/\d+ excluded by ROI/.test(roiText)) fail('drawing an ROI excluded no grains');
    // Flagged grains (outside the ROI now): the list grouped by reason, Prev / Next flagged.
    await page.click('button[data-tool="inspect"]');
    await page.click('details.flag-list > summary');
    const groups = await page.locator('.flag-group-title').allInnerTexts();
    if (!groups.some((g) => /Outside the ROI/.test(g))) fail(`Flagged list: no "Outside the ROI" group (${groups.join(' | ')})`);
    await page.locator('.flag-item').first().click();
    await page.click('button[data-nav="prevFlagged"]');
    await page.waitForTimeout(300);
    if ((await page.locator('.flag-item.active').count()) !== 1) fail(`Flagged list: the inspected grain is not marked (${await page.locator('.flag-item.active').count()} marked, list open: ${await page.locator('details.flag-list[open]').count()})`);
    if (process.env.SMOKE_SHOTS) await page.screenshot({ path: join(process.env.SMOKE_SHOTS, 'flagged.png') });
    // Bed cover (share of the analysed area): five shares that add up to 100%; this ROI leaves
    // every grain out, so the grains reaching into it count as mostly outside the ROI.
    {
      const block = page.locator('[data-bed-cover]').first();
      if ((await block.count()) === 0) fail('no Bed cover block on the dashboard');
      const shares = (await block.locator('td').allInnerTexts()).map((t) => Number.parseFloat(t));
      const total = shares.reduce((a, b) => a + b, 0);
      if (shares.length !== 5 || Math.abs(total - 100) > 0.3) fail(`Bed cover shares ${shares.join(' / ')} do not add up to 100%`);
      if (!(shares[3] > 0)) fail(`Bed cover: no area from grains mostly outside the ROI (${shares.join(' / ')})`);
      if (process.env.SMOKE_SHOTS) await block.screenshot({ path: join(process.env.SMOKE_SHOTS, 'bed-cover.png') });
      console.log(`ok: Bed cover with the ROI (counted / below cutoff / photo edge / outside ROI / no grain: ${shares.join(' / ')}%)`);
    }
    console.log(`ok: Flagged list (${groups.join('; ')}), Prev flagged`);
    await page.click('details.flag-list > summary');
    await page.click('button[data-action="close-inspector"]');
    await page.click('button[data-action="fit-view"]');
    await page.click('button[data-tool="roiPoly"]');
    await page.click('button[data-action="clear-areas"]');
    await page.waitForTimeout(500);
    if (/\d+ excluded by ROI/.test(await page.evaluate(() => document.body.innerText))) fail('Clear areas did not remove the ROI');
    console.log('ok: ROI tool excludes grains outside it; Clear areas removes it');
    // Tidy outlines runs after every analysis by default: the toolbar button finds nothing left.
    const tidyStatus = () => (document.getElementById('viewport-footer')?.innerText ?? '').match(/(Tidied 1 photo[^\n]*|Tidy outlines: nothing to tidy[^\n]*)/)?.[0] ?? '';
    await page.click('button[data-action="tidy-outlines"]');
    await page.waitForFunction(tidyStatus, null, { timeout: 15000 });
    const tidyMsg = await page.evaluate(tidyStatus);
    if (!/nothing to tidy/.test(tidyMsg)) fail(`the analysis did not tidy the outlines (Tidy outlines after analysis is on by default): ${tidyMsg}`);
    if (SMOKE_MODEL === 'unet') {
      // This image's raw U-Net outlines have holes: the automatic tidy is one undo step, so Undo
      // gives the raw outlines back, and Tidy outlines tidies them again (as analysed).
      await page.click('button[data-action="undo"]');
      await page.click('button[data-action="tidy-outlines"]');
      await page.waitForFunction(() => /Tidied 1 photo/.test(document.getElementById('viewport-footer')?.innerText ?? ''), null, { timeout: 15000 });
      console.log(`ok: Tidy outlines after analysis; Undo gives the raw outlines, Tidy again: ${(await page.evaluate(tidyStatus)).slice(0, 110)}`);
    } else {
      console.log(`ok: Tidy outlines after analysis (${tidyMsg.slice(0, 80)})`);
    }
    // Save image: the photo as shown, at the photo's own resolution, with provenance text.
    await page.click('.save-view-menu > summary');
    const [viewDl] = await Promise.all([page.waitForEvent('download'), page.click('button[data-action="save-view"][data-area="photo"]')]);
    const viewPng = readFileSync(await viewDl.path());
    const photoSize = await page.evaluate(() => document.getElementById('viewport-footer')?.innerText.match(/(\d+)×(\d+)px/)?.slice(1).map(Number) ?? []);
    const pngW = viewPng.readUInt32BE(16);
    const pngH = viewPng.readUInt32BE(20);
    if (pngW !== photoSize[0] || pngH !== photoSize[1] || !viewPng.includes(Buffer.from('iTXtwebGrainy'))) {
      fail(`Save image: ${pngW}×${pngH} PNG for a ${photoSize.join('×')} photo, provenance ${viewPng.includes(Buffer.from('iTXtwebGrainy'))}`);
    }
    if (process.env.SMOKE_SAVE_VIEW) writeFileSync(process.env.SMOKE_SAVE_VIEW, viewPng);
    await page.click('.save-view-menu > summary');
    console.log(`ok: Save image (${viewDl.suggestedFilename()}, ${pngW}×${pngH} px)`);
    // GeoPackage export through the Export dialog: a valid SQLite / GeoPackage file.
    await page.locator('[data-open-modal="export"]:visible').first().click();
    await page.selectOption('select[data-export-opt="what"]', 'outlines');
    await page.selectOption('select[data-export-opt="format"]', 'gpkg');
    const [gpkgDl] = await Promise.all([page.waitForEvent('download'), page.click('button[data-export="photo-gpkg"]')]);
    const gpkgPath = await gpkgDl.path();
    const { DatabaseSync } = await import('node:sqlite');
    const gdb = new DatabaseSync(gpkgPath, { readOnly: true });
    const integrity = gdb.prepare('PRAGMA integrity_check').get().integrity_check;
    const appId = gdb.prepare('PRAGMA application_id').get().application_id;
    const nGpkg = gdb.prepare('SELECT count(*) AS c FROM grain_outlines').get().c;
    gdb.close();
    // Same grains as the GeoJSON export (every detected grain, not only the counted ones).
    await page.selectOption('select[data-export-opt="format"]', 'geojson');
    const [jsonDl] = await Promise.all([page.waitForEvent('download'), page.click('button[data-export="photo-geojson"]')]);
    const nJson = JSON.parse(readFileSync(await jsonDl.path(), 'utf8')).features.length;
    if (integrity !== 'ok' || appId !== 0x47504b47 || nGpkg !== nJson || nGpkg < Number(nText)) {
      fail(`GeoPackage export: integrity ${integrity}, application_id ${appId}, ${nGpkg} grains (GeoJSON ${nJson}, counted ${nText})`);
    }
    console.log(`ok: GeoPackage export (${gpkgDl.suggestedFilename()}, ${nGpkg} grains) opens in SQLite`);
    // The whole site as one GeoPackage.
    const [siteDl] = await Promise.all([page.waitForEvent('download'), page.click('button[data-export="site-gpkg"]')]);
    const sdb = new DatabaseSync(await siteDl.path(), { readOnly: true });
    const sIntegrity = sdb.prepare('PRAGMA integrity_check').get().integrity_check;
    const sGrains = sdb.prepare('SELECT count(*) AS c FROM grain_outlines').get().c;
    sdb.close();
    if (sIntegrity !== 'ok' || sGrains !== nJson) fail(`site GeoPackage: integrity ${sIntegrity}, ${sGrains} grains (expected ${nJson})`);
    console.log(`ok: site GeoPackage (${siteDl.suggestedFilename()}) opens in SQLite`);
    await page.click('button[data-action="close-modal"]');
    // Rectify on four corners in order, then Undo rectify brings back the original photo.
    const sizeText = () => page.evaluate(() => document.getElementById('viewport-footer')?.innerText.match(/\d+×\d+px/)?.[0] ?? '');
    const sizeBefore = await sizeText();
    await page.click('button[data-tool="rectify"]');
    await page.waitForTimeout(300);
    const rstage = await page.locator('#canvas-stage').boundingBox(); // the sub-toolbar moved it
    for (const [fx, fy] of [[0.35, 0.35], [0.65, 0.35], [0.65, 0.65], [0.35, 0.65]]) {
      await page.mouse.click(rstage.x + rstage.width * fx, rstage.y + rstage.height * fy);
      await page.waitForTimeout(150);
    }
    await page.waitForSelector('button[data-action="rectify-undo"]', { timeout: 20000 }).catch(async () => {
      fail(`rectification did not complete: ${await page.evaluate(() => `${document.querySelector('.toolbar')?.textContent?.match(/Rectify \(\d\/4/)?.[0] ?? ''} | ${document.getElementById('viewport-footer')?.innerText ?? ''}`)}`);
    });
    await page.click('button[data-action="rectify-undo"]');
    await page.waitForFunction(() => /Undid the rectification/.test(document.body.innerText), null, { timeout: 20000 });
    if (await page.locator('button[data-action="rectify-undo"]').count()) fail('Undo rectify button still shown after undo');
    await page.waitForTimeout(500);
    if (!sizeBefore || (await sizeText()) !== sizeBefore) fail(`Undo rectify did not restore the photo size (${sizeBefore} -> ${await sizeText()})`);
    console.log(`ok: Rectify, then Undo rectify restores the original ${sizeBefore} photo`);
    // Undo rectify brings back the photo unanalysed: analyse it again for the reports below.
    await page.click('button[data-action="run-active"]');
    await page.waitForFunction(() => /Batch complete[^\n]*1 done, 0 failed/.test(document.body.innerText), null, { timeout: TIMEOUT_MS, polling: 1000 });
    // Site reports need a scale: calibrate with two clicks (the default 100 mm ruler).
    const calibrate = async () => {
      await page.click('button[data-tool="calibrate"]');
      await page.waitForTimeout(300);
      const cs = await page.locator('#canvas-stage').boundingBox();
      for (const fx of [0.2, 0.8]) {
        await page.mouse.click(cs.x + cs.width * fx, cs.y + cs.height * 0.5);
        await page.waitForTimeout(200);
      }
      await page.waitForFunction(() => /mm\/px/.test(document.querySelector('[data-scale-readout]')?.textContent ?? ''), null, { timeout: 15000 });
      await page.click('button[data-tool="inspect"]');
    };
    await calibrate();
    // Printable report with options: the "counted vs not counted" overlay and its legend.
    await page.locator('[data-open-modal="export"]:visible').first().click();
    await page.click('details.report-options > summary');
    await page.selectOption('select[data-report-opt="photoOverlay"]', 'counted');
    const [reportTab] = await Promise.all([page.waitForEvent('popup'), page.click('button[data-action="printable-report"]')]);
    await reportTab.waitForFunction(() => document.querySelector('h1') && document.querySelector('.photos'), null, { timeout: 30000 });
    const reportText = await reportTab.evaluate(() => document.body.innerText);
    if (!/Counted in the statistics/.test(reportText) || !/Grain shape and fabric/.test(reportText)) fail(`printable report: no counted-overlay legend or shape section (${reportText.slice(0, 200)})`);
    await reportTab.close();
    await page.click('button[data-action="close-modal"]');
    console.log('ok: printable report with the counted-grains overlay, shape and fabric');
    // Two surveys of one place, compared over time.
    const commit = async (sel, value) => { await page.fill(sel, value); await page.press(sel, 'Tab'); await page.waitForTimeout(400); };
    await commit('input[data-site-place]', 'Smoke reach');
    await commit('input[data-site-date]', '2024-05-01');
    page.once('dialog', (d) => d.accept('Smoke reach 2025'));
    await page.click('button[data-action="new-survey"]');
    await page.waitForFunction(() => /New survey of Smoke reach/.test(document.body.innerText), null, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('.photo-item').length === 0, null, { timeout: 15000 });
    await commit('input[data-site-date]', '2025-05-01');
    const coarser = await drawGravel({ ...IMG, n: Math.round(IMG.n * 0.6), r0: IMG.r0 + 6, seed: 11 });
    await page.setInputFiles('#photo-file-input', { name: 'smoke2.png', mimeType: 'image/png', buffer: Buffer.from(coarser, 'base64') });
    await page.waitForSelector('.photo-item', { timeout: 30000 });
    await page.click('button[data-action="run-active"]');
    await page.waitForFunction(() => /Batch complete[^\n]*1 done, 0 failed/.test(document.body.innerText), null, { timeout: TIMEOUT_MS, polling: 2000 });
    await calibrate();
    await page.click('button[data-action="compare-place"]');
    await page.waitForFunction(() => document.querySelectorAll('.compare-table tbody tr').length >= 2 && !/Loading the chosen sites/.test(document.body.innerText), null, { timeout: 30000 });
    const cmpText = await page.evaluate(() => document.body.innerText);
    if (!/2024-05-01 → 2025-05-01/.test(cmpText) || (await page.locator('[data-chart-dl="compare-time"]').count()) === 0) {
      fail(`Compare over time: no change table or time chart (${cmpText.slice(cmpText.indexOf("Whole site"), cmpText.indexOf("Whole site") + 1500)})`);
    }
    const [cmpCsv] = await Promise.all([page.waitForEvent('download'), page.click('button[data-action="export-comparison"]')]);
    const cmpCsvText = readFileSync(await cmpCsv.path(), 'utf8');
    if (!/survey_change,"?Smoke reach: 2024-05-01 -> 2025-05-01/.test(cmpCsvText)) fail('comparison CSV: no survey change row');
    const [cmpTab] = await Promise.all([page.waitForEvent('popup'), page.click('button[data-action="compare-report"]')]);
    await cmpTab.waitForFunction(() => document.querySelector('h1'), null, { timeout: 30000 });
    const cmpReport = await cmpTab.evaluate(() => ({ h1: document.querySelector('h1')?.textContent ?? '', text: document.body.innerText, svgs: document.querySelectorAll('svg').length }));
    if (cmpReport.h1 !== 'Smoke reach: 2 surveys' || !/Change over time/.test(cmpReport.text) || !/Differences between sites/.test(cmpReport.text) || cmpReport.svgs < 4) {
      fail(`comparison report: ${cmpReport.h1} | ${cmpReport.svgs} charts | ${cmpReport.text.slice(0, 300)}`);
    }
    if (process.env.SMOKE_SHOTS) await cmpTab.screenshot({ path: join(process.env.SMOKE_SHOTS, 'compare-report.png'), fullPage: true });
    await cmpTab.close();
    console.log(`ok: Compare over time (2 surveys of one place), comparison CSV and printable comparison report (${cmpReport.svgs} charts)`);
    if (process.env.SMOKE_SCREENSHOT) {
      // Optional visual check: grain ellipses and orientation vectors over the photo.
      await page.click('details.display-menu > summary');
      if (await page.locator('details.more-stats > summary').count()) {
        await page.click('details.more-stats > summary');
        await page.locator('details.more-stats').scrollIntoViewIfNeeded();
      }
      for (const ov of ['ellipses', 'orientations']) {
        const box = page.locator(`input[data-ov="${ov}"]`);
        if ((await box.count()) && !(await box.isChecked())) await box.check();
      }
      await page.waitForTimeout(800);
      await page.screenshot({ path: process.env.SMOKE_SCREENSHOT });
      console.log(`screenshot: ${process.env.SMOKE_SCREENSHOT}`);
    }
    if (problems.length) fail(problems.join(' | '));
    console.log(`SMOKE PASS (n = ${nText} grains)`);
  }
} finally {
  await browser.close();
  server.close();
}
