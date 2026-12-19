/** Pure host-identity helpers for Group Chat members and projected `web-remote:` session IDs. */
import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";

function decodeRemoteSessionTuple(sessionId: string): readonly [string, string] | undefined {
  if (!sessionId.startsWith("web-remote:") || sessionId.startsWith("web-remote:draft-")) {
    return undefined;
  }
  const encoded = sessionId.slice("web-remote:".length);
  try {
    const base64 = encoded.replace(/-/gu, "+").replace(/_/gu, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      parsed[0].length > 0 &&
      parsed[0] !== "local" &&
      parsed[0] !== "durable" &&
      typeof parsed[1] === "string" &&
      parsed[1].length > 0
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Decode the owning `hostId` from a projected `web-remote:` session ID (excluding remote drafts). */
export function remoteSessionHostIdOf(sessionId: string): string | undefined {
  return decodeRemoteSessionTuple(sessionId)?.[0];
}

/**
 * True when a `web-remote:` session ID carries a `\0`-namespaced nested remote host segment,
 * indicating a cross-host member inside a remote room whose owning host is not paired with this server.
 */
export function isUnresolvedRemoteMemberThreadId(sessionId: string): boolean {
  return decodeRemoteSessionTuple(sessionId)?.[1].includes("\0") === true;
}

/** Return the remote `hostId` of a Group Chat member in this viewer's perspective (`undefined` when local). */
export function memberRemoteHostIdOf(
  member: Pick<GroupMember, "hostId" | "remote" | "threadId" | "localHost">,
  room?: Pick<GroupRoom, "remote"> | undefined,
): string | undefined {
  if (member.localHost === true) return undefined;
  const explicit = member.hostId ?? member.remote?.hostId ?? remoteSessionHostIdOf(member.threadId);
  if (explicit !== undefined) return explicit;
  if (room?.remote !== undefined) return room.remote.hostId;
  return undefined;
}
