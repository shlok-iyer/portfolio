/**
 * The one shape every model provider implements.
 *
 * The chat route talks only to this interface, which is what makes rotation
 * possible: lib/gemini.ts and lib/openrouter.ts speak completely different
 * wire protocols (a Gemini "step list" vs OpenAI-compatible SSE), and neither
 * detail escapes its own file.
 */

export type Usage = {
  in: number;
  out: number;
  /** Reported by OpenRouter; estimated from the registry when it isn't. */
  costUsd?: number;
  /**
   * The provider's own usage object, untouched.
   *
   * Kept because the useful cache signal has no home in the normalised fields:
   * Gemini reports `total_cached_tokens`, and if that stays 0 across
   * consecutive requests the deterministic prompt prefix has been broken and
   * nothing else will tell you.
   */
  raw?: unknown;
};

export type Delta =
  | { type: "text"; text: string }
  | { type: "usage"; usage: Usage };

export type Call = {
  /** Wire model name, not the registry id. */
  model: string;
  system: string;
  messages: { role: "user" | "assistant"; content: string }[];
  maxTokens: number;
};

/**
 * Returns an iterator, not an array: the caller drains it until the first text
 * token before committing to a Response, so provider errors can still become a
 * status code. See the drain loop in app/api/chat/route.ts.
 */
export type Provider = (
  call: Call,
  signal: AbortSignal,
) => Promise<AsyncIterator<Delta>>;

/** Non-streaming variant, used only for the rolling summary. */
export type CompleteFn = (
  call: Call,
  signal: AbortSignal,
) => Promise<{ text: string; usage: Usage | null }>;
