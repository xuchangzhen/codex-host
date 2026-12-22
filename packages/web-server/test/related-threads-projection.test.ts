import assert from "node:assert/strict";
import { it } from "node:test";

import {
  RELATED_THREADS_FOLLOW_METHOD,
  RELATED_THREADS_READ_METHOD,
} from "@codexhost/shared-contracts";
import { projectReadOnlyTurn } from "../src/related-threads-history.ts";
import { relatedThreadRequestOf } from "../src/related-threads-request.ts";
import { RemoteSessions } from "../src/remote-sessions.ts";
import { EventHub, RpcRegistry, StreamRegistry, type StreamSink } from "../src/transport.ts";

it("projects dynamic and MCP tool identities and their output formats", async () => {
  const turn = await projectReadOnlyTurn({
    id: "turn",
    status: "completed",
    items: [
      {
        id: "dynamic",
        type: "dynamicToolCall",
        tool: "lookup",
        namespace: "docs",
        contentItems: [
          { type: "inputText", text: "Found two results" },
          { type: "inputText", text: "Done" },
        ],
      },
      {
        id: "mcp",
        type: "mcpToolCall",
        tool: "lookup",
        server: "search-server",
        result: { content: [{ type: "text", text: "MCP output" }] },
      },
    ],
  });

  assert.deepEqual(
    turn.items.map((item) => {
      assert.equal(item.type, "toolExecution");
      return [item.namespace, item.toolName, item.outputText];
    }),
    [
      ["docs", "lookup", "Found two results\nDone"],
      ["search-server", "lookup", "MCP output"],
    ],
  );
});

it("validates related request envelopes on both RPC and stream routes", async (t) => {
  const remote = new RemoteSessions(new EventHub("related-scope"), async () =>
    assert.fail("Unexpected remote request"),
  );
  t.after(() => remote.close());
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  let route: Parameters<StreamRegistry["routeSessions"]>[0] | undefined;
  streams.routeSessions = (handler) => {
    route = handler;
  };
  rpc.register(RELATED_THREADS_READ_METHOD, (args) => relatedThreadRequestOf(args).hostId);
  remote.install(rpc, streams);
  const invalid = await rpc.dispatch(RELATED_THREADS_READ_METHOD, { args: { request: null } });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.error.code, "related-thread/invalid-request");
  assert.deepEqual(
    await rpc.dispatch(RELATED_THREADS_READ_METHOD, { args: { request: { hostId: "local" } } }),
    {
      ok: true,
      value: "local",
    },
  );

  assert.deepEqual(
    await rpc.dispatch(RELATED_THREADS_READ_METHOD, { args: { _request: { hostId: "local" } } }),
    {
      ok: true,
      value: "local",
    },
  );
  const badOuter = await rpc.dispatch(RELATED_THREADS_READ_METHOD, { args: "invalid" });
  assert.equal(badOuter.ok, false);
  if (!badOuter.ok) assert.equal(badOuter.error.code, "related-thread/invalid-request");

  const streamRoute = route;
  assert.ok(streamRoute);
  const sink: StreamSink = {
    id: "related-stream",
    closed: false,
    push() {},
    end() {},
    fail() {},
    onClose() {},
  };
  const next = async () => assert.fail("Unexpected routed stream");
  await assert.rejects(
    () =>
      Promise.resolve(streamRoute(RELATED_THREADS_FOLLOW_METHOD, { request: null }, sink, next)),
    {
      code: "related-thread/invalid-request",
    },
  );
  assert.equal(
    await streamRoute(RELATED_THREADS_FOLLOW_METHOD, { request: { hostId: "local" } }, sink, next),
    false,
  );
});

it("records original imageLocations, deduplicates repeated message images, and isolates per-message budgets", async () => {
  const bigDataUrl = `data:image/png;base64,${"A".repeat(1_200_000)}`;
  const turn = await projectReadOnlyTurn({
    id: "turn-img",
    status: "completed",
    items: [
      {
        id: "user-1",
        type: "userMessage",
        content: [
          { type: "image", url: bigDataUrl, name: "dup.png" },
          { type: "image", url: bigDataUrl, name: "dup.png" },
        ],
      },
      {
        id: "user-2",
        type: "userMessage",
        content: [{ type: "image", url: bigDataUrl, name: "dup.png" }],
      },
      {
        id: "view-1",
        type: "imageView",
        path: "/tmp/view.png",
      },
    ],
  });

  const projected = turn.projected;
  assert.ok(projected);
  assert.ok(projected.images);
  assert.ok(projected.imageLocations);
  const entries = Object.entries(projected.images);
  // user-1 deduplicated to 1 attachment, user-2 has 1 attachment (over budget -> unavailable), view-1 has 1.
  assert.equal(entries.length, 3);
  const [user1Id, user1Img] = entries[0]!;
  const [user2Id, user2Img] = entries[1]!;
  const [view1Id] = entries[2]!;
  assert.equal(user1Img.available, true);
  assert.equal(user1Img.url, undefined);
  assert.equal(user2Img.available, false);
  assert.deepEqual(projected.imageLocations[user1Id], { itemId: "user-1", index: 0 });
  assert.deepEqual(projected.imageLocations[user2Id], { itemId: "user-2", index: 0 });
  assert.deepEqual(projected.imageLocations[view1Id], { itemId: "view-1" });
  const first = turn.items[0];
  assert.equal(first?.type === "userMessage" ? first.images?.[0]?.url : undefined, bigDataUrl);
  assert.equal(JSON.stringify(turn).split(bigDataUrl).length, 2);
  const messages = projected.events.filter(
    (
      event,
    ): event is {
      type: "user/message";
      data: { content: Array<{ type: string; attachment?: unknown }> };
    } => !!event && typeof event === "object" && "type" in event && event.type === "user/message",
  );
  const images = messages.map((event) =>
    event.data.content.filter((part) => part.type === "image"),
  );
  assert.deepEqual(
    images.map((parts) => parts.length),
    [1, 1],
  );
  assert.match(JSON.stringify(images[0]?.[0]?.attachment), /"width":0,"height":0/u);
});

it("includes live in-flight narration from activeAttempt in projected related-thread turns", async () => {
  const turn = await projectReadOnlyTurn({
    id: "turn-in-progress",
    status: "inProgress",
    items: [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "inspect" }] },
      { id: "r1-summary", type: "reasoning", summary: ["Checking files"], content: [] },
      {
        id: "r1",
        type: "commandExecution",
        command: "thinking",
        status: "inProgress",
        aggregatedOutput: "Checking files",
      },
      { id: "m1", type: "agentMessage", text: "Streaming reply in progress" },
    ],
  });
  assert.ok(turn.projected);
  const assistantEvents = turn.projected.events.filter(
    (
      ev,
    ): ev is {
      type: string;
      data: { message: { content: Array<{ type: string; text?: string }> } };
    } =>
      typeof ev === "object" &&
      ev !== null &&
      (ev as { type?: unknown }).type === "assistant/message",
  );
  assert.equal(assistantEvents.length, 1);
  assert.deepEqual(assistantEvents[0]?.data.message.content, [
    { type: "reasoning", text: "Checking files" },
    { type: "text", text: "Streaming reply in progress" },
  ]);
  // Reasoning transcript twin is filtered out of fallback items too.
  assert.equal(
    turn.items.some((item) => item.type === "commandExecution"),
    false,
  );
});
