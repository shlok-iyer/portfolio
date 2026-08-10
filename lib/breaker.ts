import { redis } from "./redis";
import { KEY } from "./session";
import type { ModelSpec } from "./models";

/**
 * Circuit breaker for the model pool.
 *
 * A model that just returned 429 will return 429 again. Without a breaker the
 * failover loop rediscovers that on every single request, burning an attempt
 * and ~2s of the visitor's time each time.
 *
 * Redis holds the truth (shared across function instances); a module-scope Map
 * mirrors it so the happy path costs ZERO extra round trips. The mirror is
 * refreshed for free by the MGET already folded into the session read
 * pipeline, and is written the instant a breaker trips locally — which is what
 * stops 100 concurrent requests on one warm instance from each independently
 * rediscovering the same 429.
 */

const mirror = new Map<string, number>(); // registry id → open until (epoch ms)

/** Feed in the breaker state that came back with the session read. */
export function syncMirror(breakers: Record<string, boolean>, ttlMs = 30_000) {
  const now = Date.now();
  for (const [id, open] of Object.entries(breakers)) {
    if (open) mirror.set(id, Math.max(mirror.get(id) ?? 0, now + ttlMs));
  }
}

export function isOpenLocally(id: string): boolean {
  const until = mirror.get(id);
  if (until === undefined) return false;
  if (until <= Date.now()) {
    mirror.delete(id);
    return false;
  }
  return true;
}

/** Merge Redis truth with anything this instance learned since. */
export function mergeBreakers(
  fromRedis: Record<string, boolean>,
): Record<string, boolean> {
  const merged = { ...fromRedis };
  for (const id of mirror.keys()) {
    if (isOpenLocally(id)) merged[id] = true;
  }
  return merged;
}

function secondsUntilUtcMidnight(now = new Date()): number {
  const next = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
  );
  return Math.min(86_400, Math.max(60, Math.ceil((next - now.getTime()) / 1000)));
}

export type FailureKind =
  | "rate-limit"
  | "daily-quota"
  | "no-credit"
  | "transient";
export type Failure = { kind: FailureKind; retryAfterSec?: number };

/**
 * Classify a provider failure, and take the provider's own advice on when to
 * come back if it offered any.
 *
 * The daily-quota case is separated because OpenRouter's free counter resets
 * at UTC midnight — a fixed short backoff would keep re-picking a model that
 * cannot answer for the rest of the day, burning a failover attempt on every
 * request until then.
 *
 * But it has to be matched NARROWLY. Gemini's per-minute limit reports itself
 * as "You exceeded your current quota" with "Please retry in 48s", and reading
 * the word "quota" as "daily" pulls the anchor model out of the pool for hours
 * over something that clears in under a minute. Match only phrasing that
 * actually says per-day, and prefer an explicit retry hint over any guess.
 */
export function classify(status: number, body: string): Failure {
  const text = body.toLowerCase();

  /* "please retry in 48.389611005s", "retry-after: 30". */
  const hint = text.match(/retry(?:[- ]after)?[^0-9]{0,12}(\d+(?:\.\d+)?)\s*s/);
  const retryAfterSec = hint
    ? Math.min(3600, Math.max(15, Math.ceil(Number(hint[1]))))
    : undefined;

  /* 402 / "insufficient credits". A balance problem does not fix itself on a
     timer, so this must not be filed as transient — that would retry a model
     that cannot answer until someone adds money, three strikes at a time,
     forever. Backing off for an hour keeps the pool honest without pretending
     the model is gone for good. AMA_OPENROUTER_FUNDED should normally stop
     these ever being attempted; this is the safety net for when it is set
     wrongly. */
  if (
    status === 402 ||
    /insufficient credit|payment required|requires more credits|add credits|negative balance/.test(text)
  ) {
    return { kind: "no-credit", retryAfterSec: retryAfterSec ?? 3600 };
  }

  if (/per[- ]day|daily limit|per day|free-models-per-day|requests per day/.test(text)) {
    return { kind: "daily-quota", retryAfterSec };
  }
  if (
    status === 429 ||
    /rate limit|too many requests|quota exceeded|resource_exhausted|quota_exceeded/.test(text)
  ) {
    return { kind: "rate-limit", retryAfterSec };
  }
  return { kind: "transient", retryAfterSec };
}

/**
 * Trip the breaker for a model.
 *
 * Transient failures need three strikes inside five minutes before opening —
 * a single network blip should not take a healthy model out of the pool. Rate
 * limits open immediately, because they are a statement about the next request
 * rather than about this one.
 *
 * Never throws and never blocks the response: this runs on the failure path,
 * where the visitor is already waiting.
 */
export async function trip(
  spec: ModelSpec,
  failure: Failure,
): Promise<void> {
  const { kind, retryAfterSec } = failure;

  /* An explicit retry hint always wins — it is the provider telling us exactly
     when it will serve again, which beats any category default in both
     directions. */
  const ttl =
    retryAfterSec ??
    (kind === "daily-quota"
      ? secondsUntilUtcMidnight()
      : kind === "no-credit"
        ? 3600
        : kind === "rate-limit"
          ? 900
          : 120);

  // Mirror first — it is what protects the other in-flight requests right now.
  if (kind !== "transient") mirror.set(spec.id, Date.now() + ttl * 1000);

  if (!redis) return;

  try {
    if (kind === "transient") {
      const n = await redis.incr(`ama:brkc:${spec.id}`);
      if (n === 1) await redis.expire(`ama:brkc:${spec.id}`, 300);
      if (n < 3) return;
      mirror.set(spec.id, Date.now() + ttl * 1000);
    }
    await redis.set(KEY.breaker(spec.id), kind, { ex: ttl });
  } catch {
    /* The mirror still holds for this instance. */
  }
}

/** Model answered — clear the transient failure counter. */
export function noteSuccess(id: string): void {
  mirror.delete(id);
  if (!redis) return;
  void redis.del(`ama:brkc:${id}`).catch(() => {});
}
