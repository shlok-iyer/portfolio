import { SYSTEM_PROMPT } from "@/content/systemPrompt";
import { estTokens } from "./http";
import { buildContextBlock, type Depth } from "./ledger";
import { summariserModel } from "./models";
import { geminiComplete } from "./gemini";
import { openrouterComplete } from "./openrouter";
import type { Call, Usage } from "./provider";
import type { Ledger, Turn } from "./session";

/**
 * Turns session state into the exact messages sent to a model.
 *
 * Layout, and why:
 *
 *   [0]      system     SYSTEM_PROMPT          ~2,600 tok   invariant, cacheable
 *   [1]      user       <context> … </context>   ~320 tok   volatile
 *   [2..7]   u/a        last 6 turns             ~700 tok
 *   [last]   user       the new question         ~130 tok
 *
 * THE CONTEXT BLOCK IS A SEPARATE MESSAGE ON PURPOSE. Appending it to the
 * system prompt would change the prefix on every single request and destroy
 * the prompt cache entirely — the exact failure content/systemPrompt.ts warns
 * about. At index 1 it breaks the cache only from index 1 onward, and index 0
 * is ~85% of the prefix.
 */

/** Verbatim turns replayed to the model — 6 turns is 3 exchanges. */
const TAIL_TURNS = 6;
/** Assistant turns are trimmed; user turns are already capped at 500 chars. */
const ASSISTANT_TRIM = 600;
/** Hard prompt ceiling. Above this we shed context rather than oversend. */
const MAX_PROMPT_TOKENS = 4500;

export const MAX_OUT_BRIEF = 400;
export const MAX_OUT_DETAIL = 900;

export type Assembled = {
  system: string;
  messages: { role: "user" | "assistant"; content: string }[];
  maxTokens: number;
  promptTokens: number;
};

/** First clause of the most recent assistant answer on one of these topics. */
export function priorOpening(turns: Turn[], tags: string[]): string | null {
  if (!tags.length) return null;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t.r !== "a" || !t.g?.some((g) => tags.includes(g))) continue;
    const clause = t.c.split(/(?<=[.!?])\s/)[0] ?? t.c;
    return clause.slice(0, 120);
  }
  return null;
}

export function assemble(args: {
  question: string;
  turns: Turn[];
  summary: string;
  ledger: Ledger;
  tags: string[];
  depth: Depth;
  repeats: string[];
}): Assembled {
  const { question, turns, summary, ledger, tags, depth, repeats } = args;

  const context = buildContextBlock({
    summary,
    ledger,
    tags,
    depth,
    repeats,
    priorOpening: repeats.length ? priorOpening(turns, repeats) : null,
  });

  const tail = turns.slice(-TAIL_TURNS).map((t) => ({
    role: t.r === "u" ? ("user" as const) : ("assistant" as const),
    content: t.r === "a" ? t.c.slice(0, ASSISTANT_TRIM) : t.c,
  }));

  const build = (ctx: string, history: typeof tail) => [
    ...(ctx ? [{ role: "user" as const, content: ctx }] : []),
    ...history,
    { role: "user" as const, content: question },
  ];

  let ctx = context;
  let history = tail;
  let messages = build(ctx, history);

  const size = () =>
    estTokens(SYSTEM_PROMPT) +
    messages.reduce((n, m) => n + estTokens(m.content), 0);

  /* Shed oldest history first, then the summary. Never silently oversend —
     an over-long prompt is a hard provider error, and shedding a turn is a
     much smaller loss than a failed answer. */
  while (size() > MAX_PROMPT_TOKENS && history.length > 0) {
    history = history.slice(1);
    messages = build(ctx, history);
  }
  if (size() > MAX_PROMPT_TOKENS && ctx) {
    ctx = ctx.slice(0, 400);
    messages = build(ctx, history);
  }

  return {
    system: SYSTEM_PROMPT,
    messages,
    maxTokens: depth === 2 ? MAX_OUT_DETAIL : MAX_OUT_BRIEF,
    promptTokens: size(),
  };
}

/* ── rolling summary ──────────────────────────────────────────────────── */

/** Regenerate after this many new turns — every three exchanges. */
export const SUMMARY_EVERY = 6;
const SUMMARY_TIMEOUT_MS = 8_000;
const SUMMARY_MAX_CHARS = 800;
const SUMMARY_INPUT_TRIM = 250;

const SUMMARY_SYSTEM = `You compress a conversation into a short private note for the person answering. Write at most 120 words, third person, plain sentences.

Record only:
- who the visitor said they are, and what they seem to be evaluating Shlok for
- which topics were discussed, and from what angle
- anything they asked that could not be answered

Do not record the answers themselves. Do not add anything the transcript does not contain. Output the note only.`;

export function needsSummary(turnCount: number, sumUpto: number): boolean {
  return turnCount - sumUpto >= SUMMARY_EVERY;
}

/**
 * Rebuild the rolling summary. Runs inside after(), so it never costs the
 * visitor latency.
 *
 * Uses the cheapest PAID model, never a free one: the free tier's 50/day
 * allowance belongs to visitor-facing answers, and a background job that eats
 * one is a bad trade at any price. Its own timeout, well under the function's
 * maxDuration, so a hung summariser cannot hold the invocation open.
 *
 * Returns null on any failure — the caller then leaves the existing summary
 * alone and context degrades to the verbatim tail, which still works.
 */
export async function regenerateSummary(
  previous: string,
  turns: Turn[],
): Promise<{ text: string; usage: Usage | null } | null> {
  const spec = summariserModel();
  if (!spec) return null;

  const transcript = turns
    .map(
      (t) =>
        `${t.r === "u" ? "Visitor" : "Shlok"}: ${t.c.slice(0, SUMMARY_INPUT_TRIM)}`,
    )
    .join("\n");

  const call: Call = {
    model: spec.model,
    system: SUMMARY_SYSTEM,
    messages: [
      {
        role: "user",
        content: previous
          ? `Existing note:\n${previous}\n\nNew exchanges:\n${transcript}\n\nRewrite the note to cover both.`
          : `Conversation so far:\n${transcript}\n\nWrite the note.`,
      },
    ],
    maxTokens: 200,
  };

  const signal = AbortSignal.timeout(SUMMARY_TIMEOUT_MS);

  try {
    const complete =
      spec.provider === "gemini" ? geminiComplete : openrouterComplete;
    const { text, usage } = await complete(call, signal);
    const clean = text.trim().slice(0, SUMMARY_MAX_CHARS);
    return clean ? { text: clean, usage } : null;
  } catch {
    return null;
  }
}
