/** Native Codex uses descriptive JSON-RPC errors for missing Threads. */
export function isOfficialThreadMissing(message: unknown): boolean {
  return (
    typeof message === "string" &&
    /no rollout found for thread id|thread not found|invalid thread id/i.test(message)
  );
}

/**
 * Why a local Thread read produced no Thread.
 *
 * A caller that only sees "no Thread" cannot tell a Thread that is absent from a runtime that
 * could not answer. Treating the second as the first lets a Group seat move to a Peer that does
 * not own it, so the two outcomes are kept apart.
 */
export type LocalThreadProbe =
  | { readonly kind: "found"; readonly thread: Record<string, unknown> }
  | { readonly kind: "absent" }
  | { readonly kind: "unavailable" };

interface OfficialThreadReadReply {
  readonly error?: unknown;
  readonly result?: unknown;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): unknown {
  return record(error) ? error.message : error;
}

/** Classifies one official `thread/read` reply for `threadId`. */
export function classifyLocalThreadRead(
  reply: OfficialThreadReadReply,
  threadId: string,
): LocalThreadProbe {
  if (reply.error !== undefined && reply.error !== null) {
    // Only the runtime's explicit "no such Thread" answers prove absence.
    return isOfficialThreadMissing(errorMessage(reply.error))
      ? { kind: "absent" }
      : { kind: "unavailable" };
  }
  const result = record(reply.result) ? reply.result : undefined;
  const thread = result ? result.thread : undefined;
  if (record(thread) && thread.id === threadId) return { kind: "found", thread };
  // A reply without a Thread is malformed rather than a negative answer.
  return { kind: "unavailable" };
}
