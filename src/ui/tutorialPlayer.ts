/**
 * Plays the video tutorials inside the app, in a dialog over the page, instead of opening YouTube.
 *
 * Nothing is loaded from YouTube until a video is clicked. The player comes from
 * youtube-nocookie.com (YouTube's privacy-enhanced mode) and is created anew for each video,
 * then removed when the dialog closes.
 *
 * The page is cross-origin isolated (COOP + COEP require-corp, for multi-threaded inference),
 * which blocks ordinary cross-origin frames. A `credentialless` iframe is allowed there; browsers
 * without it (Firefox and Safari at the time of writing) keep the links' default: the video opens
 * on YouTube in a new tab. The app's referrer policy is no-referrer, but YouTube refuses to play an
 * embed without a referrer (error 153), so the frame sends the site's origin only.
 */
import { TUTORIAL_CHAPTERS, tutorialVideoUrl, type TutorialVideo } from './tutorialVideos.js';

const VIDEOS: readonly TutorialVideo[] = TUTORIAL_CHAPTERS.flatMap((c) => c.videos).sort((a, b) => a.n - b.n);

/** Whether this page can show a YouTube player (false: links open YouTube instead). */
export function canEmbedTutorials(): boolean {
  if (typeof HTMLIFrameElement === 'undefined') return false;
  const isolated = (self as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
  return !isolated || 'credentialless' in HTMLIFrameElement.prototype;
}

/** The embed address of a video (privacy-enhanced mode, starts playing). */
export function tutorialEmbedUrl(v: TutorialVideo): string {
  return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(v.id)}?autoplay=1&rel=0&playsinline=1`;
}

interface Player {
  dialog: HTMLDialogElement;
  title: HTMLElement;
  frameBox: HTMLElement;
  prev: HTMLButtonElement;
  next: HTMLButtonElement;
  youtube: HTMLAnchorElement;
}

let player: Player | null = null;
let current = 0;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function build(): Player {
  const dialog = el('dialog', 'tutorial-player');
  dialog.setAttribute('aria-labelledby', 'tutorial-player-title');
  const head = el('div', 'tutorial-player-head');
  const title = el('h2', 'tutorial-player-title');
  title.id = 'tutorial-player-title';
  const close = el('button', 'btn btn-sm', 'Close');
  close.type = 'button';
  close.addEventListener('click', () => dialog.close());
  head.append(title, close);

  const frameBox = el('div', 'tutorial-player-frame');

  const foot = el('div', 'tutorial-player-foot');
  const prev = el('button', 'btn btn-sm', '‹ Previous');
  prev.type = 'button';
  prev.addEventListener('click', () => show(current - 1));
  const note = el('span', 'tutorial-player-note', 'Played from YouTube (youtube-nocookie.com).');
  const youtube = el('a', 'btn btn-sm', 'Open on YouTube ↗');
  youtube.target = '_blank';
  youtube.rel = 'noopener noreferrer';
  const next = el('button', 'btn btn-sm btn-primary', 'Next ›');
  next.type = 'button';
  next.addEventListener('click', () => show(current + 1));
  foot.append(prev, note, youtube, next);

  dialog.append(head, frameBox, foot);
  // Close on a click outside the player, and stop the video whenever the dialog closes.
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => frameBox.replaceChildren());
  document.body.appendChild(dialog);
  return { dialog, title, frameBox, prev, next, youtube };
}

function show(index: number): void {
  if (!player || index < 0 || index >= VIDEOS.length) return;
  current = index;
  const v = VIDEOS[index]!;
  player.title.textContent = `Tutorial ${v.n} of ${VIDEOS.length}: ${v.title}`;
  player.youtube.href = tutorialVideoUrl(v);
  player.prev.disabled = index === 0;
  player.next.disabled = index === VIDEOS.length - 1;
  // A new frame per video; `credentialless` must be set before it starts loading.
  const frame = document.createElement('iframe');
  frame.setAttribute('credentialless', '');
  frame.title = `Video: ${v.title}`;
  frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  frame.allowFullscreen = true;
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  frame.src = tutorialEmbedUrl(v);
  player.frameBox.replaceChildren(frame);
}

/** Opens the player at tutorial number `n` (1-26). Returns false if this browser cannot embed it. */
export function openTutorial(n: number): boolean {
  const index = VIDEOS.findIndex((v) => v.n === n);
  if (index < 0 || !canEmbedTutorials()) return false;
  player ??= build();
  show(index);
  if (!player.dialog.open) player.dialog.showModal();
  return true;
}

/**
 * Plays tutorial links (`a[data-tutorial]`) in the player on a plain click. A click with a
 * modifier key, or in a browser that cannot embed the player, follows the link to YouTube.
 */
export function installTutorialPlayer(): void {
  document.addEventListener(
    'click',
    (e) => {
      const target = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>('a[data-tutorial]') : null;
      if (!target || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (openTutorial(Number(target.dataset['tutorial']))) e.preventDefault();
    },
    true,
  );
}
