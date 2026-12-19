import { describe, expect, it, vi } from "vitest";

import {
  KiroAdapter,
  parseKiroAccountUsage,
  parseKiroWhoamiJson,
  type KiroAcpTransportLike,
} from "../src/index.js";

describe("Kiro CLI account usage", () => {
  it("projects _kiro/account/getUsage and whoami identity into HarnessAccountSnapshot", () => {
    const identity = parseKiroWhoamiJson(
      JSON.stringify({
        accountType: "SocialGoogle",
        provider: "Google",
        email: "dev@example.com",
      }),
    );
    const snapshot = parseKiroAccountUsage(
      {
        success: true,
        data: {
          planName: "KIRO FREE",
          billingCycleReset: "2027-01-01",
          overagesEnabled: false,
          isEnterprise: false,
          usageBreakdowns: [
            {
              resourceType: "CREDIT",
              displayName: "Credits",
              used: 12.39,
              limit: 50,
              percentage: 24,
              hasLimit: true,
            },
          ],
          bonusCredits: [{ remaining: 5.5 }],
          addOnCredits: [],
        },
      },
      identity,
    );

    expect(snapshot).toEqual({
      email: "dev@example.com",
      label: "dev@example.com",
      plan: "KIRO FREE",
      credits: {
        periodType: "monthly",
        used: 12.39,
        limit: 50,
        unit: "credits",
        usedPercent: 25,
        resetsAt: "2027-01-01T00:00:00.000Z",
        creditBalance: { balance: 5.5 },
      },
    });
  });

  it("returns null when Kiro reports failure or no bounded breakdowns", () => {
    expect(parseKiroAccountUsage({ success: false, data: {} })).toBeNull();
    expect(
      parseKiroAccountUsage({
        success: true,
        data: {
          planName: "KIRO ENTERPRISE",
          usageBreakdowns: [{ displayName: "Credits", hasLimit: false, used: 0, limit: 0 }],
        },
      }),
    ).toBeNull();
  });

  it("caches inspectAccount results, refreshes on demand, and returns null after close", async () => {
    let calls = 0;
    const closeTransport = vi.fn(async () => undefined);
    const createTransport = (): KiroAcpTransportLike => ({
      sessionId: "unused",
      inspect: vi.fn(async () => ({})),
      open: vi.fn(async () => {
        throw new Error("not used");
      }),
      setConfigOption: vi.fn(async () => ({})),
      runTurn: vi.fn(async () => ({})),
      cancel: vi.fn(async () => undefined),
      compact: vi.fn(async () => ({})),
      sendExtensionRequest: vi.fn(async () => ({})),
      queryAccountUsage: vi.fn(async () => {
        calls += 1;
        return {
          success: true,
          data: {
            planName: "KIRO PRO",
            billingCycleReset: "2027-02-01",
            usageBreakdowns: [
              {
                resourceType: "CREDIT",
                displayName: "Credits",
                used: calls === 1 ? 10 : 20,
                limit: 100,
                hasLimit: true,
              },
            ],
          },
        };
      }),
      close: closeTransport,
    });

    const adapter = new KiroAdapter(
      {},
      {
        inspectInstallation: () => undefined,
        createTransport,
        readWhoami: async () => ({ email: "pro@example.com", label: "pro@example.com" }),
      },
    );

    const first = await adapter.inspectAccount();
    expect(first?.credits?.usedPercent).toBe(10);
    expect(adapter.credits()?.usedPercent).toBe(10);
    expect(closeTransport).toHaveBeenCalledTimes(1);

    // Cached read does not spawn another transport.
    const cached = await adapter.inspectAccount();
    expect(cached?.credits?.usedPercent).toBe(10);
    expect(calls).toBe(1);

    // Explicit refresh queries upstream again.
    const refreshed = await adapter.inspectAccount({ refresh: true });
    expect(refreshed?.credits?.usedPercent).toBe(20);
    expect(calls).toBe(2);

    await adapter.close();
    expect(adapter.credits()).toBeNull();
    expect(await adapter.inspectAccount()).toBeNull();
  });
});
