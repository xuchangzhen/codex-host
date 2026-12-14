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
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
      senderHostId,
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
    probeRemoteThread: async () => ({ threadId }),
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
  const { changed, diagnosed } = run({ probeRemoteThread: async () => null });
  await vi.waitFor(() => expect(diagnosed.length).toBeGreaterThan(0));
  expect(diagnosed.join(" ")).toContain("cannot read its Thread");
  expect(changed).not.toHaveBeenCalled();
  expect((await store.getGroupRoom(room.roomId))!.members[0]!.hostId).toBeUndefined();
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
