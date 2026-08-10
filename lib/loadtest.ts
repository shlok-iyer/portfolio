import { timingSafeEqual } from "node:crypto";

/**
 * Gate for the mock model (lib/mock.ts).
 *
 * Two independent locks, because a public endpoint that can be told "don't
 * call a real model, just stream something" is a way to make the bot say
 * nothing useful to a real visitor:
 *
 *   1. AMA_LOADTEST_SECRET must be set. Unset — the normal state, including
 *      production — and this always returns false.
 *   2. The request must present that exact secret in X-Ama-Loadtest.
 *
 * Set it for a stress run, then remove it. It is not meant to live in
 * production env vars.
 */
export function isLoadTest(req: Request): boolean {
  /* Bracket access, not process.env.AMA_LOADTEST_SECRET. The bundler
     statically replaces dotted process.env reads at BUILD time, which would
     freeze this to whatever the var was when the deploy was built — usually
     undefined, since the whole point is to switch it on for one run and off
     again afterwards. Bracket notation isn't statically analysable, so it
     stays a real runtime lookup. */
  const secret = process.env["AMA_LOADTEST_SECRET"];
  if (!secret) return false;

  const given = req.headers.get("x-ama-loadtest");
  if (!given) return false;

  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}
