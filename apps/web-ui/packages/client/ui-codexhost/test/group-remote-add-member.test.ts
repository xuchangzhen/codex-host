// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRole, GroupMemberConfigSnapshot, GroupRoom } from "@codexhost/shared-contracts";
import type { ModelCatalog } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionId, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { RolesPageCatalogState, RolesPageStoreState } from "../src/client/roles/RolesPage.tsx";
import { groupsApi, setGroupRpcTransport } from "../src/client/groups/api.ts";
import { eligibleRoomsForSession } from "../src/client/groups/AddSessionToGroupModal.tsx";
import { isRemoteGroupPeerOffline, remoteSessionHostIdOf } from "../src/client/groups/derive.ts";
import {
  canPeerOwnGroupRoom,
  resolveRemoteRoomCrossHostScope,
} from "../src/client/groups/group-editor-hosts.ts";
import { GroupEditorModal } from "../src/client/groups/GroupEditorModal.tsx";
import { remotePeersApi } from "../src/client/api.ts";
import { en as groupsEn, type GroupsLocaleKey } from "../src/client/groups/locales.ts";
import { createRoomMemberConfigCache } from "../src/client/groups/member-config-cache.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeRemoteSessionId(hostId: string, threadId: string): SessionId {
  const bytes = new TextEncoder().encode(JSON.stringify([hostId, threadId]));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const b64url = btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  return `web-remote:${b64url}` as SessionId;
}

const t: TranslateNS<"codexhostGroups"> = ((
  key: GroupsLocaleKey,
  params?: Record<string, string>,
) => {
  let value: string = groupsEn[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      value = value.replaceAll(`{${k}}`, v);
    }
  }
  return value;
}) as TranslateNS<"codexhostGroups">;

const REMOTE_HOST_ID = "remote-peer:dev-box";
const OTHER_HOST_ID = "remote-peer:other-box";
const REMOTE_ROOM_ID = "remote:cmVtb3RlLXBlZXI6ZGV2LWJveCxyb29tLTE";

function makeRemoteRoom(overrides: Partial<GroupRoom> = {}): GroupRoom {
  return {
    roomId: REMOTE_ROOM_ID,
    title: "Remote Design Room",
    defaultCwd: "/remote/app",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 10,
    rosterVersion: 1,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:05:00.000Z",
    lastSeq: 1,
    memoryVersion: 0,
    members: [
      {
        memberId: "11111111-1111-4111-8111-111111111111",
        threadId: makeRemoteSessionId(REMOTE_HOST_ID, "existing-in-room"),
        handle: "alice",
        displayName: "Alice",
        harnessId: "codex",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 1,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    remote: {
      hostId: REMOTE_HOST_ID,
      displayName: "Dev Box",
      state: "connected",
    },
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("remote group chat add-member flow", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    setGroupRpcTransport(undefined);
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("derives remote peer offline state and decodes remote session host IDs", () => {
    const onlineRoom = makeRemoteRoom();
    const offlineRoom = makeRemoteRoom({
      remote: { hostId: REMOTE_HOST_ID, displayName: "Dev Box", state: "offline" },
    });
    const connectedWs: WorkspaceSnapshot = {
      items: [
        {
          workspaceId: "remote-workspace:dev" as WorkspaceId,
          title: "App",
          path: "/remote/app",
          sessionIds: [],
          createdAt: "",
          updatedAt: "",
          remote: { hostId: REMOTE_HOST_ID, displayName: "Dev Box", state: "connected" },
        },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      pinnedWorkspaceIds: [],
      sections: [],
      collapsedWorkspaceIds: [],
    };
    const disconnectedWs: WorkspaceSnapshot = {
      ...connectedWs,
      items: [
        {
          ...connectedWs.items[0]!,
          remote: { hostId: REMOTE_HOST_ID, displayName: "Dev Box", state: "disconnected" },
        },
      ],
    };

    expect(isRemoteGroupPeerOffline(onlineRoom, connectedWs)).toBe(false);
    expect(isRemoteGroupPeerOffline(offlineRoom, connectedWs)).toBe(true);
    expect(isRemoteGroupPeerOffline(onlineRoom, disconnectedWs)).toBe(true);

    const encoded = makeRemoteSessionId(REMOTE_HOST_ID, "thread-42");
    expect(remoteSessionHostIdOf(encoded)).toBe(REMOTE_HOST_ID);
    expect(remoteSessionHostIdOf("web-remote:draft-123")).toBeUndefined();
    expect(remoteSessionHostIdOf("local-thread-1")).toBeUndefined();
  });

  it("filters GroupEditorModal data sources strictly to target remote peer and submits remote roleSlug and threadId", async () => {
    const rpcCalls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const remoteRole: AgentRole = {
      slug: "remote-reviewer",
      name: "Remote Reviewer",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
      description: "Reviews on Dev Box",
      harnessId: "claude-code",
      model: "claude-sonnet-4-6",
      instructions: "Review carefully",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const localRole: AgentRole = {
      ...remoteRole,
      slug: "local-only-role",
      name: "Local Only Role",
      harnessId: "local-harness",
    };
    const remoteCatalog: ModelCatalog = {
      groups: [
        {
          id: "claude-code",
          name: "Remote Claude",
          models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
        },
      ],
      routableProviders: ["claude-code"],
      failures: [],
      notInstalled: [],
    };
    const localCatalog: ModelCatalog = {
      groups: [
        {
          id: "local-harness",
          name: "Local Only Harness",
          models: [{ id: "local-model", name: "Local Model" }],
        },
      ],
      routableProviders: ["local-harness"],
      failures: [],
      notInstalled: [],
    };

    setGroupRpcTransport(async <TResult>(method: string, args: Record<string, unknown>) => {
      rpcCalls.push({ method, args });
      if (method === "session/modelCatalog") return remoteCatalog as TResult;
      if (method === "codexhost/roles/list") return { roles: [remoteRole] } as TResult;
      if (method === "codexhost/groups/cwd/inspect") {
        return {
          isGitRepo: true,
          hasCommits: true,
          hasHeadCommit: true,
          autoInitGitSupported: true,
        } as TResult;
      }
      if (method === "codexhost/harness/inspect") {
        return {
          status: "ready",
          catalog: {
            defaultModel: { id: "claude-sonnet-4-6" },
            models: [{ ref: { id: "claude-sonnet-4-6" }, label: "Claude Sonnet 4.6" }],
            thinkingOptions: [],
          },
          permissionModes: {
            modes: [{ id: "default", label: "Default" }],
            defaultModeId: "default",
          },
          capabilities: {
            configuration: {
              selectModel: true,
              selectThinkingOption: false,
              selectPermissionMode: true,
              permissionModeScope: "live",
            },
            history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
          },
        } as TResult;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const remoteThreadId = makeRemoteSessionId(REMOTE_HOST_ID, "peer-thread-1");
    const otherPeerThreadId = makeRemoteSessionId(OTHER_HOST_ID, "other-thread-1");
    const localThreadId = "local-thread-1" as SessionId;

    const rolesStore = createSnapshotStore<RolesPageStoreState>({
      roles: [localRole],
      status: "ready",
      error: null,
    });
    const harnessCatalog = createSnapshotStore<RolesPageCatalogState>({
      status: "ready",
      value: localCatalog,
      error: null,
    });
    const workspacesList = createSnapshotStore<WorkspaceSnapshot>({
      items: [
        {
          workspaceId: "remote-workspace:dev-app" as WorkspaceId,
          title: "Remote App",
          path: "/remote/app",
          sessionIds: [remoteThreadId],
          createdAt: "",
          updatedAt: "",
          remote: { hostId: REMOTE_HOST_ID, displayName: "Dev Box", state: "connected" },
        },
        {
          workspaceId: "local-ws" as WorkspaceId,
          title: "Local App",
          path: "/local/app",
          sessionIds: [localThreadId],
          createdAt: "",
          updatedAt: "",
        },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      pinnedWorkspaceIds: [],
      sections: [],
      collapsedWorkspaceIds: [],
    });
    const sessionsList = createSnapshotStore<SessionListState>({
      ids: [localThreadId, remoteThreadId, otherPeerThreadId],
      byId: {
        [localThreadId]: {
          id: localThreadId,
          displayTitle: "Local Thread Should Hide",
          cwd: "/local/app",
          updatedAt: 300,
          running: false,
          blank: false,
          retainedBy: {},
        } as never,
        [remoteThreadId]: {
          id: remoteThreadId,
          displayTitle: "Dev Box Existing Thread",
          cwd: "",
          updatedAt: 200,
          running: false,
          blank: false,
          retainedBy: {},
          projectionValues: {
            remoteHost: {
              hostId: REMOTE_HOST_ID,
              threadId: "peer-thread-1",
              displayName: "Dev Box",
              state: "connected",
            },
            harnessIdentity: { id: "claude-code", name: "Remote Claude" },
          },
        } as never,
        [otherPeerThreadId]: {
          id: otherPeerThreadId,
          displayTitle: "Other Peer Thread Should Hide",
          cwd: "",
          updatedAt: 250,
          running: false,
          blank: false,
          retainedBy: {},
          projectionValues: {
            remoteHost: {
              hostId: OTHER_HOST_ID,
              threadId: "other-thread-1",
              displayName: "Other Box",
              state: "connected",
            },
          },
        } as never,
      },
      loading: false,
      hasMore: false,
    });

    const loadLocalRoles = vi.fn(async () => [localRole]);
    const onAddMembers = vi.fn(async (entries, onMemberAdded) => {
      for (const entry of entries) onMemberAdded(entry.key);
    });

    act(() => {
      root.render(
        createElement(GroupEditorModal, {
          open: true,
          mode: "add-member",
          existingRoom: makeRemoteRoom(),
          rolesStore,
          loadRoles: loadLocalRoles,
          harnessCatalog,
          workspacesList,
          sessionsList,
          onAddMembers,
          onClose: () => {},
          t,
        }),
      );
    });
    await flushMicrotasks();

    expect(loadLocalRoles).not.toHaveBeenCalled();
    expect(
      rpcCalls.some((c) => c.method === "session/modelCatalog" && c.args.hostId === REMOTE_HOST_ID),
    ).toBe(true);
    expect(
      rpcCalls.some((c) => c.method === "codexhost/roles/list" && c.args.hostId === REMOTE_HOST_ID),
    ).toBe(true);

    // Roles tab isolates to remote peer role and triggers remote harness inspect
    expect(document.body.textContent).toContain("Remote Reviewer");
    expect(document.body.textContent).not.toContain("Local Only Role");
    const remoteRoleRow = Array.from(
      document.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((el) => el.textContent?.includes("Remote Reviewer"));
    act(() => {
      remoteRoleRow!.click();
    });
    await flushMicrotasks();
    expect(
      rpcCalls.some(
        (c) =>
          c.method === "codexhost/harness/inspect" &&
          c.args.hostId === REMOTE_HOST_ID &&
          c.args.harnessId === "claude-code" &&
          c.args.cwd === "/remote/app",
      ),
    ).toBe(true);

    // Harnesses tab isolates to remote peer harness
    const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    act(() => {
      tabs[1]!.click();
    });
    expect(document.body.textContent).toContain("Remote Claude");
    expect(document.body.textContent).not.toContain("Local Only Harness");

    // Existing Threads tab isolates strictly to target remote peer's thread
    act(() => {
      tabs[2]!.click();
    });
    expect(document.body.textContent).toContain("Dev Box Existing Thread");
    expect(document.body.textContent).not.toContain("Local Thread Should Hide");
    expect(document.body.textContent).not.toContain("Other Peer Thread Should Hide");

    const existingRow = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (el) => el.textContent?.includes("Dev Box Existing Thread"),
    );
    act(() => {
      existingRow!.click();
    });

    const submitBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("Add members (2)"),
    );
    await act(async () => {
      submitBtn!.click();
      await Promise.resolve();
    });

    expect(onAddMembers).toHaveBeenCalledTimes(1);
    const submittedEntries = onAddMembers.mock.calls[0]![0] as Array<{
      input: Record<string, unknown>;
    }>;
    expect(submittedEntries.map((e) => e.input)).toEqual([
      {
        kind: "role",
        roleSlug: "remote-reviewer",
        displayName: "Remote Reviewer",
      },
      {
        kind: "existing",
        threadId: remoteThreadId,
        displayName: "Dev Box Existing Thread",
      },
    ]);
  });

  it("invalidates stale in-flight member-config-cache reads so newly added members appear immediately", async () => {
    let resolveFirst!: (val: { members: readonly GroupMemberConfigSnapshot[] }) => void;
    let calls = 0;
    const cache = createRoomMemberConfigCache(async () => {
      calls += 1;
      if (calls === 1) {
        return await new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return {
        members: [
          {
            memberId: "m-1",
            threadId: makeRemoteSessionId(REMOTE_HOST_ID, "t-1"),
            harnessId: "codex",
          },
          {
            memberId: "m-2",
            threadId: makeRemoteSessionId(REMOTE_HOST_ID, "t-2"),
            harnessId: "claude-code",
          },
        ],
      };
    });

    const firstInspect = cache.inspect(REMOTE_ROOM_ID);
    cache.invalidate(REMOTE_ROOM_ID);
    const secondInspect = cache.inspect(REMOTE_ROOM_ID);
    await secondInspect;

    // Resolve stale first inspect AFTER invalidation + fresh inspect: must not clobber m-2.
    resolveFirst({
      members: [
        {
          memberId: "m-1",
          threadId: makeRemoteSessionId(REMOTE_HOST_ID, "t-1"),
          harnessId: "codex",
        },
      ],
    });
    await firstInspect;

    const snap = cache.getSnapshot(REMOTE_ROOM_ID);
    expect(snap.status).toBe("ready");
    expect(Object.keys(snap.snapshots).sort()).toEqual(["m-1", "m-2"]);
    expect(groupsApi.loadModelCatalog).toBeTypeOf("function");
  });

  it("opens full cross-host creation modal with pre-selected host when initialHostId is provided", async () => {
    const remoteCatalog: ModelCatalog = {
      groups: [
        {
          id: "codex",
          name: "Codex",
          models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
        },
      ],
    };
    const remoteRoles: AgentRole[] = [
      {
        slug: "remote-reviewer",
        name: "Remote Reviewer",
        description: "Reviews on Dev Box",
        avatar: "builtin:otter",
        accentColor: "blue",
        harnessId: "codex",
        instructions: "Review code",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ];
    setGroupRpcTransport(async (method, args) => {
      if (method === "session/modelCatalog") return remoteCatalog;
      if (method === "roles/list") {
        return {
          roles: (args as { hostId?: string }).hostId === REMOTE_HOST_ID ? remoteRoles : [],
        };
      }
      if (method === "codexhost/groups/inspectCwd") {
        return {
          isGitRepo: true,
          hasCommits: true,
          hasHeadCommit: true,
          autoInitGitSupported: true,
        };
      }
      return {};
    });

    const rolesStore = createSnapshotStore<RolesPageStoreState>({
      phase: "ready",
      roles: [],
    });
    const harnessCatalog = createSnapshotStore<RolesPageCatalogState>({
      phase: "ready",
      catalog: remoteCatalog,
    });
    const workspacesList = createSnapshotStore<WorkspaceSnapshot>({
      phase: "ready",
      items: [
        {
          workspaceId: "ws-local" as WorkspaceId,
          title: "Local Repo",
          path: "/local/repo",
          sessionIds: [],
          pinned: false,
        },
        {
          workspaceId: "ws-remote" as WorkspaceId,
          title: "Remote App",
          path: "/remote/app",
          sessionIds: [],
          pinned: false,
          remote: {
            hostId: REMOTE_HOST_ID,
            displayName: "Dev Box",
            state: "connected",
            color: "blue",
          },
        },
      ],
      archivedSessionIds: [],
    });
    const sessionsList = createSnapshotStore<SessionListState>({
      phase: "ready",
      ids: [],
      byId: {},
      hasMore: false,
      loadingMore: false,
    });
    const onCreateRoom = vi.fn(async () => undefined);

    await act(async () => {
      root.render(
        createElement(GroupEditorModal, {
          open: true,
          mode: "create",
          initialHostId: REMOTE_HOST_ID,
          initialDefaultCwd: "/remote/app",
          rolesStore,
          loadRoles: async () => [],
          harnessCatalog,
          workspacesList,
          sessionsList,
          onCreateRoom,
          onClose: () => undefined,
          t,
        }),
      );
    });
    await flushMicrotasks();

    // Full cross-host controls must be visible: workspace mode toggle + host switcher bar.
    expect(document.body.querySelector("[data-group-workspace-mode-toggle]")).not.toBeNull();
    const hostBar = document.body.querySelector("[data-group-editor-host-bar]");
    expect(hostBar).not.toBeNull();
    const localChip = hostBar?.querySelector<HTMLButtonElement>('[data-group-editor-host="local"]');
    const remoteChip = hostBar?.querySelector<HTMLButtonElement>(
      `[data-group-editor-host="${REMOTE_HOST_ID}"]`,
    );
    expect(localChip).not.toBeNull();
    expect(remoteChip?.getAttribute("aria-pressed")).toBe("true");
  });

  it("anchors remote-project group creation to the remote project host when owned by the peer or via projectAnchor on one-way pairing", async () => {
    const doubaoCatalog: ModelCatalog = {
      groups: [
        {
          id: "doubao",
          name: "Doubao",
          defaultModelId: "deepseek-v4.1-flash",
          defaultModelLabel: "DeepSeek V4.1 Flash",
          models: [
            {
              id: "seed-first",
              name: "Seed First",
              reasoning: {
                efforts: [
                  { id: "low", name: "Low" },
                  { id: "medium", name: "Medium" },
                  { id: "high", name: "High" },
                ],
              },
            },
            {
              id: "deepseek-v4.1-flash",
              name: "DeepSeek V4.1 Flash",
              reasoning: {
                efforts: [
                  { id: "low", name: "Low" },
                  { id: "medium", name: "Medium" },
                  { id: "high", name: "High" },
                  { id: "xhigh", name: "Extra high" },
                  { id: "max", name: "Max" },
                ],
              },
            },
          ],
        },
      ],
      routableProviders: ["doubao"],
      failures: [],
      notInstalled: [],
    };

    setGroupRpcTransport(async <TResult>(method: string) => {
      if (method === "session/modelCatalog") return doubaoCatalog as TResult;
      if (method === "codexhost/roles/list") return { roles: [] } as TResult;
      if (method === "codexhost/groups/cwd/inspect") {
        return {
          isGitRepo: true,
          hasCommits: true,
          hasHeadCommit: true,
          autoInitGitSupported: true,
        } as TResult;
      }
      if (method === "codexhost/harness/inspect") {
        return {
          status: "ready",
          catalog: { models: [], thinkingOptions: [] },
          permissionModes: {
            modes: [{ id: "default", label: "Default" }],
            defaultModeId: "default",
          },
          capabilities: {
            configuration: {
              selectModel: true,
              selectThinkingOption: true,
              selectPermissionMode: true,
              permissionModeScope: "live",
            },
            history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
          },
        } as TResult;
      }
      return {} as TResult;
    });

    const rolesStore = createSnapshotStore<RolesPageStoreState>({
      status: "ready",
      roles: [],
      error: null,
    });
    const harnessCatalog = createSnapshotStore<RolesPageCatalogState>({
      status: "ready",
      value: doubaoCatalog,
      error: null,
    });
    const workspacesList = createSnapshotStore<WorkspaceSnapshot>({
      items: [
        {
          workspaceId: "ws-local" as WorkspaceId,
          title: "Local Repo",
          path: "/local/repo",
          sessionIds: [],
          createdAt: "",
          updatedAt: "",
        },
        {
          workspaceId: "ws-remote" as WorkspaceId,
          title: "Remote App",
          path: "/remote/app",
          sessionIds: [],
          createdAt: "",
          updatedAt: "",
          remote: {
            hostId: REMOTE_HOST_ID,
            displayName: "Dev Box",
            state: "connected",
            color: "blue",
          },
        },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      pinnedWorkspaceIds: [],
      sections: [],
      collapsedWorkspaceIds: [],
    });
    const sessionsList = createSnapshotStore<SessionListState>({
      ids: [],
      byId: {},
      loading: false,
      hasMore: false,
    });
    const onCreateRoom = vi.fn(async () => undefined);

    await act(async () => {
      root.render(
        createElement(GroupEditorModal, {
          open: true,
          mode: "create",
          initialHostId: REMOTE_HOST_ID,
          initialDefaultCwd: "/remote/app",
          initialTab: "harnesses",
          rolesStore,
          loadRoles: async () => [],
          harnessCatalog,
          workspacesList,
          sessionsList,
          onCreateRoom,
          onClose: () => undefined,
          t,
        }),
      );
    });
    await flushMicrotasks();

    // 1. Add Doubao on Dev Box (remote project host) and verify default model exposes Extra high / Max.
    const doubaoRow = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (el) => el.textContent?.includes("Doubao"),
    );
    expect(doubaoRow).toBeDefined();
    await act(async () => {
      doubaoRow!.click();
    });
    await flushMicrotasks();

    const thinkingTrigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label*="Doubao"][aria-haspopup="listbox"]',
    );
    // Find the thinking select specifically (the second listbox trigger for Doubao, after Model).
    const doubaoTriggers = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"]'),
    ).filter((btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("thinking"));
    expect(doubaoTriggers.length).toBe(1);
    expect(thinkingTrigger).not.toBeNull();
    await act(async () => {
      doubaoTriggers[0]!.click();
    });
    const extraHighOption = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"], button'),
    ).find((el) => el.textContent?.trim() === "Extra high");
    expect(extraHighOption).toBeDefined();
    await act(async () => {
      extraHighOption!.click();
    });
    await flushMicrotasks();

    // Submit with only Dev Box member -> creates natively on REMOTE_HOST_ID under /remote/app with xhigh.
    const submitBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("Create group"),
    );
    await act(async () => {
      submitBtn!.click();
      await Promise.resolve();
    });
    expect(onCreateRoom).toHaveBeenCalledTimes(1);
    expect(onCreateRoom.mock.calls[0]![0]).toMatchObject({
      hostId: REMOTE_HOST_ID,
      defaultCwd: "/remote/app",
      members: [
        expect.objectContaining({
          kind: "harness",
          harnessId: "doubao",
          thinkingOptionId: "xhigh",
        }),
      ],
    });
    // Owner-local member omits redundant hostId/cwd.
    expect(
      (onCreateRoom.mock.calls[0]![0] as { members: Record<string, unknown>[] }).members[0],
    ).not.toHaveProperty("hostId");

    // 2. Also add a local member when Dev Box is one-way paired (pairedBack undefined):
    // falls back to local room with projectAnchor pointing to (REMOTE_HOST_ID, /remote/app).
    const localChip = document.querySelector<HTMLButtonElement>('[data-group-editor-host="local"]');
    expect(localChip).not.toBeNull();
    await act(async () => {
      localChip!.click();
    });
    await flushMicrotasks();
    const localDoubaoRow = Array.from(
      document.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((el) => el.textContent?.includes("Doubao"));
    await act(async () => {
      localDoubaoRow!.click();
    });
    await flushMicrotasks();
    await act(async () => {
      submitBtn!.click();
      await Promise.resolve();
    });
    expect(onCreateRoom).toHaveBeenCalledTimes(2);
    const secondPayload = onCreateRoom.mock.calls[1]![0] as Record<string, unknown>;
    expect(secondPayload.hostId).toBeUndefined();
    expect(secondPayload.projectAnchor).toEqual({
      hostId: REMOTE_HOST_ID,
      cwd: "/remote/app",
    });
  });

  it("unlocks cross-host add-member in remote rooms across pairedBack local and linkedPeerIds hosts", async () => {
    // Pure reachability & ownership checks
    const meshPeers = [
      {
        hostId: REMOTE_HOST_ID,
        peerId: "dev-box",
        displayName: "Dev Box",
        state: "connected",
        online: true,
        pairedBack: true,
        linkedPeerIds: ["other-box"],
      },
      {
        hostId: OTHER_HOST_ID,
        peerId: "other-box",
        displayName: "Other Box",
        state: "connected",
        online: true,
        pairedBack: true,
        linkedPeerIds: ["dev-box"],
      },
      {
        hostId: "remote-peer:unlinked-box",
        peerId: "unlinked-box",
        displayName: "Unlinked Box",
        state: "connected",
        online: true,
      },
    ];
    const scope = resolveRemoteRoomCrossHostScope(REMOTE_HOST_ID, meshPeers);
    expect(scope.supportsCrossHost).toBe(true);
    expect(scope.supportsLocal).toBe(true);
    expect(scope.reachableRemotePeers.map((p) => p.hostId)).toEqual([
      REMOTE_HOST_ID,
      OTHER_HOST_ID,
    ]);
    expect(
      canPeerOwnGroupRoom(REMOTE_HOST_ID, meshPeers[0], [
        { hostId: REMOTE_HOST_ID },
        { hostId: undefined },
        { hostId: OTHER_HOST_ID },
      ]),
    ).toBe(true);
    expect(
      canPeerOwnGroupRoom(REMOTE_HOST_ID, meshPeers[0], [{ hostId: "remote-peer:unlinked-box" }]),
    ).toBe(false);

    // eligibleRoomsForSession includes paired remote rooms for local and linked-peer sessions.
    const peersMap = new Map(meshPeers.map((p) => [p.hostId, p]));
    const remoteRoom = makeRemoteRoom();
    expect(
      eligibleRoomsForSession(
        [remoteRoom],
        "local-s1" as SessionId,
        "/local/app",
        undefined,
        undefined,
        peersMap,
      ).map((r) => r.roomId),
    ).toEqual([REMOTE_ROOM_ID]);
    expect(
      eligibleRoomsForSession(
        [remoteRoom],
        makeRemoteSessionId(OTHER_HOST_ID, "t-other"),
        "/other/app",
        OTHER_HOST_ID,
        undefined,
        peersMap,
      ).map((r) => r.roomId),
    ).toEqual([REMOTE_ROOM_ID]);

    // End-to-end GroupEditorModal add-member on remote room with real useRemotePeers + mocked fetch/list.
    setGroupRpcTransport(undefined);
    const listSpy = vi.spyOn(remotePeersApi, "list").mockResolvedValue({
      peers: [
        {
          peerId: "dev-box",
          hostId: REMOTE_HOST_ID,
          name: "Dev Box",
          origin: "https://dev.example",
          enabled: true,
          state: "connected",
          pairedBack: true,
          linkedPeerIds: ["other-box"],
        } as never,
        {
          peerId: "other-box",
          hostId: OTHER_HOST_ID,
          name: "Other Box",
          origin: "https://other.example",
          enabled: true,
          state: "connected",
          pairedBack: true,
          linkedPeerIds: ["dev-box"],
        } as never,
        {
          peerId: "unlinked-box",
          hostId: "remote-peer:unlinked-box",
          name: "Unlinked Box",
          origin: "https://unlinked.example",
          enabled: true,
          state: "connected",
        } as never,
      ],
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("session/modelCatalog")) {
        return new Response(
          JSON.stringify({
            result: {
              ok: true,
              value: {
                groups: [
                  { id: "codex", name: "Codex", models: [{ id: "gpt-5.4", name: "GPT-5.4" }] },
                ],
                routableProviders: ["codex"],
                failures: [],
                notInstalled: [],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("codexhost/roles/list")) {
        return new Response(JSON.stringify({ result: { ok: true, value: { roles: [] } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("codexhost/groups/cwd/inspect")) {
        return new Response(
          JSON.stringify({
            result: {
              ok: true,
              value: {
                isGitRepo: true,
                hasCommits: true,
                hasHeadCommit: true,
                autoInitGitSupported: true,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          result: {
            ok: true,
            value: {
              status: "ready",
              catalog: { models: [], thinkingOptions: [] },
              permissionModes: { modes: [], defaultModeId: undefined },
              capabilities: {
                configuration: {
                  selectModel: true,
                  selectThinkingOption: false,
                  selectPermissionMode: false,
                  permissionModeScope: "live",
                },
                history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    try {
      const localCatalog: ModelCatalog = {
        groups: [
          { id: "codex", name: "Local Codex", models: [{ id: "gpt-5.4", name: "GPT-5.4" }] },
        ],
        routableProviders: ["codex"],
        failures: [],
        notInstalled: [],
      };
      const rolesStore = createSnapshotStore<RolesPageStoreState>({
        status: "ready",
        roles: [],
        error: null,
      });
      const harnessCatalog = createSnapshotStore<RolesPageCatalogState>({
        status: "ready",
        value: localCatalog,
        error: null,
      });
      const workspacesList = createSnapshotStore<WorkspaceSnapshot>({
        items: [
          {
            workspaceId: "ws-local" as WorkspaceId,
            title: "Local Repo",
            path: "/local/repo",
            sessionIds: [],
            createdAt: "",
            updatedAt: "",
          },
          {
            workspaceId: "ws-dev" as WorkspaceId,
            title: "Dev Repo",
            path: "/remote/app",
            sessionIds: [],
            createdAt: "",
            updatedAt: "",
            remote: { hostId: REMOTE_HOST_ID, displayName: "Dev Box", state: "connected" },
          },
          {
            workspaceId: "ws-other" as WorkspaceId,
            title: "Other Repo",
            path: "/other/app",
            sessionIds: [],
            createdAt: "",
            updatedAt: "",
            remote: { hostId: OTHER_HOST_ID, displayName: "Other Box", state: "connected" },
          },
        ],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        pinnedWorkspaceIds: [],
        sections: [],
        collapsedWorkspaceIds: [],
      });
      const sessionsList = createSnapshotStore<SessionListState>({
        ids: [],
        byId: {},
        loading: false,
        hasMore: false,
      });
      const onAddMembers = vi.fn(async (entries, onMemberAdded) => {
        for (const entry of entries) onMemberAdded(entry.key);
      });

      await act(async () => {
        root.render(
          createElement(GroupEditorModal, {
            open: true,
            mode: "add-member",
            existingRoom: remoteRoom,
            initialTab: "harnesses",
            rolesStore,
            loadRoles: async () => [],
            harnessCatalog,
            workspacesList,
            sessionsList,
            onAddMembers,
            onClose: () => undefined,
            t,
          }),
        );
      });
      await flushMicrotasks();

      // Host switcher appears for paired remote room, excluding unlinked-box.
      const hostBar = document.querySelector("[data-group-editor-host-bar]");
      expect(hostBar).not.toBeNull();
      expect(hostBar?.querySelector('[data-group-editor-host="local"]')).not.toBeNull();
      expect(
        hostBar?.querySelector(`[data-group-editor-host="${OTHER_HOST_ID}"]`)?.textContent,
      ).toContain("Other Box");
      expect(hostBar?.querySelector(`[data-group-editor-host="${REMOTE_HOST_ID}"]`)).not.toBeNull();
      expect(hostBar?.querySelector(`[data-group-editor-host="${OTHER_HOST_ID}"]`)).not.toBeNull();
      expect(
        hostBar?.querySelector('[data-group-editor-host="remote-peer:unlinked-box"]'),
      ).toBeNull();

      // Pick a member on local host + Other Box + Dev Box.
      const ownerRow = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find(
        (el) => el.textContent?.includes("Codex"),
      );
      await act(async () => {
        ownerRow!.click();
      });
      await act(async () => {
        hostBar!.querySelector<HTMLButtonElement>('[data-group-editor-host="local"]')!.click();
      });
      await flushMicrotasks();
      const localRow = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find(
        (el) => el.textContent?.includes("Local Codex"),
      );
      await act(async () => {
        localRow!.click();
      });
      await act(async () => {
        hostBar!
          .querySelector<HTMLButtonElement>(`[data-group-editor-host="${OTHER_HOST_ID}"]`)!
          .click();
      });
      await flushMicrotasks();
      const otherRow = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find(
        (el) => el.textContent?.includes("Codex"),
      );
      await act(async () => {
        otherRow!.click();
      });
      await flushMicrotasks();

      const submitBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent?.includes("Add members (3)"),
      );
      await act(async () => {
        submitBtn!.click();
        await Promise.resolve();
      });

      expect(onAddMembers).toHaveBeenCalledTimes(1);
      const inputs = (
        onAddMembers.mock.calls[0]![0] as Array<{ input: Record<string, unknown> }>
      ).map((e) => e.input);
      expect(inputs).toEqual([
        expect.objectContaining({ kind: "harness", harnessId: "codex" }),
        expect.objectContaining({
          kind: "harness",
          harnessId: "codex",
          hostId: "local",
          cwd: "/local/repo",
        }),
        expect.objectContaining({
          kind: "harness",
          harnessId: "codex",
          hostId: OTHER_HOST_ID,
          cwd: "/other/app",
        }),
      ]);
      expect(inputs[0]).not.toHaveProperty("hostId");
    } finally {
      listSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });
});
