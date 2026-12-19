import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MiniMaxCodeAdapter } from "../src/adapter.js";
import {
  buildMiniMaxAccountSnapshot,
  parseMiniMaxCloudCredits,
  parseMiniMaxCodingPlanRemains,
} from "../src/account-usage.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("MiniMax Code account usage", () => {
  it("parses Coding Plan 5-hour and weekly quota windows", () => {
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    const codingPlan = parseMiniMaxCodingPlanRemains(
      {
        base_resp: { status_code: 0 },
        model_remains: [
          {
            model_name: "general",
            current_interval_remaining_percent: 72,
            remains_time: 3_600_000,
            current_weekly_remaining_percent: 85,
            weekly_remains_time: 86_400_000,
          },
        ],
      },
      now,
    );

    const snapshot = buildMiniMaxAccountSnapshot({
      codingPlan,
      plan: "Coding Plan Pro",
      label: "minimax-dev",
    });

    expect(snapshot).toEqual({
      label: "minimax-dev",
      plan: "Coding Plan Pro",
      credits: {
        periodType: "five_hour",
        usedPercent: 28,
        resetsAt: new Date(now + 3_600_000).toISOString(),
        productUsage: [
          {
            product: "5-hour window",
            periodType: "five_hour",
            usagePercent: 28,
            resetsAt: new Date(now + 3_600_000).toISOString(),
          },
          {
            product: "Weekly window",
            periodType: "weekly",
            usagePercent: 15,
            resetsAt: new Date(now + 86_400_000).toISOString(),
          },
        ],
      },
    });
  });

  it("sums MiniMax Cloud credit/details remaining_amount strings and ignores expired rows", () => {
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    const summary = parseMiniMaxCloudCredits(
      {
        base_resp: { status_code: 0 },
        total_count: 3,
        details: [
          {
            remaining_amount: "1000.00",
            granted_amount: "1000.00",
            consumed_amount: "0.00",
            expire_at_ms: now + 86_400_000 * 10,
          },
          {
            remaining_amount: "250.50",
            granted_amount: "400.00",
            consumed_amount: "149.50",
            expire_at_ms: now + 86_400_000 * 3,
          },
          {
            remaining_amount: "999.00",
            granted_amount: "999.00",
            consumed_amount: "0.00",
            expire_at_ms: now - 1_000,
          },
        ],
      },
      now,
    );

    expect(summary).toEqual({
      remaining: 1250.5,
      granted: 1400,
      consumed: 149.5,
      earliestExpireAt: new Date(now + 86_400_000 * 3).toISOString(),
      rows: 2,
    });
  });

  it("reads native mcode OAuth credentials and queries cloud credits and membership", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "minimax-account-test-"));
    tempDirs.push(root);
    const authDir = path.join(root, "auth", "prod", "cn", "mcode-public");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      path.join(authDir, "auth-state.json"),
      JSON.stringify({
        schemaVersion: 2,
        status: "authenticated",
        region: "cn",
        expiresAtMs: Date.now() + 3_600_000,
      }),
    );
    writeFileSync(
      path.join(authDir, "auth.json"),
      JSON.stringify({
        schemaVersion: 2,
        records: {
          "com.minimax.mcode.oauth.prod.cn\u0000acct": {
            accessToken: "test-oauth-token",
            expiresAtMs: Date.now() + 3_600_000,
          },
        },
      }),
    );

    const fetchMock = vi.fn(async (input: string | URL) => {
      const href = String(input);
      if (href.includes("/v1/api/user/info")) {
        return new Response(
          JSON.stringify({
            data: { userInfo: { realUserID: "u-1", nickName: "测试用户" } },
          }),
          { status: 200 },
        );
      }
      if (href.includes("/matrix/api/v1/user/get_user_extra_info")) {
        return new Response(
          JSON.stringify({
            data: {
              workspaces: [{ workspace_type: 0, workspace_id: 0, has_token_plan: false }],
            },
          }),
          { status: 200 },
        );
      }
      if (href.includes("/matrix/api/v1/commerce/get_membership_info")) {
        return new Response(
          JSON.stringify({ data: { has_token_plan: false, op_group_id: "g-1" } }),
          { status: 200 },
        );
      }
      if (href.includes("/minimax-cloud/api/v1/credit/details")) {
        return new Response(
          JSON.stringify({
            base_resp: { status_code: 0 },
            total_count: 1,
            details: [
              {
                remaining_amount: "800.00",
                granted_amount: "1000.00",
                consumed_amount: "200.00",
                expire_at_ms: Date.now() + 86_400_000,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const adapter = new MiniMaxCodeAdapter({ MINIMAX_DATA_DIR: root }, undefined, {
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const snapshot = await adapter.inspectAccount();
    expect(snapshot).toMatchObject({
      label: "测试用户",
      plan: "MiniMax Cloud",
      credits: {
        used: 200,
        limit: 1000,
        unit: "credits",
        usedPercent: 20,
        creditBalance: { balance: 800 },
      },
    });
    expect(adapter.credits()?.usedPercent).toBe(20);

    await adapter.close();
    expect(adapter.credits()).toBeNull();
    expect(await adapter.inspectAccount()).toBeNull();
  });
});
