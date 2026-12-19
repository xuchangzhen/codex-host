import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { commandInvocation } from "@codexhost/harness-discovery";
import {
  harnessAccountSnapshotSchema,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";

import { resolveKiroExecutable } from "./command.js";

const execFileAsync = promisify(execFile);

const DEFAULT_CACHE_TTL_MS = 15_000;
const WHOAMI_TIMEOUT_MS = 5_000;

export interface KiroAccountIdentity {
  readonly email?: string | undefined;
  readonly label?: string | undefined;
}

interface ParsedBreakdown {
  readonly label: string;
  readonly isCredit: boolean;
  readonly used?: number | undefined;
  readonly limit?: number | undefined;
  readonly unit?: string | undefined;
  readonly usedPercent: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)));
}

function normalizeResetIso(raw: unknown): string | undefined {
  const text = nonEmptyString(raw);
  if (!text) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/u.test(text)) {
    const parsed = Date.parse(`${text}T00:00:00.000Z`);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function normalizeUnit(
  resourceType: string | undefined,
  displayName: string | undefined,
): string | undefined {
  if (
    resourceType?.toUpperCase() === "CREDIT" ||
    (displayName !== undefined && /\bcredits?\b/iu.test(displayName))
  ) {
    return "credits";
  }
  if (displayName && displayName.length <= 32) return displayName;
  return undefined;
}

function parseBreakdowns(raw: unknown): ParsedBreakdown[] {
  if (!Array.isArray(raw)) return [];
  const results: ParsedBreakdown[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (item.hasLimit === false) continue;
    const resourceType = nonEmptyString(item.resourceType);
    const displayName = nonEmptyString(item.displayName);
    const label = displayName ?? resourceType ?? "Credits";
    const used = finiteNonNegative(item.used);
    const limit = finiteNonNegative(item.limit);
    const rawPct = finiteNonNegative(item.percentage);
    let usedPercent: number | undefined;
    if (used !== undefined && limit !== undefined && limit > 0) {
      usedPercent = clampPercent((used / limit) * 100);
    } else if (rawPct !== undefined && rawPct <= 100) {
      usedPercent = clampPercent(rawPct);
    }
    if (usedPercent === undefined) continue;
    const isCredit = resourceType?.toUpperCase() === "CREDIT" || /^credits?$/iu.test(label);
    results.push({
      label,
      isCredit,
      ...(used !== undefined ? { used: roundTwo(used) } : {}),
      ...(limit !== undefined && limit > 0 ? { limit: roundTwo(limit) } : {}),
      unit: normalizeUnit(resourceType, displayName),
      usedPercent,
    });
  }
  return results;
}

function sumExtraCreditPools(data: Record<string, unknown>): number {
  let total = 0;
  for (const key of ["bonusCredits", "addOnCredits"] as const) {
    const entries = data[key];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const remaining =
        finiteNonNegative(entry.remaining) ??
        finiteNonNegative(entry.remainingCredits) ??
        finiteNonNegative(entry.balance);
      if (remaining !== undefined) {
        total += remaining;
        continue;
      }
      const limit = finiteNonNegative(entry.limit);
      const used = finiteNonNegative(entry.used) ?? 0;
      if (limit !== undefined && limit > used) {
        total += limit - used;
      }
    }
  }
  return roundTwo(total);
}

/** Projects Kiro's `_kiro/account/getUsage` response into the public Harness account snapshot. */
export function parseKiroAccountUsage(
  raw: unknown,
  identity?: KiroAccountIdentity,
): HarnessAccountSnapshot | null {
  if (!isRecord(raw)) return null;
  if (raw.success === false) return null;
  const data = isRecord(raw.data) ? raw.data : raw;

  const rawPlan = nonEmptyString(data.planName);
  const plan = rawPlan && rawPlan.toLowerCase() !== "unknown" ? rawPlan.slice(0, 128) : undefined;
  const resetsAt = normalizeResetIso(data.billingCycleReset);
  const breakdowns = parseBreakdowns(data.usageBreakdowns);
  const extraBalance = sumExtraCreditPools(data);

  const primary = breakdowns.find((entry) => entry.isCredit) ?? breakdowns[0];
  if (!primary && extraBalance <= 0) return null;

  const periodType: AccountCreditsSnapshot["periodType"] = resetsAt ? "monthly" : "unknown";
  const credits: Record<string, unknown> = {
    periodType,
    ...(primary?.used !== undefined ? { used: primary.used } : {}),
    ...(primary?.limit !== undefined ? { limit: primary.limit } : {}),
    ...(primary?.unit ? { unit: primary.unit } : {}),
    ...(primary ? { usedPercent: primary.usedPercent } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(breakdowns.length > 1
      ? {
          productUsage: breakdowns.map((entry) => ({
            product: entry.label,
            periodType,
            ...(entry.used !== undefined ? { used: entry.used } : {}),
            ...(entry.limit !== undefined ? { limit: entry.limit } : {}),
            ...(entry.unit ? { unit: entry.unit } : {}),
            usagePercent: entry.usedPercent,
            ...(resetsAt ? { resetsAt } : {}),
          })),
        }
      : {}),
    ...(extraBalance > 0 ? { creditBalance: { balance: extraBalance } } : {}),
  };

  const email = nonEmptyString(identity?.email);
  const label = nonEmptyString(identity?.label) ?? email;
  const parsed = harnessAccountSnapshotSchema.safeParse({
    ...(email ? { email } : {}),
    ...(label ? { label } : {}),
    ...(plan ? { plan } : {}),
    credits,
  });
  return parsed.success ? parsed.data : null;
}

/** Parses `kiro-cli whoami --format json` output for non-sensitive account identity. */
export function parseKiroWhoamiJson(stdout: string): KiroAccountIdentity | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isRecord(parsed)) return undefined;
    const email = nonEmptyString(parsed.email);
    const provider = nonEmptyString(parsed.provider);
    const label = email ?? provider;
    if (!email && !label) return undefined;
    return {
      ...(email ? { email } : {}),
      ...(label ? { label } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function readKiroWhoamiIdentity(options: {
  command?: string | undefined;
  environment?: NodeJS.ProcessEnv | undefined;
  cwd: string;
}): Promise<KiroAccountIdentity | undefined> {
  try {
    const env = options.environment ?? process.env;
    const executable = resolveKiroExecutable({
      ...(options.command ? { command: options.command } : {}),
      environment: env,
    });
    const invocation = commandInvocation(
      executable,
      ["whoami", "--format", "json"],
      env,
      process.platform,
    );
    const { stdout } = await execFileAsync(invocation.command, invocation.arguments, {
      cwd: options.cwd,
      env,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      timeout: WHOAMI_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      encoding: "utf8",
    });
    return parseKiroWhoamiJson(stdout);
  } catch {
    return undefined;
  }
}

export interface KiroAccountUsageCacheOptions {
  readonly fetchSnapshot: () => Promise<HarnessAccountSnapshot | null>;
  readonly ttlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

/** Bounded read-only cache for Kiro account quota with auth-switch invalidation. */
export class KiroAccountUsageCache {
  readonly #fetchSnapshot: () => Promise<HarnessAccountSnapshot | null>;
  readonly #ttlMs: number;
  readonly #now: () => number;
  #cached: { snapshot: HarnessAccountSnapshot | null; expiresAt: number } | undefined;
  #inFlight: { generation: number; promise: Promise<HarnessAccountSnapshot | null> } | undefined;
  #generation = 0;
  #closed = false;

  constructor(options: KiroAccountUsageCacheOptions) {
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
    const promise = this.#fetchSnapshot()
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

    this.#inFlight = { generation, promise };
    return promise;
  }

  invalidate(): void {
    this.#generation += 1;
    this.#cached = undefined;
    this.#inFlight = undefined;
  }

  close(): void {
    this.#closed = true;
    this.invalidate();
  }
}
