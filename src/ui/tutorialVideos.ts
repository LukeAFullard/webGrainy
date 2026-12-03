/**
 * The video tutorials on YouTube (recorded with scripts/tutorials/, see docs/TUTORIAL_PLAN.md).
 * The app only links to them: nothing is loaded from YouTube until a link is clicked, and it
 * opens in a new tab.
 */

export const TUTORIAL_PLAYLIST_ID = 'PLGmpSTOJKOfQ';
export const TUTORIAL_PLAYLIST_URL = `https://www.youtube.com/playlist?list=${TUTORIAL_PLAYLIST_ID}`;

export interface TutorialVideo {
  /** Tutorial number (1-26). */
  n: number;
  title: string;
  /** YouTube video id. */
  id: string;
}

export interface TutorialChapter {
  title: string;
  videos: TutorialVideo[];
}

export const TUTORIAL_CHAPTERS: readonly TutorialChapter[] = [
  {
    title: 'Getting started',
    videos: [
      { n: 1, title: 'Welcome to webGrainy', id: 'J1oHVH9D8Cw' },
      { n: 2, title: 'Taking photos that measure well', id: 'SchKTatee2E' },
      { n: 3, title: 'Add photos and run your first analysis', id: 'hr_XwNxNPTI' },
      { n: 4, title: 'Choosing a model', id: 't-czPVdpPCM' },
    ],
  },
  {
    title: 'Scale',
    videos: [
      { n: 5, title: 'Set the scale', id: 'HdpBoRRjFcA' },
      { n: 6, title: 'Type a known scale, or copy one', id: 'hhyMR_fkA9g' },
      { n: 7, title: 'Straighten a photo taken at an angle', id: 'A71j6PSNBlo' },
    ],
  },
  {
    title: 'Areas and outlines',
    videos: [
      { n: 8, title: 'Mark the sampling area and leave things out', id: 'sMXeqEitFts' },
      { n: 9, title: 'Inspect grains and find suspect outlines', id: 'fNIpy3UlMTg' },
      { n: 10, title: 'Fix outlines: split, merge, delete and add', id: 'JIpQ1JOVMJ8' },
      { n: 11, title: 'Display options and saving an image', id: '5oJt09WC_O4' },
    ],
  },
  {
    title: 'Analysis settings',
    videos: [
      { n: 12, title: 'Analysis settings explained', id: 'VIuaFYJx3zQ' },
      { n: 13, title: 'Fine grains and image enhancement', id: 'yEA8lBU4QxE' },
      { n: 26, title: 'Multi-scale analysis', id: '7qcNPMAHKrs' },
    ],
  },
  {
    title: 'Results',
    videos: [
      { n: 14, title: 'Read the results for one photo', id: 'J4EcvOrRRq4' },
      { n: 15, title: 'Whole-site results', id: 'tUQNRj_P1Dg' },
      { n: 16, title: 'Statistics settings', id: 'DzuWj8YjRa8' },
      { n: 17, title: 'Working with many photos and sites', id: 'rzuBylJ1duQ' },
      { n: 18, title: 'Compare sites', id: '8gkIPJLjgp8' },
      { n: 19, title: 'Compare surveys over time', id: 'cVVH2VaIPjo' },
    ],
  },
  {
    title: 'Keeping and sharing results',
    videos: [
      { n: 20, title: 'Download your results', id: '85foPXwRBvs' },
      { n: 21, title: 'Exports and the printable report', id: 'L12rGfOy__E' },
      { n: 22, title: 'GeoTIFFs and GIS', id: 'KxX_XuxN5HI' },
      { n: 23, title: 'Save and reopen a project', id: 'X-z7H7_s0jk' },
      { n: 24, title: 'Help, shortcuts and good practice', id: 'e6lVZcs8o9Y' },
      { n: 25, title: 'Open your results in a GIS', id: 'u_6SqeF21fo' },
    ],
  },
];

/** A video's page on YouTube, inside the playlist (so the next tutorial follows). */
export function tutorialVideoUrl(v: TutorialVideo): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}&list=${TUTORIAL_PLAYLIST_ID}`;
}
