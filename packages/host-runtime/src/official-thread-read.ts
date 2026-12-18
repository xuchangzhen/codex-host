import type { JsonObject } from "@codexhost/protocol-core";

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

const object = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Aborted preparation can leave a Turn without the initial developer context.
export async function hasCompletedOfficialTurn(
  request: (method: string, params: JsonObject) => Promise<JsonObject>,
  threadId: string,
): Promise<boolean> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const { result } = await request("thread/turns/list", {
      threadId,
      limit: 20,
      sortDirection: "asc",
      itemsView: "notLoaded",
      ...(cursor ? { cursor } : {}),
    });
    if (!object(result) || !Array.isArray(result.data))
      throw new Error("Could not verify native Role Thread history");
    for (const turn of result.data) {
      const status = object(turn) ? turn.status : undefined;
      if (status === "completed") return true;
      if (status !== "interrupted" && status !== "failed" && status !== "inProgress")
        throw new Error("Invalid native Role Turn status");
    }
    if (result.nextCursor == null) return false;
    if (typeof result.nextCursor !== "string" || !result.nextCursor || seen.has(result.nextCursor))
      throw new Error("Invalid native Role history cursor");
    cursor = result.nextCursor;
    seen.add(cursor);
  }
}
