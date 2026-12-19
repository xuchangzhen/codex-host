import { describe, expect, it } from "vitest";

import { parseZcodeBalanceSnapshot } from "../src/index.js";

describe("ZCode account balance quota", () => {
  it("projects Start Plan token buckets with explicit token unit scaling", () => {
    const nowSec = Math.floor(Date.UTC(2026, 11, 19, 12, 0, 0) / 1_000);
    const expSec = nowSec + 86_400 * 5;
    const snapshot = parseZcodeBalanceSnapshot(
      {
        server_time: nowSec,
        plans: [
          {
            plan_id: "zcode-start-plan",
            name: "Start Plan",
            status: "active",
            ends_at: expSec,
          },
        ],
        balances: [
          {
            plan_id: "zcode-start-plan",
            show_name: "Start Plan",
            unit_type: "token",
            meter: "model_usage",
            total_units: 100_000_000,
            used_units: 5_460_000,
            remaining_units: 94_540_000,
            available_units: 94_540_000,
            expires_at: expSec,
          },
        ],
      },
      { label: "zcode-user" },
    );

    expect(snapshot).toEqual({
      label: "zcode-user",
      plan: "Start Plan",
      credits: {
        periodType: "unknown",
        used: 5.46,
        limit: 100,
        unit: "M tokens",
        usedPercent: 5,
        resetsAt: new Date(expSec * 1_000).toISOString(),
      },
    });
  });

  it("returns null for enterprise displayMode instead of rendering zero", () => {
    expect(
      parseZcodeBalanceSnapshot({
        displayMode: "enterprise",
        balances: [{ total_units: 1000, remaining_units: 0, unit_type: "token" }],
      }),
    ).toBeNull();
  });
});
