import type {
  GroupMember,
  GroupRoom,
  HostThreadId,
  RemotePeerHostId,
} from "@codexhost/shared-contracts";
import type { GroupRoomStore } from "./group-room-host.js";

/**
 * A seat can lose `hostId` when a Host build whose member schema does not know that field
 * rewrites the room: the extra key is stripped on read, so the save drops it. The seat then
 * looks local, and the UI opens its Thread on this Host, where it does not exist.
 *
 * A seat is restored only when both hold, because a wrong owner is worse than an unknown one:
 * - every message the seat sent from its current Thread names exactly one Host, and
 * - that Host can still read the Thread.
 *
 * Anything else is left untouched and reported.
 */
export const SEAT_HOST_BACKFILL_VERSION = 1;

export interface SeatHostBackfillDeps {
  readonly store: GroupRoomStore;
  readonly lock: <T>(roomId: string, work: () => Promise<T>) => Promise<T>;
  readonly signal: AbortSignal;
  readonly changed: (roomId: string) => void;
  readonly diagnose: (error: unknown) => void;
  /** Reads the Thread on a Peer; a null answer or a rejection means the Host cannot serve it. */
  readonly probeRemoteThread: (
    hostId: RemotePeerHostId,
    threadId: HostThreadId,
  ) => Promise<{ readonly threadId: HostThreadId } | null>;
  readonly readSeatHosts?: (
    room: GroupRoom,
    signal: AbortSignal,
  ) => Promise<ReadonlyMap<string, readonly string[]>>;
}

function needsBackfill(room: GroupRoom): boolean {
  return (room.seatHostBackfillVersion ?? 0) < SEAT_HOST_BACKFILL_VERSION;
}

function missingHost(member: GroupMember): boolean {
  return member.hostId === undefined && member.status !== "removed";
}

export async function backfillSeatHosts(deps: SeatHostBackfillDeps): Promise<void> {
  const { store, lock, signal, changed, diagnose, probeRemoteThread, readSeatHosts } = deps;
  if (signal.aborted) return;
  for (const roomId of await store.listGroupRoomIds()) {
    if (signal.aborted) return;
    try {
      const snapshot = await store.getGroupRoom(roomId);
      if (!snapshot || !needsBackfill(snapshot)) continue;
      const evidence =
        snapshot.members.some(missingHost) && readSeatHosts
          ? await readSeatHosts(snapshot, signal)
          : undefined;
      if (signal.aborted) return;
      await lock(roomId, async () => {
        const room = await store.getGroupRoom(roomId);
        if (signal.aborted || !room || !needsBackfill(room)) return;
        let restored = false;
        for (const member of room.members) {
          if (!missingHost(member)) continue;
          const named = evidence?.get(member.memberId);
          if (named === undefined || named.length === 0) continue;
          const unique = [...new Set(named)];
          if (unique.length !== 1) {
            diagnose(
              `Group seat ${member.memberId} in ${roomId} names several Hosts (${unique.join(", ")}); left unchanged`,
            );
            continue;
          }
          const hostId = unique[0]! as RemotePeerHostId;
          const readable = await probeRemoteThread(hostId, member.threadId).catch(() => null);
          if (signal.aborted) return;
          if (readable === null || readable.threadId !== member.threadId) {
            diagnose(
              `Group seat ${member.memberId} in ${roomId} names Host ${hostId}, which cannot read its Thread; left unchanged`,
            );
            continue;
          }
          member.hostId = hostId;
          restored = true;
        }
        room.seatHostBackfillVersion = SEAT_HOST_BACKFILL_VERSION;
        // A repair is not room activity and must not move any delivery cursor.
        await store.saveGroupRoom(room);
        if (restored && !signal.aborted) changed(roomId);
      });
    } catch (error) {
      if (signal.aborted) return;
      diagnose(`Could not backfill Group seat Hosts in ${roomId}: ${String(error)}`);
    }
  }
}
