import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { redis } from "./redis";
import { MODELS } from "./models";

/**
 * Server-side conversation state.
 *
 * The client used to own the transcript and POST it back on every message.
 * That made memory die on reload, and it let anyone forge assistant turns to
 * steer the persona. The server now owns it; the client sends one message and
 * a cookie.
 *
 * REDIS COMMAND BUDGET IS LOAD-BEARING. Upstash's free tier counts commands,
 * not round trips, and counts every command inside a pipeline individually.
 * The read path is 6 commands and the write path is 6, which puts a full
 * exchange at ~13 including the rate limiters — roughly 38,000 messages a
 * month. Adding "just one more GET" to either pipeline costs ~8% of that.
 */

export const COOKIE_NAME = "ama_sid";
const SESSION_TTL = 86_400; // 24h, refreshed on every read
const LOCK_TTL = 35; // maxDuration is 30s; this outlives the worst case
const TAIL = 12; // turns fetched — 6 exchanges
const KEEP = 40; // turns retained in Redis

export const KEY = {
  state: (sid: string) => `ama:s:${sid}`,
  turns: (sid: string) => `ama:t:${sid}`,
  lock: (sid: string) => `ama:lk:${sid}`,
  breaker: (id: string) => `ama:brk:${id}`,
  spend: (day: string) => `ama:spend:${day}`,
};

export function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/* ── identity ─────────────────────────────────────────────────────────── */

function secret(): string {
  const s = process.env.AMA_SESSION_SECRET;
  if (s) return s;
  if (process.env.NODE_ENV === "production") {
    /* Not fatal: an unsigned-but-consistent fallback still works, it just
       stops being a defence. Loud, because in production it should never
       happen and silent degradation here is invisible. */
    console.warn("[ama] AMA_SESSION_SECRET is unset — session ids are unsigned");
  }
  return "ama-dev-only-secret-not-for-production";
}

function sign(uuid: string): string {
  return createHmac("sha256", secret())
    .update(uuid)
    .digest("base64url")
    .slice(0, 22);
}

export function newSid(): string {
  const uuid = randomUUID();
  return `${uuid}.${sign(uuid)}`;
}

/**
 * Verify locally rather than checking Redis for existence.
 *
 * Without a signature, a visitor can send any cookie value and we would create
 * a Redis key at a name they chose — free key-space pollution, and a way to
 * burn the monthly command budget. Checking EXISTS instead would cost a round
 * trip on every request; an HMAC costs nothing.
 */
export function verifySid(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const dot = raw.indexOf(".");
  if (dot < 0) return null;
  const uuid = raw.slice(0, dot);
  const mac = raw.slice(dot + 1);
  if (uuid.length !== 36 || mac.length !== 22) return null;

  const expected = Buffer.from(sign(uuid));
  const given = Buffer.from(mac);
  if (expected.length !== given.length) return null;
  return timingSafeEqual(expected, given) ? raw : null;
}

export function readSid(req: Request): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== COOKIE_NAME) continue;
    return verifySid(decodeURIComponent(part.slice(eq + 1).trim()));
  }
  return null;
}

/**
 * SameSite=Lax, not Strict: Strict drops the cookie on a cross-site top-level
 * navigation, which is exactly how someone arrives at /ama from a LinkedIn
 * link — they would silently get a second session on their first message.
 *
 * Not __Host- prefixed: that would force Secure in local dev too.
 */
export function sessionCookie(sid: string, maxAge = SESSION_TTL): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${COOKIE_NAME}=${sid}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}

/* ── shapes ───────────────────────────────────────────────────────────── */

export type Turn = {
  r: "u" | "a";
  c: string;
  k?: "faq" | "llm" | "sys";
  g?: string[];
};

export type LedgerEntry = { d: 1 | 2; n: number };
export type Ledger = Record<string, LedgerEntry>;

export type SessionState = {
  sid: string;
  /** False when Redis is unavailable — callers degrade to single-turn. */
  stateful: boolean;
  /** False when another request in this session holds the lock. */
  locked: boolean;
  model: string | null;
  summary: string;
  sumUpto: number;
  ledger: Ledger;
  tokens: number;
  count: number;
  turns: Turn[];
  /** registry id → true when the breaker is open. */
  breakers: Record<string, boolean>;
  spendMilliCents: number;
};

function emptyState(sid: string, stateful: boolean): SessionState {
  return {
    sid,
    stateful,
    locked: true,
    model: null,
    summary: "",
    sumUpto: 0,
    ledger: {},
    tokens: 0,
    count: 0,
    turns: [],
    breakers: {},
    spendMilliCents: 0,
  };
}

/**
 * Upstash's client auto-deserialises values that look like JSON, so a field
 * written as a string can come back as an object. Both shapes have to be
 * accepted or the ledger silently resets to {} on every read.
 */
function asJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined || value === "") return fallback;
  if (typeof value === "object") return value as T;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function asInt(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

/* ── read ─────────────────────────────────────────────────────────────── */

/**
 * One round trip: lock, state, transcript tail, breaker state, TTL refresh,
 * and today's spend. Everything the request needs to decide what to do.
 *
 * `takeLock: false` for the hydration GET, which reads without competing.
 */
export async function loadSession(
  sid: string,
  takeLock = true,
): Promise<SessionState> {
  if (!redis) return emptyState(sid, false);

  const breakerKeys = MODELS.map((m) => KEY.breaker(m.id));

  /* Six commands, one round trip. The TTL refreshed here is the transcript's,
     not the state hash's — the state hash is refreshed by the write pipeline.
     Splitting them that way keeps both pipelines at six commands while still
     giving a visitor who only reloads (and never sends) a transcript that
     stays alive. */
  const p = redis.pipeline();
  if (takeLock) p.set(KEY.lock(sid), "1", { nx: true, ex: LOCK_TTL });
  p.hgetall(KEY.state(sid));
  p.lrange(KEY.turns(sid), -TAIL, -1);
  p.mget(...breakerKeys);
  p.expire(KEY.turns(sid), SESSION_TTL);
  p.get(KEY.spend(utcDay()));

  let res: unknown[];
  try {
    res = (await p.exec()) as unknown[];
  } catch (err) {
    /* Upstash being down must not take the chat down. Degrade to stateless:
       no transcript, no ledger, single-turn answers, but still answers. */
    console.error("[ama] session read failed", err);
    return emptyState(sid, false);
  }

  let i = 0;
  const lock = takeLock ? res[i++] : "OK";
  const hash = (res[i++] ?? {}) as Record<string, unknown> | null;
  const rawTurns = (res[i++] ?? []) as unknown[];
  const brk = (res[i++] ?? []) as (string | null)[];

  const state = emptyState(sid, true);
  state.locked = lock === "OK" || lock === 1 || lock === true;

  if (hash) {
    state.model = typeof hash.m === "string" && hash.m ? hash.m : null;
    state.summary = typeof hash.sum === "string" ? hash.sum : "";
    state.sumUpto = asInt(hash.sumUpto);
    state.ledger = asJson<Ledger>(hash.led, {});
    state.tokens = asInt(hash.tok);
    state.count = asInt(hash.n);
  }

  state.turns = rawTurns
    .map((t) => asJson<Turn | null>(t, null))
    .filter((t): t is Turn => !!t && (t.r === "u" || t.r === "a"));

  MODELS.forEach((m, idx) => {
    if (brk[idx]) state.breakers[m.id] = true;
  });

  const spendRaw = res[i];
  state.spendMilliCents = asInt(spendRaw);

  /* First request of the day: give the counter a TTL so yesterday's keys
     don't accumulate forever. NX makes it idempotent, and not awaiting keeps
     it off the response path — it fires roughly once a day per warm instance,
     not once per request. */
  if (spendRaw === null || spendRaw === undefined) {
    void redis
      .set(KEY.spend(utcDay()), 0, { ex: 172_800, nx: true })
      .catch(() => {});
  }

  return state;
}

/* ── write ────────────────────────────────────────────────────────────── */

export type CommitInput = {
  sid: string;
  user: Turn;
  assistant: Turn;
  ledger: Ledger;
  tokens: number;
  count: number;
  model: string | null;
  spendMilliCents: number;
};

/**
 * Appends the exchange and releases the lock, in one round trip.
 *
 * MUST complete before the response stream closes. Both turns go in a single
 * variadic RPUSH so a half-exchange can never be observed, and so the client's
 * next request is guaranteed to read a transcript containing this one. Moving
 * this into after() would break that guarantee.
 */
export async function commitTurn(input: CommitInput): Promise<void> {
  if (!redis) return;

  const { sid } = input;
  const fields: Record<string, string | number> = {
    v: 1,
    led: JSON.stringify(input.ledger),
    tok: input.tokens,
    n: input.count,
  };
  if (input.model) fields.m = input.model;

  /* Six commands, one round trip, unconditional — an INCRBY of 0 is a no-op
     but keeping it in the list means the shape never varies, so the command
     budget is a constant rather than something that depends on which branch
     the request took. */
  try {
    const p = redis.pipeline();
    p.rpush(
      KEY.turns(sid),
      JSON.stringify(input.user),
      JSON.stringify(input.assistant),
    );
    p.ltrim(KEY.turns(sid), -KEEP, -1);
    p.hset(KEY.state(sid), fields);
    p.expire(KEY.state(sid), SESSION_TTL);
    p.incrby(KEY.spend(utcDay()), input.spendMilliCents);
    p.del(KEY.lock(sid));
    await p.exec();
  } catch (err) {
    console.error("[ama] session write failed", err);
  }
}

/** Records the model that actually answered, so the session sticks to it. */
export async function rememberModel(sid: string, id: string): Promise<void> {
  if (!redis) return;
  try {
    await redis.hset(KEY.state(sid), { m: id });
  } catch {
    /* Cosmetic — the next request just re-picks from the registry. */
  }
}

export async function releaseLock(sid: string): Promise<void> {
  if (!redis) return;
  try {
    await redis.del(KEY.lock(sid));
  } catch {
    /* TTL is the backstop. */
  }
}

/** "Start over" — drops the conversation. The caller mints a fresh sid. */
export async function destroySession(sid: string): Promise<void> {
  if (!redis) return;
  try {
    await redis.del(KEY.state(sid), KEY.turns(sid), KEY.lock(sid));
  } catch (err) {
    console.error("[ama] session delete failed", err);
  }
}

/** Transcript in the client's shape, for hydration on mount. */
export function toClientMessages(turns: Turn[]) {
  return turns.map((t) => ({
    role: t.r === "u" ? ("user" as const) : ("assistant" as const),
    content: t.c,
  }));
}
