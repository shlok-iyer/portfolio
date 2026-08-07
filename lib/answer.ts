import { classify, mergeBreakers, noteSuccess, syncMirror, trip } from "./breaker";
import { geminiProvider } from "./gemini";
import { describe } from "./http";
import { MOCK, candidates, type ModelSpec } from "./models";
import { mockProvider } from "./mock";
import { OpenRouterError, openrouterProvider } from "./openrouter";
import type { Call, Delta, Provider, Usage } from "./provider";

/**
 * Opens a model stream and drains it until the first text token.
 *
 * WHY THE FIRST TOKEN MATTERS SO MUCH: provider failures surface on the first
 * read, not at construction. If we returned a Response immediately and started
 * relaying, a bad key or a quota trip would land after the headers were
 * already sent — the visitor would see a dead socket instead of the fallback
 * card, which is precisely the case graceful degradation exists for.
 *
 * It is also the failover boundary. Before the first token we can silently try
 * another model; after it, we are committed — retrying would replay the first
 * half of the answer into the visitor's transcript.
 */

const MAX_ATTEMPTS = 3;
/** Wall clock for the whole failover loop. maxDuration is 30s; stay far under. */
const DEADLINE_MS = 12_000;

export type OpenResult = {
  spec: ModelSpec;
  /** Already consumed from the stream — enqueue it before relaying the rest. */
  first: string;
  iterator: AsyncIterator<Delta>;
  usage: Usage | null;
  /** Registry ids tried, in order. Ends with the one that answered. */
  attempts: string[];
  /** Cancels the upstream request. */
  abort: AbortController;
};

function providerFor(spec: ModelSpec): Provider {
  if (spec.provider === "mock") return mockProvider;
  return spec.provider === "gemini" ? geminiProvider : openrouterProvider;
}

/**
 * Pull a status and a searchable body out of whatever a provider threw.
 *
 * Providers other than our own OpenRouter client don't hand us a clean status:
 * the Gemini SDK puts it on `status` or buries it in a message like
 * "429 API error occurred: {...}", and its `body` is sometimes an empty
 * string. Gathering every candidate into one string matters because classify()
 * pattern-matches on it — miss the status and a genuine rate limit is filed as
 * a transient blip, which means the breaker needs three strikes to open and
 * the model keeps getting re-picked in between.
 */
function errorInfo(err: unknown): { status: number; body: string } {
  if (err instanceof OpenRouterError) return { status: err.status, body: err.body };

  const e = (err ?? {}) as Record<string, unknown>;
  const parts: string[] = [];
  if (err instanceof Error) parts.push(`${err.name}: ${err.message}`);
  else parts.push(String(err));
  for (const k of ["body", "statusText", "code", "error"]) {
    const v = e[k];
    if (v === undefined || v === null || v === "") continue;
    parts.push(typeof v === "string" ? v : JSON.stringify(v));
  }
  const body = parts.join(" | ");

  let status = 0;
  const raw = e.status ?? e.statusCode ?? e.code;
  if (typeof raw === "number") status = raw;
  else {
    /* Leading-number form: "429 API error occurred: {...}". Anchored so a
       token count or a year inside the message can't be read as a status. */
    const m = body.match(/\b(4\d{2}|5\d{2})\b/);
    if (m) status = Number(m[1]);
  }

  return { status, body };
}

export async function openAnswer(args: {
  system: string;
  messages: Call["messages"];
  maxTokens: number;
  preferred: string | null;
  breakers: Record<string, boolean>;
  noPaid: boolean;
  /** Load-test request — bypass the pool entirely and use the mock model. */
  mock?: boolean;
}): Promise<OpenResult | null> {
  const { system, messages, maxTokens, preferred, noPaid } = args;

  /* Redis breaker state, plus anything this instance learned since the read.
     Under load the mirror is what stops every concurrent request on a warm
     instance from independently rediscovering the same 429. */
  syncMirror(args.breakers);
  const breakers = mergeBreakers(args.breakers);

  const tried = new Set<string>();
  const attempts: string[] = [];
  const deadline = Date.now() + DEADLINE_MS;

  for (let n = 0; n < MAX_ATTEMPTS; n++) {
    if (Date.now() >= deadline) break;

    /* No failover for the mock — it has no upstream to fail over to, and a
       load test that silently fell back to a real model would burn the quota
       the mock exists to protect. */
    const spec = args.mock
      ? tried.has(MOCK.id)
        ? undefined
        : MOCK
      : candidates({ preferred, breakers, noPaid, exclude: tried })[0];
    if (!spec) break;

    tried.add(spec.id);
    attempts.push(spec.id);

    const abort = new AbortController();
    const call: Call = { model: spec.model, system, messages, maxTokens };

    try {
      const iterator = await providerFor(spec)(call, abort.signal);

      let usage: Usage | null = null;
      let first = "";

      for (;;) {
        const { value, done } = await iterator.next();
        if (done) break;
        if (value.type === "usage") {
          usage = value.usage;
          continue;
        }
        if (value.text) {
          first = value.text;
          break;
        }
      }

      /* A stream that completes without ever producing text is a failure, not
         an empty answer. Treating it as success is how a rate-limited model
         that returns a well-formed empty stream stays in the pool forever. */
      if (!first) throw new Error("empty stream — no text produced");

      noteSuccess(spec.id);
      return { spec, first, iterator, usage, attempts, abort };
    } catch (err) {
      abort.abort();
      const { status, body } = errorInfo(err);
      const failure = classify(status, body);
      console.error(
        `[ama] model ${spec.id} failed (${failure.kind}${failure.retryAfterSec ? `, retry ${failure.retryAfterSec}s` : ""})`,
        describe(err),
      );
      await trip(spec, failure);
      breakers[spec.id] = true;
    }
  }

  return null;
}
