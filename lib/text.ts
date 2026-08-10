/**
 * Pure string helpers. No imports, no state, no I/O.
 *
 * This file exists to break a dependency cycle: lib/faq.ts needs the
 * follow-up detectors to decide whether to serve a canned answer, and
 * lib/ledger.ts needs the same detectors to decide answer depth. If they lived
 * in either of those files the other would have to import it, and both import
 * each other's concepts. Keeping them dependency-free means both can import
 * from here and nothing points back.
 */

/* Combining marks left behind by NFKD decomposition. Built with `new RegExp`
   from an escaped string rather than written as a regex literal on purpose:
   as a literal the range is two invisible combining characters, which attach
   themselves to the preceding bracket in most editors and are impossible to
   review in a diff. */
const COMBINING_MARKS = new RegExp("[\\u0300-\\u036f]", "g");

/**
 * Canonical form for matching. Everything that compares visitor text — the FAQ
 * matcher, the topic tagger, the follow-up detectors — runs on this, so a
 * change here changes all three consistently.
 *
 * Strips a leading greeting and a trailing pleasantry because "hey what's your
 * email thanks" and "what's your email" are the same question, and the exact
 * match tier is otherwise defeated by politeness.
 */
export function normalise(input: string): string {
  const base = input
    .toLowerCase()
    .normalize("NFKD")
    .replace(COMBINING_MARKS, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return base
    .replace(/^(?:hi|hey|hello|so|ok|okay)\s+/, "")
    .replace(/\s+(?:please|thanks|thank you)$/, "")
    .trim();
}

/** Tokens of an already-normalised string. */
export function tokens(norm: string): string[] {
  return norm ? norm.split(" ") : [];
}

/* Word-boundary anchored so "moreover" doesn't read as "more" and "why" only
   fires as its own word. "tell me more" is covered by `more`; "in detail" is
   listed separately from `detail` so the two-word form matches even when the
   single word would have been ambiguous. */
const FOLLOW_UP =
  /\b(?:more|in detail|detail|details|elaborate|expand|deeper|go on|why|explain|specifics|examples?|again)\b/;

/**
 * Does this message ask to go further on something already said?
 *
 * A hit means: do not serve a canned answer (they've moved past it), and
 * answer at DETAIL depth.
 */
export function hasFollowUpMarker(norm: string): boolean {
  return FOLLOW_UP.test(norm);
}

/* Ordered alternation — "and what" and "what about" must be tried before the
   bare "and", or the shorter branch wins and swallows them. */
const ANAPHORIC_LEAD = /^(?:and what|what about|ok but|and|but|so|that|this)\b/;

/**
 * Does this message point back at the previous answer rather than standing on
 * its own? "and the tech stack?", "but why?", "what about the other one".
 *
 * Both gates matter. Position: "that" leading a short question is anaphoric,
 * but "what did you do that for" is ordinary English and must not fire.
 * Length: a long sentence starting with "so" is usually a fresh, fully-formed
 * question that happens to open with a discourse marker.
 */
export function looksAnaphoric(norm: string): boolean {
  const t = tokens(norm);
  if (t.length === 0 || t.length > 8) return false;
  return ANAPHORIC_LEAD.test(norm);
}
