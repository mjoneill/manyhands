/**
 * #310 step 1, measured. In `observe` the board serves every request, so the question "who would `required` lock out?"
 * had no answer but reading every caller's code (#310's 12-04 list). This records it from the running server instead:
 * for each request `required` would refuse, one row keyed on what identifies a CALLER, counted.
 *
 *   code    the refusal `required` would give (AUTH_REQUIRED, TOKEN_UNKNOWN, TOKEN_EXPIRED, TOKEN_REVOKED, SCOPE_INSUFFICIENT)
 *   method  the HTTP method
 *   route   the path, query dropped, id-like segments collapsed to `:id`, so one caller polling many cards is one row
 *   who     the bound seat, else what kind of non-binding it was; NEVER a token, a hash or a hint taken from one
 *   client  the User-Agent's first product token (`curl`, `node`, `Mozilla`), so "which program" is answerable
 *
 * Nothing from a body is read. The map is bounded: past MAX_ROWS distinct rows, further ones only bump `overflow`.
 * In memory only: a restart starts a fresh window, and `since` says when this one began.
 */
const MAX_ROWS = 500;

const ID_SEGMENT = [
  /^\d+$/,                                                          // a card number
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // a uuid
  /^[0-9a-f]{16,}$/i,                                               // a long hex id
  /^(entity|decision):/i,                                           // a graph id
];

/** '/api/cards/123?x=1' → '/api/cards/:id'. Static paths keep their names (a page is a route, not an id). */
export function routeShape(urlPath) {
  const p = String(urlPath ?? '').split('?')[0].split('#')[0] || '/';
  return p.split('/').map((seg) => {
    let s = seg;
    try { s = decodeURIComponent(seg); } catch { /* keep raw */ }
    return ID_SEGMENT.some((re) => re.test(s)) ? ':id' : seg;
  }).join('/').slice(0, 200);
}

/** The User-Agent's first product token, lower-cased, letters/digits/._- only, capped. Absent → 'none'. */
export function clientOf(ua) {
  const first = String(ua ?? '').trim().split(/[\s/]/)[0] || '';
  const clean = first.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40);
  return clean || 'none';
}

/** Who, without anything a credential carries: the bound seat, or the kind of non-binding. */
export function whoOf(binding) {
  if (binding?.seat) return binding.seat;
  if (!binding) return 'anonymous';
  if (binding.reason === 'expired') return 'expired-credential';
  if (binding.reason === 'revoked') return 'revoked-credential';
  return 'unknown-credential';
}

export function createWouldRefuseLog({ now = () => new Date().toISOString(), maxRows = MAX_ROWS, log = null } = {}) {
  const rows = new Map();
  const since = now();
  let total = 0, overflow = 0;
  return {
    /** Record one would-be refusal. `decision` is authDecision's answer under `required`. */
    record({ decision, method, urlPath, binding, userAgent }) {
      if (!decision || decision.ok) return;
      total++;
      const r = { code: decision.code ?? `HTTP_${decision.status}`, method: String(method || 'GET').toUpperCase(), route: routeShape(urlPath), who: whoOf(binding), client: clientOf(userAgent) };
      const key = `${r.code} ${r.method} ${r.route} ${r.who} ${r.client}`;
      const at = now();
      const had = rows.get(key);
      if (had) { had.count++; had.lastAt = at; return; }
      if (rows.size >= maxRows) { overflow++; return; }
      rows.set(key, { ...r, count: 1, firstAt: at, lastAt: at });
      if (log) log(`[#310] would refuse under required: ${key}`);   // once per distinct row, so the log names each new caller once
    },
    total: () => total,
    report() {
      return { since, total, overflow, rows: [...rows.values()].sort((a, b) => b.count - a.count || a.route.localeCompare(b.route)).map((x) => ({ ...x })) };
    },
  };
}
