/**
 * Deterministic grounding guard for synthesized answers.
 *
 * The answer LLM occasionally states a proper noun that appears NOWHERE in the retrieved material —
 * observed on the validation corpus: "Sam Torres" when the graph only ever knew "Sam Okoye". This is a
 * FREE post-check (no extra LLM call — the judge lane is already the throughput bottleneck, issue I-1)
 * that flags capitalized, name-like tokens in an answer that are absent from every source, every graph
 * fact, AND the question itself. The answer layer uses the result only as a SIGNAL — it dampens the
 * confidence and surfaces the suspect terms — it never rewrites or blocks the answer.
 *
 * It is deliberately CONSERVATIVE: sentence-initial words and a small stop-list of ordinary
 * capitalized English are exempt, and comparison is case-insensitive after stripping possessives, so a
 * legitimate paraphrase is not punished. A missed hallucination is a safer failure here than a false
 * alarm on a correct answer — the primary defense is the hardened prompt; this is the safety net.
 */

// Capitalized words that are ordinary English / answer-scaffolding, not names — never flagged even
// when absent from the sources (keeps the guard from punishing normal prose the model Capitalizes).
const STOPWORDS = new Set<string>([
  // connectives / sentence scaffolding that can appear mid-clause capitalized
  "the", "this", "that", "these", "those", "there", "they", "their", "them", "it", "its", "as",
  "and", "but", "or", "according", "based", "however", "therefore", "additionally", "also", "note",
  "yes", "no", "not", "if", "when", "while", "because", "since", "although", "though", "furthermore",
  "moreover", "meanwhile", "overall", "both", "either", "neither", "per", "via",
  // answer / retrieval scaffolding words the model tends to Capitalize
  "sources", "source", "known", "facts", "fact", "question", "answer", "company", "brain", "global",
  "theme", "themes", "summaries", "summary", "inferred", "retired", "current", "unknown", "none",
  // days / months (dates the model may mention without them being verbatim in the sources)
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october",
  "november", "december",
]);

// A word token: a letter followed by letters/digits/apostrophes/hyphens (keeps "On-Call", "Priya's").
const WORD_RE = /[A-Za-z][A-Za-z0-9'’\-]*/g;
// A name-like candidate AFTER normalization: Capitalized, all letters, length >= 3 (Sam, Torres, Priya).
const CANDIDATE_RE = /^[A-Z][A-Za-z]{2,}$/;

/** Strip a trailing possessive ('s / ’s) and any stray apostrophes, leaving the bare word. */
function core(token: string): string {
  return token.replace(/['’]s$/i, "").replace(/['’]/g, "");
}

/**
 * Lowercased token set of the grounding material (sources + graph facts + the question). A token is
 * "grounded" iff it appears here — so any entity/name/word actually present in what the model was given
 * is never flagged, regardless of casing or a possessive suffix.
 */
export function groundingTokens(grounding: string): Set<string> {
  const set = new Set<string>();
  const matches = grounding.match(WORD_RE) ?? [];
  for (const m of matches) {
    const c = core(m).toLowerCase();
    if (c.length >= 2) set.add(c);
  }
  return set;
}

/**
 * Return the distinct name-like terms in `answer` that appear NOWHERE in `grounding`. Sentence-initial
 * words and the stop-list are exempt; comparison is case-insensitive after stripping possessives.
 * Reports the original surface form (e.g. "Torres"); result is capped — a runaway list adds no signal.
 */
export function findUngroundedTerms(answer: string, grounding: string, cap = 6): string[] {
  if (!answer || !answer.trim()) return [];
  const grounded = groundingTokens(grounding);
  const flagged: string[] = [];
  const seen = new Set<string>();

  // Split into rough sentences so each one's FIRST word (often a Capitalized common word, or a name the
  // model legitimately leads with) is exempt — the observed failure mode is a name stated mid-sentence.
  const sentences = answer.split(/(?<=[.!?:])\s+|\n+/);
  for (const sentence of sentences) {
    const words = sentence.match(WORD_RE) ?? [];
    for (let i = 0; i < words.length; i++) {
      if (i === 0) continue; // sentence-initial word — exempt (conservative)
      const c = core(words[i]);
      if (!CANDIDATE_RE.test(c)) continue; // not a capitalized, letters-only, name-like token
      const n = c.toLowerCase();
      if (seen.has(n) || STOPWORDS.has(n) || grounded.has(n)) continue;
      seen.add(n);
      flagged.push(c);
      if (flagged.length >= cap) return flagged;
    }
  }
  return flagged;
}
