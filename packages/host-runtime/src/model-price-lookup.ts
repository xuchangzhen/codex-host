import type { ModelPrice } from "@codexhost/session-runtime/usage-metering";
import type { ModelPriceEntry, ModelPriceTableData } from "./model-prices.js";

/** Model-name normalization and official/reference price lookup. */
const FULL_DATE_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/u;
const DATE_SUFFIX =
  /-(?:\d{8}|\d{4}-\d{2}-\d{2}|2[3-9](?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|2[3-9](?:0[1-9]|1[0-2]))$/u;
const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh)$/iu;
const VARIANT_SUFFIX =
  /(?::(?:free|thinking|extended|exacto|nitro|floor|online|tee)|-(?:free|tiered|thinking|tee|ga|latest|preview))$/iu;

/** Auto-routing placeholders are not concrete models and are never priced without an explicit override or provider. */
const GENERIC_PLACEHOLDER_MODELS = new Set([
  "auto",
  "default",
  "default-model",
  "free",
  "router",
  "unknown",
]);

/**
 * First-party cloud/platform provider aliases for canonical vendor prefixes whose official catalog
 * entries live under another provider key (e.g. ByteDance Seed under `volcengine` / `byteplus`).
 */
const VENDOR_PROVIDER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "bytedance-seed": ["volcengine", "byteplus"],
  bytedance: ["volcengine", "byteplus"],
  amazon: ["amazon-bedrock"],
  tencent: ["tencent-tokenhub"],
  microsoft: ["azure", "azure-cognitive-services"],
  meituan: ["longcat"],
  fireworks: ["fireworks-ai"],
  baidu: ["qianfan"],
  google: ["google", "google-vertex"],
  anthropic: ["anthropic", "google-vertex-anthropic", "amazon-bedrock"],
  openai: ["openai", "azure"],
  alibaba: ["alibaba", "alibaba-cn"],
  moonshotai: ["moonshotai", "moonshotai-cn"],
  minimax: ["minimax", "minimax-cn"],
  zhipuai: ["zhipuai", "zai"],
  stepfun: ["stepfun", "stepfun-ai"],
  xiaomi: ["xiaomi"],
  deepseek: ["deepseek"],
  xai: ["xai"],
};

const TRUSTED_REFERENCE_PROVIDERS = new Set([
  "openrouter",
  "opencode",
  "vercel",
  "aihubmix",
  "deepinfra",
  "togetherai",
  "requesty",
  "edenai",
  "siliconflow",
  "kilo",
]);

function entryPrice(entry: ModelPriceEntry): ModelPrice {
  const [input, output, cacheRead, cacheWrite] = entry;
  return {
    input,
    output,
    ...(cacheRead !== undefined && cacheRead !== null ? { cacheRead } : {}),
    ...(cacheWrite !== undefined && cacheWrite !== null ? { cacheWrite } : {}),
  };
}

function samePrice(left: ModelPrice, right: ModelPrice): boolean {
  return (
    left.input === right.input &&
    left.output === right.output &&
    left.cacheRead === right.cacheRead &&
    left.cacheWrite === right.cacheWrite &&
    left.cacheWrite1h === right.cacheWrite1h
  );
}

function isNonZeroPrice(candidate: ModelPrice): boolean {
  return candidate.input > 0 || candidate.output > 0;
}

function isPlanProvider(provider: string): boolean {
  return /(?:coding-plan|code-plan|token-plan)/iu.test(provider);
}

function addSuffixVariants(target: Set<string>, seed: string): void {
  const queue = [seed];
  const seen = new Set<string>([seed]);
  target.add(seed);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const pattern of [EFFORT_SUFFIX, FULL_DATE_SUFFIX, VARIANT_SUFFIX, DATE_SUFFIX]) {
      const stripped = current.replace(pattern, "");
      if (stripped.length > 0 && stripped !== current && !seen.has(stripped)) {
        seen.add(stripped);
        target.add(stripped);
        queue.push(stripped);
      }
    }
  }
}

function addAliasPrefixVariants(target: Set<string>): void {
  for (const name of [...target]) {
    if (/^person-/iu.test(name)) {
      addSuffixVariants(target, name.slice("person-".length));
    }
    if (/^(?:doubao|dola)-seed-/iu.test(name)) {
      const bare = name.replace(/^(?:doubao|dola)-/iu, "");
      addSuffixVariants(target, bare);
    } else if (/^seed-/iu.test(name)) {
      addSuffixVariants(target, `doubao-${name}`);
    }
  }
}

function addVersionSpellings(target: Set<string>): void {
  for (const name of [...target]) {
    const dashed = name.replace(/(\d)\.(\d)/gu, "$1-$2");
    if (dashed !== name) target.add(dashed);
    // Only short version numbers (`4-6`), never a date's digits.
    if (!DATE_SUFFIX.test(name)) {
      const dotted = name.replace(/(?<!\d)(\d{1,2})-(\d{1,2})(?!\d)/gu, "$1.$2");
      if (dotted !== name) target.add(dotted);
    }
  }
}

/**
 * The model name as given, then the other spellings a catalog may list it under, in order:
 * effort/date/variant suffixes, provider or harness prefixes, and dot/dash versions (`4.6`/`4-6`).
 */
export function priceNames(model: string): string[] {
  const names = new Set<string>();
  addSuffixVariants(names, model);
  addAliasPrefixVariants(names);
  addVersionSpellings(names);
  if (model.includes("/")) {
    const parts = model.split("/").filter((part) => part.length > 0);
    for (let index = 1; index < parts.length; index += 1) {
      const suffix = parts.slice(index).join("/");
      const stripped = new Set<string>();
      addSuffixVariants(stripped, suffix);
      const tilde = suffix.lastIndexOf("~");
      if (tilde >= 0 && tilde + 1 < suffix.length) {
        addSuffixVariants(stripped, suffix.slice(tilde + 1));
      }
      addAliasPrefixVariants(stripped);
      addVersionSpellings(stripped);
      for (const candidate of stripped) names.add(candidate);
    }
  } else {
    const tilde = model.lastIndexOf("~");
    if (tilde >= 0 && tilde + 1 < model.length) {
      const stripped = new Set<string>();
      addSuffixVariants(stripped, model.slice(tilde + 1));
      addAliasPrefixVariants(stripped);
      addVersionSpellings(stripped);
      for (const candidate of stripped) names.add(candidate);
    }
  }
  return [...names].filter((name) => name.length > 0);
}

interface CatalogListing {
  readonly provider: string;
  readonly model: string;
  readonly entry: ModelPriceEntry;
}

function cacheRichness(price: ModelPrice): number {
  return Number(price.cacheRead !== undefined) + Number(price.cacheWrite !== undefined);
}

function selectRepresentativePrice(listings: readonly CatalogListing[]): ModelPrice | null {
  const priced = listings
    .filter(({ provider }) => !isPlanProvider(provider))
    .map((item) => ({ ...item, price: entryPrice(item.entry) }))
    .filter(({ price }) => isNonZeroPrice(price));
  if (priced.length === 0) return null;

  const groups = new Map<
    string,
    {
      providers: Set<string>;
      trustedProviders: Set<string>;
      items: Array<CatalogListing & { price: ModelPrice }>;
      sum: number;
    }
  >();
  for (const item of priced) {
    const key = `${item.price.input}:${item.price.output}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        providers: new Set(),
        trustedProviders: new Set(),
        items: [],
        sum: item.price.input + item.price.output,
      };
      groups.set(key, group);
    }
    group.providers.add(item.provider);
    if (TRUSTED_REFERENCE_PROVIDERS.has(item.provider)) {
      group.trustedProviders.add(item.provider);
    }
    group.items.push(item);
  }

  const rankedGroups = [...groups.values()].sort(
    (left, right) =>
      right.providers.size - left.providers.size ||
      right.trustedProviders.size - left.trustedProviders.size ||
      left.sum - right.sum,
  );
  const top = rankedGroups[0];
  if (top && top.providers.size >= 2) {
    const best = [...top.items].sort(
      (left, right) =>
        Number(TRUSTED_REFERENCE_PROVIDERS.has(right.provider)) -
          Number(TRUSTED_REFERENCE_PROVIDERS.has(left.provider)) ||
        cacheRichness(right.price) - cacheRichness(left.price) ||
        left.provider.localeCompare(right.provider),
    )[0];
    return best ? best.price : null;
  }

  const trusted = priced.filter(({ provider }) => TRUSTED_REFERENCE_PROVIDERS.has(provider));
  const pool = trusted.length > 0 ? trusted : priced;
  const sorted = [...pool].sort(
    (left, right) =>
      left.price.input + left.price.output - (right.price.input + right.price.output) ||
      cacheRichness(right.price) - cacheRichness(left.price) ||
      left.provider.localeCompare(right.provider),
  );
  const median = sorted[Math.floor((sorted.length - 1) / 2)];
  return median ? median.price : null;
}

let nextModelPriceLookupRevision = 0;

export class ModelPriceLookup {
  readonly revision: number = ++nextModelPriceLookupRevision;
  readonly #providers: ModelPriceTableData["providers"];
  readonly #overrides: ReadonlyMap<string, ModelPrice>;
  readonly #listings = new Map<string, Array<{ provider: string; entry: ModelPriceEntry }>>();
  readonly #leafListings = new Map<string, CatalogListing[]>();
  readonly #canonicalListings = new Map<string, CatalogListing[]>();
  readonly #canonicalByModel = new Map<string, Set<string>>();
  readonly #foldedIds = new Map<string, Set<string>>();
  /**
   * Providers that make models, as the catalog itself says: those it marks as the official
   * listing of a model, and the vendors its canonical model IDs name (`openai/...`). Resellers
   * and plans are never among them.
   */
  readonly #vendors = new Set<string>();

  constructor(table: ModelPriceTableData, overrides: ReadonlyMap<string, ModelPrice> = new Map()) {
    this.#providers = table.providers;
    this.#overrides = overrides;
    for (const [provider, models] of Object.entries(table.providers)) {
      for (const [model, entry] of Object.entries(models)) {
        const canonical = entry[4];
        if (canonical === true) this.#vendors.add(provider);
        else if (typeof canonical === "string" && canonical.includes("/")) {
          this.#vendors.add(canonical.slice(0, canonical.indexOf("/")));
        }
        let listings = this.#listings.get(model);
        if (!listings) {
          listings = [];
          this.#listings.set(model, listings);
        }
        listings.push({ provider, entry });

        const folded = model.toLowerCase();
        let ids = this.#foldedIds.get(folded);
        if (!ids) {
          ids = new Set();
          this.#foldedIds.set(folded, ids);
        }
        ids.add(model);

        const slash = model.lastIndexOf("/");
        if (slash >= 0 && slash + 1 < model.length) {
          const leaf = model.slice(slash + 1).toLowerCase();
          if (!GENERIC_PLACEHOLDER_MODELS.has(leaf)) {
            let leafList = this.#leafListings.get(leaf);
            if (!leafList) {
              leafList = [];
              this.#leafListings.set(leaf, leafList);
            }
            leafList.push({ provider, model, entry });
          }
        }
      }
    }
    for (const [provider, models] of Object.entries(table.providers)) {
      for (const [model, entry] of Object.entries(models)) {
        const canonical = entry[4];
        let canonicalId: string | null = null;
        if (canonical === true) canonicalId = `${provider}/${model}`;
        else if (typeof canonical === "string" && canonical.includes("/")) {
          canonicalId = this.#resolveCanonical(canonical).id;
        }
        if (canonicalId === null) continue;
        let list = this.#canonicalListings.get(canonicalId);
        if (!list) {
          list = [];
          this.#canonicalListings.set(canonicalId, list);
        }
        list.push({ provider, model, entry });

        const fullLower = canonicalId.toLowerCase();
        let byFull = this.#canonicalByModel.get(fullLower);
        if (!byFull) {
          byFull = new Set();
          this.#canonicalByModel.set(fullLower, byFull);
        }
        byFull.add(canonicalId);

        const sep = canonicalId.indexOf("/");
        if (sep >= 0 && sep + 1 < canonicalId.length) {
          const canonModelLower = canonicalId.slice(sep + 1).toLowerCase();
          if (!GENERIC_PLACEHOLDER_MODELS.has(canonModelLower)) {
            let byName = this.#canonicalByModel.get(canonModelLower);
            if (!byName) {
              byName = new Set();
              this.#canonicalByModel.set(canonModelLower, byName);
            }
            byName.add(canonicalId);
          }
        }
      }
    }
  }

  /**
   * The price of a model as a Harness names it. User overrides win first; otherwise the name is
   * tried as given and across normalized spellings (prefixes, effort/date/variant suffixes,
   * dot/dash versions) to resolve the model's official or reference original price.
   */
  find(model: string, provider?: string): ModelPrice | null {
    const directOverride = this.userPrice(model, provider);
    if (directOverride) return directOverride;
    if (!provider && GENERIC_PLACEHOLDER_MODELS.has(model.toLowerCase())) return null;
    for (const name of priceNames(model)) {
      if (!provider && GENERIC_PLACEHOLDER_MODELS.has(name.toLowerCase())) continue;
      const found = this.#findSpelled(name, provider);
      if (found) return found;
    }
    return null;
  }

  /** The price the user set for this model ID (or `provider/model`), without any catalog price. */
  userPrice(model: string, provider?: string): ModelPrice | null {
    return (
      (provider ? this.#overrides.get(`${provider}/${model}`) : undefined) ??
      this.#overrides.get(model) ??
      null
    );
  }

  #findSpelled(model: string, provider?: string): ModelPrice | null {
    const exact = this.#find(model, provider);
    if (exact) return exact;
    // A configured ID may differ from the catalog only in case, such as `Deepseek-v4-flash`;
    // use it only when every catalog spelling that has a price agrees on it.
    let found: ModelPrice | null = null;
    for (const catalogId of this.#foldedIds.get(model.toLowerCase()) ?? []) {
      if (catalogId === model) continue;
      const candidate = this.#find(catalogId, provider);
      if (!candidate) continue;
      if (found && !samePrice(found, candidate)) return null;
      found = candidate;
    }
    if (found) return found;
    const byCanonical = this.#findByCanonicalModel(model);
    if (byCanonical) return byCanonical;
    return this.#findByLeafModel(model);
  }

  #find(model: string, provider?: string): ModelPrice | null {
    const override =
      (provider ? this.#overrides.get(`${provider}/${model}`) : undefined) ??
      this.#overrides.get(model);
    if (override) return override;
    const exact = provider ? this.#providers[provider]?.[model] : undefined;
    if (exact) return entryPrice(exact);

    const listings = this.#listings.get(model) ?? [];
    if (listings.length === 0 && !provider && model.includes("/")) {
      const slash = model.indexOf("/");
      const embeddedProvider = model.slice(0, slash);
      const embeddedModel = model.slice(slash + 1);
      const embeddedEntry = this.#providers[embeddedProvider]?.[embeddedModel];
      if (embeddedEntry) {
        const canonical = embeddedEntry[4];
        if (typeof canonical === "string" && canonical.includes("/")) {
          const official = this.#resolveCanonical(canonical).id;
          const canonicalPrice = this.#resolveCanonicalPrice(official, embeddedModel);
          if (canonicalPrice) return canonicalPrice;
        }
        const directPrice = entryPrice(embeddedEntry);
        if (!isPlanProvider(embeddedProvider) || isNonZeroPrice(directPrice)) {
          return directPrice;
        }
      }
    }

    const [only] = listings;
    // Even a single listing may be another provider's plan price. Follow its canonical
    // model unless the caller explicitly selected that provider (handled above).
    if (only && listings.length === 1 && typeof only.entry[4] !== "string") {
      if (!isPlanProvider(only.provider) || isNonZeroPrice(entryPrice(only.entry))) {
        return entryPrice(only.entry);
      }
    }
    // Canonical listings lead to official or reference original prices, regardless of their count.
    const officials = new Map<string, ModelPriceEntry | undefined>();
    for (const { provider: listedBy, entry } of listings) {
      const canonical = entry[4];
      if (canonical === true) officials.set(`${listedBy}/${model}`, entry);
      else if (typeof canonical === "string") {
        const official = this.#resolveCanonical(canonical);
        officials.set(official.id, official.entry);
      }
    }
    // When every official ID belongs to one vendor that lists this exact ID itself, the vendor's
    // own price wins, even if resellers disagree on which of its versions the ID names.
    const vendors = new Set([...officials.keys()].map((id) => id.slice(0, id.indexOf("/"))));
    const [vendor] = vendors;
    const vendorListing =
      vendor !== undefined && vendors.size === 1
        ? listings.find(({ provider: listedBy }) => listedBy === vendor)
        : undefined;
    if (vendorListing) return entryPrice(vendorListing.entry);
    // Nothing marks an official listing: prefer agreeing vendors, then agreeing non-plan listings.
    if (officials.size === 0) {
      const vendorPrice = this.#vendorPrice(listings);
      if (vendorPrice) return vendorPrice;
      return this.#agreeingNonPlanPrice(listings);
    }
    if (officials.size === 1) {
      const [resolved] = officials;
      if (resolved === undefined) return null;
      const [official, officialEntry] = resolved;
      if (officialEntry) return entryPrice(officialEntry);
      return this.#resolveCanonicalPrice(official, model);
    }
    return this.#resolveMultipleCanonicals(officials, model);
  }

  #agreeingNonPlanPrice(
    listings: ReadonlyArray<{ provider: string; entry: ModelPriceEntry }>,
  ): ModelPrice | null {
    const nonPlan = listings
      .filter(({ provider }) => !isPlanProvider(provider))
      .map((item) => ({ ...item, price: entryPrice(item.entry) }));
    if (nonPlan.length === 0) return null;
    const first = nonPlan[0]!;
    if (!isNonZeroPrice(first.price)) return null;
    if (
      nonPlan.every(
        ({ price }) => price.input === first.price.input && price.output === first.price.output,
      )
    ) {
      const best = [...nonPlan].sort(
        (left, right) =>
          cacheRichness(right.price) - cacheRichness(left.price) ||
          left.provider.localeCompare(right.provider),
      )[0];
      return best ? best.price : null;
    }
    return null;
  }

  #resolveMultipleCanonicals(
    officials: ReadonlyMap<string, ModelPriceEntry | undefined>,
    preferredModel: string,
  ): ModelPrice | null {
    const resolved: Array<{ id: string; price: ModelPrice }> = [];
    for (const [id, entry] of officials) {
      const price = entry ? entryPrice(entry) : this.#resolveCanonicalPrice(id, preferredModel);
      if (price) resolved.push({ id, price });
    }
    if (resolved.length === 0) return null;
    const [first] = resolved;
    if (first && resolved.every(({ price }) => samePrice(first.price, price))) {
      return first.price;
    }
    const vendors = new Set(resolved.map(({ id }) => id.slice(0, id.indexOf("/"))));
    if (vendors.size !== 1) return null;
    // Same vendor, multiple dated snapshots: prefer undated canonical ID, else latest dated ID.
    const undated = resolved.filter(({ id }) => !DATE_SUFFIX.test(id.slice(id.indexOf("/") + 1)));
    if (undated.length === 1) return undated[0]!.price;
    const sorted = [...resolved].sort((left, right) => right.id.localeCompare(left.id));
    return sorted[0]?.price ?? null;
  }

  #findByCanonicalModel(model: string): ModelPrice | null {
    const candidates = this.#canonicalByModel.get(model.toLowerCase());
    if (!candidates || candidates.size === 0) return null;
    if (candidates.size === 1) {
      const [only] = candidates;
      return only ? this.#resolveCanonicalPrice(only, model) : null;
    }
    const officials = new Map<string, ModelPriceEntry | undefined>();
    for (const id of candidates) {
      officials.set(id, this.#resolveCanonical(id).entry);
    }
    return this.#resolveMultipleCanonicals(officials, model);
  }

  #findByLeafModel(model: string): ModelPrice | null {
    if (model.includes("/")) return null;
    const leafListings = this.#leafListings.get(model.toLowerCase());
    if (!leafListings || leafListings.length === 0) return null;
    const canonicals = new Set<string>();
    for (const { provider, model: fullModel, entry } of leafListings) {
      const canonical = entry[4];
      if (canonical === true) canonicals.add(`${provider}/${fullModel}`);
      else if (typeof canonical === "string" && canonical.includes("/")) {
        canonicals.add(this.#resolveCanonical(canonical).id);
      }
    }
    if (canonicals.size === 1) {
      const [only] = canonicals;
      return only ? this.#resolveCanonicalPrice(only, model) : null;
    }
    if (canonicals.size > 1) {
      const officials = new Map<string, ModelPriceEntry | undefined>();
      for (const id of canonicals) officials.set(id, this.#resolveCanonical(id).entry);
      return this.#resolveMultipleCanonicals(officials, model);
    }
    return this.#agreeingNonPlanPrice(leafListings);
  }

  #resolveCanonicalPrice(official: string, preferredModel?: string): ModelPrice | null {
    const separator = official.indexOf("/");
    if (separator <= 0) return null;
    const vendor = official.slice(0, separator);
    const canonModel = official.slice(separator + 1);

    const direct = this.#providers[vendor]?.[canonModel];
    if (direct) return entryPrice(direct);

    if (preferredModel) {
      const preferred = this.#providers[vendor]?.[preferredModel];
      if (preferred) return entryPrice(preferred);
    }

    const aliasPrice = this.#vendorAliasPrice(official);
    if (aliasPrice) return aliasPrice;

    const canonicalListings = this.#canonicalListings.get(official) ?? [];
    const platformAliases = VENDOR_PROVIDER_ALIASES[vendor];
    if (platformAliases && canonicalListings.length > 0) {
      for (const aliasProvider of platformAliases) {
        const providerItems = canonicalListings.filter(
          ({ provider, entry }) => provider === aliasProvider && isNonZeroPrice(entryPrice(entry)),
        );
        if (providerItems.length === 0) continue;
        if (preferredModel) {
          const exact = providerItems.find(
            ({ model }) => model.toLowerCase() === preferredModel.toLowerCase(),
          );
          if (exact) return entryPrice(exact.entry);
        }
        const sorted = [...providerItems].sort((left, right) => {
          const leftGlobal = left.model.startsWith("global.") ? 1 : 0;
          const rightGlobal = right.model.startsWith("global.") ? 1 : 0;
          return rightGlobal - leftGlobal || right.model.localeCompare(left.model);
        });
        return entryPrice(sorted[0]!.entry);
      }
    }

    const siblingPrice = this.#vendorDatedSiblingPrice(vendor, canonModel);
    if (siblingPrice) return siblingPrice;

    return selectRepresentativePrice(canonicalListings);
  }

  /**
   * Matches a canonical model (dated or undated, such as `deepseek/deepseek-v4.1-flash` or
   * `deepseek/deepseek-v4.1-flash-1017`) to the same vendor's agreeing dated/undated sibling.
   */
  #vendorDatedSiblingPrice(vendor: string, canonModel: string): ModelPrice | null {
    const strippedCanon = canonModel.replace(DATE_SUFFIX, "").toLowerCase();
    if (!this.#providers[vendor]) return null;
    let found: ModelPrice | null = null;
    for (const [alias, entry] of Object.entries(this.#providers[vendor] ?? {})) {
      const canonical = entry[4];
      const target =
        typeof canonical === "string" && canonical.startsWith(`${vendor}/`)
          ? canonical.slice(vendor.length + 1)
          : alias;
      if (target.replace(DATE_SUFFIX, "").toLowerCase() !== strippedCanon) continue;
      const candidate = entryPrice(entry);
      if (!isNonZeroPrice(candidate)) continue;
      if (found && !samePrice(found, candidate)) return null;
      found = candidate;
    }
    return found;
  }

  #vendorPrice(listings: ReadonlyArray<{ provider: string; entry: ModelPriceEntry }>) {
    let found: ModelPrice | null = null;
    for (const { provider, entry } of listings) {
      if (!this.#vendors.has(provider)) continue;
      const price = entryPrice(entry);
      if (found && !samePrice(found, price)) return null;
      found = price;
    }
    return found;
  }

  /**
   * The vendor's price for an official model it lists only under aliases, such as DeepSeek's
   * `deepseek-flash` and `deepseek-v4-flash` for `deepseek/deepseek-v4.1-flash`; used only when
   * every such alias carries the same price.
   */
  #vendorAliasPrice(official: string): ModelPrice | null {
    const vendor = official.slice(0, official.indexOf("/"));
    let found: ModelPrice | null = null;
    for (const [alias, entry] of Object.entries(this.#providers[vendor] ?? {})) {
      const canonical = entry[4];
      if (typeof canonical !== "string") continue;
      if (this.#resolveCanonical(canonical).id !== official || alias === official) continue;
      const price = entryPrice(entry);
      if (found && !samePrice(found, price)) return null;
      found = price;
    }
    return found;
  }

  /**
   * Follows `canonical_model_id` links to the final official ID, since an official listing may
   * itself point to a newer model. Returns the last listed entry on the way, if any.
   */
  #resolveCanonical(start: string): { id: string; entry: ModelPriceEntry | undefined } {
    let id = start;
    let entry: ModelPriceEntry | undefined;
    const seen = new Set<string>();
    while (!seen.has(id)) {
      seen.add(id);
      const separator = id.indexOf("/");
      const listed = this.#providers[id.slice(0, separator)]?.[id.slice(separator + 1)];
      if (!listed) break;
      entry = listed;
      const next = listed[4];
      if (typeof next !== "string" || next === id) break;
      id = next;
    }
    return { id, entry };
  }
}
