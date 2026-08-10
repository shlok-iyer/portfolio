import { FAQ, type FaqEntry } from "@/content/faq";
import { normalise, tokens } from "./text";

/**
 * FAQ matcher: an exact tier and a scored tier.
 *
 * The bar for a canned answer is deliberately high. A false positive is worse
 * than a missed one — a missed match costs a fraction of a cent, whereas a
 * wrong match answers a question nobody asked, in a confident voice, and the
 * visitor concludes the bot doesn't understand them.
 */

const EXACT = new Map<string, FaqEntry>();
for (const entry of FAQ) {
  for (const q of entry.exact) {
    if (process.env.NODE_ENV !== "production" && normalise(q) !== q) {
      console.warn(
        `[ama] faq "${entry.id}" has a non-normalised exact string: ${JSON.stringify(q)} → ${JSON.stringify(normalise(q))}`,
      );
    }
    EXACT.set(q, entry);
  }
}

/** Above this many tokens, a question is not a canned question. */
const MAX_FUZZY_TOKENS = 12;
/** Score floor for a fuzzy match. */
const ACCEPT = 1.2;
/** Required lead over the runner-up — a close second means "ask the model". */
const MARGIN = 0.3;

function scoreEntry(entry: FaqEntry, qTokens: string[]): number {
  const set = new Set(qTokens);

  /* Gate before scoring, not after. Without this, "what's your email about at
     Seedling" scores well on the contact entry purely through "your" and
     "email" — the required-token check is what makes the entry refuse to
     match a question that is really about something else. */
  if (entry.require && !entry.require.some((r) => set.has(r))) return 0;

  let hits = 0;
  for (const kw of entry.any) if (set.has(kw)) hits++;

  /* Divided by sqrt(length) rather than length: plain overlap always favours
     one-word questions, and dividing by the full length punishes a naturally
     worded question too hard. */
  return hits / Math.sqrt(Math.max(1, qTokens.length));
}

export type FaqMatch = { entry: FaqEntry; via: "exact" | "fuzzy" };

/**
 * Best FAQ entry for this message, or null.
 *
 * Says nothing about whether the canned answer should actually be served —
 * that also depends on follow-up markers and the coverage ledger. See
 * shouldServeCanned().
 */
export function matchFaq(norm: string): FaqMatch | null {
  if (!norm) return null;

  const hit = EXACT.get(norm);
  if (hit) return { entry: hit, via: "exact" };

  const qTokens = tokens(norm);
  if (qTokens.length > MAX_FUZZY_TOKENS) return null;

  let best: FaqEntry | null = null;
  let bestScore = 0;
  let runnerUp = 0;

  for (const entry of FAQ) {
    const s = scoreEntry(entry, qTokens);
    if (s > bestScore) {
      runnerUp = bestScore;
      bestScore = s;
      best = entry;
    } else if (s > runnerUp) {
      runnerUp = s;
    }
  }

  if (!best || bestScore < ACCEPT || bestScore - runnerUp < MARGIN) return null;
  return { entry: best, via: "fuzzy" };
}
