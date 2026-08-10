import { profile } from "@/content/profile";
import { hasFollowUpMarker, looksAnaphoric, tokens } from "./text";
import type { Ledger } from "./session";

/**
 * The coverage ledger — what the bot has already told this visitor, and how
 * deeply.
 *
 * This is what makes the conversation feel like a conversation. Ask "tell me
 * about yourself", then about hobbies, then "tell me about yourself in
 * detail", and without a ledger the third answer opens with the same sentence
 * as the first. With one, the model is told it already gave the short version
 * and must go further instead of restarting.
 *
 * Everything here is plain string work — no model call on the hot path. Topic
 * tags are derived from content/profile.ts at module load, so the taxonomy
 * cannot drift from the dossier.
 */

export type Depth = 1 | 2;

type Topic = {
  id: string;
  label: string;
  /** One hit is enough — distinctive words like an employer or project name. */
  strong: string[];
  /** Two hits needed — generic words that co-occur with lots of questions. */
  weak: string[];
};

const STOP = new Set([
  "and", "the", "for", "with", "a", "an", "of", "to", "in", "on", "at",
  "my", "our", "his", "her", "its", "as", "by", "or", "&",
]);

function words(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w));
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/* Derived topics. Employer and project names are distinctive enough to be
   `strong`; their tech stacks are `weak` because "FastAPI" or "Gemini" appears
   in several entries at once and a single shared word is not evidence that
   someone is asking about this particular role. */
const DERIVED: Topic[] = [
  ...profile.experience.map((r) => ({
    id: `exp:${slug(r.org)}`,
    label: `my ${r.org} ${/intern/i.test(r.title) ? "internship" : "role"}`,
    strong: words(r.org),
    weak: [...words(r.title), ...r.tech.flatMap(words)],
  })),
  ...profile.projects.map((p) => ({
    id: `proj:${slug(p.name)}`,
    label: p.name,
    strong: words(p.name),
    weak: p.tech.flatMap(words),
  })),
];

const FIXED: Topic[] = [
  {
    id: "bio",
    label: "who I am",
    strong: ["yourself", "bio"],
    weak: ["who", "you", "about", "tell", "introduce", "background", "summary", "story"],
  },
  {
    id: "edu",
    label: "my education",
    strong: ["cgpa", "college", "university", "degree", "education", "bms"],
    weak: ["study", "studied", "school", "graduate", "student", "marks", "score"],
  },
  {
    id: "skills",
    label: "my skills",
    strong: ["skills", "stack", "languages", "technologies"],
    weak: ["know", "use", "tech", "programming", "tools", "frameworks", "good"],
  },
  {
    id: "looking",
    label: "what I'm looking for next",
    strong: ["looking"],
    weak: ["role", "job", "next", "opportunity", "hiring", "available", "position", "want", "career"],
  },
  {
    id: "contact",
    label: "how to reach me",
    strong: ["email", "contact", "resume", "github", "linkedin", "phone"],
    weak: ["reach", "mail", "touch", "link", "profile", "download"],
  },
  {
    id: "hobbies",
    label: "what I do outside work",
    strong: ["hobbies", "hobby"],
    weak: ["fun", "interests", "outside", "free", "time", "personal"],
  },
  {
    id: "certs",
    label: "my certifications",
    strong: ["certification", "certifications", "certificate", "certified"],
    weak: ["course", "coursera", "specialization", "specialisation"],
  },
  {
    /* The flagship anecdote. Broken out from the Seedling Labs role because
       people ask about it by itself, and answering "that was at Seedling
       Labs" to someone who asked how the optimisation worked is a miss. */
    id: "llm-cost",
    label: "the token-cost work",
    strong: ["90"],
    weak: ["token", "tokens", "cost", "costs", "prompt", "cache", "optimise", "optimize", "reduce", "cut", "cheaper", "latency"],
  },
  {
    id: "identity",
    label: "whether I'm a real person",
    strong: ["bot", "chatbot", "robot"],
    weak: ["real", "human", "actually", "person", "really", "you"],
  },
];

const TOPICS: Topic[] = [...DERIVED, ...FIXED];

const LABELS = new Map(TOPICS.map((t) => [t.id, t.label]));
export const labelFor = (id: string) => LABELS.get(id) ?? id;

/** Ledger keys are capped so a long session can't grow the state hash forever. */
const MAX_LEDGER_KEYS = 24;

/**
 * Topics this message is about. At most two — beyond that the signal is noise
 * and the context block starts describing the whole résumé.
 */
export function tagMessage(norm: string): string[] {
  const set = new Set(tokens(norm));
  if (set.size === 0) return [];

  const scored: { id: string; score: number }[] = [];

  for (const t of TOPICS) {
    let strong = 0;
    for (const k of t.strong) if (set.has(k)) strong++;
    let weak = 0;
    for (const k of t.weak) if (set.has(k)) weak++;

    if (strong >= 1) scored.push({ id: t.id, score: 100 * strong + weak });
    else if (weak >= 2) scored.push({ id: t.id, score: weak });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 2).map((s) => s.id);
}

/**
 * How deep should this answer go?
 *
 * DETAIL when the visitor asked for more, pointed back at the last answer, or
 * has already been told about this topic once. That third clause is the one
 * that does the work: it means a repeat question escalates without the visitor
 * having to say "in more detail".
 */
export function decideDepth(
  norm: string,
  tags: string[],
  ledger: Ledger,
): { depth: Depth; repeats: string[]; explicit: boolean } {
  const repeats = tags.filter((t) => ledger[t]);
  const explicit = hasFollowUpMarker(norm) || looksAnaphoric(norm);
  return {
    depth: explicit || repeats.length > 0 ? 2 : 1,
    repeats,
    explicit,
  };
}

/** Record that these topics were just answered at this depth. */
export function applyLedger(
  ledger: Ledger,
  tags: string[],
  depth: Depth,
): Ledger {
  const next: Ledger = { ...ledger };
  for (const tag of tags) {
    const prev = next[tag];
    next[tag] = {
      d: (prev && prev.d > depth ? prev.d : depth) as Depth,
      n: (prev?.n ?? 0) + 1,
    };
  }

  const keys = Object.keys(next);
  if (keys.length > MAX_LEDGER_KEYS) {
    /* Drop the least-asked first — those are the topics a follow-up is least
       likely to return to. */
    keys
      .sort((a, b) => (next[a].n ?? 0) - (next[b].n ?? 0))
      .slice(0, keys.length - MAX_LEDGER_KEYS)
      .forEach((k) => delete next[k]);
  }
  return next;
}

function describeCoverage(ledger: Ledger): string {
  const parts = Object.entries(ledger)
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 6)
    .map(([id, e]) => {
      const how = e.d === 2 ? "in detail" : "briefly";
      const times = e.n > 1 ? `, ${e.n} times` : "";
      return `${labelFor(id)} (${how}${times})`;
    });
  return parts.join("; ");
}

/**
 * The volatile context block.
 *
 * Returned as a separate message, NOT appended to the system prompt — see the
 * cache note in content/systemPrompt.ts. Empty string means "send nothing",
 * which is the common case on a first question and keeps that request's prompt
 * identical to the cacheable baseline.
 */
export function buildContextBlock(args: {
  summary: string;
  ledger: Ledger;
  tags: string[];
  depth: Depth;
  repeats: string[];
  /** Opening words of the last answer on a repeated topic, if any. */
  priorOpening?: string | null;
}): string {
  const { summary, ledger, tags, depth, repeats, priorOpening } = args;
  const lines: string[] = [];

  if (summary) lines.push(`Visitor note: ${summary}`);

  const coverage = describeCoverage(ledger);
  if (coverage) lines.push(`Already covered: ${coverage}.`);

  if (repeats.length) {
    lines.push(
      `This repeats: ${repeats.map(labelFor).join(" and ")}. They already have that answer.`,
    );
    lines.push(
      "Go deeper: give the specifics you left out, do not restate what you already said, and do not open with the same sentence.",
    );
    if (priorOpening) {
      lines.push(`Your previous answer began: "${priorOpening}" — do not open that way again.`);
    }
  } else if (depth === 2 && tags.length) {
    lines.push(
      "They are asking you to go further on the last thing you said. Continue it; do not start over.",
    );
  }

  lines.push(
    depth === 2
      ? "Answer at depth: DETAIL — five to seven sentences, concrete specifics and real numbers."
      : "Answer at depth: BRIEF — two or three sentences.",
  );

  if (lines.length === 1) return ""; // depth line alone isn't worth a message
  return `<context>\n${lines.join("\n")}\n</context>`;
}
