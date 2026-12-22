import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { SessionNotification } from "@agentclientprotocol/sdk";
import { AcpProcess } from "@codexhost/adapter-acp";
import {
  createInMemoryAcpStreamPair,
  FakeAcpAgent,
  type FakeAcpAgentScript,
} from "@codexhost/adapter-acp/testing";
import { hostTurnIdSchema, nativeSessionRefSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it } from "vitest";

import { DoubaoAdapter } from "../src/index.js";
import { estimateTextTokens, normalizeDoubaoUsageModel } from "../src/usage-estimate.js";
import { record } from "./helpers.js";

const tempDirs: string[] = [];
const adapters: DoubaoAdapter[] = [];

afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map((adapter) => adapter.close()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const MODEL_CONFIG = [
  {
    id: "model",
    name: "Model",
    category: "model" as const,
    type: "select" as const,
    currentValue: "person-deepseek-v4-1-flash-261017",
    options: [
      { value: "person-deepseek-v4-1-flash-261017", name: "DeepSeek V4.1 Flash" },
      { value: "seed-2-2-preview", name: "豆包 2.2 Turbo" },
      { value: "4", name: "Doubao 2.1 Turbo" },
    ],
  },
];

async function createAdapter(usageDir: string, script: FakeAcpAgentScript) {
  const adapter = new DoubaoAdapter({
    environment: {},
    usageDir,
    spawn: (options) => {
      const pair = createInMemoryAcpStreamPair();
      new FakeAcpAgent(pair.agent, script);
      return AcpProcess.fromStreams(pair.client, options);
    },
  });
  adapters.push(adapter);
  return adapter;
}

describe("Doubao estimated usage statistics", () => {
  it("normalizes opaque Doubao model IDs and estimates CJK and code text tokens", () => {
    expect(normalizeDoubaoUsageModel("4", "Doubao 2.1 Turbo")).toBe("doubao-seed-2.1-turbo");
    expect(normalizeDoubaoUsageModel("seed-2-2-preview", "豆包 2.2 Turbo")).toBe(
      "doubao-seed-2.2-turbo",
    );
    expect(normalizeDoubaoUsageModel("seed-lite-7b", "豆包 2.1 Lite")).toBe("doubao-seed-2.1-lite");
    expect(normalizeDoubaoUsageModel("9", "Auto")).toBe("doubao-auto");
    expect(
      normalizeDoubaoUsageModel("person-deepseek-v4-1-flash-261017", "DeepSeek V4.1 Flash"),
    ).toBe("person-deepseek-v4-1-flash-261017");

    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("请帮我分析一下这个计价模块的逻辑")).toBeGreaterThan(8);
    expect(estimateTextTokens("function computeUsageCostUsd(price, usage) {}")).toBeGreaterThan(8);
  });

  it("persists estimated turn tokens and model labels across live turns and resume without duplication", async () => {
    const usageDir = await mkdtemp(path.join(os.tmpdir(), "doubao-usage-"));
    tempDirs.push(usageDir);
    const sessionId = "doubao-session-1";
    const chunk = (
      sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk",
      text: string,
      messageId: string,
    ): SessionNotification => ({
      sessionId,
      update: { sessionUpdate, content: { type: "text", text }, messageId },
    });

    const adapter = await createAdapter(usageDir, {
      newSession: async () => ({ sessionId, configOptions: MODEL_CONFIG }),
      loadSession: async () => ({
        response: { configOptions: MODEL_CONFIG },
        replay: [
          chunk("user_message_chunk", "检查计价系统的问题", "user-1"),
          chunk("agent_thought_chunk", "先查看模型价格查找逻辑", "msg-1"),
          chunk("agent_message_chunk", "已定位到模型映射缺失。", "msg-1/1"),
        ],
      }),
      prompt: async () => ({
        updates: [
          chunk("agent_thought_chunk", "先查看模型价格查找逻辑", "msg-1"),
          chunk("agent_message_chunk", "已定位到模型映射缺失。", "msg-1/1"),
        ],
        response: { stopReason: "end_turn" },
      }),
    });

    const opened = await adapter.open({ kind: "create", cwd: process.cwd() });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const outputs = record(session);
    const turnId = hostTurnIdSchema.parse("turn-1");
    const started = await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "检查计价系统的问题" }],
    });
    expect(started.ok).toBe(true);
    await outputs.completed(turnId);
    await session.close();

    const signal = new AbortController().signal;
    const sources = await adapter.usageStatistics.listSources(signal);
    expect(sources).toHaveLength(1);
    const entries = await adapter.usageStatistics.readSource(sources[0]!.id, signal);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: `${sessionId}:m:msg-1`,
      model: "person-deepseek-v4-1-flash-261017",
      sessionId,
      cwd: process.cwd(),
      sessionTitle: "检查计价系统的问题",
    });
    expect(entries[0]!.inputTokens).toBeGreaterThan(0);
    expect(entries[0]!.outputTokens).toBeGreaterThan(0);
    expect(entries[0]!.reasoningOutputTokens).toBeGreaterThan(0);
    expect(entries[0]!.cachedInputTokens).toBeUndefined();

    const labels = await adapter.usageStatistics.readModelLabels?.(signal);
    expect(labels).toMatchObject({
      "person-deepseek-v4-1-flash-261017": "DeepSeek V4.1 Flash",
      "doubao-seed-2.2-turbo": "豆包 2.2 Turbo",
      "doubao-seed-2.1-turbo": "Doubao 2.1 Turbo",
    });

    // Resuming the same session replays msg-1 and must not duplicate the recorded turn.
    const resumed = await adapter.open({
      kind: "resume",
      cwd: process.cwd(),
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "doubao",
        nativeSessionId: sessionId,
        formatVersion: 1,
      }),
    });
    if (!resumed.ok) throw new Error(resumed.error.message);
    await resumed.value.close();

    const afterResume = await adapter.usageStatistics.readSource(sources[0]!.id, signal);
    expect(afterResume).toHaveLength(1);
  });
});
