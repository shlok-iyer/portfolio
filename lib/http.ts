/**
 * Small HTTP helpers shared by the chat routes.
 *
 * These lived inline in app/api/chat/route.ts. They moved here because the
 * session route and the model-rotation layer need the same three behaviours,
 * and a second copy of `describe()` is exactly how the two copies drift.
 */

/**
 * JSON error response.
 *
 * `extraHeaders` exists for one reason: every early return from the chat route
 * must still mint the session cookie. If a 429 dropped the Set-Cookie header,
 * a rate-limited visitor would lose their transcript — the one moment they are
 * most likely to reload and try again.
 */
export function bad(
  status: number,
  message: string,
  extraHeaders?: Record<string, string>,
) {
  return Response.json(
    { error: message },
    { status, headers: extraHeaders },
  );
}

/**
 * The Gemini SDK hides the useful text on err.body — err.message is only
 * "400 API error occurred: {...}", which tells you nothing. Log the body so a
 * bad key, a wrong model name, or a quota trip is readable in Vercel's logs
 * instead of turning into a debugging session.
 *
 * lib/openrouter.ts deliberately throws errors carrying a `body` field too, so
 * this one helper stays correct for both providers.
 */
export function describe(err: unknown): unknown {
  if (err && typeof err === "object" && "body" in err) {
    const body = (err as { body: unknown }).body;
    /* An empty body is worse than no body — it produces a log line that says
       a call failed and nothing about why, which is exactly the debugging
       session this helper exists to prevent. Fall through to the message. */
    if (body !== undefined && body !== null && body !== "") return body;
  }
  if (err instanceof Error) {
    const status = (err as { status?: unknown }).status;
    return `${err.name}: ${err.message}${status !== undefined ? ` (status ${String(status)})` : ""}`;
  }
  return err;
}

/**
 * Deliberately pessimistic token estimate — no tokeniser dependency.
 *
 * Used in two places where being wrong in the cheap direction is dangerous:
 * enforcing the prompt ceiling (undercounting means we oversend), and charging
 * a session's token budget when a provider reports no usage at all
 * (undercounting means that session is effectively free forever).
 *
 * 3.6 chars/token rather than the usual 4: English prose averages ~4, but
 * these prompts carry a lot of punctuation, tech names and numbers, which
 * tokenise worse.
 */
export function estTokens(s: string): number {
  return Math.ceil(s.length / 3.6);
}
