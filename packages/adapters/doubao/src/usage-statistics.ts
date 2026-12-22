import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  HarnessUsageEntry,
  HarnessUsageSource,
  HarnessUsageStatisticsCapability,
} from "@codexhost/harness-adapter";
import {
  jsonlRecords,
  jsonlUsageSources,
  parseHarnessUsageEntry,
} from "@codexhost/harness-adapter/usage-statistics";

function codexhostDataDir(environment: NodeJS.ProcessEnv): string {
  const configured = environment.CODEXHOST_DATA_DIR?.trim();
  if (configured) return path.resolve(configured);
  const home =
    (process.platform === "win32" ? environment.USERPROFILE : environment.HOME) || os.homedir();
  return path.join(home, ".codexhost");
}

/** Directory where CodexHost stores Doubao's locally estimated per-turn usage logs. */
export function doubaoUsageDirectory(environment: NodeJS.ProcessEnv, explicitDir?: string): string {
  if (explicitDir) return path.resolve(explicitDir);
  return path.join(codexhostDataDir(environment), "usage-statistics", "doubao-estimated");
}

function sessionUsageFile(directory: string, sessionId: string): string {
  const safe = encodeURIComponent(sessionId).replace(/[^A-Za-z0-9._%-]/gu, "_");
  return path.join(directory, `${safe || "session"}.jsonl`);
}

function modelLabelsFile(directory: string): string {
  return path.join(directory, "model-labels.json");
}

/**
 * Append-only per-session JSONL store for Doubao's locally estimated usage. Because Doubao CLI
 * does not store local transcripts or emit native token counts, CodexHost persists estimated turn
 * usage here so Doubao sessions contribute to machine-wide token totals and cost estimates.
 */
export class DoubaoUsageLedger {
  readonly #directory: string;
  #queue: Promise<void> = Promise.resolve();

  constructor(directory: string) {
    this.#directory = directory;
  }

  get directory(): string {
    return this.#directory;
  }

  recordEntries(sessionId: string, entries: readonly HarnessUsageEntry[]): Promise<void> {
    if (!sessionId || entries.length === 0) return Promise.resolve();
    const task = this.#queue
      .then(() => this.#appendUnique(sessionId, entries))
      .catch(() => undefined);
    this.#queue = task;
    return task;
  }

  recordModelLabels(labels: Readonly<Record<string, string>>): Promise<void> {
    const entries = Object.entries(labels).filter(
      ([id, label]) => id.trim().length > 0 && label.trim().length > 0,
    );
    if (entries.length === 0) return Promise.resolve();
    const task = this.#queue
      .then(() => this.#mergeLabels(Object.fromEntries(entries)))
      .catch(() => undefined);
    this.#queue = task;
    return task;
  }

  flush(): Promise<void> {
    return this.#queue;
  }

  async #appendUnique(sessionId: string, entries: readonly HarnessUsageEntry[]): Promise<void> {
    const file = sessionUsageFile(this.#directory, sessionId);
    const existingIds = new Set<string>();
    try {
      const content = await readFile(file, "utf8");
      for (const line of content.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { id?: unknown };
          if (typeof parsed.id === "string" && parsed.id.length > 0) existingIds.add(parsed.id);
        } catch {
          // Ignore malformed lines when collecting existing IDs.
        }
      }
    } catch {
      // Missing file: will be created on append.
    }
    const lines: string[] = [];
    for (const candidate of entries) {
      const parsed = parseHarnessUsageEntry({ ...candidate });
      if (!parsed || existingIds.has(parsed.id)) continue;
      existingIds.add(parsed.id);
      lines.push(JSON.stringify(parsed));
    }
    if (lines.length === 0) return;
    await mkdir(this.#directory, { recursive: true });
    await appendFile(file, `${lines.join("\n")}\n`, "utf8");
  }

  async #mergeLabels(updates: Readonly<Record<string, string>>): Promise<void> {
    const file = modelLabelsFile(this.#directory);
    let current: Record<string, string> = {};
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === "string" && value.length > 0) current[key] = value;
        }
      }
    } catch {
      current = {};
    }
    let changed = false;
    for (const [key, value] of Object.entries(updates)) {
      if (current[key] !== value) {
        current[key] = value;
        changed = true;
      }
    }
    if (!changed) return;
    await mkdir(this.#directory, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(current, null, 2)}\n`, "utf8");
    await rename(tmp, file);
  }
}

export async function readDoubaoUsageFile(
  file: string,
  signal: AbortSignal,
): Promise<HarnessUsageEntry[]> {
  const entries = new Map<string, HarnessUsageEntry>();
  for await (const record of jsonlRecords(file, '"inputTokens"', signal)) {
    const entry = parseHarnessUsageEntry(record);
    if (entry && !entries.has(entry.id)) {
      entries.set(entry.id, entry);
    }
  }
  return [...entries.values()];
}

export function createDoubaoUsageStatistics(
  environment: NodeJS.ProcessEnv,
  explicitDir?: string,
): HarnessUsageStatisticsCapability {
  const directory = doubaoUsageDirectory(environment, explicitDir);
  return Object.freeze({
    async readModelLabels(signal: AbortSignal): Promise<Readonly<Record<string, string>>> {
      signal.throwIfAborted();
      try {
        const raw = JSON.parse(await readFile(modelLabelsFile(directory), "utf8")) as unknown;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
        const labels: Record<string, string> = {};
        for (const [key, value] of Object.entries(raw)) {
          if (typeof value === "string" && key.length > 0 && value.length > 0) {
            labels[key] = value;
          }
        }
        return labels;
      } catch {
        return {};
      }
    },
    async listSources(signal: AbortSignal): Promise<HarnessUsageSource[]> {
      return jsonlUsageSources(directory, 1, signal);
    },
    readSource(id: string, signal: AbortSignal): Promise<readonly HarnessUsageEntry[]> {
      return readDoubaoUsageFile(id, signal);
    },
  });
}
