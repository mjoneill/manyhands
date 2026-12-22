/**
 * #2374 — what a person TYPES to ask the extractor for a read, in one place. The intake reads a link only when a post
 * starts with EXTRACT_COMMAND (or a sharer reacts 📚), so every message that tells someone how to get a link read builds
 * its words here, from the same constant the intake matches: the advice cannot drift from what actually works.
 * No imports, so the fetchers (youtube, github, course, blocks) can use it without a cycle through the intake.
 */
export const EXTRACT_COMMAND = '/extract';
/** After a failure or a refusal: what to post for one fresh attempt. */
export const RERUN_HOW = `post \`${EXTRACT_COMMAND} re-run <the link>\``;
/** For a link that was never read (a skipped window): what to post to have it read. */
export const EXTRACT_HOW = `post \`${EXTRACT_COMMAND} <the link>\``;
