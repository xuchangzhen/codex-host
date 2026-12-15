import { afterEach, describe, expect, it } from "vitest";
import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import { setGroupRpcTransport } from "../src/client/groups/api.ts";
import { GroupStoreCore } from "../src/client/groups/store-core.ts";

function member(memberId: string, handle: string): GroupMember {
  return {
    memberId,
    threadId: `thread-${memberId}`,
    handle,
    displayName: handle,
    harnessId: "claude-code",
    status: "active",
    joinedAtSeq: 1,
    lastDeliveredSeq: 0,
    lastRosterVersion: 1,
    lastMemoryVersion: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
  } as unknown as GroupMember;
}

function roomWith(members: readonly GroupMember[]): GroupRoom {
  return {
    roomId: "11111111-1111-4111-8111-111111111111",
    title: "Room",
    defaultCwd: "/work",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 5,
    lastSeq: 10,
    rosterVersion: 1,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    memoryVersion: 0,
    members,
  } as unknown as GroupRoom;
}

afterEach(() => {
  setGroupRpcTransport(undefined);
});

describe("addMemberWithSeat", () => {
  it("reports the seat the Host appended, not whatever differs from a stale roster", async () => {
    // Another client joins while our request is in flight, so the returned room contains a
    // member this call never added. Only the Host-reported seat may become a dispatch target.
    const ours = member("m-ours", "ours");
    const concurrent = member("m-other", "other");
    setGroupRpcTransport(async () => ({
      room: roomWith([ours, concurrent]),
      member: ours,
    }));

    const store = new GroupStoreCore({} as never);
    const { member: added } = await store.addMemberWithSeat({
      roomId: "11111111-1111-4111-8111-111111111111",
      member: { kind: "harness", harnessId: "claude-code" },
    } as never);

    expect(added.memberId).toBe("m-ours");
    expect(added.memberId).not.toBe(concurrent.memberId);
  });
});
