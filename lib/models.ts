/**
 * The model registry. Nothing outside this file knows a model name.
 *
 * DECLARATION ORDER IS FAILOVER ORDER: free first, then cheap paid, then the
 * Gemini anchor. Swapping a slug or reordering the pool is a one-line edit
 * here and changes nothing else.
 *
 * Slugs were taken from OpenRouter's live /api/v1/models list, not from
 * memory — the catalogue turns over fast enough that a slug which was current
 * a few months ago is usually gone. If a model 404s, re-check that list rather
 * than guessing a replacement.
 *
 * WHY FREE IS NOT THE CAPACITY LAYER: OpenRouter caps `:free` variants at
 * 20 requests/minute and 50 requests/day *per account*, governed globally, so
 * extra API keys do not help. (1,000/day once $10 of credit has been bought.)
 * The free tier is opportunistic; the cheap paid tier is what actually serves
 * concurrent visitors. Prices below are USD per million tokens.
 */

export type Tier = "free" | "cheap" | "anchor" | "mock";

export type ModelSpec = {
  /** Registry id — also the circuit-breaker key. Stable across slug changes. */
  id: string;
  provider: "openrouter" | "gemini" | "mock";
  /** Wire name sent to the provider. */
  model: string;
  tier: Tier;
  costPerMTokIn: number;
  costPerMTokOut: number;
};

export const MODELS: ModelSpec[] = [
  /* ── anchor, first on the unfunded free tier ────────────────────────
     ORDER DEPENDS ON WHETHER OPENROUTER IS FUNDED, and right now it is not.

     Unfunded, OpenRouter's free pool is 50 requests/DAY account-wide across
     every :free model — roughly one busy afternoon. Gemini's free tier is
     ~20 requests/minute with a much larger daily allowance, so it is the
     bigger pool and belongs first; the OpenRouter free models sit behind it
     as overflow for Gemini's per-minute ceiling, which roughly doubles the
     burst the site can absorb.

     ONCE $10 OF OPENROUTER CREDIT IS ADDED, move this entry back to the
     bottom: the daily cap becomes 1,000 and the cheap paid tier becomes the
     real capacity layer, at which point Gemini is better used as the
     independent-quota fallback it was chosen to be. */
  {
    id: "gemini-flash",
    provider: "gemini",
    model: "gemini-3.6-flash",
    tier: "anchor",
    costPerMTokIn: 0,
    costPerMTokOut: 0,
  },

  /* ── free ───────────────────────────────────────────────────────────
     Chosen for plain instruction-following. Deliberately NOT the largest
     free models on offer: the reasoning variants pad every answer with
     visible deliberation, the code-specialised ones write like
     documentation, and the safety classifiers aren't chat models at all.
     A portfolio bot answering in one person's voice wants small, fast and
     literal. */
  {
    id: "gemma4-31b",
    provider: "openrouter",
    model: "google/gemma-4-31b-it:free",
    tier: "free",
    costPerMTokIn: 0,
    costPerMTokOut: 0,
  },
  {
    id: "gptoss-20b",
    provider: "openrouter",
    model: "openai/gpt-oss-20b:free",
    tier: "free",
    costPerMTokIn: 0,
    costPerMTokOut: 0,
  },
  {
    id: "nemotron-nano-30b",
    provider: "openrouter",
    model: "nvidia/nemotron-3-nano-30b-a3b:free",
    tier: "free",
    costPerMTokIn: 0,
    costPerMTokOut: 0,
  },

  /* ── cheap paid — the actual capacity ────────────────────────────────
     At these prices a full exchange (~3.8K prompt + 400 completion) costs
     well under a hundredth of a cent, so the daily cap in lib/budget.ts
     binds long before the bill does. */
  {
    id: "mistral-nemo",
    provider: "openrouter",
    model: "mistralai/mistral-nemo",
    tier: "cheap",
    costPerMTokIn: 0.019,
    costPerMTokOut: 0.03,
  },
  {
    id: "llama31-8b",
    provider: "openrouter",
    model: "meta-llama/llama-3.1-8b-instruct",
    tier: "cheap",
    costPerMTokIn: 0.05,
    costPerMTokOut: 0.08,
  },

  /* ── mock, load testing only ────────────────────────────────────────
     Never selected by candidates() — it is excluded unconditionally below
     and can only be reached by an explicit force from a request carrying
     AMA_LOADTEST_SECRET. See lib/loadtest.ts. */
  {
    id: "mock",
    provider: "mock",
    model: "mock",
    tier: "mock",
    costPerMTokIn: 0,
    costPerMTokOut: 0,
  },
];

export const MOCK = MODELS.find((m) => m.id === "mock")!;

export const byId = (id: string | null | undefined): ModelSpec | null =>
  MODELS.find((m) => m.id === id) ?? null;

/**
 * Is the OpenRouter account funded?
 *
 * DEFAULTS TO FALSE, and that default is load-bearing. An API key alone says
 * nothing about the balance behind it: a free key can call `:free` models all
 * day but gets 402 payment-required on every paid one. Treating "key present"
 * as "can pay" means the paid models sit in the pool as guaranteed failures,
 * eating a failover attempt on every request, and the summariser picks one and
 * silently never produces a summary.
 *
 * Set AMA_OPENROUTER_FUNDED=1 only after actually buying credit. Bracket
 * access so it stays a runtime lookup rather than being frozen at build time.
 */
export function openrouterFunded(): boolean {
  const v = process.env["AMA_OPENROUTER_FUNDED"];
  return v === "1" || v === "true";
}

/**
 * The summariser's model.
 *
 * Preference order, and why:
 *
 *  1. Cheapest paid, IF funded — a background job should not compete with
 *     visitor-facing answers for a scarce free allowance.
 *  2. Otherwise Gemini, which has the largest free daily pool. The summary
 *     runs once every three exchanges, so the extra call is cheap against its
 *     per-minute budget, and it is off the response path anyway.
 *  3. Never a `:free` OpenRouter model. That pool is 50 requests/day
 *     account-wide and every one spent here is one a visitor doesn't get.
 *
 * Returning null is fine — the caller leaves the existing summary alone and
 * context degrades to the verbatim tail, which still works.
 */
export function summariserModel(): ModelSpec | null {
  if (process.env.OPENROUTER_API_KEY && openrouterFunded()) {
    const paid = MODELS.find((m) => m.tier === "cheap");
    if (paid) return paid;
  }
  if (process.env.GEMINI_API_KEY) {
    return MODELS.find((m) => m.tier === "anchor") ?? null;
  }
  return null;
}

/** Integer milli-cents (1/1000 of a cent), the unit the spend counter uses. */
export function estimateMilliCents(
  spec: ModelSpec,
  inTok: number,
  outTok: number,
): number {
  const usd =
    (inTok / 1_000_000) * spec.costPerMTokIn +
    (outTok / 1_000_000) * spec.costPerMTokOut;
  return Math.max(0, Math.round(usd * 100_000));
}

export type PickOptions = {
  /** Registry id the session is already stuck to. */
  preferred?: string | null;
  /** Registry id → breaker open. */
  breakers?: Record<string, boolean>;
  /** Set when the daily spend cap is ≥80% — paid models drop out. */
  noPaid?: boolean;
  /** Ids already attempted and failed during this request. */
  exclude?: Set<string>;
};

/**
 * Candidate list for one request, best first.
 *
 * SESSION-STICKY, NOT ROUND-ROBIN. The preferred model goes first and stays
 * there for the whole conversation, because:
 *
 *  1. Voice. These models have visibly different registers. Swapping
 *     mid-conversation — right after "tell me more" — is the single most
 *     obvious failure of any rotation scheme: the visitor reads two different
 *     people both claiming to be Shlok.
 *  2. Prompt cache. The system prompt is ~2,600 tokens of stable prefix and
 *     cache state is per model, so round-robin makes every request a cold
 *     miss while sticky makes requests 2..N of a session warm hits. This is
 *     the whole reason content/systemPrompt.ts carries a determinism warning.
 *  3. Ledger coherence. The context block asserts "you already covered X
 *     briefly" — only true if the same model is the one that said it.
 *  4. Failure isolation. A dead model kills its own sessions once and they
 *     migrate; under round-robin it breaks one message in five in every
 *     session.
 *
 * Spreading load across the free daily caps is handled by the breaker instead:
 * a model that trips its cap drops out of the list, so new sessions land on
 * the next healthy one. That spreads by observed failure, which is the signal
 * that actually matters.
 */
export function candidates(opts: PickOptions = {}): ModelSpec[] {
  const { preferred, breakers = {}, noPaid = false, exclude } = opts;

  const usable = MODELS.filter((m) => {
    /* Never reachable through normal selection, at any point, for any
       visitor — only by explicit force from a load-test request. */
    if (m.tier === "mock") return false;
    if (exclude?.has(m.id)) return false;
    if (breakers[m.id]) return false;
    /* Two separate reasons to drop the paid tier: the daily spend cap is
       nearly used up (noPaid), or there is no credit to spend in the first
       place. The second is not a degraded state — it is the normal state of
       an unfunded account, where a paid model is a guaranteed 402 and would
       waste one of the three failover attempts on every single request. */
    if (m.tier === "cheap" && (noPaid || !openrouterFunded())) return false;
    if (m.provider === "gemini" && !process.env.GEMINI_API_KEY) return false;
    if (m.provider === "openrouter" && !process.env.OPENROUTER_API_KEY)
      return false;
    return true;
  });

  const head = preferred ? usable.filter((m) => m.id === preferred) : [];
  const tail = usable.filter((m) => m.id !== preferred);
  return [...head, ...tail];
}
