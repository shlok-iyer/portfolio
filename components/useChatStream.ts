"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type ChatMessage = { role: "user" | "assistant"; content: string };

/**
 * Streaming chat client.
 *
 * The route streams plain UTF-8 text, so this is just fetch + a reader — no
 * stream protocol to keep in sync between client and server, and nothing extra
 * in the bundle. That directly serves the low-latency goal.
 *
 * THE SERVER OWNS THE TRANSCRIPT. This hook used to POST the entire history
 * back on every message, which meant memory died on reload and anyone could
 * forge assistant turns to steer the persona. Now it sends one message plus a
 * cookie, and hydrates from the server on mount. `messages` is a render
 * mirror, not the source of truth.
 *
 * No `credentials` option anywhere below: fetch defaults to `same-origin`,
 * which already sends the session cookie.
 */
export function useChatStream() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [hydrating, setHydrating] = useState(true);
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const hydratedRef = useRef(false);

  useEffect(() => {
    /* StrictMode double-invokes effects in development. The GET is idempotent
       so a second call is harmless, but skipping it avoids a pointless request
       on every mount. */
    if (hydratedRef.current) return;
    hydratedRef.current = true;

    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/chat/session");
        if (!res.ok) return;
        const data = (await res.json()) as { messages?: ChatMessage[] };
        if (!cancelled && Array.isArray(data.messages) && data.messages.length) {
          setMessages(data.messages);
        }
      } catch {
        /* No session to restore is the normal case, and a failure here just
           means starting empty. Never surface it — there is nothing the
           visitor could do about it and nothing has actually gone wrong. */
      } finally {
        if (!cancelled) setHydrating(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const send = useCallback(
    async (text: string) => {
      const content = text.trim();
      if (!content || streaming) return;

      setError(null);
      // Optimistic render only — this is no longer what the server reads.
      const history = [...messages, { role: "user" as const, content }];
      setMessages([...history, { role: "assistant", content: "" }]);
      setStreaming(true);

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: content }),
          signal: controller.signal,
        });

        if (!res.ok || !res.body) {
          const data = await res.json().catch(() => null);
          throw new Error(
            data?.error ?? "Something went wrong reaching the chat.",
          );
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let acc = "";

        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          acc += decoder.decode(value, { stream: true });
          setMessages([...history, { role: "assistant", content: acc }]);
        }

        if (!acc.trim()) {
          throw new Error("The chat came back empty. Try again?");
        }
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        // Drop the empty assistant bubble; the error card replaces it.
        setMessages(history);
        setError(err instanceof Error ? err.message : "Something went wrong.");
      } finally {
        setStreaming(false);
        abortRef.current = null;
      }
    },
    [messages, streaming],
  );

  /**
   * "Start over". Clears local state only AFTER the server confirms — clearing
   * first would let an in-flight POST re-create the conversation we just asked
   * to delete.
   */
  const reset = useCallback(async () => {
    abortRef.current?.abort();
    setStreaming(false);
    try {
      await fetch("/api/chat/session", { method: "DELETE" });
    } catch {
      /* Clear locally regardless — a stale server session expires in 24h and
         a visitor who pressed the button expects the screen to empty. */
    }
    setMessages([]);
    setError(null);
  }, []);

  return { messages, hydrating, streaming, error, send, reset };
}
