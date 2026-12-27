const DIRECT_BLOCKING_PHRASE_RE =
  /\b(?:do\s+not\s+proceed|don['’]t\s+proceed|must\s+not\s+proceed|cannot\s+proceed|can['’]t\s+proceed|should\s+not\s+proceed|stop\s+before)\b/i;

const NEGATABLE_BLOCKING_TERM_RE =
  /\b(?:replan|halt|abort|reject|unsafe|blocking\s+(?:issue|defect|risk|gap)s?)\b/gi;

const CLAUSE_BOUNDARY_RE =
  /(?:[.!?;:\n]|,\s*(?:but|however|yet|except)\b|\b(?:but|however|yet|except)\b)/i;

const NEGATION_PREFIX_RE =
  /\b(?:no|not|never|without|zero|none|neither|nor|free\s+of|avoid(?:s|ed|ing)?|resolved?|eliminated?|cleared?|do\s+not|don['’]t|does\s+not|doesn['’]t|need\s+not|needn['’]t|no\s+need\s+to|no\s+reason\s+to)(?:\s+[a-z0-9'’-]+){0,3}\s*$/i;

/**
 * Conservative, negation-aware prose safety detector. Intended strictly as a
 * fail-closed safety guard beneath Steamroller's own supervisory decision.
 */
export function hasBlockingProse(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  if (DIRECT_BLOCKING_PHRASE_RE.test(text)) return true;
  const clauses = text.split(CLAUSE_BOUNDARY_RE);
  for (const clause of clauses) {
    NEGATABLE_BLOCKING_TERM_RE.lastIndex = 0;
    let match;
    while ((match = NEGATABLE_BLOCKING_TERM_RE.exec(clause)) !== null) {
      const prefix = clause.slice(0, match.index);
      if (!NEGATION_PREFIX_RE.test(prefix)) {
        return true;
      }
    }
  }
  return false;
}
