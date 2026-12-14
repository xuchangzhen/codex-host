import type {
  GroupMember,
  GroupRoom,
  HostThreadId,
  RemotePeerHostId,
} from "@codexhost/shared-contracts";
import { LOCAL_SEAT_HOST } from "@codexhost/mapping-store";
import type { GroupRoomStore } from "./group-room-host.js";

/**
 * A room written by a build whose member schema lacks `hostId` drops that key on read, so the
 * next save erases it. The seat then looks local, and opening it sends the Thread lookup to this
 * Host, which reports "thread not loaded".
 *
 * Restoration is deliberately conservative, because a wrong owner is worse than an unknown one.
 * A seat is restored only when all of the following hold:
 * - its messages from the current Thread name exactly one Host,
 * - that Host can read the Thread with the same ID, and
 * - this Host does not also serve a Thread with that ID, which would make the owner ambiguous.
 *
 * A Peer that is offline or fails the read leaves the room eligible for the next pass instead of
 * recording a completed migration, so a transient outage cannot permanently skip a seat.
 */
export const SEAT_HOST_BACKFILL_VERSION = 1;

/** Delay before repeating a pass that a transient Peer failure left unfinished. */
export const SEAT_HOST_RETRY_DELAY_MS = 60_000;

export interface SeatHostBackfillDeps {
  readonly store: GroupRoomStore;
  readonly lock: <T>(roomId: string, work: () => Promise<T>) => Promise<T>;
  readonly signal: AbortSignal;
  readonly changed: (roomId: string) => void;
  readonly diagnose: (error: unknown) => void;
  /** Reads the Thread on a Peer. Rejections mean the Host is offline or unreachable. */
  readonly readRemoteThread: (
    hostId: RemotePeerHostId,
    threadId: HostThreadId,
  ) => Promise<{ readonly threadId: HostThreadId } | null>;
  /** Returns the locally owned Thread row, used to detect an ambiguous local/remote collision. */
  readonly readLocalThread: (
    threadId: HostThreadId,
  ) => Promise<{ readonly threadId: HostThreadId } | null>;
  readonly readSeatHosts?: (
    room: GroupRoom,
    signal: AbortSignal,
  ) => Promise<ReadonlyMap<string, readonly string[]>>;
  /** Called when a seat was left for a later pass, so a recovered Peer triggers one. */
  readonly scheduleRetry?: () => void;
}

type Verdict =
  | { readonly kind: "restore"; readonly hostId: RemotePeerHostId }
  | { readonly kind: "conflict"; readonly reason: string }
  | { readonly kind: "retry"; readonly reason: string };

interface Attempt {
  readonly member: GroupMember;
  readonly verdict: Verdict;
}

function needsBackfill(room: GroupRoom): boolean {
  return (room.seatHostBackfillVersion ?? 0) < SEAT_HOST_BACKFILL_VERSION;
}

function missingHost(member: GroupMember): boolean {
  return member.hostId === undefined && member.status !== "removed";
}

/**
 * Decides one seat. `retry` keeps the room eligible for a later pass; `conflict` is a state the
 * available evidence can never resolve, so it is reported and skipped.
 */
async function evaluateSeat(
  member: GroupMember,
  named: readonly string[] | undefined,
  deps: SeatHostBackfillDeps,
): Promise<Verdict> {
  if (named === undefined || named.length === 0) return { kind: "conflict", reason: "no evidence" };
  const unique = [...new Set(named)];
  if (unique.length !== 1)
    return { kind: "conflict", reason: `names several Hosts (${unique.join(", ")})` };
  // A seat whose only evidence is its own Host's messages is a local seat. It needs no remote
  // probe, and treating "local" as a Peer ID would strand it in a retry loop forever.
  if (unique[0] === LOCAL_SEAT_HOST)
    return { kind: "conflict", reason: "only local replies, so it belongs to this Host" };
  const hostId = unique[0]! as RemotePeerHostId;
  let readable: { readonly threadId: HostThreadId } | null;
  try {
    readable = await deps.readRemoteThread(hostId, member.threadId);
  } catch {
    return { kind: "retry", reason: `Host ${hostId} is unreachable` };
  }
  if (readable === null)
    return { kind: "retry", reason: `Host ${hostId} could not read the Thread` };
  if (readable.threadId !== member.threadId)
    return { kind: "conflict", reason: `Host ${hostId} returned a different Thread` };
  // A Thread with this ID on both sides makes "which Host owns it" genuinely ambiguous.
  // A failed local lookup proves nothing, so it must stay retryable instead of reading as
  // "the Thread is not here" and letting the repair through.
  let local: { readonly threadId: HostThreadId } | null;
  try {
    local = await deps.readLocalThread(member.threadId);
  } catch {
    return { kind: "retry", reason: "the local Thread lookup failed" };
  }
  if (local?.threadId === member.threadId)
    return { kind: "conflict", reason: `Thread ${member.threadId} also exists on this Host` };
  return { kind: "restore", hostId };
}

export async function backfillSeatHosts(deps: SeatHostBackfillDeps): Promise<void> {
  const { store, lock, signal, changed, diagnose, readSeatHosts } = deps;
  if (signal.aborted) return;
  for (const roomId of await store.listGroupRoomIds()) {
    if (signal.aborted) return;
    try {
      const snapshot = await store.getGroupRoom(roomId);
      if (!snapshot || !needsBackfill(snapshot)) continue;
      if (!snapshot.members.some(missingHost)) {
        await lock(roomId, async () => {
          const room = await store.getGroupRoom(roomId);
          if (signal.aborted || !room || !needsBackfill(room)) return;
          room.seatHostBackfillVersion = SEAT_HOST_BACKFILL_VERSION;
          await store.saveGroupRoom(room);
        });
        continue;
      }
      const evidence = readSeatHosts ? await readSeatHosts(snapshot, signal) : undefined;
      if (signal.aborted) return;
      // Evidence is keyed by (memberId, current Thread); a seat that moved while the scan ran
      // has different messages, so its snapshot evidence must not be applied.
      const attempts: Attempt[] = [];
      for (const member of snapshot.members) {
        if (!missingHost(member)) continue;
        attempts.push({
          member,
          verdict: await evaluateSeat(member, evidence?.get(member.memberId), deps),
        });
        if (signal.aborted) return;
      }
      const pendingRetry = attempts.some((attempt) => attempt.verdict.kind === "retry");
      for (const attempt of attempts) {
        if (attempt.verdict.kind === "conflict") {
          diagnose(
            `Group seat ${attempt.member.memberId} in ${roomId} ${attempt.verdict.reason}; left unchanged`,
          );
        } else if (attempt.verdict.kind === "retry") {
          diagnose(
            `Group seat ${attempt.member.memberId} in ${roomId} ${attempt.verdict.reason}; will retry`,
          );
        }
      }
      await lock(roomId, async () => {
        const room = await store.getGroupRoom(roomId);
        if (signal.aborted || !room || !needsBackfill(room)) return;
        let restored = false;
        for (const attempt of attempts) {
          if (attempt.verdict.kind !== "restore") continue;
          const member = room.members.find((entry) => entry.memberId === attempt.member.memberId);
          if (!member || !missingHost(member)) continue;
          // The seat must still be bound to the Thread the evidence was read from.
          if (member.threadId !== attempt.member.threadId) continue;
          member.hostId = attempt.verdict.hostId;
          restored = true;
        }
        // A restored seat may now own earlier Threads that the history pass skipped because the
        // seat looked local when it ran. Clearing its version makes the next pass rescan this room.
        if (restored) delete room.formerSeatHistoryVersion;
        // A transient Peer failure must leave the room eligible for the next pass.
        if (!pendingRetry) room.seatHostBackfillVersion = SEAT_HOST_BACKFILL_VERSION;
        // A repair is not room activity and must not move any delivery cursor.
        await store.saveGroupRoom(room);
        if (restored && !signal.aborted) changed(roomId);
        if (pendingRetry && !signal.aborted) deps.scheduleRetry?.();
      });
    } catch (error) {
      if (signal.aborted) return;
      diagnose(`Could not backfill Group seat Hosts in ${roomId}: ${String(error)}`);
    }
  }
}
