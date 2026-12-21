/**
 * core/command-index-view.mjs — #649: the command index as a panel. Browser-safe and pure: it builds the element and
 * leaves where to put it, and when to show it, to the caller (core/conversation-view.mjs, the "/" button by Post).
 * Every word comes from core/command-index.mjs, so the panel cannot disagree with the index.
 */
import { SURFACES, commandsOn } from './command-index.mjs';

export function renderCommandIndex(doc) {
  const mk = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const root = mk('div', 'cv-commands');
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Commands you can type');
  root.append(mk('div', 'cv-commands-title', 'Commands you can type'));
  for (const s of SURFACES) {
    const sec = mk('section', 'cv-commands-surface');
    sec.dataset.surface = s.key;
    sec.append(mk('div', 'cv-commands-head', s.label), mk('div', 'cv-commands-means', s.means));
    for (const c of commandsOn(s.key)) {
      const item = mk('div', 'cv-commands-item');
      const line = mk('div', 'cv-commands-does', c.does);
      item.append(line);
      if (c.who) item.append(mk('div', 'cv-commands-who', `Who: ${c.who}`));
      if (c.where) item.append(mk('div', 'cv-commands-who', `Where: ${c.where}`));
      const forms = mk('dl', 'cv-commands-forms');
      for (const f of c.forms) forms.append(mk('dt', null, f.usage), mk('dd', null, f.does));
      item.append(forms);
      sec.append(item);
    }
    root.append(sec);
  }
  return root;
}
