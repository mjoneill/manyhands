/**
 * #2609 — A TYPED DATE AGAINST A TEXT DATE MATCHES NOTHING, AND SAYS NOTHING.
 *
 * Dates on this board are stored as plain text (schema:dateCreated: every one of 131,880 live values an xsd:string,
 * 2026-12-24, in seven shapes — no fraction, 1 to 6 fraction digits, `+00:00` for `Z`). Standard SPARQL compares a
 * date as `?d > "…"^^xsd:dateTime`, and a string never compares with a dateTime, so the FILTER drops every row and the
 * answer is a well-formed zero that looks like a quiet room.
 *
 * On a zero answer, the endpoint asks `typedDatePlan` whether the query holds a typed date. A SIMPLE comparison —
 * `?v op "…"^^xsd:dateTime`, either order, op one of = != < <= > >= — is rewritten to cast the STORED side,
 * `xsd:dateTime(?v)`, and run once more. ⛔ NOT AS PLAIN TEXT: the shapes agree to the second and disagree inside it
 * (`…:00.5Z` sorts before `…:00Z`), so text gave 66 posts where the right answer was 67 (live, 2026-12-24). The cast
 * reads every stored shape, `+00:00` included, and a bound in any time zone, as the instant it names; a value it
 * cannot read drops out exactly as it would from the typed query. Anything else that holds a typed date gets the
 * note only: rows this cannot vouch for are never handed back.
 */
import { isZeroCountAnswer } from './predicate-shapes.mjs';

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const DT = String.raw`(?:xsd:dateTime|<http://www\.w3\.org/2001/XMLSchema#dateTime>)`;
const LIT = String.raw`"[^"\\\n]*"\^\^${DT}`;
const OP = String.raw`(?:<=|>=|!=|=|<|>)`;
const VAR = String.raw`[?$][A-Za-z_][A-Za-z0-9_]*`;
const CAST = `<${XSD}dateTime>`;

const ANY_TYPED = new RegExp(LIT);
const EVERY_TYPED = new RegExp(LIT, 'g');
const VAR_FIRST = new RegExp(String.raw`(${VAR})(\s*${OP}\s*${LIT})`, 'g');
const LIT_FIRST = new RegExp(String.raw`(${LIT}\s*${OP}\s*)(${VAR})(?![A-Za-z0-9_(])`, 'g');

/** The form that works, as the graph tool's description shows it (#2609 done-when 5; tests run it as given). */
export const DATE_FILTER_EXAMPLE = 'FILTER(xsd:dateTime(?d) > "2026-12-24T12:00:00Z"^^xsd:dateTime)';
export const DATE_ADVICE = 'Dates here (schema:dateCreated and the like) are stored as text: to compare one, cast the '
  + `stored side, e.g. ${DATE_FILTER_EXAMPLE}. `;

/** null when the query holds no typed date; else { rewritten (null unless EVERY typed date is a plain comparison), vars, comparisons, typed }. */
export function typedDatePlan(sparql) {
  if (typeof sparql !== 'string' || !ANY_TYPED.test(sparql)) return null;
  const vars = new Set();
  let n = 0;
  const rewritten = sparql
    .replace(VAR_FIRST, (_, v, rest) => { n += 1; vars.add(v); return `${CAST}(${v})${rest}`; })
    .replace(LIT_FIRST, (_, head, v) => { n += 1; vars.add(v); return `${head}${CAST}(${v})`; });
  // Every typed date must be one of the rewritten comparisons. Half a rewrite still answers zero, and the note would
  // then say "tried both ways" about a query that was never tried the right way.
  const typed = (sparql.match(EVERY_TYPED) || []).length;
  return { rewritten: n > 0 && n === typed ? rewritten : null, vars: [...vars], comparisons: n, typed };
}

/** The note for an answer the plan applied to. status: answered | both-empty | retry-failed | not-retried. */
export function typedDateNote(plan, status) {
  const v = plan.vars[0] ?? '?d';
  const form = `xsd:dateTime(${v}) > "…"^^xsd:dateTime`;
  // Only an ANSWERED retry proves the stored values are text: the cast found what the typed form could not. Every
  // other outcome says "if", because the field may really hold typed dates (#2609 done-when 4, review of 154db953).
  const typed = 'This query compares a date in typed form ("…"^^xsd:dateTime). ';
  const ifText = 'Most dates here (schema:dateCreated and the like) are stored as plain text, and text never equals or orders '
    + 'against a typed date, so if this field is one of them the query matches nothing as written. ';
  const note = status === 'answered'
    ? `${typed}The field it compares is stored as plain text, which never matches a typed date, so as written it found nothing. `
      + `These rows are from the same query with the stored side read as a date, ${form} (shown in ranAs). Write it that way next time.`
    : status === 'both-empty'
      ? `${typed}It was tried both ways, as written and with the stored side read as a date (${form}), and both found nothing, so this zero is not the date's form.`
      : status === 'retry-failed'
        ? `${typed}${ifText}A second try with the stored side read as a date (${form}) did not complete, so this zero is not an answer either way. Ask again in that form.`
        : `${typed}${ifText}Only a plain comparison (?v op "…"^^xsd:dateTime) is retried, and this one is not, so no rows were guessed. Read the stored side as a date: ${form}.`;
  return { status, note, ...(plan.rewritten && status !== 'not-retried' ? { ranAs: plan.rewritten } : {}) };
}

/**
 * The endpoint's step, given the query, its first answer and a way to ask the SAME store again. Returns the answer to
 * send: unchanged unless it is a zero holding a typed date. A retry that throws or answers with an error is
 * `retry-failed`, never silence (review of 154db953: a busy graph service must not bring the original bug back).
 * `ms` keeps meaning the first query; the retry's engine time is `typedDate.retryMs`.
 */
export async function retryTypedDate(sparql, result, runAgain) {
  if (!result || result.ask !== undefined) return result;
  if (!(result.returned === 0 || isZeroCountAnswer(sparql, result))) return result;
  const plan = typedDatePlan(sparql);
  if (!plan) return result;
  if (!plan.rewritten) return { ...result, typedDate: typedDateNote(plan, 'not-retried') };
  let again;
  try { again = await runAgain(plan.rewritten); } catch { again = null; }
  if (!again || again.error || !Array.isArray(again.rows)) return { ...result, typedDate: typedDateNote(plan, 'retry-failed') };
  const retryMs = typeof again.ms === 'number' ? again.ms : null;
  const found = again.returned > 0 && !isZeroCountAnswer(plan.rewritten, again);
  if (!found) return { ...result, typedDate: { ...typedDateNote(plan, 'both-empty'), retryMs } };
  return {
    ...result, rows: again.rows, returned: again.returned, truncated: again.truncated,
    ...(again.limit !== undefined ? { limit: again.limit } : {}),
    typedDate: { ...typedDateNote(plan, 'answered'), retryMs },
  };
}
