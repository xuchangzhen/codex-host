/**
 * The Group seat repair asks this Host whether it owns a Thread before handing that Thread to a
 * Peer. Only the official runtime can answer, so an outage must not read as "this Thread is not
 * here": that would move the seat to a Peer that does not own it.
 *
 * These cases drive the real path (Group seat repair -> AppServerHost.#getGroupThread ->
 * #probeLocalNativeThread -> official `thread/read`) with the fixture answering the request, in
 * the style of app-server-host.async-questions.test.ts.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MappingStore } from "@codexhost/mapping-store";
import {
  hostThreadIdSchema,
  type GroupRoom,
  type JsonObject,
  type RemotePeerHostId,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createFixture,
  readJsonLine,
  requiredMessageId,
  stopFixture,
  writeRequest,
} from "./app-server-host-fixture.js";

const timestamp = "2026-01-01T00:00:00.000Z";
const peerA = "remote-peer:peer-a" as RemotePeerHostId;
const threadId = hostThreadIdSchema.parse("aeffe602-ef94-43bf-ae18-71075e27103a");

let directory: string;
let store: MappingStore;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "codexhost-seat-chain-"));
  store = new MappingStore({ directory });
  await store.initialize();
});

afterEach(async () => {
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

/** One room whose remote seat lost its `hostId`, with remote evidence in the log. */
async function strippedRoom(): Promise<GroupRoom> {
  const memberId = randomUUID();
  const room = (await store.saveGroupRoom({
    roomId: randomUUID(),
    title: "Room",
    defaultCwd: "/synthetic",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 10,
    lastSeq: 1,
    rosterVersion: 2,
    memoryVersion: 0,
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
        lastDeliveredSeq: 1,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: timestamp,
      },
    ],
  } as GroupRoom)) as GroupRoom;
  await store.appendGroupMessage({
    roomId: room.roomId,
    messageId: randomUUID(),
    seq: 1,
    senderType: "agent",
    senderMemberId: memberId,
    senderThreadId: threadId,
    senderHostId: peerA,
    content: "Reply",
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: timestamp,
  });
  return room;
}

/**
 * Answers official requests until stopped, skipping the handshake. The fixture and the repair
 * run concurrently, so every `thread/read` must be answered for the repair to finish.
 */
function serveOfficial(
  fixture: ReturnType<typeof createFixture>,
  reply: (request: JsonObject) => JsonObject,
): { stop: () => void; reads: () => number } {
  let stopped = false;
  let reads = 0;
  const run = async (): Promise<void> => {
    while (!stopped) {
      let request: JsonObject;
      try {
        request = (await readJsonLine(fixture.official.stdin)) as JsonObject;
      } catch {
        return;
      }
      if (request.method === "initialize" || request.method === "initialized") {
        if (request.id !== undefined) {
          writeRequest(fixture.official.stdout, { id: requiredMessageId(request), result: {} });
        }
        continue;
      }
      if (request.method !== "thread/read") continue;
      reads += 1;
      writeRequest(fixture.official.stdout, {
        id: requiredMessageId(request),
        ...reply(request),
      } as JsonObject);
    }
  };
  void run();
  return { stop: () => (stopped = true), reads: () => reads };
}

/** Waits until the room carries a repair verdict, i.e. the startup pass reached it. */
async function settleRepair(roomId: string, sawRead: () => boolean): Promise<void> {
  await vi.waitFor(
    async () => {
      expect(sawRead()).toBe(true);
      const saved = await store.getGroupRoom(roomId);
      const decided =
        saved?.seatHostBackfillVersion !== undefined || saved?.members[0]?.hostId !== undefined;
      expect(decided).toBe(true);
    },
    { timeout: 5000 },
  );
}

/**
 * A transient failure leaves no trace on the room, so wait for the probe and give the pass a
 * moment to finish rather than looking for a stored verdict.
 */
async function settleUnavailable(sawRead: () => boolean): Promise<void> {
  await vi.waitFor(() => expect(sawRead()).toBe(true), { timeout: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 100));
}

it("keeps the seat unset when the runtime reports a transient failure", async () => {
  const room = await strippedRoom();
  const fixture = createFixture({
    mappingStore: store,
    mappingStoreDirectory: directory,
    closeMappingStoreOnExit: false,
    // A readable remote Thread, so the repair reaches the local lookup that decides nothing here.
    remoteGroupMemberBridge: {
      call: async (input) =>
        input.operation === "getThread" ? { thread: { threadId, harnessId: "antigravity" } } : {},
    },
  });
  let serving: ReturnType<typeof serveOfficial> | undefined;
  try {
    // The startup repair runs on its own; answering its reads is what drives it.
    serving = serveOfficial(fixture, () => ({
      error: { code: -32603, message: "runtime is restarting" },
    }));
    await fixture.ready;
    await settleUnavailable(() => serving!.reads() > 0);
    const saved = (await store.getGroupRoom(room.roomId))!;
    expect(serving.reads()).toBeGreaterThan(0);
    expect(saved.members[0]!.hostId).toBeUndefined();
    // Unknown, not "done": the room stays eligible for a later pass.
    expect(saved.seatHostBackfillVersion).toBeUndefined();
  } finally {
    serving?.stop();
    await stopFixture(fixture);
  }
});

it("restores the seat when this Host explicitly does not hold the Thread", async () => {
  const room = await strippedRoom();
  const fixture = createFixture({
    mappingStore: store,
    mappingStoreDirectory: directory,
    closeMappingStoreOnExit: false,
    remoteGroupMemberBridge: {
      call: async (input) =>
        input.operation === "getThread" ? { thread: { threadId, harnessId: "antigravity" } } : {},
    },
  });
  let serving: ReturnType<typeof serveOfficial> | undefined;
  try {
    serving = serveOfficial(fixture, () => ({
      error: { code: -32600, message: `no rollout found for thread id ${threadId}` },
    }));
    await fixture.ready;
    await settleRepair(room.roomId, () => serving!.reads() > 0);
    const saved = (await store.getGroupRoom(room.roomId))!;
    expect(serving.reads()).toBeGreaterThan(0);
    // Absence is a conclusion: this Host proved it does not hold the Thread, so the seat is
    // safe to restore to the Peer its own messages named.
    expect(saved.members[0]!.hostId).toBe(peerA);
    expect(saved.seatHostBackfillVersion).toBe(1);
  } finally {
    serving?.stop();
    await stopFixture(fixture);
  }
});

it("keeps the seat unset when this Host still holds the Thread", async () => {
  const room = await strippedRoom();
  const fixture = createFixture({
    mappingStore: store,
    mappingStoreDirectory: directory,
    closeMappingStoreOnExit: false,
    remoteGroupMemberBridge: {
      call: async (input) =>
        input.operation === "getThread" ? { thread: { threadId, harnessId: "antigravity" } } : {},
    },
  });
  let serving: ReturnType<typeof serveOfficial> | undefined;
  try {
    // A Thread that exists on this Host makes the owner ambiguous, so the seat must stay unset:
    // the repair only moves a seat to a Peer when this Host proves it does not hold the Thread.
    serving = serveOfficial(fixture, () => ({ result: { thread: { id: threadId } } }));
    await fixture.ready;
    await settleRepair(room.roomId, () => serving!.reads() > 0);
    const saved = (await store.getGroupRoom(room.roomId))!;
    expect(serving.reads()).toBeGreaterThan(0);
    expect(saved.members[0]!.hostId).toBeUndefined();
    expect(saved.seatHostBackfillVersion).toBe(1);
  } finally {
    serving?.stop();
    await stopFixture(fixture);
  }
});
