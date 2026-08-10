import { GoogleGenAI } from "@google/genai";
import type { Call, CompleteFn, Delta, Provider, Usage } from "./provider";

/**
 * Gemini provider.
 *
 * Everything Gemini-specific lives here — in particular the "step list" input
 * format, which is NOT how any other provider works and must never leak into
 * lib/openrouter.ts.
 */

/* Constructed lazily, not at module scope. The SDK validates the key when you
   build the client, so a module-level `new GoogleGenAI()` runs during
   `next build` (noisy) and, in a deploy where the env var is missing, would
   throw at import time — taking the route down before the friendly 503 ever
   runs. Memoised so we still build it once per warm instance. */
let client: GoogleGenAI | null = null;
function getClient() {
  if (!client) client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return client;
}

export const geminiConfigured = () => Boolean(process.env.GEMINI_API_KEY);

/* Usage is not reported on one fixed event: step.delta carries a running total
   in metadata, step.stop carries a final `usage`, and interaction.completed
   carries it on the interaction. Read whichever is present so the cache signal
   is never silently null. */
function usageFrom(event: unknown): unknown {
  if (!event || typeof event !== "object") return null;
  const e = event as {
    usage?: unknown;
    metadata?: { total_usage?: unknown };
    interaction?: { usage?: unknown };
  };
  return e.usage ?? e.interaction?.usage ?? e.metadata?.total_usage ?? null;
}

/* Field names differ across API versions and none of them are guaranteed, so
   probe rather than destructure. Everything unrecognised still survives on
   `raw`, which is what the cache signal is read from. */
function toUsage(raw: unknown): Usage {
  const r = (raw ?? {}) as Record<string, unknown>;
  const num = (...keys: string[]) => {
    for (const k of keys) {
      const v = r[k];
      if (typeof v === "number" && Number.isFinite(v)) return v;
    }
    return 0;
  };
  return {
    in: num("input_tokens", "prompt_token_count", "input_token_count"),
    out: num("output_tokens", "candidates_token_count", "output_token_count"),
    raw,
  };
}

/**
 * The Interactions API takes a "step list", not a list of role/content turns.
 * The SDK's InteractionsInput type also permits the turn form
 * ({role, content}), but this API version rejects it at runtime with
 * "use step_list input format instead of turn_list" — so the permissive type
 * is not a guide to what the server accepts.
 */
function toStepList(messages: Call["messages"]) {
  return messages.map((m) =>
    m.role === "assistant"
      ? {
          type: "model_output" as const,
          content: [{ type: "text" as const, text: m.content }],
        }
      : {
          type: "user_input" as const,
          content: [{ type: "text" as const, text: m.content }],
        },
  );
}

export const geminiProvider: Provider = async (call, signal) => {
  const stream = await getClient().interactions.create({
    model: call.model,
    /* store: false keeps this stateless — we send the history we chose and
       Google retains nothing. The default is true, which would persist every
       visitor's conversation server-side. Not our data to keep. */
    store: false,
    system_instruction: call.system,
    generation_config: {
      max_output_tokens: call.maxTokens,
      /* Lowercase is required — the API rejects "LOW". The SDK's type is
         `"minimal" | "low" | ... | (string & {})`, and that trailing
         `(string & {})` means TypeScript accepts any string, so a wrong case
         compiles fine and only fails at runtime.
         Latency lever: raise to "medium" if answers get sloppy about the
         "don't invent anything" rule. */
      thinking_level: "low",
    },
    input: toStepList(call.messages),
    stream: true,
  });

  const inner = stream[Symbol.asyncIterator]();

  async function* pump(): AsyncGenerator<Delta> {
    try {
      for (;;) {
        if (signal.aborted) break;
        const { value, done } = await inner.next();
        if (done) break;

        const raw = usageFrom(value);
        if (raw) yield { type: "usage", usage: toUsage(raw) };

        if (
          value.event_type === "step.delta" &&
          value.delta.type === "text" &&
          value.delta.text
        ) {
          yield { type: "text", text: value.delta.text };
        }
      }
    } finally {
      /* Releases the upstream connection when the visitor navigates away
         mid-answer. Without this the function keeps billing for a stream
         nobody is reading. */
      void inner.return?.();
    }
  }

  return pump();
};

/** Non-streaming call, used for the rolling summary. */
export const geminiComplete: CompleteFn = async (call, signal) => {
  const it = await geminiProvider(call, signal);
  let text = "";
  let usage: Usage | null = null;
  for (;;) {
    const { value, done } = await it.next();
    if (done) break;
    if (value.type === "text") text += value.text;
    else usage = value.usage;
  }
  return { text, usage };
};
