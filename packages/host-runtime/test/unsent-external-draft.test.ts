import { describe, expect, it } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { harnessIdSchema } from "@codexhost/shared-contracts";
import { CLAUDE_CODE_NATIVE_TRANSPORT_MODEL_ID } from "@codexhost/protocol-core";
import {
  closeFixture,
  createFixture,
  startExternalThread,
  stopFixture,
  writeRequest,
  requestId,
  method,
  readJsonLine,
} from "./app-server-host-fixture.js";

function delayedIdentityAdapter() {
  const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
  const open = adapter.open.bind(adapter);
  adapter.open = async (input) => {
    const result = await open(input);
    if (result.ok && input.kind === "create") delete result.value.initialState.nativeRef;
    return result;
  };
  return adapter;
}

describe("unsent external drafts", () => {
  it("keeps a delayed-identity draft out of the catalog and reads its empty history", async () => {
    const adapter = delayedIdentityAdapter();
    const fixture = createFixture({ externalAdapters: new Map([["claude-code", adapter]]) });
    try {
      const threadId = await startExternalThread(
        fixture,
        CLAUDE_CODE_NATIVE_TRANSPORT_MODEL_ID,
        1,
        {
          historyMode: "paginated",
          codexhostPrewarm: true,
        },
      );
      writeRequest(fixture.desktopInput, {
        id: 2,
        method: "thread/turns/list",
        params: { threadId, limit: 1 },
      });
      const history = await fixture.collector.waitFor((m) => requestId(m, 2));
      expect(history).not.toHaveProperty("error");
      expect(history).toMatchObject({ result: { data: [], nextCursor: null } });
      expect(fixture.collector.messages.filter((m) => method(m, "thread/started"))).toEqual([]);
      writeRequest(fixture.desktopInput, { id: 3, method: "thread/list", params: {} });
      const list = await readJsonLine(fixture.official.stdin);
      fixture.official.stdout.write(
        `${JSON.stringify({ id: list.id, result: { data: [], nextCursor: null } })}\n`,
      );
      expect(await fixture.collector.waitFor((m) => requestId(m, 3))).toMatchObject({
        result: { data: [] },
      });
      writeRequest(fixture.desktopInput, { id: 4, method: "thread/delete", params: { threadId } });
      expect(await fixture.collector.waitFor((m) => requestId(m, 4))).not.toHaveProperty("error");
      expect(
        await fixture.mappingStore.getThread(
          threadId as Parameters<typeof fixture.mappingStore.getThread>[0],
        ),
      ).toBeNull();
    } finally {
      await stopFixture(fixture);
    }
  });

  it("reads retained deferred external group member threads after restart without resurrecting deleted ones", async () => {
    const adapter = delayedIdentityAdapter();
    const fixture = createFixture({ externalAdapters: new Map([["claude-code", adapter]]) });
    try {
      const threadId = await startExternalThread(
        fixture,
        CLAUDE_CODE_NATIVE_TRANSPORT_MODEL_ID,
        1,
        {
          historyMode: "paginated",
          codexhostPrewarm: true,
        },
      );
      await fixture.mappingStore.saveGroupRoom({
        roomId: "11111111-1111-4111-8111-111111111111",
        title: "Deferred group",
        defaultCwd: "/synthetic",
        unmentionedPolicy: "none",
        allowAgentMentions: true,
        maxAgentHops: 10,
        lastSeq: 0,
        rosterVersion: 1,
        memoryVersion: 0,
        humanEpoch: 0,
        relayPaused: false,
        pinned: false,
        createdAt: "2026-12-11T00:00:00.000Z",
        updatedAt: "2026-12-11T00:00:00.000Z",
        members: [
          {
            memberId: "22222222-2222-4222-8222-222222222222",
            threadId,
            formerThreadIds: [],
            handle: "claude",
            displayName: "Claude",
            harnessId: harnessIdSchema.parse("claude-code"),
            status: "active",
            showInSidebar: false,
            joinedAtSeq: 0,
            lastDeliveredSeq: 0,
            lastRosterVersion: 0,
            lastMemoryVersion: 0,
            createdAt: "2026-12-11T00:00:00.000Z",
          },
        ],
      });

      // Restart host against the same store: retained deferred creating record must still be readable.
      const storeDirectory = fixture.mappingStoreDirectory;
      await closeFixture(fixture);
      const restarted = createFixture({
        mappingStoreDirectory: storeDirectory,
        externalAdapters: new Map([["claude-code", delayedIdentityAdapter()]]),
      });
      try {
        writeRequest(restarted.desktopInput, {
          id: 2,
          method: "thread/turns/list",
          params: { threadId, limit: 1 },
        });
        const history = await restarted.collector.waitFor((m) => requestId(m, 2));
        expect(history).not.toHaveProperty("error");
        expect(history).toMatchObject({ result: { data: [], nextCursor: null } });

        // Explicitly deleting the thread must not be resurrected by a subsequent read.
        writeRequest(restarted.desktopInput, {
          id: 3,
          method: "thread/delete",
          params: { threadId },
        });
        expect(await restarted.collector.waitFor((m) => requestId(m, 3))).not.toHaveProperty(
          "error",
        );
        expect(
          await restarted.mappingStore.getThread(
            threadId as Parameters<typeof restarted.mappingStore.getThread>[0],
          ),
        ).toBeNull();

        writeRequest(restarted.desktopInput, {
          id: 4,
          method: "thread/turns/list",
          params: { threadId, limit: 1 },
        });
        const forwarded = await readJsonLine(restarted.official.stdin);
        expect(forwarded.method).toBe("thread/turns/list");
        restarted.official.stdout.write(
          `${JSON.stringify({ id: forwarded.id, error: { code: -32602, message: "not found" } })}\n`,
        );
        await restarted.collector.waitFor((m) => requestId(m, 4));
        expect(
          await restarted.mappingStore.getThread(
            threadId as Parameters<typeof restarted.mappingStore.getThread>[0],
          ),
        ).toBeNull();
      } finally {
        await stopFixture(restarted);
      }
    } finally {
      await stopFixture(fixture);
    }
  });
});
