import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const fsReadFileHook = vi.hoisted(() => ({
  intercept: null as
    ((filePath: unknown, actual: () => Promise<unknown>) => Promise<unknown>) | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      if (fsReadFileHook.intercept) {
        return fsReadFileHook.intercept(args[0], () => actual.readFile(...args));
      }
      return actual.readFile(...args);
    },
  };
});

import {
  ModelPriceCatalog,
  ModelPriceLookup,
  compactModelsDev,
  parseModelPriceOverrides,
  priceNames,
  type ModelPriceTableData,
} from "../src/model-prices.js";
import { bundledModelPrices } from "../src/model-prices.generated.js";
import { UsageStatistics } from "../src/usage-statistics.js";

const table: ModelPriceTableData = {
  fetchedAtMs: 0,
  providers: {
    anthropic: { "claude-sonnet-4-5": [3, 15, 0.3, 3.75, true] },
    openrouter: { "claude-sonnet-4-5": [3.3, 16, null, null, "anthropic/claude-sonnet-4-5"] },
    reseller: {
      "lonely-model": [1, 2],
      "lonely-alias": [0, 0, 0, 0, "lab/lab-v2-flash"],
      "orphan-single": [0, 0, 0, 0, "nowhere/missing"],
    },
    zhipuai: { "glm-5.3-flash": [0.15, 0.5, 0.03, 0, true] },
    "scnet-token-plan": { "GLM-5.3-Flash": [0, 0, 0, null, "zhipuai/glm-5.3-flash"] },
    alpha: { shared: [1, 1] },
    beta: { shared: [2, 2] },
    deepseek: { "deepseek-flash": [0.15, 0.6, 0.003, null, "deepseek/deepseek-v4.1-flash"] },
    "302ai": { "deepseek-flash": [0.15, 0.6, 0.003, null, "deepseek/deepseek-v4.1-flash"] },
    vendor: {
      "v-flash": [0.15, 0.6, 0.003, null, "vendor/v-next"],
      "v-old": [1, 2, null, null, "vendor/v-flash"],
    },
    resellerA: {
      "v-flash": [0.1, 0.2, null, null, "vendor/v-flash"],
      "v-old": [1.1, 2.2, null, null, "vendor/v-old"],
    },
    resellerB: { "v-flash": [0.12, 0.3, null, null, "vendor/v-flash-0731"] },
    reseller2: { "orphan-alias": [9, 9, null, null, "nowhere/orphan"] },
    // The vendor lists its newest model only under aliases; resellers use the exact ID.
    lab: {
      "lab-flash": [0.15, 0.6, 0.003, null, "lab/lab-v2-flash"],
      "lab-v1-flash": [0.15, 0.6, 0.003, null, "lab/lab-v2-flash"],
    },
    reseller4: { "lab-v2-flash": [0.04, 0.08, 0.008, null, "lab/lab-v2-flash"] },
    reseller5: { "lab-v2-flash": [0, 0, 0, 0, "lab/lab-v2-flash"] },
    reseller3: { "orphan-alias": [8, 8, null, null, "nowhere/orphan"] },
  },
};

function catalogApi(count: number) {
  const models: Record<string, unknown> = {};
  for (let index = 0; index < count; index += 1) {
    models[`model-${index}`] = { cost: { input: 1, output: 2, cache_read: 0.1 } };
  }
  return { example: { models } };
}

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tempDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-prices-"));
  directories.push(directory);
  return directory;
}

describe("ModelPriceLookup", () => {
  const lookup = new ModelPriceLookup(table);

  it("matches provider and model exactly first", () => {
    expect(lookup.find("claude-sonnet-4-5", "openrouter")).toEqual({ input: 3.3, output: 16 });
  });

  it("resolves a model listed by several providers to its official listing", () => {
    expect(lookup.find("claude-sonnet-4-5")).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });
    expect(lookup.find("claude-sonnet-4-5", "my-alias")).toEqual(lookup.find("claude-sonnet-4-5"));
  });

  it("uses the official provider's listing or non-zero reference price when a canonical model is unlisted", () => {
    expect(lookup.find("deepseek-flash")).toEqual({ input: 0.15, output: 0.6, cacheRead: 0.003 });
    // Non-zero canonical listings fall back to a reference price instead of staying unpriced.
    expect(lookup.find("orphan-alias")).toEqual({ input: 8, output: 8 });
  });

  it("prefers the vendor's own listing when resellers disagree on its version", () => {
    expect(lookup.find("v-flash")).toEqual({ input: 0.15, output: 0.6, cacheRead: 0.003 });
  });

  it("prices an official model the vendor lists only under agreeing aliases", () => {
    expect(lookup.find("lab-v2-flash")).toEqual({ input: 0.15, output: 0.6, cacheRead: 0.003 });
  });

  it("follows canonical links to the final official listing", () => {
    // v-old's resellers name vendor/v-old and vendor/v-flash; both are the vendor's.
    expect(lookup.find("v-old")).toEqual({ input: 1, output: 2 });
  });

  it("matches a differently cased ID only when its priced spellings agree", () => {
    expect(lookup.find("Claude-Sonnet-4-5")).toEqual(lookup.find("claude-sonnet-4-5"));
    expect(lookup.find("V-Flash")).toEqual(lookup.find("v-flash"));
  });

  it("uses a single listing and refuses to guess between unrelated listings", () => {
    expect(lookup.find("lonely-model")).toEqual({ input: 1, output: 2 });
    expect(lookup.find("shared")).toBeNull();
    expect(lookup.find("auto")).toBeNull();
    expect(lookup.find("Shared")).toBeNull();
  });

  it("resolves a single canonical listing instead of assuming its plan price applies", () => {
    const official = { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 };
    expect(lookup.find("GLM-5.3-Flash")).toEqual(official);
    expect(lookup.find("GLM-5.3-Flash", "start-plan")).toEqual(official);
    expect(lookup.find("Glm-5.3-Flash")).toEqual(official);
  });

  it("preserves an explicitly selected provider's zero plan price and user overrides", () => {
    expect(lookup.find("GLM-5.3-Flash", "scnet-token-plan")).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
    });
    const overridden = new ModelPriceLookup(
      table,
      parseModelPriceOverrides({ models: { "GLM-5.3-Flash": { input: 2, output: 3 } } }),
    );
    expect(overridden.find("GLM-5.3-Flash")).toEqual({ input: 2, output: 3 });
  });

  it("resolves a single reseller listing through the official vendor's agreeing aliases", () => {
    expect(lookup.find("lonely-alias")).toEqual({ input: 0.15, output: 0.6, cacheRead: 0.003 });
  });

  it("leaves a single canonical listing unpriced when its official price cannot be resolved", () => {
    expect(lookup.find("orphan-single")).toBeNull();
  });

  it("prefers user overrides by provider/model, then model", () => {
    const overridden = new ModelPriceLookup(
      table,
      parseModelPriceOverrides({
        models: {
          shared: { input: 5, output: 6 },
          "beta/shared": { input: 7, output: 8, cacheRead: 0.5 },
        },
      }),
    );
    expect(overridden.find("shared")).toEqual({ input: 5, output: 6 });
    expect(overridden.find("shared", "beta")).toEqual({ input: 7, output: 8, cacheRead: 0.5 });
  });
});

describe("price sources", () => {
  it("compacts models.dev and rejects a truncated catalog", () => {
    const providers = compactModelsDev({
      ...catalogApi(1_000),
      anthropic: {
        models: {
          sonnet: {
            cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
            canonical_model_id: "anthropic/sonnet",
          },
          free: { cost: { input: 0, output: 0 } },
          unpriced: {},
        },
      },
    });
    expect(providers.anthropic).toEqual({ sonnet: [3, 15, 0.3, 3.75, true], free: [0, 0] });
    expect(providers.example?.["model-0"]).toEqual([1, 2, 0.1]);
    expect(() => compactModelsDev(catalogApi(10))).toThrow();
  });

  it("rejects invalid overrides as a whole", () => {
    expect(() => parseModelPriceOverrides({ models: { a: { input: 1 } } })).toThrow();
    expect(() => parseModelPriceOverrides({ models: { a: { input: 1, output: -1 } } })).toThrow();
    expect(() =>
      parseModelPriceOverrides({ models: { a: { input: 1, output: 1, reasoning: 1 } } }),
    ).toThrow();
  });

  it("ships a usable bundled snapshot", () => {
    expect(new ModelPriceLookup(bundledModelPrices).find("claude-sonnet-4-5")).not.toBeNull();
  });
});

describe("ModelPriceCatalog", () => {
  it("refreshes a stale table in the background and caches it atomically", async () => {
    const directory = await tempDirectory();
    let requests = 0;
    const catalog = new ModelPriceCatalog({
      directory,
      now: () => bundledModelPrices.fetchedAtMs + 8 * 24 * 60 * 60 * 1000,
      fetch: async () => {
        requests += 1;
        return new Response(JSON.stringify(catalogApi(1_000)));
      },
    });
    await catalog.start();
    await expect.poll(async () => (await catalog.lookup()).find("model-1")).not.toBeNull();
    expect(requests).toBe(1);
    const cached = JSON.parse(
      await readFile(path.join(directory, "pricing", "models-dev.json"), "utf8"),
    );
    expect(cached.providers.example["model-1"]).toEqual([1, 2, 0.1]);

    // A later start finds the fresh cache and does not fetch again.
    const restarted = new ModelPriceCatalog({
      directory,
      now: () => cached.fetchedAtMs + 1_000,
      fetch: async () => {
        requests += 1;
        return new Response("{}");
      },
    });
    await restarted.start();
    expect((await restarted.lookup()).find("model-1")).toEqual({
      input: 1,
      output: 2,
      cacheRead: 0.1,
    });
    expect(requests).toBe(1);
  });

  it("keeps the current table when a refresh fails", async () => {
    const directory = await tempDirectory();
    const diagnostics: string[] = [];
    const catalog = new ModelPriceCatalog({
      directory,
      now: () => bundledModelPrices.fetchedAtMs + 8 * 24 * 60 * 60 * 1000,
      fetch: async () => {
        throw new Error("offline");
      },
      diagnose: (message) => diagnostics.push(message),
    });
    await catalog.start();
    await expect.poll(() => diagnostics.length).toBe(1);
    expect((await catalog.lookup()).find("claude-sonnet-4-5")).not.toBeNull();
  });

  it("reloads pricing.json when it changes and ignores an invalid file", async () => {
    const directory = await tempDirectory();
    const diagnostics: string[] = [];
    const catalog = new ModelPriceCatalog({
      directory,
      now: () => bundledModelPrices.fetchedAtMs,
      diagnose: (message) => diagnostics.push(message),
    });
    await catalog.start();
    expect((await catalog.lookup()).find("my-local-model")).toBeNull();

    await mkdir(directory, { recursive: true });
    const file = path.join(directory, "pricing.json");
    await writeFile(
      file,
      JSON.stringify({ models: { "my-local-model": { input: 1, output: 4 } } }),
    );
    expect((await catalog.lookup()).find("my-local-model")).toEqual({ input: 1, output: 4 });

    await writeFile(file, "{ not json");
    expect((await catalog.lookup()).find("my-local-model")).toBeNull();
    expect(diagnostics).toHaveLength(1);
  });

  it("publishes updated pricing.json atomically to concurrent and subsequent lookups while readFile is pending", async () => {
    const directory = await tempDirectory();
    const overridesFile = path.join(directory, "pricing.json");
    const catalog = new ModelPriceCatalog({
      directory,
      now: () => bundledModelPrices.fetchedAtMs,
    });
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: catalog,
      now: () => Date.UTC(2026, 9, 5, 12),
    });
    stats.attach(() => [
      {
        harness: "pi",
        capability: {
          listSources: async () => [{ id: "one", fingerprint: "1" }],
          readSource: async () => [
            {
              id: "r1",
              occurredAtMs: Date.UTC(2026, 9, 5, 12),
              model: "concurrent-custom-model",
              inputTokens: 1_000_000,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 1_000_000,
            },
          ],
        },
      },
    ]);
    try {
      await catalog.start();
      await stats.get("all");
      await stats.settled();
      const initialLookup = await catalog.lookup();
      expect(initialLookup.find("concurrent-custom-model")).toBeNull();
      expect((await stats.get("all")).totals.costUsd).toBe(0);

      await writeFile(
        overridesFile,
        JSON.stringify({
          models: {
            "concurrent-custom-model": { input: 17, output: 25, cacheRead: 0, cacheWrite: 0 },
          },
        }),
      );

      const readStarted = Promise.withResolvers<void>();
      const releaseRead = Promise.withResolvers<void>();
      let intercepted = 0;
      fsReadFileHook.intercept = (target, actual) => {
        if (target === overridesFile && intercepted === 0) {
          intercepted += 1;
          readStarted.resolve();
          return releaseRead.promise.then(() => actual());
        }
        return actual();
      };

      const firstLookup = catalog.lookup();
      await readStarted.promise;
      // Second concurrent caller arrives while the first pricing.json read is still pending.
      const secondLookup = catalog.lookup();
      const concurrentStats = Promise.all([stats.get("all"), stats.get("all")]);
      releaseRead.resolve();

      const [lookupA, lookupB, [statsA, statsB]] = await Promise.all([
        firstLookup,
        secondLookup,
        concurrentStats,
      ]);
      const lookupC = await catalog.lookup();
      const statsC = await stats.get("all");

      expect(lookupA.find("concurrent-custom-model")).toEqual({
        input: 17,
        output: 25,
        cacheRead: 0,
        cacheWrite: 0,
      });
      expect(lookupB.find("concurrent-custom-model")).toEqual({
        input: 17,
        output: 25,
        cacheRead: 0,
        cacheWrite: 0,
      });
      expect(lookupC.find("concurrent-custom-model")).toEqual({
        input: 17,
        output: 25,
        cacheRead: 0,
        cacheWrite: 0,
      });
      expect(lookupA.revision).toBeGreaterThan(initialLookup.revision);
      expect(lookupB.revision).toBe(lookupA.revision);
      expect(lookupC.revision).toBe(lookupA.revision);
      expect(statsA.totals.costUsd).toBe(42);
      expect(statsB.totals.costUsd).toBe(42);
      expect(statsC.totals.costUsd).toBe(42);
    } finally {
      fsReadFileHook.intercept = null;
      stats.close();
      catalog.close();
    }
  });

  it("uses only the bundled snapshot without options", async () => {
    const catalog = new ModelPriceCatalog();
    await catalog.start();
    expect((await catalog.lookup()).find("claude-sonnet-4-5")).not.toBeNull();
  });
});

describe("ModelPriceCatalog freshness", () => {
  const HOUR = 60 * 60 * 1000;

  /** A catalog whose clock and models.dev responses the test controls. */
  async function running(ageHours: number, overrides?: object) {
    const directory = await tempDirectory();
    if (overrides) {
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, "pricing.json"), JSON.stringify(overrides));
    }
    const clock = { now: bundledModelPrices.fetchedAtMs + ageHours * HOUR };
    const state = { requests: 0, models: 1_000 };
    const catalog = new ModelPriceCatalog({
      directory,
      now: () => clock.now,
      fetch: async () => {
        state.requests += 1;
        return new Response(JSON.stringify(catalogApi(state.models)));
      },
    });
    await catalog.start();
    await catalog.settled();
    return { catalog, clock, state, directory };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fetches at start only once the table is a day old", async () => {
    const young = await running(23);
    expect(young.state.requests).toBe(0);
    young.catalog.close();
    const old = await running(25);
    expect(old.state.requests).toBe(1);
    expect((await old.catalog.lookup()).find("model-1")).not.toBeNull();
    old.catalog.close();
  });

  it("checks every hour while running and fetches when the day is up", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { catalog, clock, state } = await running(20);
    expect(state.requests).toBe(0);
    clock.now += HOUR;
    vi.advanceTimersByTime(HOUR);
    await catalog.settled();
    expect(state.requests).toBe(0);
    clock.now += 4 * HOUR;
    vi.advanceTimersByTime(HOUR);
    await catalog.settled();
    expect(state.requests).toBe(1);
    // The fetched table is fresh: the next hours do not fetch again.
    vi.advanceTimersByTime(3 * HOUR);
    await catalog.settled();
    expect(state.requests).toBe(1);
    catalog.close();
    clock.now += 48 * HOUR;
    vi.advanceTimersByTime(HOUR);
    expect(state.requests).toBe(1);
  });

  it("fetches early for an unpriced model, at most every six hours", async () => {
    const fresh = await running(5);
    fresh.catalog.missing();
    await fresh.catalog.settled();
    expect(fresh.state.requests).toBe(0);
    fresh.catalog.close();

    const { catalog, clock, state } = await running(7);
    catalog.missing();
    catalog.missing();
    await catalog.settled();
    expect(state.requests).toBe(1);
    // Fetched just now: another unpriced request waits six hours.
    clock.now += 5 * HOUR;
    catalog.missing();
    await catalog.settled();
    expect(state.requests).toBe(1);
    clock.now += 2 * HOUR;
    catalog.missing();
    await catalog.settled();
    expect(state.requests).toBe(2);
    catalog.close();
  });

  it("waits six hours after a failed attempt too", async () => {
    const directory = await tempDirectory();
    const clock = { now: bundledModelPrices.fetchedAtMs + 7 * HOUR };
    let requests = 0;
    const catalog = new ModelPriceCatalog({
      directory,
      now: () => clock.now,
      fetch: async () => {
        requests += 1;
        throw new Error("offline");
      },
      diagnose: () => undefined,
    });
    await catalog.start();
    catalog.missing();
    await catalog.settled();
    clock.now += HOUR;
    catalog.missing();
    await catalog.settled();
    expect(requests).toBe(1);
    catalog.close();
  });

  it("never replaces or drops the user's prices when it fetches", async () => {
    const overrides = {
      models: {
        "model-1": { input: 9, output: 9 },
        "my-own-model": { input: 1, output: 2 },
      },
    };
    const { catalog, state, directory } = await running(25, overrides);
    expect(state.requests).toBe(1);
    const lookup = await catalog.lookup();
    // Listed by models.dev now, but the user's price still wins.
    expect(lookup.find("model-1")).toEqual({ input: 9, output: 9 });
    expect(lookup.find("my-own-model")).toEqual({ input: 1, output: 2 });
    expect(catalog.defaultPrice("model-1")).toEqual({ input: 1, output: 2, cacheRead: 0.1 });
    expect(JSON.parse(await readFile(path.join(directory, "pricing.json"), "utf8"))).toEqual(
      overrides,
    );
    catalog.close();
  });

  it("does nothing without a data directory", async () => {
    const catalog = new ModelPriceCatalog();
    await catalog.start();
    catalog.missing();
    await catalog.settled();
    expect((await catalog.lookup()).find("claude-sonnet-4-5")).not.toBeNull();
    catalog.close();
  });
});

describe("ModelPriceLookup vendors and spellings", () => {
  const catalog: ModelPriceTableData = {
    fetchedAtMs: 0,
    providers: {
      // Vendors: marked official for a model of their own, or named by a canonical ID.
      openai: {
        "gpt-flagship": [4, 20, 0.4, 5, true],
        "gpt-spark": [1.75, 14, 0.175],
        "both-makers": [1, 1],
        "split-makers": [1, 1],
      },
      relay: { "grok-x": [2, 6, 0.5, null, "xai/grok-x"] },
      xai: { "both-makers": [1, 1], "split-makers": [2, 2] },
      anthropic: { "claude-opus-4-6": [5, 25, 0.5, 6.25, true] },
      // Resellers and plans: never vendors.
      poe: { "gpt-spark": [0, 0], "both-makers": [0, 0] },
      opencode: { "gpt-spark": [1.75, 14, 0.175] },
      resellerX: { unmarked: [1, 1] },
      resellerY: { unmarked: [2, 2] },
    },
  };
  const lookup = new ModelPriceLookup(catalog);

  it("takes the vendor's own listing when no listing is marked official", () => {
    expect(lookup.find("gpt-spark")).toEqual({ input: 1.75, output: 14, cacheRead: 0.175 });
    // Two vendors that agree; the reseller's plan price is ignored.
    expect(lookup.find("both-makers")).toEqual({ input: 1, output: 1 });
  });

  it("still does not guess between resellers or between vendors that disagree", () => {
    expect(lookup.find("unmarked")).toBeNull();
    expect(lookup.find("split-makers")).toBeNull();
  });

  it("finds a model under its dated, effort and version spellings", () => {
    const opus = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
    expect(lookup.find("claude-opus-4.6")).toEqual(opus);
    expect(lookup.find("claude-opus-4-6-20260101")).toEqual(opus);
    expect(lookup.find("claude-opus-4.6-2026-01-01")).toEqual(opus);
    expect(lookup.find("gpt-flagship-high")).toEqual({
      input: 4,
      output: 20,
      cacheRead: 0.4,
      cacheWrite: 5,
    });
    // A suffix that is not a date or an effort is not dropped.
    expect(lookup.find("grok-x-build")).toBeNull();
  });

  it("lets a price set for the name as given win over another spelling", () => {
    const custom = { input: 9, output: 9 };
    const withOverride = new ModelPriceLookup(catalog, new Map([["claude-opus-4.6", custom]]));
    expect(withOverride.find("claude-opus-4.6")).toEqual(custom);
  });

  it("lists spellings in order, the name as given first", () => {
    expect(priceNames("claude-opus-4.6-20260101-high")).toEqual([
      "claude-opus-4.6-20260101-high",
      "claude-opus-4.6-20260101",
      "claude-opus-4.6",
      "claude-opus-4-6-20260101-high",
      "claude-opus-4-6-20260101",
      "claude-opus-4-6",
    ]);
    expect(priceNames("plain")).toEqual(["plain"]);
  });

  it("resolves first-party platform aliases, provider/harness prefixes, and non-zero canonical consensus", () => {
    const rich: ModelPriceTableData = {
      fetchedAtMs: 0,
      providers: {
        volcengine: {
          "doubao-seed-2-1-pro-260628": [
            0.8906,
            4.45301,
            0.17812,
            null,
            "bytedance-seed/seed-2.1-pro",
          ],
          "doubao-seed-2-1-pro-260915": [
            0.8983,
            4.49149,
            0.17966,
            null,
            "bytedance-seed/seed-2.1-pro",
          ],
        },
        byteplus: {
          "seed-2-0-code-preview-260328": [0.5, 3, 0.1, null, "bytedance-seed/seed-2.0-code"],
        },
        "volcengine-coding-plan": {
          "doubao-seed-2.1-pro": [0, 0, 0, null, "bytedance-seed/seed-2.1-pro"],
        },
        zenmux: {
          "volcengine/doubao-seed-code": [0.17, 1.12, 0.03],
          "bytedance/doubao-seed-code": [0.17, 1.12, 0.034],
        },
        deepseek: {
          "deepseek-flash": [0.15, 0.6, 0.003, null, "deepseek/deepseek-v4.1-flash-1214"],
          "deepseek-v4-pro": [0.66, 1.98, 0.022, null, "deepseek/deepseek-v4-pro-0813"],
        },
        google: {
          "gemini-4-hydrogen": [1.5, 7.5, 0.075, null, true],
        },
        zhipuai: {
          "glm-5.3": [1.2, 4.2, 0.3, 0, true],
        },
        openrouter: {
          "anthropic/claude-sonnet-4.5": [3, 15, 0.3, 3.75, "anthropic/claude-sonnet-4-5"],
          "moonshotai/kimi-k2.5": [0.6, 3, 0.1, null, "moonshotai/kimi-k2.5"],
        },
        opencode: {
          "claude-sonnet-4-5": [3, 15, 0.3, 3.75, "anthropic/claude-sonnet-4-5"],
          "kimi-k2.5": [0.6, 3, 0.1, null, "moonshotai/kimi-k2.5"],
          "kimi-k2.5-free": [0, 0, 0, null, "moonshotai/kimi-k2.5"],
        },
        saygm: {
          "deepseek-v4.1-flash": [0.3, 1.2, 0.007, null, "deepseek/deepseek-v4.1-flash"],
        },
        morph: { auto: [0.85, 1.55] },
        llmgateway: { auto: [0, 0] },
      },
    };
    const resolved = new ModelPriceLookup(rich);

    // ByteDance Seed resolves via first-party Volcengine / BytePlus instead of $0 coding plan.
    expect(resolved.find("doubao-seed-2.1-pro")).toEqual({
      input: 0.8983,
      output: 4.49149,
      cacheRead: 0.17966,
    });
    expect(resolved.find("volcengine-coding-plan/doubao-seed-2.1-pro")).toEqual({
      input: 0.8983,
      output: 4.49149,
      cacheRead: 0.17966,
    });
    expect(resolved.find("doubao-seed-2-1-pro-260628")).toEqual({
      input: 0.8906,
      output: 4.45301,
      cacheRead: 0.17812,
    });
    expect(resolved.find("doubao-seed-2.0-code")).toEqual({
      input: 0.5,
      output: 3,
      cacheRead: 0.1,
    });
    expect(resolved.find("trae/Doubao-Seed-Code")).toEqual({
      input: 0.17,
      output: 1.12,
      cacheRead: 0.03,
    });
    // Doubao CLI `person-` prefix + 6-digit YYMMDD dates + `-ga` suffix.
    expect(resolved.find("person-deepseek-v4-1-flash-261017")).toEqual({
      input: 0.15,
      output: 0.6,
      cacheRead: 0.003,
    });
    expect(resolved.find("deepseek-v4.1-flash")).toEqual({
      input: 0.15,
      output: 0.6,
      cacheRead: 0.003,
    });
    expect(resolved.find("person-deepseek-v4-pro-ga-260813")).toEqual({
      input: 0.66,
      output: 1.98,
      cacheRead: 0.022,
    });
    expect(resolved.find("person-glm-5-3-261111")).toEqual({
      input: 1.2,
      output: 4.2,
      cacheRead: 0.3,
      cacheWrite: 0,
    });
    // Provider prefix + variant suffixes.
    expect(resolved.find("trae/deepseek-v4.1-flash-1214")).toEqual({
      input: 0.15,
      output: 0.6,
      cacheRead: 0.003,
    });
    expect(resolved.find("gemini-4-hydrogen-tiered")).toEqual({
      input: 1.5,
      output: 7.5,
      cacheRead: 0.075,
    });
    // Unlisted canonical models fall back to non-zero reference consensus, never $0 free tier.
    expect(resolved.find("claude-sonnet-4-5")).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });
    expect(resolved.find("kimi-k2.5-free")).toEqual({
      input: 0.6,
      output: 3,
      cacheRead: 0.1,
    });
    // Generic routing placeholders remain unpriced unless explicitly overridden.
    expect(resolved.find("auto")).toBeNull();
    expect(resolved.find("default-model")).toBeNull();

    // User manual overrides (including $0) always take precedence over catalog prices.
    const manual = new ModelPriceLookup(
      rich,
      parseModelPriceOverrides({
        models: {
          "trae/Doubao-Seed-Code": { input: 0, output: 0 },
          "gemini-4-hydrogen-tiered": { input: 2, output: 8, cacheRead: 0.1 },
        },
      }),
    );
    expect(manual.find("trae/Doubao-Seed-Code")).toEqual({ input: 0, output: 0 });
    expect(manual.find("gemini-4-hydrogen-tiered")).toEqual({
      input: 2,
      output: 8,
      cacheRead: 0.1,
    });
  });
});
