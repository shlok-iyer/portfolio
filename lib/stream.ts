/**
 * Response streaming helpers shared by the canned and model paths.
 *
 * Both paths return byte-identical response shapes on purpose: the client is a
 * plain-text reader and must not be able to tell — or need to care — whether
 * an answer came from a model or from content/faq.ts.
 */

export const STREAM_HEADERS: Record<string, string> = {
  "Content-Type": "text/plain; charset=utf-8",
  "Cache-Control": "no-store",
  /* Tells any buffering proxy in front of the function to pass bytes through
     as they arrive instead of accumulating the whole response first, which
     would turn a streamed answer into a long pause followed by a wall. */
  "X-Accel-Buffering": "no",
};

/** Message appended in-band when a stream dies after headers are already sent. */
export const CUT_OFF =
  "\n\n[The answer was cut off — the connection dropped. Ask again, or email me.]";

const CHUNK_MIN = 3;
const CHUNK_MAX = 5;
const GAP_MS = 18;
const MAX_TOTAL_MS = 900;

/**
 * Streams a fixed string as if it were being generated.
 *
 * The delay is the point. An instant, fully-formed answer sitting in a
 * transcript next to answers that typed themselves out is the single clearest
 * tell that one of them came from a lookup table. The total is capped so a
 * long canned answer never feels slower than a real one.
 *
 * Deterministic chunk sizes — no Math.random(). The word count cycles through
 * 3,4,5 so it still looks uneven without introducing per-request variation.
 */
export function cannedStream(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const words = text.split(" ");

  const groups: string[] = [];
  let size = CHUNK_MIN;
  for (let i = 0; i < words.length; ) {
    groups.push(words.slice(i, i + size).join(" "));
    i += size;
    size = size >= CHUNK_MAX ? CHUNK_MIN : size + 1;
  }

  const gap = Math.min(GAP_MS, MAX_TOTAL_MS / Math.max(1, groups.length));
  let timer: ReturnType<typeof setTimeout> | null = null;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (let i = 0; i < groups.length; i++) {
          controller.enqueue(
            encoder.encode(i === 0 ? groups[i] : ` ${groups[i]}`),
          );
          if (i < groups.length - 1) {
            await new Promise<void>((resolve) => {
              timer = setTimeout(resolve, gap);
            });
          }
        }
      } finally {
        controller.close();
      }
    },
    cancel() {
      /* Visitor navigated away mid-answer — stop the pending tick rather than
         letting it fire into a closed controller. */
      if (timer) clearTimeout(timer);
    },
  });
}

/** Plain 200 with a fixed body, streamed like everything else. */
export function cannedResponse(
  text: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(cannedStream(text), {
    headers: { ...STREAM_HEADERS, ...extraHeaders },
  });
}
