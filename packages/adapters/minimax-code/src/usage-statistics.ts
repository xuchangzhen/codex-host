import { lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type {
  HarnessUsageEntry,
  HarnessUsageSource,
  HarnessUsageStatisticsCapability,
  HostUsageRequest,
} from "@codexhost/harness-adapter";
import {
  nativeTimeMs,
  usageEntryFromRequest,
  usageSessionTitle,
  withUsageSession,
} from "@codexhost/harness-adapter/usage-statistics";

import { dataRoot } from "./installation.js";

/** MiniMax Code's v2 SQLite runtime database holding `local_runtime_token_usage`. */
export function miniMaxUsageDatabasePath(environment: NodeJS.ProcessEnv): string {
  const home = environment.HOME || environment.USERPROFILE || os.homedir();
  return path.join(dataRoot(environment, home), "v2", "sqlite", "runtime-state.sqlite");
}

async function fingerprint(file: string): Promise<string | null> {
  const info = await lstat(file).catch(() => null);
  if (!info?.isFile()) return null;
  const wal = await lstat(`${file}-wal`).catch(() => null);
  return `${info.ino}:${info.size}:${info.mtimeMs}:${wal ? `${wal.size}:${wal.mtimeMs}` : "-"}`;
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function rawTotalTokens(raw: unknown): number | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return tokenCount(parsed.totalTokens) ? parsed.totalTokens : null;
  } catch {
    return null;
  }
}

/**
 * Converts one `local_runtime_token_usage` row into a Host statistics entry.
 * MiniMax stores `input_tokens` excluding cache reads/writes (`totalTokens = input + output +
 * cacheRead + cacheWrite`), so normalized input recombines all three buckets. Coding-plan `cost_usd`
 * is intentionally ignored so the Host prices every recognized model at its original API price (or
 * the user's custom override).
 */
export function miniMaxUsageEntry(
  row: Record<string, unknown>,
  session?: { cwd?: string; title?: string },
): HarnessUsageEntry | null {
  const id = row.id;
  if (
    (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) &&
    (typeof id !== "string" || id.length === 0)
  ) {
    return null;
  }
  const input = tokenCount(row.input_tokens) ? row.input_tokens : null;
  const output = tokenCount(row.output_tokens) ? row.output_tokens : null;
  const cacheRead = tokenCount(row.cache_read_tokens) ? row.cache_read_tokens : 0;
  const cacheWrite = tokenCount(row.cache_write_tokens) ? row.cache_write_tokens : 0;
  const reasoning = tokenCount(row.reasoning_tokens) ? row.reasoning_tokens : 0;
  if (input === null || output === null) return null;
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && reasoning === 0) {
    return null;
  }
  const occurredAtMs = nativeTimeMs(row.ts);
  if (occurredAtMs === null) return null;

  const sessionId =
    typeof row.session_id === "string" && row.session_id.length > 0 ? row.session_id : undefined;
  const model =
    typeof row.model === "string" && row.model.trim().length > 0 ? row.model.trim() : undefined;

  // Check if `reasoning_tokens` is excluded from `output_tokens` via `raw.totalTokens`.
  const totalFromRaw = rawTotalTokens(row.raw);
  const reasoningSeparate =
    reasoning > 0 &&
    totalFromRaw !== null &&
    input + output + reasoning + cacheRead + cacheWrite === totalFromRaw;
  const normalizedOutput = reasoningSeparate ? output + reasoning : output;

  const request: HostUsageRequest = {
    requestId: `mcode:${String(id)}:${sessionId ?? ""}:${occurredAtMs}`,
    ...(model !== undefined ? { model } : {}),
    inputTokens: input + cacheRead + cacheWrite,
    cachedInputTokens: cacheRead,
    cacheWriteInputTokens: cacheWrite,
    outputTokens: normalizedOutput,
    ...(reasoning > 0 && reasoning <= normalizedOutput ? { reasoningOutputTokens: reasoning } : {}),
  };
  const entry = usageEntryFromRequest(request, occurredAtMs);
  if (!entry) return null;
  return withUsageSession(entry, {
    sessionId,
    cwd: session?.cwd,
    title: session?.title,
  });
}

async function hasWalSidecars(file: string): Promise<boolean> {
  for (const suffix of ["-wal", "-shm"]) {
    const info = await lstat(`${file}${suffix}`).catch(() => null);
    if (info?.isFile()) return true;
  }
  return false;
}

/** Reads every recorded LLM request from MiniMax Code's `runtime-state.sqlite`, read-only. */
export async function readMiniMaxUsage(file: string): Promise<HarnessUsageEntry[]> {
  const { DatabaseSync } = await import("node:sqlite");
  const cold = !(await hasWalSidecars(file));
  const target = cold
    ? (() => {
        const uri = pathToFileURL(file);
        uri.searchParams.set("immutable", "1");
        return uri;
      })()
    : file;
  const database = new DatabaseSync(target, { readOnly: true });
  try {
    const tables = new Set(
      database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row.name)),
    );
    if (!tables.has("local_runtime_token_usage")) return [];

    const sessions = new Map<string, { cwd?: string; title?: string }>();
    if (tables.has("local_runtime_sessions")) {
      const columns = new Set(
        database
          .prepare("PRAGMA table_info(local_runtime_sessions)")
          .all()
          .map((row) => String(row.name)),
      );
      if (columns.has("session_id")) {
        const cwdColumn = columns.has("workspace_dir") ? ", workspace_dir" : "";
        const titleColumn = columns.has("title") ? ", title" : "";
        for (const row of database
          .prepare(`SELECT session_id${cwdColumn}${titleColumn} FROM local_runtime_sessions`)
          .iterate()) {
          if (typeof row.session_id !== "string" || row.session_id.length === 0) continue;
          const cwd = typeof row.workspace_dir === "string" ? row.workspace_dir : undefined;
          const title = usageSessionTitle(row.title);
          sessions.set(row.session_id, {
            ...(cwd !== undefined ? { cwd } : {}),
            ...(title !== undefined ? { title } : {}),
          });
        }
      }
    }

    const entries: HarnessUsageEntry[] = [];
    for (const row of database
      .prepare(
        `SELECT id, session_id, model, ts, input_tokens, output_tokens, reasoning_tokens,
                cache_read_tokens, cache_write_tokens, raw
           FROM local_runtime_token_usage`,
      )
      .iterate()) {
      const record = row as Record<string, unknown>;
      const sessionId = typeof record.session_id === "string" ? record.session_id : undefined;
      const entry = miniMaxUsageEntry(record, sessionId ? sessions.get(sessionId) : undefined);
      if (entry) entries.push(entry);
    }
    return entries;
  } finally {
    database.close();
  }
}

export function createMiniMaxUsageStatistics(
  environment: NodeJS.ProcessEnv,
): HarnessUsageStatisticsCapability {
  return Object.freeze({
    async listSources(): Promise<HarnessUsageSource[]> {
      let file: string;
      try {
        file = miniMaxUsageDatabasePath(environment);
      } catch {
        return [];
      }
      const stamp = await fingerprint(file);
      return stamp ? [{ id: file, fingerprint: stamp }] : [];
    },
    readSource: (id: string) => readMiniMaxUsage(id),
  });
}
