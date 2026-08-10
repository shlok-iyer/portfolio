import type { CompleteFn, Delta, Provider } from "./provider";

/**
 * A fake model, for load testing only.
 *
 * WHY THIS EXISTS: on the free tier the model providers cap out around 20
 * requests/minute, and OpenRouter's free pool is 50 requests/day account-wide.
 * A 100-user run would spend a whole day's allowance in its first few seconds
 * and then measure nothing but rate limiters.
 *
 * But almost none of what a load test needs to prove involves the model.
 * Sessions, the Redis pipelines, the lock, cookie handling, the FAQ matcher,
 * the ledger, context assembly, streaming, backpressure, budget accounting and
 * the limiters are all provider-independent. This streams plausible tokens at
 * a plausible rate so every one of those paths runs for real, with no quota
 * and no bill.
 *
 * It is NOT a stub that returns instantly — that would hide exactly the
 * concurrency behaviour a load test is for. It paces output like a real model
 * and reports usage so the token budget still moves.
 *
 * Reachable only with the AMA_LOADTEST_SECRET header (see lib/loadtest.ts).
 * With that env var unset the model is unreachable, so it cannot answer a real
 * visitor even if it somehow got picked.
 */

const LOREM = [
  "I worked on the platform side of things, mostly backend services and the LLM pipeline behind them.",
  "The concrete piece was cutting token usage by 90% — the system prompt was around 100K tokens and every request shipped all of it, so I keyed prompts to subject-based hash sets and each request started carrying only the slice it needed.",
  "That took the API bill and the latency down together, which mattered because the thing was already in front of 200+ teachers across two schools.",
  "The same instinct showed up on the transcript analyzer: a 30-minute video is roughly 20K tokens and fits inside a 200K context window, so I skipped RAG entirely and got the same accuracy with far less infrastructure to keep alive.",
  "If you want the specifics on any of that, ask and I'll go deeper.",
];

/** Rough shape of a real answer: ~35ms to first token, then ~12ms per chunk. */
const FIRST_TOKEN_MS = 35;
const CHUNK_MS = 12;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const mockProvider: Provider = async (call, signal) => {
  /* Length tracks maxTokens so a DETAIL answer really is longer than a BRIEF
     one — the depth-escalation assertion in scripts/stress.mjs compares body
     lengths, and a fixed-length mock would make it pass without meaning
     anything. */
  const sentences = call.maxTokens >= 900 ? LOREM : LOREM.slice(0, 2);
  const words = sentences.join(" ").split(" ");

  async function* pump(): AsyncGenerator<Delta> {
    await sleep(FIRST_TOKEN_MS);
    let out = 0;

    for (let i = 0; i < words.length; i += 4) {
      if (signal.aborted) break;
      const chunk = words.slice(i, i + 4).join(" ");
      out += chunk.length;
      yield { type: "text", text: i === 0 ? chunk : ` ${chunk}` };
      await sleep(CHUNK_MS);
    }

    yield {
      type: "usage",
      usage: {
        in: Math.round(
          (call.system.length +
            call.messages.reduce((n, m) => n + m.content.length, 0)) /
            3.6,
        ),
        out: Math.round(out / 3.6),
        costUsd: 0,
        raw: { mock: true },
      },
    };
  }

  return pump();
};

export const mockComplete: CompleteFn = async () => ({
  text: "Visitor ran a load test. No topics of substance were discussed.",
  usage: { in: 0, out: 0, costUsd: 0, raw: { mock: true } },
});
