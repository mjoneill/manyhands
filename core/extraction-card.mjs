/**
 * #2374 slice 2 — the Planned research card a teach/visual extraction asks for, and the request id that makes it
 * idempotent across requests, modes, retries, restarts and intentional re-runs.
 *
 * The key is derived from the ORIGINAL source job id (`job-` + sha256(url), the same string the saver uses for the base
 * job), never from an asking post, a mode or a re-run's `.r1` id. POST /api/cards accepts 8–64 [A-Za-z0-9-], while the
 * base job id is 68 characters, so the first 64 characters are the stable card requestId.
 */
import crypto from 'node:crypto';
import { DEFAULT_TEACHING_AUDIENCE, VISUAL_ITEMS_TEXT, teachingAudienceText } from './extract-command.mjs';
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const cardRequestIdFor = (url) => `job-${sha256(url)}`.slice(0, 64);
export const RESEARCH_CARD_COLUMN = 'planned';
export const RESEARCH_CARD_TYPE = 'task';
/** The board page that shows what a run saved. */
export const readingPath = (runId) => `/reading.html?run=${encodeURIComponent(String(runId).split('/').pop())}`;

/** A human-readable provenance line; a reaction names the reaction and its post, never an invented typed command. */
export function provenanceLabel(provenance) {
  if (!provenance || typeof provenance !== 'object') return '';
  if (provenance.kind === 'reaction') {
    const who = provenance.by ? ` by ${provenance.by}` : '';
    const when = provenance.at ? ` at ${provenance.at}` : '';
    return `${provenance.emoji ?? '📚'} reaction on post ${provenance.post ?? provenance.postId ?? '?'}${who}${when}`;
  }
  if (provenance.kind === 'post') return `post ${provenance.post ?? provenance.postId ?? '?'}${provenance.author ? ` by ${provenance.author}` : ''}`;
  if (provenance.kind === 'hand-resume') return `hand resume of ${provenance.jobId ?? 'a job'}`;
  return provenance.kind ? String(provenance.kind) : '';
}

/** The card payload. Same requestId, different mode text is fine: the API replays the first card and keeps its number. */
export function researchCardPayload({ url, runId, mode, command, provenance, actor = 'extractor', requestId, teachingAudience = DEFAULT_TEACHING_AUDIENCE, file = null }) {
  const visual = mode === 'visual';
  const who = teachingAudienceText(teachingAudience);
  // #2296 — an attached file has no link to open: `url` is its label (kind, attachment id, post), and the card says what
  // the file's bytes are and where the saved text is read
  const source = file?.urn
    ? [`Source: ${url}`, `File contents: ${file.urn}`, `Saved text: ${readingPath(runId)}`]
    : [`Source link: ${url}`];
  const lines = [
    `Please prepare concept-first teaching for ${who} from this source: ${url}`,
    '',
    ...source,
    `Successful run ID: ${runId}`,
    `Mode: ${mode}${visual ? ` — teach plus ${VISUAL_ITEMS_TEXT}` : ' — teach'}`,
    ...(visual ? [`Requested visuals: ${VISUAL_ITEMS_TEXT}.`] : []),
    ...(command !== undefined ? [`Exact typed command: ${command}`] : []),
    ...(provenance ? [`Provenance: ${provenanceLabel(provenance)}`] : []),
    '',
    `Ask for concept-first teaching for ${who}: start from the core concepts and build outward, rather than a source-order summary.`,
  ];
  return {
    title: `Research: concept-first teaching for ${who} — ${url}`,
    description: lines.join('\n'),
    type: RESEARCH_CARD_TYPE,
    column: RESEARCH_CARD_COLUMN,
    createdBy: actor,
    requestId,
  };
}
