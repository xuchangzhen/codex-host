import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { PI_NATIVE_TRANSPORT_MODEL_ID } from "@codexhost/protocol-core";
import {
  OFFICIAL_CODEX_MINIMUM_VERSION,
  harnessIdSchema,
  hostThreadIdSchema,
} from "@codexhost/shared-contracts";
import { OfficialRuntimeScope } from "../src/codex-runtime/official-runtime-scope.js";
import type { DelegationControlRegistration } from "../src/delegation-types.js";
import { OfficialStartupError } from "../src/official-process-lifecycle.js";
import type { OfficialCodexRuntimeControl } from "../src/native-account-host.js";
import { closeFixture, createFixture, stopFixture } from "./app-server-host-fixture.js";

const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function makeWorkspace(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitForHostReady(fixture: ReturnType<typeof createFixture>): Promise<void> {
  await vi.waitFor(() => fixture.mappingStore.listThreads());
}

async function startClientPiThread(
  fixture: ReturnType<typeof createFixture>,
  cwd: string,
): Promise<string> {
  const reply = await fixture.host.handleClientRequest("thread/start", {
    cwd,
    model: PI_NATIVE_TRANSPORT_MODEL_ID,
    modelProvider: "codexhost",
    historyMode: "paginated",
  });
  expect(reply).not.toHaveProperty("error");
  const result = "result" in reply ? (reply.result as { thread?: { id?: string } }) : undefined;
  expect(typeof result?.thread?.id).toBe("string");
  return result!.thread!.id!;
}

describe("vanished 0-turn external session recovery", () => {
  it("recreates a vanished 0-turn external session when opening via clientSnapshot or sending via turn/start", async () => {
    const workspace = makeWorkspace("codexhost-vanished-empty-");
    const firstFixture = createFixture({ externalOnly: true });
    await waitForHostReady(firstFixture);
    const mappingStoreDirectory = firstFixture.mappingStoreDirectory;
    const threadId = await startClientPiThread(firstFixture, workspace);
    const beforeRestart = await firstFixture.mappingStore.getThread(
      hostThreadIdSchema.parse(threadId),
    );
    expect(beforeRestart).toMatchObject({ state: "ready", turnMappings: [] });
    const vanishedNativeSessionId = beforeRestart?.nativeSessionRef?.nativeSessionId;
    expect(vanishedNativeSessionId).toBeTruthy();

    await closeFixture(firstFixture);

    // Simulate a Harness (such as Doubao CLI) that only persists sessions after the first turn:
    // after idle release or restart, resuming the 0-turn session returns sessionNotFound (-32079).
    const restartedAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const placeholder = await restartedAdapter.open({ kind: "create", cwd: workspace });
    if (placeholder.ok) await placeholder.value.close();
    const baseOpen = restartedAdapter.open.bind(restartedAdapter);
    const openSpy = vi.spyOn(restartedAdapter, "open").mockImplementation(async (input) => {
      if (input.kind === "resume" && input.nativeRef.nativeSessionId === vanishedNativeSessionId) {
        return {
          ok: false,
          error: {
            code: "sessionNotFound",
            message: "Unpersisted 0-turn native session was not found",
            retryable: false,
          },
        };
      }
      return baseOpen(input);
    });

    const secondFixture = createFixture({
      externalOnly: true,
      mappingStoreDirectory,
      externalAdapters: new Map([["pi", restartedAdapter]]),
    });
    cleanup.push(() => stopFixture(secondFixture));
    await waitForHostReady(secondFixture);

    // 1. Opening the session in Web/Desktop UI via clientSnapshot succeeds instead of returning -32079.
    const snapshot = await secondFixture.host.clientSnapshot(threadId, {
      acknowledgeHistory: true,
    });
    expect(snapshot.thread.id).toBe(threadId);
    expect(snapshot.turnsPage.data).toEqual([]);

    const afterOpen = await secondFixture.mappingStore.getThread(
      hostThreadIdSchema.parse(threadId),
    );
    expect(afterOpen?.nativeSessionRef?.nativeSessionId).toBeTruthy();
    expect(afterOpen?.nativeSessionRef?.nativeSessionId).not.toBe(vanishedNativeSessionId);
    expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: "resume" }));
    expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: "create" }));

    // 2. Simulate the recreated 0-turn session vanishing again before the first turn lands,
    //    then sending a message directly via turn/start (also used by cross-host group wakes).
    const secondNativeId = afterOpen?.nativeSessionRef?.nativeSessionId;
    await closeFixture(secondFixture);
    cleanup.pop();

    const thirdAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    for (let i = 0; i < 2; i += 1) {
      const p = await thirdAdapter.open({ kind: "create", cwd: workspace });
      if (p.ok) await p.value.close();
    }
    const baseOpenThird = thirdAdapter.open.bind(thirdAdapter);
    vi.spyOn(thirdAdapter, "open").mockImplementation(async (input) => {
      if (input.kind === "resume" && input.nativeRef.nativeSessionId === secondNativeId) {
        return {
          ok: false,
          error: {
            code: "sessionNotFound",
            message: "Unpersisted 0-turn native session was not found",
            retryable: false,
          },
        };
      }
      return baseOpenThird(input);
    });

    const thirdFixture = createFixture({
      externalOnly: true,
      mappingStoreDirectory,
      externalAdapters: new Map([["pi", thirdAdapter]]),
    });
    cleanup.push(() => stopFixture(thirdFixture));
    await waitForHostReady(thirdFixture);

    const started = await thirdFixture.host.handleClientRequest("turn/start", {
      threadId,
      input: [{ type: "text", text: "hello after idle release" }],
    });
    expect(started).not.toHaveProperty("error");

    // 3. Delegation cold read on a vanished 0-turn session also returns empty history instead of -32079.
    const emptyThreadId = await startClientPiThread(thirdFixture, workspace);
    const emptyBefore = await thirdFixture.mappingStore.getThread(
      hostThreadIdSchema.parse(emptyThreadId),
    );
    const vanishedEmptyId = emptyBefore?.nativeSessionRef?.nativeSessionId;
    await closeFixture(thirdFixture);
    cleanup.pop();

    const fourthAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const baseOpenFourth = fourthAdapter.open.bind(fourthAdapter);
    vi.spyOn(fourthAdapter, "open").mockImplementation(async (input) => {
      if (input.kind === "resume" && input.nativeRef.nativeSessionId === vanishedEmptyId) {
        return {
          ok: false,
          error: {
            code: "sessionNotFound",
            message: "Unpersisted 0-turn native session was not found",
            retryable: false,
          },
        };
      }
      return baseOpenFourth(input);
    });
    let delegationApi: DelegationControlRegistration | undefined;
    const fourthFixture = createFixture({
      externalOnly: true,
      mappingStoreDirectory,
      externalAdapters: new Map([["pi", fourthAdapter]]),
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    cleanup.push(() => stopFixture(fourthFixture));
    await waitForHostReady(fourthFixture);

    expect(delegationApi).toBeDefined();
    const coldRead = await delegationApi!.read({
      threadId: emptyThreadId,
      view: "result",
    });
    expect(coldRead.threadId).toBe(emptyThreadId);
    expect(coldRead.status).toBe("completed");
  });

  it("still rejects a non-empty external session with -32079 when its native session vanishes", async () => {
    const workspace = makeWorkspace("codexhost-vanished-nonempty-");
    const firstFixture = createFixture({ externalOnly: true });
    await waitForHostReady(firstFixture);
    const mappingStoreDirectory = firstFixture.mappingStoreDirectory;
    const threadId = await startClientPiThread(firstFixture, workspace);
    const started = await firstFixture.host.handleClientRequest("turn/start", {
      threadId,
      input: [{ type: "text", text: "first turn" }],
    });
    expect(started).not.toHaveProperty("error");
    const activeSession = firstFixture.adapter.sessions.at(-1)!;
    activeSession.succeedTurn();
    await vi.waitFor(async () => {
      const stored = await firstFixture.mappingStore.getThread(hostThreadIdSchema.parse(threadId));
      expect(stored?.turnMappings.length).toBeGreaterThan(0);
    });

    const beforeRestart = await firstFixture.mappingStore.getThread(
      hostThreadIdSchema.parse(threadId),
    );
    expect(beforeRestart?.turnMappings.length).toBeGreaterThan(0);
    const nativeSessionId = beforeRestart?.nativeSessionRef?.nativeSessionId;
    await closeFixture(firstFixture);

    const restartedAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const baseOpen = restartedAdapter.open.bind(restartedAdapter);
    vi.spyOn(restartedAdapter, "open").mockImplementation(async (input) => {
      if (input.kind === "resume" && input.nativeRef.nativeSessionId === nativeSessionId) {
        return {
          ok: false,
          error: {
            code: "sessionNotFound",
            message: "Deleted non-empty native session",
            retryable: false,
          },
        };
      }
      return baseOpen(input);
    });

    const secondFixture = createFixture({
      externalOnly: true,
      mappingStoreDirectory,
      externalAdapters: new Map([["pi", restartedAdapter]]),
    });
    cleanup.push(() => stopFixture(secondFixture));
    await waitForHostReady(secondFixture);

    await expect(
      secondFixture.host.clientSnapshot(threadId, { acknowledgeHistory: true }),
    ).rejects.toMatchObject({
      code: -32079,
      message: "External Native Session is unavailable",
    });
  });
});

describe("actionable Native Codex unavailable diagnostics", () => {
  it("surfaces outdated Codex CLI version and upgrade command on clientSnapshot, handleClientRequest, and delegation.inspect", async () => {
    const home = makeWorkspace("codexhost-outdated-codex-");
    const scope = new OfficialRuntimeScope({
      permanentHome: home,
      diagnosticOutput: new PassThrough(),
      createBackend: () => {
        throw new OfficialStartupError("no compatible Codex executable found");
      },
    });
    cleanup.push(() => scope.close());
    await expect(scope.start()).rejects.toThrow();

    const runtimeControl: OfficialCodexRuntimeControl = {
      currentStartup: () => ({
        stockCodexPath: "",
        fromDesktop: false,
        environment: { HOME: home },
      }),
      lastDiscovery: () => ({
        executablePath: null,
        rawCandidatePath: "C:\\Users\\demo\\AppData\\Roaming\\npm\\codex.cmd",
        version: "0.158.0",
        source: "cli",
        installChannel: "npm",
        rejectedCandidate: {
          executablePath: "C:\\Users\\demo\\AppData\\Roaming\\npm\\codex.exe",
          version: "0.158.0",
          reason: "outdated",
        },
        canUpdateNpm: true,
      }),
      applyDiscoveredExecutable: async () => ({ applied: true }),
      stopIfIdle: async () => ({ stopped: true }),
    };

    let delegationApi: DelegationControlRegistration | undefined;
    const fixture = createFixture({
      externalOnly: true,
      officialRuntimeScope: scope,
      codexRuntimeControl: runtimeControl,
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    cleanup.push(() => stopFixture(fixture));
    await waitForHostReady(fixture);

    await expect(
      fixture.host.clientSnapshot("01a29429-4474-72e0-a276-2aa2c960d732"),
    ).rejects.toMatchObject({
      code: -32090,
      message: expect.stringContaining(
        `Codex CLI 0.158.0 is older than required >= ${OFFICIAL_CODEX_MINIMUM_VERSION}`,
      ),
    });

    const startReply = await fixture.host.handleClientRequest("thread/start", { cwd: home });
    expect(startReply).toMatchObject({
      error: {
        code: -32090,
        message: expect.stringContaining("npm install -g @openai/codex@latest"),
      },
    });

    expect(delegationApi).toBeDefined();
    await expect(delegationApi!.inspect({ harnessId: "codex" })).rejects.toMatchObject({
      code: "DELEGATION_FAILED",
      message: expect.stringContaining("Codex CLI 0.158.0 is older than required"),
    });
  });
});
