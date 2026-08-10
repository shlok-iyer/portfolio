import type { Call, CompleteFn, Delta, Provider, Usage } from "./provider";

/**
 * OpenRouter provider — OpenAI-compatible /chat/completions over SSE.
 *
 * Hand-rolled rather than pulled from an SDK: the route already owns its
 * streaming loop, this is ~120 lines, and it keeps the dependency list at
 * zero. Everything OpenRouter-specific stops at this file.
 */

const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
const TIMEOUT_MS = 25_000;

export const openrouterConfigured = () =>
  Boolean(process.env.OPENROUTER_API_KEY);

/** Carries `body` so lib/http.ts's describe() prints something useful. */
export class OpenRouterError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string) {
    super(`OpenRouter ${status}`);
    this.name = "OpenRouterError";
    this.status = status;
    this.body = body;
  }
}

function headers() {
  return {
    Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    /* Attribution. OpenRouter surfaces these on its dashboards and they
       matter for standing on the free tier. */
    "HTTP-Referer": process.env.AMA_SITE_URL || "http://localhost:3000",
    /* ASCII ONLY. Header values are ByteString (latin-1); a single non-Latin-1
       character makes fetch throw a TypeError before the request is sent, so
       an em-dash here failed every OpenRouter call 100% of the time while
       looking like a transient network fault in the logs. Do not "fix" the
       punctuation. */
    "X-Title": "Shlok Iyer - Ask me anything",
  };
}

function body(call: Call, stream: boolean) {
  return JSON.stringify({
    model: call.model,
    messages: [
      { role: "system", content: call.system },
      ...call.messages,
    ],
    stream,
    /* Two spellings on purpose: `stream_options` is the OpenAI-compatible
       form, `usage` is OpenRouter's own. Which one is honoured depends on the
       upstream provider a request gets routed to, and sending both costs
       nothing. Without usage we cannot charge the session's token budget and
       a session becomes effectively free forever. */
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    usage: { include: true },
    max_tokens: call.maxTokens,
    temperature: 0.4,
    top_p: 0.9,
    provider: {
      allow_fallbacks: true,
      /* Do not route this through providers that train on the payload. The
         visitor did not sign up for that. */
      data_collection: "deny",
    },
  });
}

function toUsage(raw: unknown): Usage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
  return {
    in: n("prompt_tokens"),
    out: n("completion_tokens"),
    costUsd: typeof u.cost === "number" ? u.cost : undefined,
    raw,
  };
}

/**
 * An error can arrive as an object inside a 200 stream instead of as an HTTP
 * status — this is how a rate-limited free model usually presents. If it isn't
 * detected the stream just ends with no text, which reads as "empty response",
 * never trips the breaker, and gets the same dead model re-picked forever.
 */
function throwIfErrorChunk(parsed: Record<string, unknown>) {
  const e = parsed.error as { code?: number; message?: string } | undefined;
  if (!e) return;
  throw new OpenRouterError(
    typeof e.code === "number" ? e.code : 502,
    JSON.stringify(e),
  );
}

export const openrouterProvider: Provider = async (call, signal) => {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: headers(),
    body: body(call, true),
    signal: AbortSignal.any([signal, timeout]),
  });

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new OpenRouterError(res.status, text.slice(0, 600));
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();

  async function* pump(): AsyncGenerator<Delta> {
    let buf = "";
    let data = "";

    const flush = function* (): Generator<Delta> {
      if (!data) return;
      const payload = data;
      data = "";
      if (payload === "[DONE]") return;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return; // partial or non-JSON keep-alive noise
      }
      throwIfErrorChunk(parsed);

      const choices = parsed.choices as
        | { delta?: { content?: unknown } }[]
        | undefined;
      const text = choices?.[0]?.delta?.content;
      if (typeof text === "string" && text) {
        yield { type: "text", text };
      }

      /* The usage-bearing chunk arrives last and has an empty choices array,
         which is why usage is read separately rather than off a text delta. */
      const usage = toUsage(parsed.usage);
      if (usage) yield { type: "usage", usage };
    };

    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });

        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);

          if (line === "") {
            yield* flush();
            continue;
          }
          /* While a request waits for capacity OpenRouter emits comment lines
             like ": OPENROUTER PROCESSING". A parser that assumes every
             non-blank line is a `data:` field either throws on these or
             streams them to the visitor as answer text. */
          if (line.startsWith(":")) continue;
          if (line.startsWith("data:")) data += line.slice(5).trim();
        }
      }
      yield* flush();
    } finally {
      void reader.cancel().catch(() => {});
    }
  }

  return pump();
};

/** Non-streaming call, used for the rolling summary. */
export const openrouterComplete: CompleteFn = async (call, signal) => {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { ...headers(), Accept: "application/json" },
    body: body(call, false),
    signal,
  });

  const text = await res.text();
  if (!res.ok) throw new OpenRouterError(res.status, text.slice(0, 600));

  const parsed = JSON.parse(text) as Record<string, unknown>;
  throwIfErrorChunk(parsed);

  const choices = parsed.choices as
    | { message?: { content?: unknown } }[]
    | undefined;
  const content = choices?.[0]?.message?.content;

  return {
    text: typeof content === "string" ? content : "",
    usage: toUsage(parsed.usage),
  };
};
