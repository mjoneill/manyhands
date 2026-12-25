/**
 * #2645 — the page cleanup, in its own process so a runaway regex can be stopped.
 *
 * `/extract` turns a fetched page into its article text with htmlToText and mainContentHtml. Both search to the end of
 * the page again from every opening tag, and on a page with thousands of unclosed opening tags a single call can run
 * for minutes. JavaScript cannot interrupt a synchronous regex loop in the same process, so the parent forks this file,
 * sends the HTML, waits a bounded time, and kills this process if it has not answered.
 *
 * It computes both the text and the image count with the same articleText and htmlContentImages functions (each calls
 * mainContentHtml), and returns exactly what the synchronous functions return. The parent forks it with an empty
 * environment and no node flags, so no model key from the extractor is ever copied into this process.
 */
import { articleText } from './knowledge-extraction-fetch.mjs';
import { htmlContentImages } from './knowledge-unread-images.mjs';

process.once('message', (msg) => {
  try {
    const html = typeof msg?.html === 'string' ? msg.html : '';
    const text = articleText(html);
    const images = htmlContentImages(html);
    process.send({ ok: true, text, images }, () => process.exit(0));
  } catch (e) {
    process.send({ ok: false, error: String(e?.message ?? e) }, () => process.exit(1));
  }
});
