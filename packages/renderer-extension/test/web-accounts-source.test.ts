// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import type {
  CodexAccountListResult,
  HarnessAuthStatus,
  HarnessId,
} from "@codexhost/shared-contracts";

import { createWebAccountsSource, webAccountsServerCall } from "../src/web-accounts-source.js";
import {
  createAccountsSettingsPage,
  type AccountsHostsSource,
  type RendererCodexAccountClient,
} from "../src/settings/accounts-page.js";
import {
  clearAccountsPageSnapshot,
  clearPausedAccountProbes,
} from "../src/settings/accounts-cache.js";
import { rendererSettingsMessages } from "../src/settings/localization.js";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function makeAccountClient(options: {
  email: string;
  harnessEmail?: string;
}): RendererCodexAccountClient {
  const listResult: CodexAccountListResult = {
    phase: "ready",
    revision: 1,
    instanceId: `inst-${options.email}`,
    currentAccountId: `acc-${options.email}`,
    accounts: [
      {
        accountId: `acc-${options.email}`,
        email: options.email,
        label: options.email,
        planType: "plus",
      },
    ],
  };
  return {
    listCodexAccounts: vi.fn(async () => listResult),
    inspectCodexAccountUsage: vi.fn(async () => ({
      accountId: `acc-${options.email}`,
      freshness: "live" as const,
      observedAt: "2026-12-19T08:00:00.000Z",
      accountCredits: {
        usedPercent: 20,
        resetsAt: new Date(Date.now() + 3600_000).toISOString(),
        periodType: "fiveHour" as const,
      },
    })),
    listHarnessPlugins: vi.fn(async () => ({ plugins: [] })),
    listHarnessAccountSources: vi.fn(async () => ({
      sources: options.harnessEmail
        ? [{ harnessId: "antigravity" as HarnessId, harnessName: "Antigravity CLI" }]
        : [],
    })),
    inspectHarnessAccount: vi.fn(async () => ({
      harnessId: "antigravity" as HarnessId,
      harnessName: "Antigravity CLI",
      account: options.harnessEmail
        ? {
            email: options.harnessEmail,
            label: options.harnessEmail,
            plan: "AI Pro",
            credits: {
              usedPercent: 10,
              resetsAt: new Date(Date.now() + 3600_000).toISOString(),
              periodType: "fiveHour" as const,
            },
          }
        : null,
    })),
    harnessAuth: vi.fn(async ({ harnessId }): Promise<HarnessAuthStatus> => ({
      harnessId,
      mode: "single-slot",
      authenticated: true,
      activeAccountId: `slot-${options.email}`,
      accounts: [],
      methods: [],
    })),
  };
}

describe("web accounts source and multi-host Accounts & Quota page", () => {
  it("preserves hostCode from remote error envelopes on webAccountsServerCall", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        result: {
          ok: false,
          error: {
            code: "remote/request-failed",
            message: "External client active",
            details: { httpStatus: 500, hostCode: -32089 },
          },
        },
      }),
    }));
    vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => bytes.fill(1) });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        webAccountsServerCall("codexhost/remote-peers/accounts", {}),
      ).rejects.toMatchObject({
        message: "External client active",
        code: -32089,
        jsonRpcCode: -32089,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lists enabled peers + localHostName and forwards allowlisted methods only", async () => {
    const localClient = makeAccountClient({ email: "local@example.com" });
    const call = vi.fn(async (method: string, args: Record<string, unknown>) => {
      if (method === "codexhost/remote-peers/list") {
        return {
          localHostName: "Mac Studio",
          peers: [
            {
              hostId: "remote-peer:m73",
              name: "M73",
              color: "blue",
              state: "connected",
              enabled: true,
            },
            {
              hostId: "remote-peer:disabled",
              name: "Disabled",
              state: "disabled",
              enabled: false,
            },
          ],
        };
      }
      if (method === "codexhost/remote-peers/accounts") {
        return {
          version: 2,
          phase: "ready",
          revision: 1,
          instanceId: "remote-inst",
          currentAccountId: "r-1",
          accounts: [
            {
              accountId: "r-1",
              email: "remote@example.com",
              label: "remote@example.com",
              planType: "pro",
            },
          ],
        };
      }
      return args;
    });

    const source = createWebAccountsSource({
      localClient,
      localDiagnostics: () => null,
      call,
    });

    await expect(source.listHosts()).resolves.toEqual({
      localHostName: "Mac Studio",
      peers: [
        {
          hostId: "remote-peer:m73",
          label: "M73",
          color: "blue",
          state: "connected",
        },
      ],
    });

    const remoteClient = source.getClient("remote-peer:m73");
    expect(remoteClient).not.toBeNull();
    const list = await remoteClient!.listCodexAccounts();
    expect(list.accounts[0]?.email).toBe("remote@example.com");
    expect(call).toHaveBeenCalledWith(
      "codexhost/remote-peers/accounts",
      {
        peerId: "m73",
        method: "codexhost/account/list",
        params: {},
      },
      undefined,
    );
  });

  it("renders host tabs and both local and remote accounts in All view, handling offline peers", async () => {
    clearAccountsPageSnapshot(document, "local");
    clearAccountsPageSnapshot(document, "remote-peer:m73");
    clearAccountsPageSnapshot(document, "remote-peer:offline");
    clearPausedAccountProbes(document, "local");

    const localClient = makeAccountClient({ email: "local@example.com" });
    const remoteClient = makeAccountClient({
      email: "m73@example.com",
      harnessEmail: "m73-ag@example.com",
    });
    const offlineClient = makeAccountClient({ email: "should-not-load@example.com" });

    const hosts: AccountsHostsSource = {
      listHosts: async () => ({
        localHostName: "Dev Mac",
        peers: [
          { hostId: "remote-peer:m73", label: "M73", color: "blue", state: "connected" },
          { hostId: "remote-peer:offline", label: "ThinkBook", color: "purple", state: "offline" },
        ],
      }),
      getClient: (hostId) => {
        if (hostId === "local") return localClient;
        if (hostId === "remote-peer:m73") return remoteClient;
        if (hostId === "remote-peer:offline") return offlineClient;
        return null;
      },
      getDiagnostics: () => null,
    };

    const page = createAccountsSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => localClient,
      () => null,
      { hosts },
    );
    const content = document.createElement("div");
    document.body.append(content);
    const controller = new AbortController();
    const cleanup = page.mount({
      content,
      signal: controller.signal,
      runLatest: (op, handlers) => {
        void op().then(handlers.success, handlers.failure);
      },
    });

    try {
      await flushMicrotasks();

      const tabs = [...content.querySelectorAll<HTMLButtonElement>("[data-accounts-host-tab]")];
      expect(tabs.map((tab) => tab.dataset.accountsHostTab)).toEqual([
        "__all__",
        "local",
        "remote-peer:m73",
        "remote-peer:offline",
      ]);
      expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
      expect(tabs[1]?.textContent).toContain("Dev Mac");
      expect(tabs[2]?.textContent).toContain("M73");
      expect(tabs[3]?.textContent).toContain("ThinkBook");

      // Both local and online remote accounts appear in All view.
      expect(content.textContent).toContain("local@example.com");
      expect(content.textContent).toContain("m73@example.com");
      expect(content.textContent).toContain("m73-ag@example.com");
      // Offline remote peer never triggers live network calls and displays offline notice.
      expect(offlineClient.listCodexAccounts).not.toHaveBeenCalled();
      expect(content.textContent).toContain("该主机当前离线");

      // Switch to M73 single-host tab.
      tabs[2]!.click();
      await flushMicrotasks();
      expect(
        content
          .querySelector<HTMLButtonElement>('[data-accounts-host-tab="remote-peer:m73"]')
          ?.getAttribute("aria-selected"),
      ).toBe("true");
      expect(content.textContent).toContain("m73@example.com");
      expect(content.textContent).not.toContain("local@example.com");
    } finally {
      controller.abort();
      cleanup?.();
      content.remove();
    }
  });
});
