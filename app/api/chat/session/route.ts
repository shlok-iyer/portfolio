import { sessionExhausted } from "@/lib/budget";
import {
  destroySession,
  loadSession,
  newSid,
  readSid,
  sessionCookie,
  toClientMessages,
} from "@/lib/session";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Hydration. The client calls this on mount, before the visitor types, which
 * is why it's a GET rather than something folded into the POST — the
 * transcript has to be on screen before there is a message to send.
 *
 * DELIBERATELY MINTS NO COOKIE. Every crawler that renders the page would
 * otherwise create a session and a pair of Redis keys, for a conversation that
 * will never happen. Sessions are created by talking, not by looking.
 */
export async function GET(req: Request) {
  const sid = readSid(req);
  if (!sid) {
    return Response.json({ messages: [], exhausted: false }, { headers: NO_STORE });
  }

  /* takeLock: false — reading the transcript must not compete with an answer
     that is still streaming in another tab. */
  const state = await loadSession(sid, false);

  return Response.json(
    {
      messages: toClientMessages(state.turns),
      exhausted: sessionExhausted(state),
    },
    { headers: NO_STORE },
  );
}

/**
 * "Start over".
 *
 * Rotates to a fresh session id rather than reusing the old one: a POST that
 * was already in flight when this landed would otherwise append its answer to
 * what the visitor just cleared.
 */
export async function DELETE(req: Request) {
  const sid = readSid(req);
  if (sid) await destroySession(sid);

  return Response.json(
    { messages: [], exhausted: false },
    { headers: { ...NO_STORE, "Set-Cookie": sessionCookie(newSid()) } },
  );
}
