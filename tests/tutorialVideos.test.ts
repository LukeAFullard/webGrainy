import { describe, expect, it } from 'vitest';
import { TUTORIAL_CHAPTERS, TUTORIAL_PLAYLIST_ID, TUTORIAL_PLAYLIST_URL, tutorialVideoUrl } from '../src/ui/tutorialVideos.js';

describe('video tutorial links', () => {
  const videos = TUTORIAL_CHAPTERS.flatMap((c) => c.videos);

  it('lists tutorials 1 to 26, each once', () => {
    expect(videos.map((v) => v.n).sort((a, b) => a - b)).toEqual(Array.from({ length: 26 }, (_, i) => i + 1));
  });

  it('uses distinct, well-formed YouTube video ids', () => {
    for (const v of videos) expect(v.id).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(new Set(videos.map((v) => v.id)).size).toBe(videos.length);
  });

  it('links each video inside the playlist, over https on youtube.com', () => {
    expect(TUTORIAL_PLAYLIST_URL).toBe(`https://www.youtube.com/playlist?list=${TUTORIAL_PLAYLIST_ID}`);
    expect(tutorialVideoUrl(videos[0]!)).toBe(`https://www.youtube.com/watch?v=${videos[0]!.id}&list=${TUTORIAL_PLAYLIST_ID}`);
  });
});
