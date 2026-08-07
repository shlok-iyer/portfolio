import { Redis } from "@upstash/redis";

/**
 * One Redis client for the whole app.
 *
 * Previously constructed independently in app/api/chat/route.ts and
 * app/api/health/route.ts, which meant the health check could be pointing at a
 * differently-configured client than the thing it claims to be checking.
 *
 * Null when unconfigured rather than throwing: the site must still render, and
 * the chat degrades to a friendly card. Callers decide how to handle absence —
 * the chat route fails closed in production, the session layer degrades to
 * stateless single-turn answers, and the limiters fail open.
 *
 * All keys written through this client live under the `ama:` prefix, which is
 * what lets it share a database with other apps (see .env.example).
 */
export const redis =
  process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
    ? Redis.fromEnv()
    : null;

export const hasRedis = redis !== null;
