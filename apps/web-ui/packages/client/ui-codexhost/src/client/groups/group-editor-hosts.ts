/** Cross-host reachability and room-ownership resolution for GroupEditorModal. */
import { remotePeerIdFromHostId } from "./derive.ts";
import type { RemotePeerOption } from "./use-remote-peers.ts";

export interface RemoteRoomCrossHostScope {
  /** Whether the remote room's owner is paired back with this viewer's local host. */
  readonly supportsLocal: boolean;
  /** Remote peers reachable by the room's owner (always starts with the owner when known). */
  readonly reachableRemotePeers: readonly RemotePeerOption[];
  /** True when the room's owner can add members from at least one host besides itself. */
  readonly supportsCrossHost: boolean;
  /** Remote hostIds reachable by the room's owner (includes `ownerHostId` and linked peers). */
  readonly reachableHostIds: ReadonlySet<string>;
}

/**
 * Determine which interconnected hosts can be added as members to a room owned by `ownerHostId`.
 * Mirrors `WebGroups.translateMemberHostForRemotePeer`: the owner can reach itself, this local
 * host when `ownerPeer.pairedBack === true`, and any configured peer whose `peerId` is in
 * `ownerPeer.linkedPeerIds`.
 */
export function resolveRemoteRoomCrossHostScope(
  ownerHostId: string,
  remotePeers: readonly RemotePeerOption[],
): RemoteRoomCrossHostScope {
  const ownerPeer = remotePeers.find((peer) => peer.hostId === ownerHostId);
  const supportsLocal = ownerPeer?.pairedBack === true;
  const linkedPeerIds = new Set(ownerPeer?.linkedPeerIds ?? []);
  const reachableRemotePeers: RemotePeerOption[] = [];
  const reachableHostIds = new Set<string>([ownerHostId]);
  if (ownerPeer !== undefined) {
    reachableRemotePeers.push(ownerPeer);
  }
  for (const peer of remotePeers) {
    if (peer.hostId === ownerHostId) continue;
    const peerId = peer.peerId ?? remotePeerIdFromHostId(peer.hostId);
    if (peerId !== undefined && linkedPeerIds.has(peerId)) {
      reachableRemotePeers.push(peer);
      reachableHostIds.add(peer.hostId);
    }
  }
  const supportsCrossHost =
    supportsLocal || reachableRemotePeers.some((peer) => peer.hostId !== ownerHostId);
  return {
    supportsLocal,
    reachableRemotePeers,
    supportsCrossHost,
    reachableHostIds,
  };
}

/**
 * Return true when a room created from a remote Project on `ownerHostId` can be natively owned
 * by `ownerHostId` for the selected member drafts (all drafts belong to hosts `ownerHostId` can
 * coordinate: itself, `local` when `pairedBack === true`, and peers in `linkedPeerIds`).
 */
export function canPeerOwnGroupRoom(
  ownerHostId: string,
  ownerPeer: RemotePeerOption | undefined,
  drafts: ReadonlyArray<{ readonly hostId?: string | undefined }>,
): boolean {
  if (ownerPeer !== undefined && !ownerPeer.online) return false;
  const linkedPeerIds = new Set(ownerPeer?.linkedPeerIds ?? []);
  for (const draft of drafts) {
    if (draft.hostId === ownerHostId) continue;
    if (draft.hostId === undefined) {
      if (ownerPeer?.pairedBack !== true) return false;
      continue;
    }
    const peerId = remotePeerIdFromHostId(draft.hostId);
    if (peerId === undefined || !linkedPeerIds.has(peerId)) return false;
  }
  return true;
}
