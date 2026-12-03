// Multi-scale analysis: coarse-to-fine 1× + 2× (+ 4×) fusion, scaled pixel cutoff, and high-res overlay export.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { addPhotos, analyse, calibrate, openDetails, PHOTO_B } from './flows.mjs';

export const chapter = 'Analysis settings';
export const title = 'Multi-scale analysis';
export const summary = 'Capture both large cobbles and fine pebbles in one fused mask, without losing the biggest stones.';

export async function prepare(d) {
  await addPhotos(d, [PHOTO_B]);
  await analyse(d);
  await calibrate(d, PHOTO_B);
  await d.click('[data-action="hide-guide"]').catch(() => {});
  await d.click('[data-tool="inspect"]');
  await d.fit();
}

export async function run(d) {
  const { page } = d;
  const P = PHOTO_B;

  await d.ring(page.locator('#dashboard-right .basis-banner').first());
  await d.caption('Single-scale analysis runs the model once, at one resolution. Here it found the main gravel and cobbles, while some smaller pebbles between them were missed.');
  await d.ring(null);

  await d.zoomAt(P, 580, 660, -4, { ms: 900 });
  await d.caption('Upscaling a photo 2× or 4× helps the model find fine pebbles, but can enlarge the biggest stones past the model\'s tile window so they split or vanish.');
  await d.fit({ after: 600 });

  await openDetails(d, 'Analysis settings', '#sidebar-left');
  await d.ring('[data-param="multiScale"]');
  await d.caption('<b>Multi-scale</b> solves this by running coarse-to-fine on the same photo and fusing the outlines onto one mask. It works on any photo, with or without a scale or GeoTIFF.');
  await d.caption('Choose <b>1× + 2×</b> for a balanced speed-and-detail pass, or <b>1× + 2× + 4×</b> for very fine pebbles, up to 4096 pixels per side. <b>Off</b> stays on the tested single-scale default.');

  await d.caption('Press its <b>?</b> button for details on how passes are combined.', { hold: 0 });
  await d.click(page.locator('[data-param="multiScale"]').locator('xpath=..').locator('[data-help]'), { after: 1400 });
  await d.ring('#app-dialog .modal-card');
  await d.caption('Large cobbles found at 1× are protected so finer passes cannot lose or over-split them, and tiles deep inside large cobbles are skipped to save time.');
  await d.ring(null);
  await d.click('#app-dialog [data-action="close-modal"]', { after: 700 });

  await d.ring('[data-param="multiScale"]');
  await d.caption('Switch <b>Multi-scale</b> to <b>1× + 2×</b>, then press <b>Re-analyse this photo</b>. The analysis is sped up here.', { hold: 0 });
  await d.select('[data-param="multiScale"]', '1x-2x', { after: 900 });
  await d.ring('[data-action="run-active"]');
  await d.wait(900);
  await d.ring(null);
  d.speed(6);
  d.answerPrompt('');
  await d.click('[data-action="run-active"]', { after: 800 });
  await d.waitForBatch();
  d.speed(1);
  await d.wait(800);

  const msBanner = page.locator('#dashboard-right .basis-banner', { hasText: 'Multi-scale' }).first();
  await d.ring(msBanner);
  await d.caption('The results banner shows the passes fused together. Every grain is counted <b>once</b>: cobbles kept from 1×, and new fine pebbles added from 2×.');
  await d.caption('Because the working mask is upscaled above 1×, <b>Min b-axis</b> automatically applies in finest-pass working pixels so newly resolved pebbles are kept instead of marked too small.');

  await d.ring('.stat-grid');
  await d.caption('Compare the count and grain-size percentiles: the fine tail is filled in while the coarse cobbles stay intact.');
  await d.ring(null);

  await d.zoomAt(P, 580, 660, -4, { ms: 900 });
  await d.caption('On screen, the original photo stays untouched underneath the crisp upscaled outlines, so you can always judge small pebbles against the real pixels.');
  await d.fit({ after: 600 });

  await d.ring('details.save-view-menu > summary');
  await d.caption('When you use <b>Save image</b> with outlines on, webGrainy exports at the full upscaled mask resolution so small outlines stay sharp in reports and slides.', { hold: 0 });
  await d.click('details.save-view-menu > summary', { after: 900 });
  const png = await d.download('[data-action="save-view"][data-area="photo"]', { after: 1200 });
  await d.ring(null);
  await d.click('details.save-view-menu > summary', { after: 500 }).catch(() => {});
  const size = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', png], { encoding: 'utf8' }).trim();
  await d.image(readFileSync(png), {
    type: 'png', scroll: false, hold: 4500,
    label: `The saved overlay image: <b>${size} pixels</b> (full working-mask resolution), keeping fine multi-scale outlines crisp.`,
    say: 'The saved overlay image uses the full working mask resolution, keeping fine multi scale outlines crisp for reports and slides.',
  });

  await d.caption('Multi-scale takes longer than single-scale, especially 1× + 2× + 4× on CPU. Keep the same mode across photos you compare; every export records the passes used.');
}
