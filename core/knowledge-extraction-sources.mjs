/**
 * #2256 — the ONE fetch chain a shared link is read through, built in one place so the service (scripts/extract-once.mjs)
 * and the bench (scripts/extract-bench.mjs) cannot read a link two different ways.
 *
 *   a YouTube playlist      → its videos, each by its transcript (#2186; outermost: a page fetch of a playlist fails on its headers)
 *   a single YouTube video  → its transcript (yt-dlp; slice 2)
 *   a GitHub repo root      → its README plus each numbered lesson's README, one commit, pages kept byte for byte (slice 3)
 *   a course root           → the course's pages in order (#2266)
 *   an arXiv /abs/ link     → the paper itself, as HTML or else its PDF, never the abstract page (#2181)
 *   a Kaggle whitepaper     → its page if it carries the paper, else WITHHELD with the reason (#2268)
 *   a PDF                   → converted on this machine inside a deny-default sandbox, under its own size cap
 *   anything else           → its page, through the pinned fetcher
 *
 * The handlers can be injected (`page`, `youtube`, `playlist`, `github`, `course`) so the routing is testable without a
 * network; each defaults to the real one.
 */
import { createFetcher } from './knowledge-extraction-fetch.mjs';
import { createGitHubFetcher, withGitHub } from './knowledge-extraction-github.mjs';
import { createYouTubeFetcher, withYouTube, createYouTubePlaylistFetcher, withYouTubePlaylist } from './knowledge-extraction-youtube.mjs';
import { createCourseFetcher, withCourse } from './knowledge-extraction-course.mjs';
import { withArxiv } from './knowledge-extraction-arxiv.mjs';
import { withKaggleWhitepaper } from './knowledge-extraction-kaggle.mjs';
import { pdfBytesRead } from './knowledge-extraction-file.mjs';

export function createSourceFetcher({ allowHttp = false, allowPrivate = false, ytdlp = 'yt-dlp', page, youtube, playlist, github, course } = {}) {
  const pageFetcher = page ?? createFetcher({ allowHttp, allowPrivate, convertPdf: (bytes) => pdfBytesRead(bytes) });   // #2486: its text and the images it could not read
  const readVideo = youtube ?? createYouTubeFetcher({ bin: ytdlp });
  const readPlaylist = playlist ?? createYouTubePlaylistFetcher({ bin: ytdlp, readVideo });
  const readCourse = course ?? createCourseFetcher({ fetchSource: pageFetcher });
  const readRepo = github ?? createGitHubFetcher({ fetchSource: pageFetcher });
  // the same composition the service built inline before (scripts/extract-once.mjs, through 4928b13b)
  return withYouTubePlaylist(withYouTube(withGitHub(withCourse(withArxiv(withKaggleWhitepaper(pageFetcher)), readCourse), readRepo), readVideo), readPlaylist);
}
