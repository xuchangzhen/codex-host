import {
  harnessAccountSnapshotSchema,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";

import type { ZcodeBalanceData } from "./account.js";

const DEFAULT_CACHE_TTL_MS = 15_000;

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)));
}

function epochToIso(raw: unknown): string | undefined {
  const num = nonNegativeNumber(raw);
  if (num === undefined || num <= 0) return undefined;
  const ms = num > 1e12 ? num : num * 1_000;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function scaleQuantity(
  used: number,
  limit: number,
  unitType: string | undefined,
): { used: number; limit: number; unit: string } {
  const normalized = unitType?.trim().toLowerCase();
  if (normalized === "token" || normalized === "tokens") {
    if (limit >= 1_000_000) {
      return {
        used: roundTwo(used / 1_000_000),
        limit: roundTwo(limit / 1_000_000),
        unit: "M tokens",
      };
    }
    if (limit >= 1_000) {
      return {
        used: roundTwo(used / 1_000),
        limit: roundTwo(limit / 1_000),
        unit: "K tokens",
      };
    }
    return { used: roundTwo(used), limit: roundTwo(limit), unit: "tokens" };
  }
  const unit = normalized && normalized.length <= 32 ? normalized : "credits";
  return { used: roundTwo(used), limit: roundTwo(limit), unit };
}

/**
 * Projects ZCode `/api/v1/zcode-plan/billing/balance` data into a HarnessAccountSnapshot.
 * Enterprise mode publishes no numeric pools and returns `null` rather than fabricating zero.
 */
export function parseZcodeBalanceSnapshot(
  data: ZcodeBalanceData | null | undefined,
  identity?: { readonly label?: string | undefined; readonly email?: string | undefined },
): HarnessAccountSnapshot | null {
  if (!data) return null;
  const displayMode = nonEmptyString(data.displayMode ?? data.display_mode);
  if (displayMode?.toLowerCase() === "enterprise") return null;

  const rawBuckets = Array.isArray(data.balances) ? data.balances : [];
  if (rawBuckets.length === 0) return null;

  const nowSec = data.server_time ?? Date.now() / 1_000;
  const parsedBuckets: Array<{
    name: string;
    unitType: string | undefined;
    total: number;
    used: number;
    remaining: number;
    expiresAtSec: number | undefined;
  }> = [];

  for (const bucket of rawBuckets) {
    const total = nonNegativeNumber(bucket.total_units);
    if (total === undefined || total <= 0) continue;
    const rawExp = nonNegativeNumber(bucket.expires_at);
    const expSec =
      rawExp !== undefined && rawExp > 0 ? (rawExp > 1e12 ? rawExp / 1_000 : rawExp) : undefined;
    if (expSec !== undefined && expSec <= nowSec) continue;

    const available = nonNegativeNumber(bucket.available_units);
    const remainingField = nonNegativeNumber(bucket.remaining_units);
    const remaining = Math.min(
      total,
      available !== undefined && available > 0
        ? available
        : remainingField !== undefined
          ? remainingField
          : Math.max(0, total - (nonNegativeNumber(bucket.used_units) ?? 0)),
    );
    const usedField = nonNegativeNumber(bucket.used_units);
    const used = Math.min(
      total,
      usedField !== undefined ? usedField : Math.max(0, total - remaining),
    );

    parsedBuckets.push({
      name: nonEmptyString(bucket.show_name) ?? nonEmptyString(bucket.plan_id) ?? "Start Plan",
      unitType: nonEmptyString(bucket.unit_type),
      total,
      used,
      remaining,
      expiresAtSec: expSec,
    });
  }

  if (parsedBuckets.length === 0) return null;

  const allSameUnit =
    new Set(parsedBuckets.map((b) => (b.unitType ?? "").toLowerCase())).size === 1;
  const totalLimit = parsedBuckets.reduce((sum, b) => sum + b.total, 0);
  const totalRemaining = parsedBuckets.reduce((sum, b) => sum + b.remaining, 0);
  const totalUsed = Math.max(0, totalLimit - totalRemaining);
  const primaryUnitType = allSameUnit ? parsedBuckets[0]!.unitType : undefined;
  const scaled = scaleQuantity(totalUsed, totalLimit, primaryUnitType);
  const usedPercent = clampPercent((totalUsed / totalLimit) * 100);

  let earliestExpSec: number | undefined;
  for (const bucket of parsedBuckets) {
    if (
      bucket.expiresAtSec !== undefined &&
      (earliestExpSec === undefined || bucket.expiresAtSec < earliestExpSec)
    ) {
      earliestExpSec = bucket.expiresAtSec;
    }
  }
  const resetsAt = earliestExpSec !== undefined ? epochToIso(earliestExpSec) : undefined;

  const activePlan = (data.plans ?? []).find(
    (plan) => nonEmptyString(plan.status)?.toLowerCase() === "active",
  );
  const plan =
    nonEmptyString(activePlan?.name) ?? nonEmptyString(parsedBuckets[0]?.name) ?? "Start Plan";

  const productUsage =
    parsedBuckets.length > 1
      ? parsedBuckets.map((bucket) => {
          const itemScaled = scaleQuantity(bucket.used, bucket.total, bucket.unitType);
          const itemReset =
            bucket.expiresAtSec !== undefined ? epochToIso(bucket.expiresAtSec) : undefined;
          return {
            product: bucket.name,
            periodType: "unknown" as const,
            used: itemScaled.used,
            limit: itemScaled.limit,
            unit: itemScaled.unit,
            usagePercent: clampPercent((bucket.used / bucket.total) * 100),
            ...(itemReset ? { resetsAt: itemReset } : {}),
          };
        })
      : undefined;

  const email = nonEmptyString(identity?.email);
  const label = nonEmptyString(identity?.label) ?? email;

  const parsed = harnessAccountSnapshotSchema.safeParse({
    ...(email ? { email } : {}),
    ...(label ? { label } : {}),
    plan: plan.slice(0, 128),
    credits: {
      periodType: "unknown",
      used: scaled.used,
      limit: scaled.limit,
      unit: scaled.unit,
      usedPercent,
      ...(resetsAt ? { resetsAt } : {}),
      ...(productUsage ? { productUsage } : {}),
    },
  });
  return parsed.success ? parsed.data : null;
}

export class ZcodeAccountUsageCache {
  readonly #fetchSnapshot: (signal: AbortSignal) => Promise<HarnessAccountSnapshot | null>;
  readonly #ttlMs: number;
  readonly #now: () => number;
  #cached: { snapshot: HarnessAccountSnapshot | null; expiresAt: number } | undefined;
  #inFlight:
    | {
        generation: number;
        controller: AbortController;
        promise: Promise<HarnessAccountSnapshot | null>;
      }
    | undefined;
  #generation = 0;
  #closed = false;

  constructor(options: {
    readonly fetchSnapshot: (signal: AbortSignal) => Promise<HarnessAccountSnapshot | null>;
    readonly ttlMs?: number | undefined;
    readonly now?: (() => number) | undefined;
  }) {
    this.#fetchSnapshot = options.fetchSnapshot;
    this.#ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this.#now = options.now ?? Date.now;
  }

  credits(): AccountCreditsSnapshot | null {
    if (this.#closed) return null;
    if (!this.#cached || this.#cached.expiresAt <= this.#now()) return null;
    return this.#cached.snapshot?.credits ?? null;
  }

  async inspect(refresh = false): Promise<HarnessAccountSnapshot | null> {
    if (this.#closed) return null;
    if (!refresh) {
      if (this.#cached && this.#cached.expiresAt > this.#now()) {
        return this.#cached.snapshot;
      }
      if (this.#inFlight && this.#inFlight.generation === this.#generation) {
        return this.#inFlight.promise;
      }
    } else {
      this.#cached = undefined;
    }

    const generation = this.#generation;
    const controller = new AbortController();
    const promise = this.#fetchSnapshot(controller.signal)
      .then((snapshot) => {
        if (this.#closed || this.#generation !== generation) return null;
        this.#cached = {
          snapshot,
          expiresAt: this.#now() + this.#ttlMs,
        };
        return snapshot;
      })
      .catch(() => null)
      .finally(() => {
        if (this.#inFlight?.promise === promise) {
          this.#inFlight = undefined;
        }
      });

    this.#inFlight = { generation, controller, promise };
    return promise;
  }

  invalidate(): void {
    this.#generation += 1;
    this.#cached = undefined;
    this.#inFlight?.controller.abort();
    this.#inFlight = undefined;
  }

  close(): void {
    this.#closed = true;
    this.invalidate();
  }
}
