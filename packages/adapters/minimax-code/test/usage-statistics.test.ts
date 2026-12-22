import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createMiniMaxUsageStatistics, readMiniMaxUsage } from "../src/usage-statistics.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createMiniMaxDatabase(): Promise<{ root: string; dbPath: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "minimax-usage-"));
  tempDirs.push(root);
  const sqliteDir = path.join(root, "v2", "sqlite");
  await mkdir(sqliteDir, { recursive: true });
  const dbPath = path.join(sqliteDir, "runtime-state.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE local_runtime_sessions (
        session_id TEXT PRIMARY KEY,
        workspace_dir TEXT,
        title TEXT
      );
      CREATE TABLE local_runtime_token_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        model TEXT,
        ts INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        reasoning_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        cost_usd REAL,
        raw TEXT
      );
    `);
    db.prepare(
      "INSERT INTO local_runtime_sessions (session_id, workspace_dir, title) VALUES (?, ?, ?)",
    ).run("mvs_1", "/work/project", "Build Pricing");
    db.prepare(
      `INSERT INTO local_runtime_token_usage (
        session_id, model, ts, input_tokens, output_tokens, reasoning_tokens,
        cache_read_tokens, cache_write_tokens, cost_usd, raw
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "mvs_1",
      "minimax/MiniMax-M3.1-Flash",
      1_797_168_840_831,
      21_723,
      98,
      0,
      512,
      0,
      0,
      JSON.stringify({
        input: 21_723,
        output: 98,
        cacheRead: 512,
        cacheWrite: 0,
        totalTokens: 22_333,
      }),
    );
    db.prepare(
      `INSERT INTO local_runtime_token_usage (
        session_id, model, ts, input_tokens, output_tokens, reasoning_tokens,
        cache_read_tokens, cache_write_tokens, cost_usd, raw
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "mvs_1",
      "minimax/DeepSeek-Flash",
      1_797_168_850_000,
      1_000,
      200,
      50,
      100,
      20,
      0,
      JSON.stringify({
        input: 1_000,
        output: 200,
        cacheRead: 100,
        cacheWrite: 20,
        totalTokens: 1_370,
      }),
    );
  } finally {
    db.close();
  }
  return { root, dbPath };
}

describe("MiniMax Code usage statistics", () => {
  it("reads per-request token usage with session attribution without creating WAL sidecars", async () => {
    const { root, dbPath } = await createMiniMaxDatabase();
    const sqliteDir = path.dirname(dbPath);
    const beforeFiles = (await readdir(sqliteDir)).sort();

    const capability = createMiniMaxUsageStatistics({ MINIMAX_DATA_DIR: root });
    const signal = new AbortController().signal;
    const sources = await capability.listSources(signal);
    expect(sources).toHaveLength(1);
    expect(sources[0]?.id).toBe(dbPath);

    const entries = await capability.readSource(sources[0]!.id, signal);
    expect(entries).toEqual([
      {
        id: "mcode:1:mvs_1:1797168840831",
        occurredAtMs: 1_797_168_840_831,
        model: "minimax/MiniMax-M3.1-Flash",
        inputTokens: 22_235,
        cachedInputTokens: 512,
        cacheWriteInputTokens: 0,
        outputTokens: 98,
        sessionId: "mvs_1",
        cwd: "/work/project",
        sessionTitle: "Build Pricing",
      },
      {
        id: "mcode:2:mvs_1:1797168850000",
        occurredAtMs: 1_797_168_850_000,
        model: "minimax/DeepSeek-Flash",
        inputTokens: 1_120,
        cachedInputTokens: 100,
        cacheWriteInputTokens: 20,
        outputTokens: 250,
        reasoningOutputTokens: 50,
        sessionId: "mvs_1",
        cwd: "/work/project",
        sessionTitle: "Build Pricing",
      },
    ]);
    // Cold read must leave no -wal/-shm sidecars behind.
    expect((await readdir(sqliteDir)).sort()).toEqual(beforeFiles);
  });

  it("returns empty entries when local_runtime_token_usage table is absent", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "minimax-usage-empty-"));
    tempDirs.push(root);
    const dbPath = path.join(root, "runtime-state.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE other (id INTEGER PRIMARY KEY);");
    } finally {
      db.close();
    }
    expect(await readMiniMaxUsage(dbPath)).toEqual([]);
  });

  it("returns no sources when the database does not exist", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "minimax-usage-missing-"));
    tempDirs.push(root);
    const capability = createMiniMaxUsageStatistics({ MINIMAX_DATA_DIR: root });
    expect(await capability.listSources(new AbortController().signal)).toEqual([]);
  });
});
