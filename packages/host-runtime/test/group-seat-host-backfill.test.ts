import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MappingStore } from "@codexhost/mapping-store";
import {
  groupRoomSchema,
  hostThreadIdSchema,
  type GroupRoom,
  type RemotePeerHostId,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupRoomHost } from "../src/group-room-host.js";
import { backfillSeatHosts, type SeatHostBackfillDeps } from "../src/group-seat-host-backfill.js";

const timestamp = "2026-01-01T00:00:00.000Z";
const peerA = "remote-peer:peer-a" as RemotePeerHostId;
const peerB = "remote-peer:peer-b" as RemotePeerHostId;
const threadId = hostThreadIdSchema.parse("aeffe602-ef94-43bf-ae18-71075e27103a");

let directory: string;
let store: MappingStore;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "codexhost-seat-host-"));
  store = new MappingStore({ directory });
  await store.initialize();
});

afterEach(async () => {
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

/** A room whose seat lost hostId, plus the sender Host each logged message recorded. */
async function strippedRoom(senderHostIds: readonly string[]): Promise<GroupRoom> {
  const memberId = randomUUID();
  const room = await store.saveGroupRoom(
    groupRoomSchema.parse({
      roomId: randomUUID(),
      title: "Room",
      defaultCwd: "/synthetic",
      lastSeq: senderHostIds.length,
      rosterVersion: 2,
      humanEpoch: 1,
      relayPaused: false,
      pinned: false,
      createdAt: timestamp,
      updatedAt: timestamp,
      members: [
        {
          memberId,
          threadId,
          handle: "antigravity",
          displayName: "Antigravity CLI",
          harnessId: "antigravity",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: senderHostIds.length,
          lastRosterVersion: 1,
          createdAt: timestamp,
        },
      ],
    }),
  );
  for (const [index, senderHostId] of senderHostIds.entries()) {
    await store.appendGroupMessage({
      roomId: room.roomId,
      messageId: randomUUID(),
      seq: index + 1,
      senderType: "agent",
      senderMemberId: memberId,
      senderThreadId: threadId,
      // A `local` entry models a message this Host sent, which carries no senderHostId.
      ...(senderHostId === "local" ? {} : { senderHostId }),
      content: "Reply",
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: timestamp,
    });
  }
  return room;
}

function run(overrides: Partial<SeatHostBackfillDeps> = {}): {
  changed: ReturnType<typeof vi.fn>;
  diagnosed: string[];
  abort: AbortController;
} {
  const changed = vi.fn();
  const diagnosed: string[] = [];
  const abort = new AbortController();
  void backfillSeatHosts({
    store,
    lock: (_roomId, work) => work(),
    signal: abort.signal,
    changed,
    diagnose: (error) => diagnosed.push(String(error)),
    readRemoteThread: async () => ({ threadId }),
    readLocalThread: async () => null,
    readSeatHosts: (room, signal) => store.readGroupSeatHostIds(room, signal),
    ...overrides,
  });
  return { changed, diagnosed, abort };
}

it("restores the owning Host from a single unambiguous sender and keeps every cursor", async () => {
  const room = await strippedRoom([peerA, peerA, peerA]);
  const { changed } = run();
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(room.roomId));
  const saved = (await store.getGroupRoom(room.roomId))!;
  expect(saved.members[0]).toMatchObject({
    hostId: peerA,
    lastDeliveredSeq: room.members[0]!.lastDeliveredSeq,
    status: "active",
  });
  expect(saved.lastSeq).toBe(room.lastSeq);
  expect(saved.rosterVersion).toBe(room.rosterVersion);
  expect(saved.seatHostBackfillVersion).toBe(1);
  // A repair is not room activity: the update timestamp and every other seat stay as they were.
  expect(saved.updatedAt).toBe(room.updatedAt);
  expect(saved.members).toHaveLength(room.members.length);
  expect(changed).toHaveBeenCalledTimes(1);
});

it("restores the seat even when the roster moved on but the same Thread stayed bound", async () => {
  const room = await strippedRoom([peerA]);
  const changed = vi.fn();
  const diagnosed: string[] = [];
  const abort = new AbortController();
  // Another write bumps the roster between the scan and the locked save; the seat itself is
  // unchanged, so the repair must still apply and must not need a second pass.
  await backfillSeatHosts({
    store,
    lock: async (roomId, work) => {
      const fresh = (await store.getGroupRoom(roomId))!;
      await store.saveGroupRoom({ ...fresh, rosterVersion: fresh.rosterVersion + 1 });
      return work();
    },
    signal: abort.signal,
    changed,
    diagnose: (error) => diagnosed.push(String(error)),
    readRemoteThread: async () => ({ threadId }),
    readLocalThread: async () => null,
    readSeatHosts: (roster, signal) => store.readGroupSeatHostIds(roster, signal),
  });
  const saved = (await store.getGroupRoom(room.roomId))!;
  expect(saved.members[0]!.hostId).toBe(peerA);
  expect(saved.rosterVersion).toBe(room.rosterVersion + 1);
});

it("skips a seat that was rebound to another Thread while the scan ran", async () => {
  const room = await strippedRoom([peerA]);
  const moved = hostThreadIdSchema.parse("b013e2de-f0fd-471e-aea2-41436dfd9512");
  const changed = vi.fn();
  const abort = new AbortController();
  await backfillSeatHosts({
    store,
    lock: async (roomId, work) => {
      const fresh = (await store.getGroupRoom(roomId))!;
      await store.saveGroupRoom({
        ...fresh,
        members: [{ ...fresh.members[0]!, threadId: moved }],
      });
      return work();
    },
    signal: abort.signal,
    changed,
    diagnose: () => {},
    readRemoteThread: async () => ({ threadId }),
    readLocalThread: async () => null,
    readSeatHosts: (roster, signal) => store.readGroupSeatHostIds(roster, signal),
  });
  const saved = (await store.getGroupRoom(room.roomId))!;
  // The evidence belonged to the previous Thread, so nothing is written for the new binding.
  expect(saved.members[0]!.threadId).toBe(moved);
  expect(saved.members[0]!.hostId).toBeUndefined();
  expect(changed).not.toHaveBeenCalled();
});

it("treats a local reply plus a remote reply as conflicting evidence", async () => {
  const room = await strippedRoom(["local", peerA]);
  const { changed, diagnosed } = run();
  await vi.waitFor(() => expect(diagnosed.length).toBeGreaterThan(0));
  expect(diagnosed.join(" ")).toContain("several Hosts");
  expect(changed).not.toHaveBeenCalled();
  expect((await store.getGroupRoom(room.roomId))!.members[0]!.hostId).toBeUndefined();
});

it("retries in the same process once a Peer recovers", async () => {
  const room = await strippedRoom([peerA]);
  const changed = vi.fn();
  const abort = new AbortController();
  let online = false;
  let retries = 0;
  const work = () =>
    backfillSeatHosts({
      store,
      lock: (_roomId, run) => run(),
      signal: abort.signal,
      changed,
      diagnose: () => {},
      readRemoteThread: async () => {
        if (!online) throw new Error("peer offline");
        return { threadId };
      },
      readLocalThread: async () => null,
      readSeatHosts: (roster, signal) => store.readGroupSeatHostIds(roster, signal),
      scheduleRetry: () => {
        retries += 1;
      },
    });
  await work();
  expect(retries).toBe(1);
  expect((await store.getGroupRoom(room.roomId))!.members[0]!.hostId).toBeUndefined();
  // The Peer comes back; a retry in the same process must still apply.
  online = true;
  await work();
  expect((await store.getGroupRoom(room.roomId))!.members[0]!.hostId).toBe(peerA);
  expect(changed).toHaveBeenCalledWith(room.roomId);
});

it("leaves a seat alone when its messages name several Hosts", async () => {
  const room = await strippedRoom([peerA, peerB]);
  const { changed, diagnosed } = run();
  await vi.waitFor(() => expect(diagnosed.length).toBeGreaterThan(0));
  expect(diagnosed.join(" ")).toContain("several Hosts");
  expect(changed).not.toHaveBeenCalled();
  expect((await store.getGroupRoom(room.roomId))!.members[0]!.hostId).toBeUndefined();
});

it("leaves a seat alone when the named Host cannot read its Thread", async () => {
  const room = await strippedRoom([peerA]);
  const { changed, diagnosed } = run({ readRemoteThread: async () => null });
  await vi.waitFor(() => expect(diagnosed.length).toBeGreaterThan(0));
  expect(diagnosed.join(" ")).toContain("could not read the Thread");
  expect(changed).not.toHaveBeenCalled();
  expect((await store.getGroupRoom(room.roomId))!.members[0]!.hostId).toBeUndefined();
});

it("retries a seat whose Host was unreachable instead of recording completion", async () => {
  const room = await strippedRoom([peerA]);
  const { changed, diagnosed } = run({
    readRemoteThread: async () => {
      throw new Error("peer offline");
    },
  });
  await vi.waitFor(() => expect(diagnosed.length).toBeGreaterThan(0));
  expect(diagnosed.join(" ")).toContain("will retry");
  expect(changed).not.toHaveBeenCalled();
  const saved = (await store.getGroupRoom(room.roomId))!;
  expect(saved.members[0]!.hostId).toBeUndefined();
  // The version stays unset so the next startup repeats the attempt.
  expect(saved.seatHostBackfillVersion).toBeUndefined();
});

it("does not pick a Host when the same Thread ID also exists locally", async () => {
  const room = await strippedRoom([peerA]);
  const { changed, diagnosed } = run({ readLocalThread: async () => ({ threadId }) });
  await vi.waitFor(() => expect(diagnosed.length).toBeGreaterThan(0));
  expect(diagnosed.join(" ")).toContain("also exists on this Host");
  expect(changed).not.toHaveBeenCalled();
  expect((await store.getGroupRoom(room.roomId))!.members[0]!.hostId).toBeUndefined();
});

it("stays retryable when the local Thread lookup itself fails", async () => {
  const room = await strippedRoom([peerA]);
  const { changed, diagnosed } = run({
    readLocalThread: async () => {
      throw new Error("local store unavailable");
    },
  });
  await vi.waitFor(() => expect(diagnosed.length).toBeGreaterThan(0));
  // A failed lookup proves nothing about a collision, so the repair must not proceed.
  expect(diagnosed.join(" ")).toContain("local Thread lookup failed");
  expect(changed).not.toHaveBeenCalled();
  const saved = (await store.getGroupRoom(room.roomId))!;
  expect(saved.members[0]!.hostId).toBeUndefined();
  expect(saved.seatHostBackfillVersion).toBeUndefined();
});

it("does not treat another Thread's Host as evidence for the current seat", async () => {
  const room = await strippedRoom([]);
  await store.appendGroupMessage({
    roomId: room.roomId,
    messageId: randomUUID(),
    seq: 1,
    senderType: "agent",
    senderMemberId: room.members[0]!.memberId,
    senderThreadId: hostThreadIdSchema.parse("b013e2de-f0fd-471e-aea2-41436dfd9512"),
    senderHostId: peerA,
    content: "Older seat answer",
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: timestamp,
  });
  const { changed } = run();
  await vi.waitFor(async () =>
    expect((await store.getGroupRoom(room.roomId))!.seatHostBackfillVersion).toBe(1),
  );
  expect(changed).not.toHaveBeenCalled();
  expect((await store.getGroupRoom(room.roomId))!.members[0]!.hostId).toBeUndefined();
});

it("skips a room that already recorded the migration", async () => {
  const room = await strippedRoom([peerA]);
  await store.saveGroupRoom({ ...room, seatHostBackfillVersion: 1 });
  const readSeatHosts = vi.fn(async () => new Map<string, readonly string[]>());
  const { changed } = run({ readSeatHosts });
  await vi.waitFor(() => expect(readSeatHosts).not.toHaveBeenCalled());
  expect(changed).not.toHaveBeenCalled();
  expect((await store.getGroupRoom(room.roomId))!.members[0]!.hostId).toBeUndefined();
});

describe("GroupRoomHost integration", () => {
  function realHost(overrides: {
    getRemoteThread?: (hostId: string, threadId: string) => Promise<{ threadId: string } | null>;
    delayMs?: number;
  }) {
    return new GroupRoomHost({
      store,
      getRole: async () => null,
      getThread: async () => null,
      getRemoteThread: overrides.getRemoteThread,
      createThread: async () => {
        throw new Error("unexpected thread creation");
      },
      startTurn: async () => {
        throw new Error("unexpected wake");
      },
      activeTurn: () => undefined,
      changed: () => {},
      diagnose: () => {},
      ...(overrides.delayMs === undefined ? {} : { seatHostRetryDelayMs: overrides.delayMs }),
    });
  }

  it("treats a seat whose replies are all local as belonging to this Host", async () => {
    const room = await strippedRoom(["local", "local"]);
    const probe = vi.fn(async () => ({ threadId }));
    const host = realHost({ getRemoteThread: probe });
    try {
      await host.backfillSeatHosts();
      // A local-only seat must not be probed on a Peer or left retrying forever.
      expect(probe).not.toHaveBeenCalled();
      const saved = (await store.getGroupRoom(room.roomId))!;
      expect(saved.members[0]!.hostId).toBeUndefined();
      expect(saved.seatHostBackfillVersion).toBe(1);
    } finally {
      host.close();
    }
  });

  it("arms the real timer and resolves the seat once the Peer recovers, then runs the former-seat pass", async () => {
    const room = await strippedRoom([peerA]);
    let online = false;
    const host = realHost({
      delayMs: 10,
      getRemoteThread: async () => {
        if (!online) throw new Error("peer offline");
        return { threadId };
      },
    });
    const former = vi.spyOn(host, "backfillFormerSeatThreads");
    try {
      await host.backfillSeatHosts();
      expect((await store.getGroupRoom(room.roomId))!.seatHostBackfillVersion).toBeUndefined();
      // The Peer comes back before the retry fires.
      online = true;
      await vi.waitFor(
        async () => expect((await store.getGroupRoom(room.roomId))!.members[0]!.hostId).toBe(peerA),
        { timeout: 2000 },
      );
      // The retry must also re-run the former-seat pass, or the restored seat keeps no history.
      expect(former).toHaveBeenCalled();
    } finally {
      host.close();
    }
  });

  it("cancels a pending retry when the Host closes", async () => {
    const room = await strippedRoom([peerA]);
    let calls = 0;
    const host = realHost({
      delayMs: 20,
      getRemoteThread: async () => {
        calls += 1;
        throw new Error("peer offline");
      },
    });
    try {
      await host.backfillSeatHosts();
      const afterFirst = calls;
      host.close();
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(calls).toBe(afterFirst);
      expect((await store.getGroupRoom(room.roomId))!.members[0]!.hostId).toBeUndefined();
    } finally {
      host.close();
    }
  });
});

it("clears the completed history marker so a restored seat is rescanned", async () => {
  const room = await strippedRoom([peerA]);
  // The room already finished the former-seat pass while the seat still looked local.
  await store.saveGroupRoom({
    ...room,
    formerSeatHistoryVersion: 1,
    seatHostBackfillVersion: undefined,
  });
  {
    const changed = vi.fn();
    const abort = new AbortController();
    await backfillSeatHosts({
      store,
      lock: (_roomId, work) => work(),
      signal: abort.signal,
      changed,
      diagnose: () => {},
      readRemoteThread: async () => ({ threadId }),
      readLocalThread: async () => null,
      readSeatHosts: (roster, signal) => store.readGroupSeatHostIds(roster, signal),
    });
    const saved = (await store.getGroupRoom(room.roomId))!;
    expect(saved.members[0]!.hostId).toBe(peerA);
    // Without this the former-seat pass would skip the room and never attribute old Threads.
    expect(saved.formerSeatHistoryVersion).toBeUndefined();
  }
});

it("stays retryable when the local lookup rejects because the runtime is unavailable", async () => {
  // #getGroupThread throws instead of returning null once the official runtime cannot answer,
  // which is the difference between "absent" and "unknown".
  const room = await strippedRoom([peerA]);
  const { changed, diagnosed } = run({
    readLocalThread: async () => {
      throw new Error("The local Thread could not be read right now");
    },
  });
  await vi.waitFor(() => expect(diagnosed.length).toBeGreaterThan(0));
  expect(diagnosed.join(" ")).toContain("local Thread lookup failed");
  expect(changed).not.toHaveBeenCalled();
  const saved = (await store.getGroupRoom(room.roomId))!;
  expect(saved.members[0]!.hostId).toBeUndefined();
  expect(saved.seatHostBackfillVersion).toBeUndefined();
});
