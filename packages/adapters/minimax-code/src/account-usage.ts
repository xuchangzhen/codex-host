import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  harnessAccountSnapshotSchema,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";

import { dataRoot } from "./installation.js";

const DEFAULT_CACHE_TTL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 8_000;

const AGENT_HOSTS: Readonly<Record<"cn" | "en", string>> = {
  cn: "https://agent.minimax.cn",
  en: "https://agent.minimax.io",
};

const PLATFORM_HOSTS: Readonly<Record<"cn" | "en", string>> = {
  cn: "https://www.minimaxi.com",
  en: "https://platform.minimax.io",
};

export interface MiniMaxQuotaWindow {
  readonly remainingPercent: number | "unlimited";
  readonly resetsAt?: string | undefined;
}

export interface MiniMaxCodingPlanQuota {
  readonly fiveHour?: MiniMaxQuotaWindow | undefined;
  readonly weekly?: MiniMaxQuotaWindow | undefined;
}

export interface MiniMaxCloudCreditsSummary {
  readonly remaining: number;
  readonly granted: number;
  readonly consumed: number;
  readonly earliestExpireAt?: string | undefined;
  readonly rows: number;
}

interface NativeMiniMaxOAuthToken {
  readonly region: "cn" | "en";
  readonly accessToken: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)));
}

function md5(text: string): string {
  return createHash("md5").update(text).digest("hex");
}

function parseRemainingWindow(
  entry: Record<string, unknown>,
  kind: "interval" | "weekly",
  nowMs: number,
): MiniMaxQuotaWindow | undefined {
  const prefix = `current_${kind}`;
  const remainsMs = finiteNumber(
    entry[kind === "interval" ? "remains_time" : "weekly_remains_time"],
  );
  const resetsAt =
    remainsMs !== undefined && remainsMs > 0
      ? new Date(nowMs + Math.floor(remainsMs)).toISOString()
      : undefined;

  if (finiteNumber(entry[`${prefix}_status`]) === 3) {
    return { remainingPercent: "unlimited", ...(resetsAt ? { resetsAt } : {}) };
  }

  const direct = finiteNumber(entry[`${prefix}_remaining_percent`]);
  if (direct !== undefined && direct >= 0 && direct <= 100) {
    return { remainingPercent: direct, ...(resetsAt ? { resetsAt } : {}) };
  }

  const total = finiteNumber(entry[`${prefix}_total_count`]);
  const remainingCount = finiteNumber(entry[`${prefix}_usage_count`]);
  if (total !== undefined && total > 0 && remainingCount !== undefined && remainingCount >= 0) {
    const pct = Math.min(100, Math.max(0, (remainingCount / total) * 100));
    return { remainingPercent: pct, ...(resetsAt ? { resetsAt } : {}) };
  }
  return undefined;
}

/** Parses MiniMax `/v1/api/openplatform/coding_plan/remains` response. */
export function parseMiniMaxCodingPlanRemains(
  payload: unknown,
  nowMs = Date.now(),
): MiniMaxCodingPlanQuota | null {
  if (!isRecord(payload)) return null;
  const baseResp = isRecord(payload.base_resp) ? payload.base_resp : undefined;
  const statusCode = finiteNumber(baseResp?.status_code);
  if (statusCode !== undefined && statusCode !== 0) return null;

  const data = isRecord(payload.data) ? payload.data : payload;
  const rawRemains = Array.isArray(data.model_remains) ? data.model_remains : [];
  const entries = rawRemains.filter(isRecord);
  if (entries.length === 0) return null;

  const selected =
    entries.find((item) => nonEmptyString(item.model_name)?.toLowerCase() === "general") ??
    entries.find((item) => {
      const name = nonEmptyString(item.model_name)?.toLowerCase() ?? "";
      return name.length > 0 && !/video|speech|music|image/iu.test(name);
    }) ??
    entries[0]!;

  const fiveHour = parseRemainingWindow(selected, "interval", nowMs);
  const weekly = parseRemainingWindow(selected, "weekly", nowMs);
  if (!fiveHour && !weekly) return null;
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
  };
}

/**
 * Parses MiniMax Cloud `/minimax-cloud/api/v1/credit/details` ledger response.
 * Sums `details[].remaining_amount` / `granted_amount` / `consumed_amount` strings;
 * `total_count` is the record count, never the credit balance.
 */
export function parseMiniMaxCloudCredits(
  payload: unknown,
  nowMs = Date.now(),
): MiniMaxCloudCreditsSummary | null {
  if (!isRecord(payload)) return null;
  const baseResp = isRecord(payload.base_resp) ? payload.base_resp : undefined;
  const statusCode = finiteNumber(baseResp?.status_code);
  if (statusCode !== undefined && statusCode !== 0) return null;

  const rawDetails = Array.isArray(payload.details)
    ? payload.details
    : isRecord(payload.data) && Array.isArray(payload.data.details)
      ? payload.data.details
      : null;
  if (!rawDetails) return null;

  let remaining = 0;
  let granted = 0;
  let consumed = 0;
  let rows = 0;
  let earliestExpireMs: number | undefined;

  for (const item of rawDetails) {
    if (!isRecord(item)) continue;
    const exp = finiteNumber(item.expire_at_ms);
    if (exp !== undefined && exp > 0 && exp <= nowMs) continue;
    const rem = finiteNumber(item.remaining_amount);
    if (rem === undefined || rem < 0) continue;
    const grant = finiteNumber(item.granted_amount);
    const used = finiteNumber(item.consumed_amount);
    remaining += rem;
    if (grant !== undefined && grant >= 0) granted += grant;
    if (used !== undefined && used >= 0) consumed += used;
    if (
      exp !== undefined &&
      exp > nowMs &&
      (earliestExpireMs === undefined || exp < earliestExpireMs)
    ) {
      earliestExpireMs = exp;
    }
    rows += 1;
  }

  if (rows === 0) return null;
  return {
    remaining: roundTwo(remaining),
    granted: roundTwo(granted),
    consumed: roundTwo(consumed),
    ...(earliestExpireMs !== undefined
      ? { earliestExpireAt: new Date(earliestExpireMs).toISOString() }
      : {}),
    rows,
  };
}

export function buildMiniMaxAccountSnapshot(input: {
  codingPlan?: MiniMaxCodingPlanQuota | null | undefined;
  cloudCredits?: MiniMaxCloudCreditsSummary | null | undefined;
  email?: string | undefined;
  label?: string | undefined;
  plan?: string | undefined;
}): HarnessAccountSnapshot | null {
  const { codingPlan, cloudCredits } = input;
  const hasCreditBalance = Boolean(cloudCredits && cloudCredits.remaining > 0);
  const creditBalance = hasCreditBalance ? { balance: cloudCredits!.remaining } : undefined;

  let credits: Record<string, unknown> | undefined;

  if (codingPlan) {
    const productUsage: Array<Record<string, unknown>> = [];
    let primaryUsedPercent: number | undefined;
    let primaryPeriodType: AccountCreditsSnapshot["periodType"] = "unknown";
    let primaryResetsAt: string | undefined;
    let allUnlimited = true;

    const addWindow = (
      window: MiniMaxQuotaWindow | undefined,
      periodType: "five_hour" | "weekly",
      product: string,
    ) => {
      if (!window) return;
      if (window.remainingPercent === "unlimited") return;
      allUnlimited = false;
      const usedPercent = clampPercent(100 - window.remainingPercent);
      if (primaryUsedPercent === undefined) {
        primaryUsedPercent = usedPercent;
        primaryPeriodType = periodType;
        primaryResetsAt = window.resetsAt;
      }
      productUsage.push({
        product,
        periodType,
        usagePercent: usedPercent,
        ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
      });
    };

    addWindow(codingPlan.fiveHour, "five_hour", "5-hour window");
    addWindow(codingPlan.weekly, "weekly", "Weekly window");

    if (primaryUsedPercent !== undefined) {
      credits = {
        periodType: primaryPeriodType,
        usedPercent: primaryUsedPercent,
        ...(primaryResetsAt ? { resetsAt: primaryResetsAt } : {}),
        ...(productUsage.length > 1 ? { productUsage } : {}),
        ...(creditBalance ? { creditBalance } : {}),
      };
    } else if (allUnlimited) {
      credits = {
        periodType: codingPlan.fiveHour ? "five_hour" : "weekly",
        creditBalance: { unlimited: true },
        ...((codingPlan.fiveHour?.resetsAt ?? codingPlan.weekly?.resetsAt)
          ? { resetsAt: codingPlan.fiveHour?.resetsAt ?? codingPlan.weekly?.resetsAt }
          : {}),
      };
    }
  }

  if (!credits && cloudCredits) {
    if (cloudCredits.granted > 0) {
      const used = roundTwo(Math.max(0, cloudCredits.granted - cloudCredits.remaining));
      const usedPercent = clampPercent((used / cloudCredits.granted) * 100);
      credits = {
        periodType: "unknown",
        used,
        limit: cloudCredits.granted,
        unit: "credits",
        usedPercent,
        ...(cloudCredits.earliestExpireAt ? { resetsAt: cloudCredits.earliestExpireAt } : {}),
        ...(creditBalance ? { creditBalance } : {}),
      };
    } else if (creditBalance) {
      credits = {
        periodType: "unknown",
        creditBalance,
        ...(cloudCredits.earliestExpireAt ? { resetsAt: cloudCredits.earliestExpireAt } : {}),
      };
    }
  }

  if (!credits) return null;

  const email = nonEmptyString(input.email);
  const label = nonEmptyString(input.label) ?? email;
  const plan = nonEmptyString(input.plan);

  const parsed = harnessAccountSnapshotSchema.safeParse({
    ...(email ? { email } : {}),
    ...(label ? { label } : {}),
    ...(plan ? { plan: plan.slice(0, 128) } : {}),
    credits,
  });
  return parsed.success ? parsed.data : null;
}

function resolveRegionFromEnvironment(env: NodeJS.ProcessEnv): "cn" | "en" {
  const host = (env.MINIMAX_API_HOST ?? env.MCODE_PROVIDER_BASE_URL ?? "").toLowerCase();
  if (host.includes("minimax.io")) return "en";
  if (host.includes("minimaxi.com") || host.includes("minimax.cn")) return "cn";
  const region = (env.MINIMAX_REGION ?? "").trim().toLowerCase();
  if (region === "global" || region === "en" || region === "intl") return "en";
  return "cn";
}

async function readNativeOAuthTokens(
  root: string,
  nowMs: number,
): Promise<NativeMiniMaxOAuthToken[]> {
  const results: NativeMiniMaxOAuthToken[] = [];
  for (const region of ["cn", "en"] as const) {
    const dir = path.join(root, "auth", "prod", region, "mcode-public");
    try {
      const stateRaw = await readFile(path.join(dir, "auth-state.json"), "utf8");
      const state: unknown = JSON.parse(stateRaw);
      if (!isRecord(state) || state.status !== "authenticated") continue;
      const stateExpires = finiteNumber(state.expiresAtMs);
      if (stateExpires !== undefined && stateExpires <= nowMs) continue;

      const authRaw = await readFile(path.join(dir, "auth.json"), "utf8");
      const auth: unknown = JSON.parse(authRaw);
      if (!isRecord(auth) || !isRecord(auth.records)) continue;
      for (const rec of Object.values(auth.records)) {
        if (!isRecord(rec)) continue;
        const token = nonEmptyString(rec.accessToken);
        const exp = finiteNumber(rec.expiresAtMs);
        if (!token) continue;
        if (exp !== undefined && exp <= nowMs) continue;
        results.push({ region, accessToken: token });
        break;
      }
    } catch {
      // Missing or unreadable auth slot for this region.
    }
  }
  return results;
}

function combinedSignal(outer: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return outer ? AbortSignal.any([outer, timeout]) : timeout;
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string | URL,
  init: RequestInit,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const response = await fetchImpl(url, {
    ...init,
    signal: combinedSignal(signal, REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function fetchMatrixJson(
  fetchImpl: typeof fetch,
  region: "cn" | "en",
  accessToken: string,
  pathname: string,
  body: Record<string, unknown> | undefined,
  realUserID: string | undefined,
  nowMs: number,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const url = new URL(pathname, AGENT_HOSTS[region]);
  const lang = region === "cn" ? "zh" : "en";
  url.search = new URLSearchParams({
    device_platform: "web",
    biz_id: "3",
    app_id: "3001",
    version_code: "22201",
    unix: String(nowMs),
    timezone_offset: String(new Date(nowMs).getTimezoneOffset() * -60),
    sys_language: lang,
    lang,
    device_id: "0",
    user_id: realUserID ?? "0",
    client: "desktop",
    region,
    is_desktop: "1",
  }).toString();

  const bodyStr = body === undefined ? "" : JSON.stringify(body);
  const ts = Math.floor(nowMs / 1_000);
  return fetchJson(
    fetchImpl,
    url,
    {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        yy: md5(
          `${encodeURIComponent(`${url.pathname}${url.search}`)}_${bodyStr || "{}"}${md5(String(nowMs))}ooui`,
        ),
        "x-timestamp": String(ts),
        "x-signature": md5(`${ts}I*7Cf%WZ#S&%1RlZJ&C2${bodyStr}`),
      },
      ...(bodyStr ? { body: bodyStr } : {}),
    },
    signal,
  );
}

export async function fetchMiniMaxAccountSnapshot(options: {
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<HarnessAccountSnapshot | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const env = options.environment;

  // 1. Active API key override (slot or env): query Coding Plan Remains directly.
  const apiKey = nonEmptyString(env.MCODE_PROVIDER_API_KEY) ?? nonEmptyString(env.MINIMAX_API_KEY);
  if (apiKey) {
    const region = resolveRegionFromEnvironment(env);
    const url = new URL("/v1/api/openplatform/coding_plan/remains", PLATFORM_HOSTS[region]);
    const payload = await fetchJson(
      fetchImpl,
      url,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
      },
      options.signal,
    ).catch(() => null);
    const codingPlan = parseMiniMaxCodingPlanRemains(payload, now());
    if (codingPlan) {
      return buildMiniMaxAccountSnapshot({
        codingPlan,
        plan: "Coding Plan",
      });
    }
    return null;
  }

  // 2. Native mcode OAuth store (~/.minimax/auth/prod/{cn,en}/mcode-public/).
  let root: string;
  try {
    root = dataRoot(env, options.cwd ?? process.cwd());
  } catch {
    return null;
  }
  const tokens = await readNativeOAuthTokens(root, now());
  if (tokens.length === 0) return null;

  for (const token of tokens) {
    if (options.signal?.aborted) return null;
    const tsNow = now();
    const userInfoRaw = await fetchMatrixJson(
      fetchImpl,
      token.region,
      token.accessToken,
      "/v1/api/user/info",
      undefined,
      undefined,
      tsNow,
      options.signal,
    ).catch(() => null);

    const userRoot = isRecord(userInfoRaw)
      ? isRecord(userInfoRaw.data)
        ? userInfoRaw.data
        : userInfoRaw
      : undefined;
    const userInfo = isRecord(userRoot?.userInfo)
      ? userRoot.userInfo
      : isRecord(userRoot?.user_info)
        ? userRoot.user_info
        : undefined;
    const realUserID =
      nonEmptyString(userInfo?.realUserID) ?? nonEmptyString(userInfo?.real_user_id);
    const nickname =
      nonEmptyString(userInfo?.nickName) ??
      nonEmptyString(userInfo?.nickname) ??
      nonEmptyString(userInfo?.name);
    const email = nonEmptyString(userInfo?.email);

    let hasTokenPlan: boolean | undefined;
    let groupId: string | undefined;
    let tier: string | undefined;

    if (realUserID) {
      const extraRaw = await fetchMatrixJson(
        fetchImpl,
        token.region,
        token.accessToken,
        "/matrix/api/v1/user/get_user_extra_info",
        {},
        realUserID,
        now(),
        options.signal,
      ).catch(() => null);
      const extraData = isRecord(extraRaw)
        ? isRecord(extraRaw.data)
          ? extraRaw.data
          : extraRaw
        : undefined;
      const workspaces = Array.isArray(extraData?.workspaces) ? extraData.workspaces : [];
      const personalWorkspace = workspaces.find(
        (entry) => isRecord(entry) && entry.workspace_type === 0,
      );
      if (isRecord(personalWorkspace)) {
        if (typeof personalWorkspace.has_token_plan === "boolean") {
          hasTokenPlan = personalWorkspace.has_token_plan;
        }
        groupId = nonEmptyString(personalWorkspace.op_group_id);
        tier = nonEmptyString(personalWorkspace.token_plan_tier);

        const wsId = personalWorkspace.workspace_id;
        if (
          (typeof wsId === "number" && Number.isFinite(wsId) && wsId >= 0) ||
          nonEmptyString(wsId) !== undefined
        ) {
          const membershipRaw = await fetchMatrixJson(
            fetchImpl,
            token.region,
            token.accessToken,
            "/matrix/api/v1/commerce/get_membership_info",
            { workspace_id: wsId },
            realUserID,
            now(),
            options.signal,
          ).catch(() => null);
          const memData = isRecord(membershipRaw)
            ? isRecord(membershipRaw.data)
              ? membershipRaw.data
              : membershipRaw
            : undefined;
          if (typeof memData?.has_token_plan === "boolean") {
            hasTokenPlan = memData.has_token_plan;
          }
          groupId = groupId ?? nonEmptyString(memData?.op_group_id);
          tier = nonEmptyString(memData?.token_plan_tier) ?? tier;
        }
      }
    }

    const [codingPlan, cloudCredits] = await Promise.all([
      hasTokenPlan === true && groupId
        ? (() => {
            const remainsUrl = new URL(
              "/v1/api/openplatform/coding_plan/remains",
              PLATFORM_HOSTS[token.region],
            );
            remainsUrl.searchParams.set("business", "Agent");
            remainsUrl.searchParams.set("device_platform", "desktop");
            return fetchJson(
              fetchImpl,
              remainsUrl,
              {
                method: "GET",
                headers: {
                  Accept: "application/json",
                  Authorization: `Bearer ${token.accessToken}`,
                  "X-Group-Id": groupId,
                },
              },
              options.signal,
            )
              .then((payload) => parseMiniMaxCodingPlanRemains(payload, now()))
              .catch(() => null);
          })()
        : Promise.resolve(null),
      fetchJson(
        fetchImpl,
        new URL("/minimax-cloud/api/v1/credit/details", AGENT_HOSTS[token.region]),
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${token.accessToken}`,
          },
        },
        options.signal,
      )
        .then((payload) => parseMiniMaxCloudCredits(payload, now()))
        .catch(() => null),
    ]);

    const snapshot = buildMiniMaxAccountSnapshot({
      codingPlan,
      cloudCredits,
      email,
      label: nickname ?? email,
      plan: tier ?? (codingPlan ? "Coding Plan" : cloudCredits ? "MiniMax Cloud" : undefined),
    });
    if (snapshot) return snapshot;
  }

  return null;
}

export class MiniMaxAccountUsageCache {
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
