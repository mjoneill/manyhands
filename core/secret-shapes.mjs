/**
 * core/secret-shapes.mjs — #2749: the ONE list of credential shapes, shared by
 * the server's refused-write log redaction (#1217/#1343) and the guest loop's
 * provider error scrubbing (#1420).
 *
 * Each entry is [global RegExp, replacement text or function]. The server
 * replaces with the entry's marker so an existing refusal log keeps the same
 * readable output it always had; guest errors replace every shape with the
 * generic [REDACTED] marker, as they always did.
 *
 * ⚠️ This is a NET, NOT A GUARANTEE: a credential in a shape not listed here
 * still passes. Keep the list in one place so both paths move together, and
 * keep the negative controls in the tests so a broadened pattern does not
 * swallow ordinary text (hf_transfer, sk-learn, 12:30, card ids, commit SHAs,
 * UUIDs).
 */
export const SECRET_SHAPES = [
  [/(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{16,}/g, 'sk-ant-[REDACTED]'],            // Anthropic
  [/(?<![A-Za-z0-9])sk-or-v1-[A-Za-z0-9]{32,}/g, 'sk-or-[REDACTED]'],             // OpenRouter — NOT matched by the OpenAI shape (hyphens), found 2026-09-06
  [/(?<![A-Za-z0-9])sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}/g,
    (m) => `${m.slice(0, m.indexOf('-', 3))}-[REDACTED]`],                         // OpenAI project / service-account / admin key
  [/(?<![A-Za-z0-9])sk-[A-Za-z0-9]{32,}/g, 'sk-[REDACTED]'],                      // OpenAI-shaped
  [/(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{16,}/g, 'gh_[REDACTED]'],               // GitHub
  [/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{36,}/g, 'github_pat_[REDACTED]'],     // GitHub fine-grained PAT
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, 'xox-[REDACTED]'],                          // Slack
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA[REDACTED]'],                                    // AWS key id
  [/(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, 'AIza[REDACTED]'],  // Google API key — AIza + exactly 35 chars
  [/(?<![A-Za-z0-9])GOCSPX-[A-Za-z0-9_-]{16,}/g, 'GOCSPX-[REDACTED]'],            // Google OAuth client secret
  [/(?<![A-Za-z0-9])ya29\.[A-Za-z0-9_.-]{30,}/g, 'ya29.[REDACTED]'],              // Google OAuth access token (may contain dots)
  [/(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}/g, 'hf_[REDACTED]'],                      // Hugging Face token — 30+ alnum after hf_
  [/(?<![A-Za-z0-9])nvapi-[A-Za-z0-9_-]{40,}/g, 'nvapi-[REDACTED]'],              // NVIDIA API key
  [/(?<![A-Za-z0-9])xai-[A-Za-z0-9]{40,}/g, 'xai-[REDACTED]'],                    // xAI API key
  [/(?<!\d)\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, '[REDACTED-TELEGRAM]'],  // Telegram bot token: 8-10 digits : 35 chars (also inside bot URLs)
  [/\bmh_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, 'mh_[REDACTED]'],                   // #1343 — this board's own seat credentials (core/credentials.mjs TOKEN_SHAPE)
  [/(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,1000}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED-JWT]'],
  [/Bearer\s+[A-Za-z0-9._~+/=-]{20,}/g, '[REDACTED]'],                            // Authorization header value — shared, avoids ordinary phrases
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED-PRIVATE-KEY]'],
];

/** Redact secrets from a string, or recursively from arrays/plain objects. */
export function redactSecrets(value) {
  if (typeof value === 'string') {
    let out = value;
    for (const [re, sub] of SECRET_SHAPES) out = out.replace(re, sub);
    return out;
  }
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactSecrets(v);
    return out;
  }
  return value;
}

/** Provider error text made safe for a board post: strip @, redact every shape, cap at 120 chars. */
export function scrubErrorText(error) {
  let t = String(error || 'unknown').replace(/@/g, '');
  for (const [re] of SECRET_SHAPES) t = t.replace(re, '[REDACTED]');
  // #1420 — the old guest-specific Bearer shape stays as an extra step after
  // shared scrubbing, so short or glued Bearer values still scrub as before.
  t = t.replace(/Bearer\s+\S+/g, '[REDACTED]');
  return t.slice(0, 120);
}
