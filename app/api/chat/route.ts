import { after } from "next/server";
import { openAnswer } from "@/lib/answer";
import {
  HANDOFF,
  admissionLimit,
  burstLimit,
  clientIp,
  hourlyLimit,
  sessionExhausted,
  spendState,
} from "@/lib/budget";
import { assemble, needsSummary, regenerateSummary } from "@/lib/context";
import { matchFaq } from "@/lib/faq";
import { bad, describe, estTokens } from "@/lib/http";
import { applyLedger, decideDepth, tagMessage } from "@/lib/ledger";
import { isLoadTest } from "@/lib/loadtest";
import { estimateMilliCents } from "@/lib/models";
import { redis } from "@/lib/redis";
import {
  commitTurn,
  loadSession,
  newSid,
  readSid,
  releaseLock,
  rememberModel,
  sessionCookie,
  type Ledger,
  type Turn,
} from "@/lib/session";
import { CUT_OFF, STREAM_HEADERS, cannedResponse } from "@/lib/stream";
import { hasFollowUpMarker, looksAnaphoric, normalise } from "@/lib/text";
import type { Usage } from "@/lib/provider";

/* Region is pinned in vercel.json ("regions": ["iad1"]) rather than here —
   Next 16 deprecated the preferredRegion segment config in favour of
   platform-level configuration. */
export const dynamic = "force-dynamic";

const MAX_MESSAGE_CHARS = 500;

/**
 * The gate chain runs cheapest-first, so an abusive client is rejected before
 * anything expensive happens: an in-memory burst check costs nothing, a Redis
 * pipeline costs a round trip, and a model call costs money. Ordering them the
 * other way round means the worst traffic pays the highest price.
 */
export async function POST(req: Request) {
  const started = Date.now();

  /* Identity first — every response below, including the error ones, has to
     carry the cookie. A 429 that drops it costs the visitor their transcript
     at the exact moment they are most likely to reload and retry. */
  const existing = readSid(req);
  const sid = existing ?? newSid();
  const cookie = sessionCookie(sid);
  const withCookie = { "Set-Cookie": cookie };

  if (!process.env.GEMINI_API_KEY && !process.env.OPENROUTER_API_KEY) {
    return bad(503, "The chat isn't configured right now. Email me instead.", withCookie);
  }
  if (!redis && process.env.NODE_ENV === "production") {
    /* A public LLM endpoint with no limiter is an open invoice. */
    return bad(503, "The chat is temporarily unavailable. Email me instead.", withCookie);
  }

  const ip = clientIp(req);

  // ── gate 1: burst (usually zero network) ────────────────────────────────
  if (burstLimit && !(await burstLimit.limit(ip)).success) {
    return bad(429, "Slow down a moment, then ask again.", withCookie);
  }

  // ── input ───────────────────────────────────────────────────────────────
  let body: { message?: unknown };
  try {
    body = await req.json();
  } catch {
    return bad(400, "Malformed request.", withCookie);
  }

  const question =
    typeof body.message === "string"
      ? body.message.trim().slice(0, MAX_MESSAGE_CHARS)
      : "";
  if (!question) return bad(400, "Expected a user message.", withCookie);

  // ── gate 2: session lock + state (one round trip) ───────────────────────
  const state = await loadSession(sid);
  if (!state.locked) {
    return bad(
      409,
      "One question at a time — the previous answer is still on its way.",
      withCookie,
    );
  }

  const norm = normalise(question);
  const tags = tagMessage(norm);
  const { depth, repeats } = decideDepth(norm, tags, state.ledger);

  /* Load-test traffic runs the whole pipeline — session, ledger, context,
     streaming, budgets — against a fake model, so 100 concurrent users can be
     measured without spending a free tier that allows ~20 requests a minute.
     Always false unless AMA_LOADTEST_SECRET is set AND matched. */
  const loadTest = isLoadTest(req);

  /** Records the exchange and releases the lock. Must finish before close. */
  const commit = (
    answer: string,
    kind: Turn["k"],
    tokensUsed: number,
    milliCents: number,
    model: string | null,
    ledger: Ledger,
  ) =>
    commitTurn({
      sid,
      user: { r: "u", c: question, g: tags },
      assistant: { r: "a", c: answer, k: kind, g: tags },
      ledger,
      tokens: state.tokens + tokensUsed,
      count: state.count + 1,
      model,
      spendMilliCents: milliCents,
    });

  // ── the canned path ─────────────────────────────────────────────────────
  const faq = matchFaq(norm);
  const firstAskOfTopic = faq ? !state.ledger[faq.entry.tag] : false;
  const canned =
    faq &&
    firstAskOfTopic &&
    !hasFollowUpMarker(norm) &&
    !looksAnaphoric(norm);

  if (canned && faq) {
    const answer = faq.entry.answer;
    const ledger = applyLedger(state.ledger, [faq.entry.tag], 1);
    await commit(answer, "faq", 0, 0, state.model, ledger);
    log({ sid, src: "faq", id: faq.entry.id, via: faq.via, tags, depth: 1, started });
    return cannedResponse(answer, { ...withCookie, "X-Ama-Source": "faq" });
  }

  // ── gate 3-5: budgets ───────────────────────────────────────────────────
  const spend = spendState(state.spendMilliCents);

  if (sessionExhausted(state) || spend.exhausted) {
    const answer = spend.exhausted ? HANDOFF.dailySpent : HANDOFF.sessionSpent;
    await commit(answer, "sys", 0, 0, state.model, state.ledger);
    log({ sid, src: spend.exhausted ? "cap-day" : "cap-session", tags, depth, started });
    return cannedResponse(answer, { ...withCookie, "X-Ama-Source": "handoff" });
  }

  if (hourlyLimit && !(await hourlyLimit.limit(ip)).success) {
    await releaseLock(sid);
    return bad(
      429,
      "That's the hourly limit for this chat. Email me and I'll answer properly.",
      withCookie,
    );
  }

  /* ── gate 6: global admission ────────────────────────────────────────────
     Skipped for load tests. This bucket exists to keep real model calls under
     the provider's rate ceiling; the mock has no ceiling to protect, and
     leaving it in would mean a 100-user run measured this limiter rather than
     the application. Test the bucket itself with a small run against a real
     model instead. */
  if (!loadTest && admissionLimit && !(await admissionLimit.limit("global")).success) {
    /* Deliberately NOT recorded in the transcript: this is a "come back in a
       moment", not an answer, and a retry shouldn't inherit it as history. */
    await releaseLock(sid);
    log({ sid, src: "busy", tags, depth, started });
    return cannedResponse(HANDOFF.busy, {
      ...withCookie,
      "X-Ama-Source": "busy",
      "Retry-After": "20",
    });
  }

  // ── the model path ──────────────────────────────────────────────────────
  const prompt = assemble({
    question,
    turns: state.turns,
    summary: state.summary,
    ledger: state.ledger,
    tags,
    depth,
    repeats,
  });

  let opened;
  try {
    opened = await openAnswer({
      system: prompt.system,
      messages: prompt.messages,
      maxTokens: prompt.maxTokens,
      preferred: state.model,
      breakers: state.breakers,
      noPaid: spend.paidBlocked,
      mock: loadTest,
    });
  } catch (err) {
    console.error("[ama] request failed", describe(err));
    opened = null;
  }

  if (!opened) {
    await releaseLock(sid);
    return bad(502, "The chat backend didn't respond. Email me instead.", withCookie);
  }

  const { spec, first, iterator, attempts, abort } = opened;
  let usage: Usage | null = opened.usage;

  /* The session sticks to whichever model actually answered, not to the one
     it started with — otherwise a session assigned to a failing model pays
     the failover cost on every single message. */
  if (spec.id !== state.model) void rememberModel(sid, spec.id);

  const encoder = new TextEncoder();
  const outStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let answer = first;
      try {
        controller.enqueue(encoder.encode(first));

        for (;;) {
          const { value, done } = await iterator.next();
          if (done) break;
          if (value.type === "usage") {
            usage = value.usage;
            continue;
          }
          if (value.text) {
            answer += value.text;
            controller.enqueue(encoder.encode(value.text));
          }
        }
      } catch (err) {
        /* Headers are long gone, so there is no status code left to send.
           Finish the message in-band rather than erroring the stream: the
           reader keeps the partial answer and sees why it stopped. */
        console.error("[ama] stream failed mid-response", describe(err));
        answer += CUT_OFF;
        controller.enqueue(encoder.encode(CUT_OFF));
      } finally {
        /* Fall back to an estimate when a provider reports nothing. Without
           this a silent provider makes a session effectively free forever,
           and the per-session token cap never fires. */
        const inTok = usage?.in || prompt.promptTokens;
        const outTok = usage?.out || estTokens(answer);
        const milliCents =
          usage?.costUsd !== undefined
            ? Math.round(usage.costUsd * 100_000)
            : estimateMilliCents(spec, inTok, outTok);

        const ledger = applyLedger(state.ledger, tags, depth);

        try {
          await commit(answer, "llm", inTok + outTok, milliCents, spec.id, ledger);
        } finally {
          controller.close();
        }

        log({
          sid,
          src: "llm",
          model: spec.id,
          attempts,
          tags,
          depth,
          promptTok: inTok,
          compTok: outTok,
          milliCents,
          cached: cacheSignal(usage),
          started,
        });

        /* Off the hot path — the visitor already has their answer. Bounded by
           the route's maxDuration and by the summariser's own 8s timeout. */
        const turnsAfter = state.count * 2 + 2;
        if (needsSummary(turnsAfter, state.sumUpto)) {
          after(async () => {
            const next = await regenerateSummary(state.summary, [
              ...state.turns,
              { r: "u", c: question },
              { r: "a", c: answer },
            ]);
            if (next && redis) {
              await redis
                .hset(`ama:s:${sid}`, { sum: next.text, sumUpto: turnsAfter })
                .catch(() => {});
            }
          });
        }
      }
    },
    cancel() {
      /* Visitor navigated away mid-answer. Stop paying for tokens nobody will
         read; the finally block above still commits what arrived. */
      abort.abort();
      void iterator.return?.();
    },
  });

  return new Response(outStream, {
    headers: { ...STREAM_HEADERS, ...withCookie, "X-Ama-Source": "llm" },
  });
}

/* Gemini caches implicitly rather than via an explicit breakpoint, but it
   still keys on a stable prompt prefix — so if this stays 0 across
   consecutive requests, something non-deterministic has crept into
   content/systemPrompt.ts and the cache is silently dead. */
function cacheSignal(usage: Usage | null): number | null {
  const raw = usage?.raw as Record<string, unknown> | undefined;
  const v = raw?.total_cached_tokens ?? raw?.cached_tokens;
  return typeof v === "number" ? v : null;
}

/** One structured line per request — the only way any of this is measurable. */
function log(fields: Record<string, unknown> & { sid: string; started: number }) {
  const { sid, started, ...rest } = fields;
  console.log(
    "[ama]",
    JSON.stringify({ sid: sid.slice(0, 8), ...rest, ms: Date.now() - started }),
  );
}
