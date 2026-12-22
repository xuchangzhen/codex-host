import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ModelPriceLookup, priceNames } from "./model-price-lookup.js";
import { bundledModelPrices } from "./model-prices.generated.js";
import { suggestModelPrices } from "./model-price-suggestions.js";
import type { ModelPrice } from "@codexhost/session-runtime/usage-metering";
export { cacheWrite1hPrice, type ModelPrice } from "@codexhost/session-runtime/usage-metering";
export { ModelPriceLookup, priceNames };

/**
 * USD per million Tokens: [input, output, cacheRead, cacheWrite, canonical]. Cache prices are
 * null when unknown. canonical is `true` when the entry is its model's official listing, or the
 * official `provider/model` ID when it is a resale listing.
 */
export type ModelPriceEntry =
  | readonly [number, number]
  | readonly [number, number, number | null]
  | readonly [number, number, number | null, number | null]
  | readonly [number, number, number | null, number | null, string | true];

export interface ModelPriceTableData {
  fetchedAtMs: number;
  providers: Record<string, Record<string, ModelPriceEntry>>;
}

export const MODELS_DEV_URL = "https://models.dev/api.json";
const HOUR_MS = 60 * 60 * 1000;
/** How old the table may get before it is fetched again. */
const REFRESH_AFTER_MS = 24 * HOUR_MS;
/** How often a running Host looks at that age. */
const CHECK_EVERY_MS = HOUR_MS;
/**
 * A model without a price may be newly listed: once the table, and the last attempt, are this
 * old, it is fetched again early.
 */
const MISSING_AFTER_MS = 6 * HOUR_MS;
const FETCH_TIMEOUT_MS = 30_000;
/** A refreshed table smaller than this is treated as a broken response, not a price change. */
const MINIMUM_PRICED_MODELS = 1_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function price(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Converts the models.dev catalog into the compact table; throws when it is unusable. */
export function compactModelsDev(api: unknown): ModelPriceTableData["providers"] {
  if (!isRecord(api)) throw new Error("models.dev catalog must be an object");
  const providers: ModelPriceTableData["providers"] = {};
  let count = 0;
  for (const [providerId, provider] of Object.entries(api)) {
    if (!isRecord(provider) || !isRecord(provider.models)) continue;
    for (const [modelId, model] of Object.entries(provider.models)) {
      if (!isRecord(model) || !isRecord(model.cost)) continue;
      const input = price(model.cost.input);
      const output = price(model.cost.output);
      if (input === null || output === null) continue;
      const cacheRead = price(model.cost.cache_read);
      const cacheWrite = price(model.cost.cache_write);
      const canonicalId =
        typeof model.canonical_model_id === "string" && model.canonical_model_id.length > 0
          ? model.canonical_model_id
          : null;
      const canonical =
        canonicalId === null
          ? null
          : canonicalId === `${providerId}/${modelId}`
            ? true
            : canonicalId;
      const entry: ModelPriceEntry =
        canonical !== null
          ? [input, output, cacheRead, cacheWrite, canonical]
          : cacheWrite !== null
            ? [input, output, cacheRead, cacheWrite]
            : cacheRead !== null
              ? [input, output, cacheRead]
              : [input, output];
      (providers[providerId] ??= {})[modelId] = entry;
      count += 1;
    }
  }
  if (count < MINIMUM_PRICED_MODELS) {
    throw new Error(`models.dev catalog has only ${count} priced models`);
  }
  return providers;
}

function isEntry(value: unknown): value is ModelPriceEntry {
  if (!Array.isArray(value) || value.length < 2 || value.length > 5) return false;
  if (price(value[0]) === null || price(value[1]) === null) return false;
  for (const index of [2, 3]) {
    if (value.length > index && value[index] !== null && price(value[index]) === null) return false;
  }
  return value.length < 5 || value[4] === true || typeof value[4] === "string";
}

/** Validates a cached table; returns null for anything unusable. */
export function parseModelPriceTable(value: unknown): ModelPriceTableData | null {
  if (!isRecord(value) || !isRecord(value.providers)) return null;
  if (typeof value.fetchedAtMs !== "number" || !Number.isSafeInteger(value.fetchedAtMs)) {
    return null;
  }
  for (const models of Object.values(value.providers)) {
    if (!isRecord(models) || !Object.values(models).every(isEntry)) return null;
  }
  return value as unknown as ModelPriceTableData;
}

/**
 * The JSON document in the text of `pricing.json`. The file is written by hand, and some Windows
 * tools start a UTF-8 file with a byte order mark, which `JSON.parse` rejects.
 */
export function parseModelPriceOverridesText(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/u, ""));
}

/**
 * User overrides: `{ "models": { "<model>" | "<provider>/<model>": { input, output,
 * cacheRead?, cacheWrite? } } }`, USD per million Tokens. Throws when any entry is invalid.
 */
export function parseModelPriceOverrides(value: unknown): Map<string, ModelPrice> {
  if (!isRecord(value) || !isRecord(value.models)) {
    throw new Error("Price overrides must contain a 'models' object");
  }
  const overrides = new Map<string, ModelPrice>();
  for (const [key, entry] of Object.entries(value.models)) {
    if (key.length === 0 || !isRecord(entry)) {
      throw new Error(`Price override '${key}' is invalid`);
    }
    for (const field of Object.keys(entry)) {
      if (!["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"].includes(field)) {
        throw new Error(`Price override '${key}' contains unknown field '${field}'`);
      }
    }
    const input = price(entry.input);
    const output = price(entry.output);
    if (input === null || output === null) {
      throw new Error(`Price override '${key}' needs non-negative 'input' and 'output'`);
    }
    const resolved: ModelPrice = { input, output };
    for (const field of ["cacheRead", "cacheWrite", "cacheWrite1h"] as const) {
      if (entry[field] === undefined) continue;
      const candidate = price(entry[field]);
      if (candidate === null) throw new Error(`Price override '${key}' has invalid '${field}'`);
      resolved[field] = candidate;
    }
    overrides.set(key, resolved);
  }
  return overrides;
}

export interface ModelPriceCatalogOptions {
  /** Holds the refreshed table cache and the user's `pricing.json`. */
  directory: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  diagnose?: (message: string) => void;
}

export function defaultModelPriceDirectory(environment: NodeJS.ProcessEnv): string {
  const dataDirectory = environment.CODEXHOST_DATA_DIR;
  return dataDirectory ? path.resolve(dataDirectory) : path.join(os.homedir(), ".codexhost");
}

/**
 * Bundled models.dev snapshot with user overrides from `pricing.json`. A running Host checks the
 * table's age at start and every hour, fetching it again once it is a day old, and sooner (six
 * hours) when a request's model has no price. One fetch runs at a time; failures
 * keep the previous table. Overrides live in their own file and are never replaced by a fetch.
 */
export class ModelPriceCatalog {
  readonly #options: ModelPriceCatalogOptions | null;
  readonly #cachePath: string | null;
  readonly #overridesPath: string | null;
  #table: ModelPriceTableData = bundledModelPrices;
  #overrides: ReadonlyMap<string, ModelPrice> = new Map();
  #overridesVersion: string | null = null;
  #lookup: ModelPriceLookup | null = null;
  #defaultLookup: ModelPriceLookup | null = null;
  #started: Promise<void> | null = null;
  #fetching: Promise<void> | null = null;
  #reloadingOverrides: Promise<void> | null = null;
  #lastAttemptMs = 0;
  #timer: NodeJS.Timeout | undefined;

  /** Without options the catalog uses only the bundled snapshot: no disk or network access. */
  constructor(options?: ModelPriceCatalogOptions) {
    this.#options = options ?? null;
    this.#cachePath = options ? path.join(options.directory, "pricing", "models-dev.json") : null;
    this.#overridesPath = options ? path.join(options.directory, "pricing.json") : null;
  }

  /** The user's `pricing.json`; null when the catalog has no data directory. */
  get overridesPath(): string | null {
    return this.#overridesPath;
  }

  /** The price without user overrides, so an override can start from it. */
  defaultPrice(model: string): ModelPrice | null {
    this.#defaultLookup ??= new ModelPriceLookup(this.#table);
    return this.#defaultLookup.find(model);
  }

  /** Search only the already loaded local table; never infer an automatic price alias. */
  similarPrices(model: string): ReturnType<typeof suggestModelPrices> {
    return suggestModelPrices(model, this.#table);
  }

  /** Loads the cached table and schedules a background refresh when it is stale. */
  start(): Promise<void> {
    this.#started ??= this.#start();
    return this.#started;
  }

  async #start(): Promise<void> {
    const options = this.#options;
    const cachePath = this.#cachePath;
    if (!options || !cachePath) return;
    try {
      const cached = parseModelPriceTable(JSON.parse(await readFile(cachePath, "utf8")));
      if (cached && cached.fetchedAtMs > this.#table.fetchedAtMs) this.#setTable(cached);
    } catch {
      // Missing or corrupt cache: the bundled snapshot stays in use.
    }
    this.#checkAge();
    this.#timer = setInterval(() => this.#checkAge(), CHECK_EVERY_MS);
    this.#timer.unref();
  }

  /** Stops the hourly check. */
  close(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /**
   * A request's model had no price. The table may predate the model's listing, so once the table
   * and the last attempt are both six hours old it is fetched again in the background.
   */
  missing(): void {
    if (!this.#started || !this.#options || !this.#cachePath) return;
    const now = this.#now();
    if (now - this.#table.fetchedAtMs < MISSING_AFTER_MS) return;
    if (now - this.#lastAttemptMs < MISSING_AFTER_MS) return;
    void this.#fetchOnce();
  }

  /** Settles a fetch in progress, for tests. */
  async settled(): Promise<void> {
    await this.#fetching;
  }

  #now(): number {
    return this.#options?.now?.() ?? Date.now();
  }

  #checkAge(): void {
    if (this.#now() - this.#table.fetchedAtMs >= REFRESH_AFTER_MS) void this.#fetchOnce();
  }

  #fetchOnce(): Promise<void> {
    const options = this.#options;
    const cachePath = this.#cachePath;
    if (!options || !cachePath) return Promise.resolve();
    this.#fetching ??= (async () => {
      const now = this.#now();
      this.#lastAttemptMs = now;
      try {
        await this.#refresh(options, cachePath, now);
      } finally {
        this.#fetching = null;
      }
    })();
    return this.#fetching;
  }

  async #refresh(options: ModelPriceCatalogOptions, cachePath: string, now: number): Promise<void> {
    try {
      const response = await (options.fetch ?? globalThis.fetch)(MODELS_DEV_URL, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const table: ModelPriceTableData = {
        fetchedAtMs: now,
        providers: compactModelsDev(await response.json()),
      };
      await mkdir(path.dirname(cachePath), { recursive: true });
      const temporary = `${cachePath}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(table));
      await rename(temporary, cachePath);
      this.#setTable(table);
    } catch (error) {
      options.diagnose?.(
        `Model price refresh failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  #setTable(table: ModelPriceTableData): void {
    this.#table = table;
    this.#lookup = null;
    this.#defaultLookup = null;
  }

  /** Current lookup, reloading `pricing.json` when it changed. */
  async lookup(): Promise<ModelPriceLookup> {
    if (this.#overridesPath) await this.#reloadOverrides(this.#overridesPath);
    this.#lookup ??= new ModelPriceLookup(this.#table, this.#overrides);
    return this.#lookup;
  }

  async #reloadOverrides(overridesPath: string): Promise<void> {
    while (this.#reloadingOverrides) {
      await this.#reloadingOverrides;
    }
    const run = this.#reloadOverridesOnce(overridesPath);
    this.#reloadingOverrides = run;
    const clear = (): void => {
      if (this.#reloadingOverrides === run) {
        this.#reloadingOverrides = null;
      }
    };
    void run.then(clear, clear);
    await run;
  }

  async #reloadOverridesOnce(overridesPath: string): Promise<void> {
    let version: string | null;
    try {
      const info = await stat(overridesPath);
      version = `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
    } catch {
      version = null;
    }
    if (version === this.#overridesVersion) return;
    let nextOverrides: ReadonlyMap<string, ModelPrice>;
    if (version === null) {
      nextOverrides = new Map();
    } else {
      try {
        nextOverrides = parseModelPriceOverrides(
          parseModelPriceOverridesText(await readFile(overridesPath, "utf8")),
        );
      } catch (error) {
        nextOverrides = new Map();
        this.#options?.diagnose?.(
          `Ignoring ${overridesPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    this.#overrides = nextOverrides;
    this.#overridesVersion = version;
    this.#lookup = null;
  }
}
