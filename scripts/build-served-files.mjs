#!/usr/bin/env node
/**
 * #2531 — build `served-files.json`, the exact list of static files the web
 * server may hand out. Slice A replaced the old deny list with this allow-list,
 * and the server only looks names up in the file; it never parses pages.
 *
 * The walk starts at the seven pages. It follows every import/export specifier
 * and dynamic `import()`, every `<script src>`, stylesheet `<link href>` and CSS
 * `@import`/`url()`, plus `/tests.js` (loaded by the board page in test mode).
 * Only relative paths inside this repository are followed.
 *
 *   node scripts/build-served-files.mjs           write served-files.json
 *   node scripts/build-served-files.mjs --check   exit 1 if it differs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../core/is-main.mjs';

export const PAGES = ['index.html', 'commons.html', 'insights.html', 'reading.html', 'retreat.html', 'settings.html', 'wiki.html', 'seat-chat.html'];   // #2656 seat-chat joins
export const EXTRA = ['tests.js', 'robots.txt'];

function scanImports(text) {
  const out = [];
  const add = (ref) => { if (ref) out.push(ref); };
  // [^;] rather than [^'"\n] so an import written over several lines (import { / a, / b / } from './x')
  // is still followed. A JS import statement cannot contain a semicolon, so this cannot run into the next one.
  // A statement starts at a line, or after ;, > or } (one-line <script>, two imports on a line); not in a comment.
  for (const m of text.matchAll(/(?:^|[;>}])\s*(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]/gm)) add(m[1]);
  for (const m of text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) add(m[1]);
  for (const m of text.matchAll(/\bimport\s*['"]([^'"]+)['"]/g)) add(m[1]);
  return out;
}

function scanCss(text) {
  const out = [];
  for (const m of text.matchAll(/@import\s+(?:url\()?\s*['"]([^'"]+)['"]\s*\)?/g)) out.push(m[1]);
  for (const m of text.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) out.push(m[1]);
  return out;
}

export function buildServedFiles(root) {
  const seen = new Set();
  const queue = [];
  const enqueue = (ref, from) => {
    if (!ref || /^(https?:)?\/\//.test(ref) || /^(data|mailto):/.test(ref) || ref.startsWith('#')) return;
    const clean = ref.split('?')[0].split('#')[0];
    if (!clean || clean.startsWith('/')) return; // the repo has no absolute asset refs
    const rel = path.posix.normalize(path.posix.join(path.posix.dirname(from), clean));
    if (rel.startsWith('..')) return;
    const full = path.join(root, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      throw new Error(`${from} names ${JSON.stringify(clean)}, which is not a file in this repository`);
    }
    queue.push(rel);
  };

  for (const page of [...PAGES, ...EXTRA]) {
    if (!fs.existsSync(path.join(root, page))) throw new Error(`missing page or asset: ${page}`);
    queue.push(page);
  }
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const ext = path.extname(rel).toLowerCase();
    if (ext === '.html') {
      const text = fs.readFileSync(path.join(root, rel), 'utf8');
      for (const m of text.matchAll(/<script\b[^>]*\bsrc=['"]([^'"]+)['"]/gi)) enqueue(m[1], rel);
      for (const m of text.matchAll(/<link\b[^>]*\bhref=['"]([^'"]+)['"][^>]*>/gi)) {
        if (/rel=['"]stylesheet['"]/i.test(m[0]) || /\.css(?:[?#]|$)/i.test(m[1])) enqueue(m[1], rel);
      }
      for (const ref of scanImports(text)) enqueue(ref, rel);
    } else if (ext === '.mjs' || ext === '.js') {
      for (const ref of scanImports(fs.readFileSync(path.join(root, rel), 'utf8'))) enqueue(ref, rel);
    } else if (ext === '.css') {
      for (const ref of scanCss(fs.readFileSync(path.join(root, rel), 'utf8'))) enqueue(ref, rel);
    }
  }
  return [...seen].sort().map((rel) => `/${rel}`);
}

if (isMain(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const file = path.join(root, 'served-files.json');
  const body = `${JSON.stringify(buildServedFiles(root), null, 2)}\n`;
  if (process.argv.includes('--check')) {
    const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (have !== body) {
      console.error('served-files.json is out of date: run node scripts/build-served-files.mjs');
      process.exit(1);
    }
    console.log(`served-files.json is up to date (${JSON.parse(body).length} files)`);
  } else {
    fs.writeFileSync(file, body);
    console.log(`wrote ${JSON.parse(body).length} files to served-files.json`);
  }
}
