import { Ratelimit } from "@upstash/ratelimit";
import { profile } from "@/content/profile";
import { redis } from "./redis";
import type { SessionState } from "./session";

/**
 * Three independent meters, all fail-soft.
 *
 *   1. per session  — how much one visitor may consume
 *   2. per day      — how much the whole site may spend
 *   3. per IP       — the abuse floor
 *
 * They are not redundant. A session cap is reset by deleting a cookie, so it
 * cannot be the abuse control; an IP cap says nothing about cost. And neither
 * stops a hundred well-behaved visitors from collectively emptying the
 * account, which is what the daily cap is for.
 *
 * EVERY LIMITER IS CONSTRUCTED AT MODULE SCOPE. `ephemeralCache` only works
 * for instances that outlive a request — moving one of these inside a function
 * silently turns a free in-memory check into a Redis round trip per call.
 */

export const SESSION_MAX_MESSAGES = 25;
export const SESSION_MAX_TOKENS = 60_000;

function dailyCapMilliCents(): number {
  const cents = Number(process.env.AMA_DAILY_CAP_CENTS);
  /* 50 cents/day. Not a business constraint — just the amount worth losing to
     a runaway loop or a stress test before something stops it. */
  return (Number.isFinite(cents) && cents > 0 ? cents : 50) * 1000;
}

/* ── rate limiters ────────────────────────────────────────────────────── */

/* Burst. This is the one that actually absorbs a hammering client, and with
   ephemeralCache a blocked IP costs zero Redis commands while the instance
   stays warm. */
export const burstLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(6, "1 m"),
      prefix: "ama:burst",
      ephemeralCache: new Map(),
      analytics: false,
    })
  : null;

/* Hourly. Raised from the original 20 because a session-persisted chat runs
   longer than a stateless one — and it is now backed by two tighter limits
   either side of it. */
export const hourlyLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(40, "1 h"),
      prefix: "ama",
      analytics: false,
    })
  : null;

/* Global admission — the ceiling on real model calls across the whole site.
   Sized to the UNFUNDED free tier, which is what this deploy actually has:
   Gemini allows ~20 requests/minute and OpenRouter's free pool allows 20/min
   (and only 50/day account-wide). 15/min sits under the lower of those with
   headroom for the summariser, which also spends provider quota.

   RAISE THIS TO ~45 once $10 of OpenRouter credit is added — at that point
   the cheap paid models carry the load and their ceiling is far higher.

   tokenBucket, not slidingWindow: we want a small burst absorbed instantly
   and then a smooth drip. A sliding window lets all 100 concurrent visitors
   through in the first second and starves the next 59.

   timeout: fail OPEN. If Upstash hiccups, dropping real traffic is a worse
   outcome than briefly exceeding a self-imposed rate. */
export const admissionLimit = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.tokenBucket(15, "1 m", 8),
      prefix: "ama:adm",
      ephemeralCache: new Map(),
      timeout: 1500,
      analytics: false,
    })
  : null;

export function clientIp(req: Request): string {
  return (
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    req.headers.get("x-real-ip") ??
    "anonymous"
  );
}

/* ── spend ────────────────────────────────────────────────────────────── */

export type SpendState = {
  /** ≥80% — stop using paid models but keep answering. */
  paidBlocked: boolean;
  /** ≥100% — no model calls at all until UTC midnight. */
  exhausted: boolean;
};

export function spendState(milliCents: number): SpendState {
  const cap = dailyCapMilliCents();
  return {
    paidBlocked: milliCents >= cap * 0.8,
    exhausted: milliCents >= cap,
  };
}

export function sessionExhausted(state: SessionState): boolean {
  return (
    state.count >= SESSION_MAX_MESSAGES || state.tokens >= SESSION_MAX_TOKENS
  );
}

/* ── graceful degradation ─────────────────────────────────────────────── */

/**
 * Every degraded path returns a streamed 200 with something useful, not an
 * error. A visitor who hits a cap did nothing wrong, and an error card in a
 * conversation reads as "this is broken" rather than "this is finished".
 */
export const HANDOFF = {
  sessionSpent: `We've covered a fair amount. Email me at ${profile.email} and I'll answer properly from here — or hit "Start over" if you'd rather begin a fresh thread.`,

  dailySpent: `I've hit my limit for answering here today. Email me at ${profile.email} and I'll reply myself — that reaches me directly.`,

  busy: `A lot of people are asking me things at the moment. Give it a few seconds and ask again, or email me at ${profile.email} and I'll answer properly.`,
} as const;
